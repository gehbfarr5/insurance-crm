import { randomUUID } from 'node:crypto';
import type { AgentPlan, AgentProposal, CallResultInput } from '@insurance-crm/shared';
import type { Pool } from 'pg';
import { ConflictError, NotFoundError } from './store-errors.js';

export interface AgentScope {
  connection:string;
  advisor:string;
  external:boolean;
  customerIds?:string[];
  grant?:string;
}
export interface Selection {
  id:string; owner:string; customer_id:string; identity_mark:string; expires_at:string;
}
export interface Snapshot {
  members:CallResultInput['members'];
  campaignVersions:string[];
  taskVersion?:number;
  interactionId?:string;
  annotate?:boolean;
}
export interface ProposalRecord {
  proposal:AgentProposal;
  external:boolean;
  advisor:string;
  grant?:string;
  request_id:string;
  hash:string;
  identity:string;
  snapshot?:Snapshot;
  // Once claimed, the plan cannot be edited. These IDs also survive a process
  // crash between the CRM commit and recording its verification result.
  execution?:{primary:string;task:string;annotation:string};
  changes:Array<{at:string;revision:number;plan:AgentPlan}>;
  rejected?:{at:string;reason?:string};
}
export interface Stored {generation:number;data:ProposalRecord}
type ProposalState=Pick<AgentProposal,'status'|'expires_at'> & {external:boolean};

export function owner(s:AgentScope) {
  return JSON.stringify([s.advisor,s.connection,s.external,s.grant]);
}
export function allowed(s:AgentScope,id:string) {
  return s.customerIds===undefined || s.customerIds.includes(id);
}
function missing(){return new NotFoundError('找不到此建议或当前没有访问权限');}

export class AgentJournal {
  private readonly selections=new Map<string,Selection>();
  private readonly proposals=new Map<string,Stored>();
  private readonly claims=new Set<string>();
  constructor(private readonly pool?:Pool) {}

  // The proposal CAS protects one suggestion. This short claim also covers two
  // distinct suggestions for the same call or new commitment. Take it *before*
  // re-reading the preview; do not hold a connection across store operations.
  async withCustomerClaim<T>(customerId:string,fn:()=>Promise<T>):Promise<T> {
    const busy=()=>new ConflictError('另一端正在保存该客户的跟进，请稍后核对最新记录。');
    const token=randomUUID();
    if(this.pool){
      const claim=await this.pool.query(`INSERT INTO crm_agent_claims (customer_id,token,expires_at)
        VALUES ($1,$2,now()+interval '5 minutes')
        ON CONFLICT (customer_id) DO UPDATE SET token=excluded.token,expires_at=excluded.expires_at
        WHERE crm_agent_claims.expires_at<=now()`,[customerId,token]);
      if(!claim.rowCount)throw busy();
    }else{
      if(this.claims.has(customerId))throw busy();
      this.claims.add(customerId);
    }
    try{return await fn();}
    finally{
      if(this.pool)await this.pool.query('DELETE FROM crm_agent_claims WHERE customer_id=$1 AND token=$2',[customerId,token]);
      else this.claims.delete(customerId);
    }
  }

