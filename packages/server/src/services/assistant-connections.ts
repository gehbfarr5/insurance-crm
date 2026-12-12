import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { Pool } from 'pg';
import {
  assistantClients, type AssistantClientId, type AssistantConnections, type AssistantConnection, type ConnectionMode,
} from '@insurance-crm/shared';
import { ConflictError, NotFoundError, ValidationError } from './store-errors.js';

const https = z.string().url().refine(value => {
  const url = new URL(value);
  return url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash;
});
const item = z.object({
  id: z.enum(Object.keys(assistantClients) as [AssistantClientId, ...AssistantClientId[]]),
  advisor: z.string().min(1).max(100),
  token: z.string().regex(/^[A-Za-z0-9._~+\/-]{32,512}={0,2}$/).optional(),
  oauth: z.object({client_id:z.string().min(1),subject:z.string().min(1)}).strict().optional(),
  customers: z.union([z.literal('all'),z.array(z.string().uuid()).min(1).max(5000)]),
  max_mode: z.enum(['read','propose']).default('read'),
}).strict().refine(v => Boolean(v.token) !== Boolean(v.oauth),'每个连接只能选择一种授权方式');
const authorization = z.object({
  issuer:https, introspection_endpoint:https, client_id:z.string().min(1), client_secret:z.string().min(1),
}).strict();
const workflowConfig = z.object({endpoint:https, key:z.string().min(16)}).strict();
const grant = z.object({
  active:z.literal(true),iss:z.string(),exp:z.number().int(),sub:z.string(),client_id:z.string(),
  aud:z.union([z.string(),z.array(z.string())]),scope:z.string(),
});
export interface AssistantOptions {
  connections?:z.input<typeof item>[];
  publicBase?:string;
  oauth?:z.input<typeof authorization>;
  workflow?:z.input<typeof workflowConfig>;
  request?:typeof fetch;
}
type Entry = z.output<typeof item> & {fingerprint:string};
type Seen = 'last_seen'|'last_query'|'last_proposal'|'last_receipt';
type State = Pick<AssistantConnection,'mode'|Seen> & {fingerprint:string};
const empty = (fingerprint:string): State => ({
  mode:'off', fingerprint, last_seen:null, last_query:null, last_proposal:null, last_receipt:null,
});
const digest=(s:string)=>createHash('sha256').update(s).digest('hex');
function readEnv(name:string):unknown {
  const text=process.env[name]?.trim();
  if (!text) return undefined;
  try {return JSON.parse(text);} catch {throw new Error(name+' 不是有效 JSON');}
}
export class AssistantUnavailable extends Error {}
export class AssistantConnectionsStore {
  readonly endpoint:string;
  readonly oauth?:z.output<typeof authorization>;
  readonly workflow?:z.output<typeof workflowConfig>;
  readonly request: typeof fetch;
  private readonly clients:Entry[]=[];
  private readonly states=new Map<string,State>();
  private readonly forbidden:Set<string>;

  constructor(options: AssistantOptions | undefined, private pool:Pool|undefined,
    keyMap:Map<string,string>, mode:'bearer'|'dev', reserved:(string|undefined)[]) {
    this.request=options?.request ?? fetch;
    this.forbidden=new Set([...keyMap.keys(),...reserved.filter((t):t is string=>!!t)]);
    const data=options ?? {
      connections:readEnv('CRM_ASSISTANT_CONNECTIONS_JSON'), publicBase:process.env.CRM_ASSISTANT_PUBLIC_BASE,
      oauth:readEnv('CRM_ASSISTANT_OAUTH_JSON'), workflow:readEnv('CRM_ASSISTANT_DIFY_JSON'),
    };
    const entries=z.array(item).parse(data.connections ?? []);
    if ((entries.length || data.workflow) && mode!=='bearer') throw new Error('外部助手只允许在 bearer 模式中启用');
    this.endpoint=(data.publicBase ? https.parse(data.publicBase).replace(/\/+$/,'') : '')+'/crm-agent-mcp';
    this.oauth=authorization.optional().parse(data.oauth);
    this.workflow=workflowConfig.optional().parse(data.workflow);
    if (this.oauth && !data.publicBase) throw new Error('OAuth 需要 CRM_ASSISTANT_PUBLIC_BASE');
    for (const key of [this.workflow?.key,this.oauth?.client_secret]) {
      if (!key) continue;
      if (this.forbidden.has(key)) throw new Error('工作流或授权服务需使用独立凭据');
      this.forbidden.add(key);
    }
    const advisors=new Set(keyMap.values());
    for (const cfg of entries) {
      if (!advisors.has(cfg.advisor) || !/^(human|jin)/.test(cfg.advisor)) throw new Error('连接未绑定有效的顾问身份');
      if (cfg.oauth && !this.oauth) throw new Error('请先配置 OAuth 授权服务');
      if (cfg.id==='chatgpt' && !cfg.oauth) throw new Error('ChatGPT Web 必须配置 OAuth');
      if (cfg.token && this.forbidden.has(cfg.token)) throw new Error('新连接必须使用独立凭据');
      if (this.clients.some(c=>(c.id===cfg.id && c.advisor===cfg.advisor) ||
        (c.token && c.token===cfg.token) ||
        (c.oauth && cfg.oauth && c.oauth.client_id===cfg.oauth.client_id && c.oauth.subject===cfg.oauth.subject))) {
        throw new Error('外部助手身份重复');
      }
      const fingerprint=digest(JSON.stringify([cfg,this.endpoint,cfg.oauth && this.oauth?.issuer]));
      this.clients.push({...cfg,fingerprint});
    }
  }