  async remember(rows:Selection[]) {
    if(!rows.length)return;
    if(this.pool){
      await this.pool.query('DELETE FROM crm_agent_selections WHERE expires_at <= now()');
      await this.pool.query(`INSERT INTO crm_agent_selections (id,owner,customer_id,identity_mark,expires_at)
        SELECT id,owner,customer_id,identity_mark,expires_at FROM jsonb_to_recordset($1::jsonb)
        AS x(id uuid, owner text, customer_id uuid, identity_mark text, expires_at timestamptz)`,[JSON.stringify(rows)]);
      return;
    }
    const now=Date.now();
    for(const [id,r] of this.selections)if(Date.parse(r.expires_at)<=now)this.selections.delete(id);
    for(const row of rows)this.selections.set(row.id,row);
  }
  async selection(s:AgentScope,id:string) {
    const row=this.pool ? (await this.pool.query<Selection>(`SELECT id,owner,customer_id,identity_mark,expires_at
      FROM crm_agent_selections WHERE id=$1 AND owner=$2 AND expires_at>now()`,[id,owner(s)])).rows[0] : this.selections.get(id);
    if(!row || row.owner!==owner(s) || !allowed(s,row.customer_id) || +new Date(row.expires_at)<=Date.now())
      throw new NotFoundError('未找到有效选择，请重新选定客户');
    return {...row,expires_at:new Date(row.expires_at).toISOString()};
  }
  async prior(s:AgentScope,requestId:string):Promise<ProposalRecord|undefined> {
    const data=this.pool ? (await this.pool.query<Stored>(`SELECT data FROM crm_agent_proposals
      WHERE advisor=$1 AND connection=$2 AND external=$3 AND request_id=$4`,[s.advisor,s.connection,s.external,requestId])).rows[0]?.data :
      [...this.proposals.values()].find(r=>r.data.advisor===s.advisor && r.data.external===s.external &&
        r.data.proposal.connection===s.connection && r.data.request_id===requestId)?.data;
    if(data && (!allowed(s,data.proposal.customer_id) || data.grant!==s.grant))throw missing();
    return data && structuredClone(data);
  }
  async create(s:AgentScope,r:ProposalRecord){
    if(this.pool){
      const result=await this.pool.query(`INSERT INTO crm_agent_proposals (id,advisor,connection,external,request_id,data)
        VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (advisor,connection,external,request_id) DO NOTHING`,
      [r.proposal.proposal_id,r.advisor,r.proposal.connection,r.external,r.request_id,r]);
      if(result.rowCount)return r;
    }else{
      // No await between checking uniqueness and insertion in the memory store.
      const existing=[...this.proposals.values()].some(({data})=>data.advisor===r.advisor && data.external===r.external &&
        data.proposal.connection===r.proposal.connection && data.request_id===r.request_id);
      if(!existing){this.proposals.set(r.proposal.proposal_id,{generation:0,data:structuredClone(r)});return r;}
    }
    const previous=await this.prior(s,r.request_id);
    if(!previous)throw missing();
    return previous;
  }
  async get(s:AgentScope,id:string):Promise<Stored> {
    const row=this.pool ? (await this.pool.query<Stored>('SELECT generation,data FROM crm_agent_proposals WHERE id=$1 AND advisor=$2',
      [id,s.advisor])).rows[0] : this.proposals.get(id);
    if(!row || row.data.advisor!==s.advisor || !allowed(s,row.data.proposal.customer_id) ||
      (s.external && (!row.data.external || row.data.proposal.connection!==s.connection || row.data.grant!==s.grant)))throw missing();
    return structuredClone(row);
  }
  async list(s:AgentScope):Promise<AgentProposal[]> {
    // Do not return request hashes, saved execution inputs or historical edits to the inbox.
    const items=this.pool ? (await this.pool.query<{proposal:AgentProposal}>(`SELECT data->'proposal' AS proposal
      FROM crm_agent_proposals WHERE advisor=$1 ORDER BY created_at DESC,id DESC`,[s.advisor])).rows.map(r=>r.proposal) :
      [...this.proposals.values()].reverse().filter(r=>r.data.advisor===s.advisor).map(r=>structuredClone(r.data.proposal));
    return items.filter(p=>allowed(s,p.customer_id));
  }
  async proposalStates(s:AgentScope):Promise<ProposalState[]> {
    // The home page badge never needs proposal text, names or contact history.
    if(this.pool)return (await this.pool.query<ProposalState>(`SELECT external,
      data->'proposal'->>'status' AS status, data->'proposal'->>'expires_at' AS expires_at
      FROM crm_agent_proposals WHERE advisor=$1
        AND ($2::text[] IS NULL OR data->'proposal'->>'customer_id'=ANY($2::text[]))`,
      [s.advisor,s.customerIds??null])).rows;
    return [...this.proposals.values()]
      .filter(({data})=>data.advisor===s.advisor && allowed(s,data.proposal.customer_id))
      .map(({data:{external,proposal:{status,expires_at}}})=>({external,status,expires_at}));
  }
  async save({generation,data}:Stored) {
    const p=data.proposal;
    if(this.pool){
      const saved=await this.pool.query(`UPDATE crm_agent_proposals SET generation=generation+1,data=$1
        WHERE id=$2 AND advisor=$3 AND generation=$4`,[data,p.proposal_id,data.advisor,generation]);
      if(saved.rowCount)return;
    }else if(this.proposals.get(p.proposal_id)?.generation===generation){
      this.proposals.set(p.proposal_id,{generation:generation+1,data:structuredClone(data)});
      return;
    }
    throw new ConflictError('建议已由另一端处理，请重新读取');
  }
}