  private async state(client:Entry):Promise<State>{
    const {advisor,id,fingerprint}=client;
    const row:State|undefined=this.pool ? (await this.pool.query(
      'SELECT * FROM crm_assistant_connections WHERE advisor=$1 AND connection=$2',[advisor,id])).rows[0]
      : this.states.get(fingerprint);
    if(!row || row.fingerprint!==fingerprint) return empty(fingerprint);
    const iso=(v:string|null)=>v?new Date(v).toISOString():null;
    return {mode:row.mode,fingerprint,last_seen:iso(row.last_seen),last_query:iso(row.last_query),
      last_proposal:iso(row.last_proposal),last_receipt:iso(row.last_receipt)};
  }

  async list(advisor:string):Promise<AssistantConnections>{
    const connections=await Promise.all((Object.keys(assistantClients) as AssistantClientId[]).map(async id=>{
      const entry=this.clients.find(c=>c.advisor===advisor && c.id===id);
      const state=entry ? await this.state(entry) : empty('');
      const connection:AssistantConnection={id,label:assistantClients[id],configured:!!entry,
        mode:state.mode,max_mode:entry?.max_mode ?? 'read',auth:(entry?.oauth || id==='chatgpt')?'oauth':'bearer',
        last_seen:state.last_seen,last_query:state.last_query,last_proposal:state.last_proposal,last_receipt:state.last_receipt};
      return connection;
    }));
    return {connections,endpoint:this.endpoint,workflow:{configured:!!this.workflow,label:'工作流拟稿'}};
  }

  async set(advisor:string,id:string,mode:ConnectionMode) {
    const entry=this.clients.find(c=>c.advisor===advisor && c.id===id);
    if (!entry) throw new NotFoundError('该连接未配置');
    if (mode==='propose' && entry.max_mode!=='propose') throw new ValidationError('该连接仅允许查询');
    const previous=await this.state(entry);
    if (mode==='propose' && previous.mode==='off') throw new ConflictError('请先开启只读查询');
    if (this.pool) {
      const result=await this.pool.query(`INSERT INTO crm_assistant_connections AS current(advisor,connection,fingerprint,mode)
        VALUES($1,$2,$3,$4) ON CONFLICT(advisor,connection) DO UPDATE SET mode=$4, fingerprint=$3,
        last_seen=CASE WHEN current.fingerprint=$3 THEN current.last_seen END,
        last_query=CASE WHEN current.fingerprint=$3 THEN current.last_query END,
        last_proposal=CASE WHEN current.fingerprint=$3 THEN current.last_proposal END,
        last_receipt=CASE WHEN current.fingerprint=$3 THEN current.last_receipt END
        WHERE $4='off' OR current.mode=$5 OR (current.fingerprint<>$3 AND $4='read')`,
        [advisor,id,entry.fingerprint,mode,previous.mode]);
      if(!result.rowCount) throw new ConflictError('连接权限已变化，请刷新');
    } else this.states.set(entry.fingerprint,{...previous,mode});
    return this.list(advisor);
  }

  // Only call the statically configured authorization server. Never forward an existing CRM or worker key.
  private async introspect(token:string) {
    if (!this.oauth || this.forbidden.has(token)) return;
    const {issuer,introspection_endpoint,client_id,client_secret}=this.oauth;
    const encode=(s:string)=>new URLSearchParams({v:s}).toString().slice(2);
    const authorization='Basic '+Buffer.from(encode(client_id)+':'+encode(client_secret)).toString('base64');
    let raw:unknown;
    try {
      const res=await this.request(introspection_endpoint,{method:'POST',signal:AbortSignal.timeout(5000),redirect:'error',
        headers:{authorization,'content-type':'application/x-www-form-urlencoded',accept:'application/json'},
        body:new URLSearchParams({token,token_type_hint:'access_token'})});
      if(!res.ok) throw new Error('授权服务未响应');
      raw=await res.json();
    } catch { throw new AssistantUnavailable('授权服务暂不可用'); }
    const parsed=grant.safeParse(raw);
    if(!parsed.success) return;
    const g=parsed.data;
    if(g.iss!==issuer || g.exp*1000<=Date.now() || ![g.aud].flat().includes(this.endpoint)) return;
    const scopes=g.scope.split(/\s+/);
    if(!scopes.includes('crm.read')) return;
    const client=this.clients.find(e=>e.oauth?.subject===g.sub && e.oauth.client_id===g.client_id);
    if(client) return {client,allowProposal:scopes.includes('crm.propose')};
  }

  async identify(header?:string) {
    const token=/^Bearer ([^\s]{1,8192})$/i.exec(header??'')?.[1];
    if(!token) return;
    const local=this.clients.find(e=>e.token===token);
    const auth=local ? {client:local,allowProposal:true} : await this.introspect(token);
    if(!auth) return;
    const {client,allowProposal}=auth;
    const state=await this.state(client);
    if(state.mode==='off')return;
    const scope={advisor:client.advisor,connection:client.id,grant:client.fingerprint,external:true,
      customerIds:client.customers==='all'?undefined:client.customers};
    const canPropose=allowProposal && state.mode==='propose' && client.max_mode==='propose';
    const touch=async (field:Seen) => {
      if(this.pool) {
        await this.pool.query(`UPDATE crm_assistant_connections SET last_seen=now()${field==='last_seen'?'':', '+field+'=now()'}
            WHERE advisor=$1 AND connection=$2 AND fingerprint=$3 AND mode<>'off'`,
          [client.advisor,client.id,client.fingerprint]);
      }else{
        const current=this.states.get(client.fingerprint);
        if(current && current.mode!=='off') current.last_seen=current[field]=new Date().toISOString();
      }
    };
    return {scope,canPropose,touch};
  }
}
