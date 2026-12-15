import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { assistantClients, type AssistantClientId, type AssistantConnection } from '@insurance-crm/shared';
import { buildApp } from '../app.js';
import { interpret } from '../services/assistant-drafts.js';
import { DEMO_IDS } from '../services/seed-demo.js';

const advisor='human_web';
const human=randomUUID(), other=randomUUID(),legacy=randomUUID();
const keys={[advisor]:human,human_other:other,muse:legacy};
const tokens=Object.fromEntries(Object.keys(assistantClients).map(id=>[id,randomUUID()]));
const publicBase='https://baogu.example/insurance';
const path='/crm-agent-mcp';
const api='/api/v1/assistant/';
const oauth={issuer:'https://id.example',introspection_endpoint:'https://id.example/introspect',
  client_id:'resource',client_secret:randomUUID()};
const grant={active:true,exp:Math.floor(Date.now()/1000)+300,iss:oauth.issuer,sub:'fixture',client_id:'chatgpt-sim',
  aud:publicBase+path,scope:'crm.read crm.propose'};
const connections=(Object.keys(assistantClients) as AssistantClientId[]).map(id=>({
  id,advisor,max_mode:id==='bailian'?'read' as const:'propose' as const,customers:[DEMO_IDS.cust1],
  ...(id==='chatgpt'?{oauth:{client_id:grant.client_id,subject:grant.sub}}:{token:tokens[id]}),
}));
const running:Awaited<ReturnType<typeof buildApp>>[]=[];
afterEach(async()=>{while(running.length)await running.pop()!.close()});

async function setup(request:typeof fetch=async(_url,options)=>{
  const ok=new URLSearchParams(String(options?.body)).get('token')===tokens.chatgpt;
  return Response.json(ok?grant:{active:false});
}){
  const h=await buildApp({authMode:'bearer',storage:'memory',agentKeys:keys,assistant:{
    connections,publicBase,oauth,request,workflow:{endpoint:'https://dify.example/v1/workflows/run',key:randomUUID()},
  }});
  running.push(h);
  const send=async(url:string,token:string,payload?:object,headers:Record<string,string>={})=>h.app.inject({
    url,method:payload?'POST':'GET',headers:{authorization:'Bearer '+token,...headers},payload,
  });
  const post=async(route:string,body:object={},key=human)=>send(api+route,key,body);
  const mode=(id:string,mode:string)=>post('connections/'+id,{mode});
  const rpc=(token:string,method:string,params:object={},headers:Record<string,string>={})=>
    send(path,token,{id:1,jsonrpc:'2.0',method,params},headers);
  const call=async(token:string,name:string,args:object)=>(await rpc(token,'tools/call',{name,arguments:args})).json();
  return {send,post,mode,rpc,call,store:h.store,app:h.app};
}

describe('isolated assistant gateway',()=>{
  it('starts disabled, lists only configured options for this advisor, and separates previous keys',async()=>{
    const {send,post,mode,rpc,call}=await setup();
    const catalog=(await send(api+'connections',human)).json();
    expect(catalog.connections).toHaveLength(10);
    expect(catalog.connections.every((r:AssistantConnection)=>r.mode==='off')).toBe(true);
    expect(JSON.stringify(catalog)).not.toContain(tokens.codex);
    expect((await send(api+'connections',other)).json().connections.every((c:AssistantConnection)=>!c.configured)).toBe(true);
    expect((await rpc(tokens.codex,'tools/list')).statusCode).toBe(401);
    expect((await mode('codex','propose')).statusCode).toBe(409);
    expect((await post('connections/codex',{mode:'read'},other)).statusCode).toBe(404);
    expect((await post('connections/codex',{mode:'read'},legacy)).statusCode).toBe(403);
    expect((await mode('codex','read')).statusCode).toBe(200);
    for(const key of [human,other,legacy])expect((await rpc(key,'tools/list')).statusCode).toBe(401);
    expect((await send('/crm-mcp',tokens.codex,{jsonrpc:'2.0',id:2,method:'tools/list'})).statusCode).toBe(401);
    expect((await send(api+'proposals',tokens.codex)).statusCode).toBe(401);
    expect((await call(tokens.codex,'find_customers',{query:'林先生'})).result.structuredContent.items[0].phone_last4).toBe('1001');
    expect((await call(tokens.codex,'propose_followup',{})).error.code).toBe(-32602);
    expect((await call(tokens.codex,'crm_get_customer_360',{})).error.code).toBe(-32602);
    expect((await mode('bailian','read')).statusCode).toBe(200);
    expect((await mode('bailian','propose')).statusCode).toBe(400);
    expect((await mode('codex','off')).statusCode).toBe(200);
    expect((await rpc(tokens.codex,'tools/list')).statusCode).toBe(401);
  });

  it('exercises the ten connection profiles with simulated clients, scoped discovery, reads and advisor handoff',async()=>{
    const {send,post,mode,rpc,call}=await setup();
    for(const {id,max_mode} of connections) {
      const key=tokens[id];
      await mode(id,'read');
      const discovered=await rpc(key,'tools/list');
      expect(discovered.json().result.tools.map((t:{name:string})=>t.name)).toEqual(['find_customers','customer_brief','open_followups','proposal_status']);
      const find=await call(key,'find_customers',{query:'1001'});
      const picked=find.result.structuredContent.items[0];
      expect(picked.phone_last4).toBe('1001');
      expect(picked.customer_id).toBeUndefined();
      const selection_id=picked.selection_id;
      expect((await call(key,'find_customers',{query:'1002'})).result.structuredContent.items).toHaveLength(0);
      const brief=await call(key,'customer_brief',{selection_id});
      expect(brief.result.isError).toBeUndefined();
      expect(JSON.stringify(brief)).not.toMatch(/13800001001|林致远|模拟市|id_no|manual_summary|KJGX-/);
      if(id!=='muse')expect((await call(tokens.muse,'customer_brief',{selection_id})).result.isError).toBe(true);
      if(max_mode==='read')continue;
      await mode(id,'propose');
      const draft={selection_id,request_id:randomUUID(),text:'合成的工作记录，仅供顾问核对'};
      const pending=(await call(key,'propose_followup',draft)).result.structuredContent;
      expect(pending.status).toBe('pending');
      expect((await send(api+'pending-count',human)).json()).toEqual({count:1,by_source:{internal:0,external:1}});
      expect((await send(api+'pending-count',other)).json()).toEqual({count:0,by_source:{internal:0,external:0}});
      const proposal_id=pending.proposal_id;
      expect(pending.review_url).toBe(publicBase+'/#inbox/proposal/'+proposal_id);
      const base='proposals/'+proposal_id;
      expect((await post(base+'/preview',{},other)).statusCode).toBe(404);
      expect((await post(base+'/confirm',{revision:1,confirmed:true},legacy)).statusCode).toBe(403);
      const preview=(await post(base+'/preview')).json();
      expect(preview.status).toBe('ready');
      const saved=(await post(base+'/confirm',{revision:preview.revision,confirmed:true})).json();
      expect(saved.status).toBe('verified');
      expect((await send(api+'pending-count',human)).json()).toEqual({count:0,by_source:{internal:0,external:0}});
      const receipt=await call(key,'proposal_status',{proposal_id});
      expect(receipt.result.structuredContent.status).toBe('verified');
      expect(JSON.stringify(receipt)).not.toContain(draft.text);
      if(id!=='muse')expect((await call(tokens.muse,'proposal_status',{proposal_id})).result.isError).toBe(true);
      const rows=(await send(api+'connections',human)).json().connections;
      expect(rows.find((r:AssistantConnection)=>r.id===id)).toMatchObject({
        last_seen:expect.any(String),last_query:expect.any(String),last_proposal:expect.any(String),last_receipt:expect.any(String),
      });
    }
  });

  it('serves both MCP generations with private, non-cacheable discovery and no session dependence',async()=>{
    const {rpc,app,mode}=await setup();
    await mode('claude','read');
    const token=tokens.claude;
    for(const v of ['2025-03-26','2025-06-18','2025-11-25']){
      expect((await rpc(token,'initialize',{protocolVersion:v})).json().result.protocolVersion).toBe(v);
    }
    const modern='2026-07-28';
    const _meta={'io.modelcontextprotocol/protocolVersion':modern};
    const headers={'mcp-protocol-version':modern,'mcp-method':'server/discover'};
    const discovered=await rpc(token,'server/discover',{_meta},headers);
    expect(discovered.json().result.supportedVersions).toContain(modern);
    expect((await rpc(token,'tools/list',{_meta},headers)).json().error.code).toBe(-32020);
    const list=await rpc(token,'tools/list',{_meta},{...headers,'mcp-method':'tools/list'});
    expect(list.json().result).toMatchObject({ttlMs:0,cacheScope:'private',resultType:'complete'});
    expect((await rpc(token,'tools/list',{}, {origin:'https://invalid.example'})).statusCode).toBe(403);
    expect((await app.inject({method:'GET',url:path})).statusCode).toBe(405);
    const notice=await app.inject({method:'POST',url:path,headers:{authorization:'Bearer '+token},
      payload:{jsonrpc:'2.0',method:'notifications/initialized'}});
    expect(notice.statusCode).toBe(202);
    expect(notice.body).toBe('');
  });

  it('advertises the public resource and checks introspection, expiry, audience, subject and scopes on each request',async()=>{
    let response:object={};
    let count=0;
    const {app,rpc,mode}=await setup(async(url,init)=>{
      expect(url).toBe(oauth.introspection_endpoint);
      expect(init?.redirect).toBe('error');
      count++;
      return Response.json(response);
    });
    await mode('chatgpt','read');await mode('chatgpt','propose');
    const metadata=await app.inject({url:'/.well-known/oauth-protected-resource'+path});
    expect(metadata.json().resource).toBe(publicBase+path);
    expect(metadata.json().authorization_servers).toEqual([oauth.issuer]);
    const denied=await rpc(human,'tools/list');
    expect(denied.headers['www-authenticate']).toContain(publicBase+'/.well-known/oauth-protected-resource'+path);
    expect(count).toBe(0);
    for(const invalid of [{active:false},{exp:0},{scope:'crm.propose'},{sub:'unbound'},{client_id:'other'},{iss:'not configured'},{aud:publicBase}]){
      response={...grant,...invalid};
      expect((await rpc(tokens.chatgpt,'tools/list')).statusCode).toBe(401);
    }
    response={...grant,scope:'crm.read'};
    expect((await rpc(tokens.chatgpt,'tools/list')).json().result.tools).toHaveLength(4);
    response=grant;
    expect((await rpc(tokens.chatgpt,'tools/list')).json().result.tools).toHaveLength(5);
  });
});

describe('drafting without implicit writes',()=>{
  it('preserves the original note, separates two replies and reuses an agreed callback',async()=>{
    const now=new Date('2026-12-14T02:00:00Z');
    const manual=(text:string)=>interpret(()=>{throw Error('manual mode may not call a model')},{text,provider:'manual'},now);
    const text='已接通，周四答应来，周六还没定，明天下午三点按原计划回电。';
    const r=await manual(text);
    expect(r).toMatchObject({text,outcome:'connected',replies:[{event:'周四',reply:'accepted'},{event:'周六',reply:'tentative'}],
      next:{kind:'existing',due_at:'2026-12-15T15:00:00+08:00'}});
    expect((await manual('周四答应，周六待定')).replies.map(r=>r.reply)).toEqual(['accepted','tentative']);
    expect((await manual('刚才没接')).outcome).toBe('no_answer');
    expect((await manual('原定明天回电，改到后天上午九点半')).next).toMatchObject({
      kind:'reschedule',due_at:'2026-12-16T09:30:00+08:00'});
    expect((await manual('明天下午三点十五回电')).next?.due_at).toBe('2026-12-15T15:15:00+08:00');
    expect((await manual('原定明天下午三点回电改到后天下午四点')).next).toMatchObject({
      kind:'reschedule',due_at:'2026-12-16T16:00:00+08:00'});
    expect((await interpret(()=>undefined,{text:'明天下午三点回电',provider:'manual',
      occurred_at:'2026-12-13T23:00:00+08:00'},now)).next?.due_at).toBe('2026-12-14T15:00:00+08:00');
    expect((await manual('周五带合同过去')).next).toMatchObject({kind:'new',due_at:'2026-12-18'});
    expect((await manual('明天先别回电，下次有空再说。')).next).toBeUndefined();
    expect((await manual('周四不一定来，周六未确认参加。')).replies.map(q=>q.reply)).toEqual(['tentative','tentative']);
    expect((await manual('明天三点回电')).next).toBeUndefined();
    expect((await manual('明天下午四点回电，改到后天回电')).next).toBeUndefined();
  });
  it('keeps model output separate from customer IDs, target IDs and the supplied quote',async()=>{
    const body={text:'周四说会来',provider:'custom'};
    const prompts:string[]=[];
    const validate=(s:object)=>interpret(id=>async(_,text)=>{prompts.push(id+':'+text);return JSON.stringify(s)},body);
    expect((await validate({replies:[{event:'周四',reply:'accepted'}]})).text).toBe(body.text);
    await expect(validate({replies:[{event:'周五',reply:'accepted'}]})).rejects.toThrow('未返回');
    await expect(validate({replies:[],customer_id:DEMO_IDS.cust2})).rejects.toThrow('未返回');
    expect(new Set(prompts)).toEqual(new Set(['custom:'+body.text]));
  });
  it('Dify receives only a selected fragment after human consent, never accepts paused output',async()=>{
    const calls:object[]=[];
    const {post}=await setup(async(url,init)=>{
      expect(url).toBe('https://dify.example/v1/workflows/run');
      expect(init?.redirect).toBe('error');
      calls.push(JSON.parse(String(init?.body)));
      return Response.json({data:{status:calls.length===1?'succeeded':'paused',outputs:{draft:'整理完成'}}});
    });
    const input={text:'请整理这段不含个人信息的业务通知。',confirmed:true};
    expect((await post('workflow',input,legacy)).statusCode).toBe(403);
    expect((await post('workflow',{...input,confirmed:false})).statusCode).toBe(400);
    expect((await post('workflow',{...input,customer:DEMO_IDS.cust1})).statusCode).toBe(400);
    expect((await post('workflow',{...input,text:'手机号 138 0000 1001'})).statusCode).toBe(400);
    expect(calls).toHaveLength(0);
    expect((await post('workflow',input)).json()).toEqual({draft:'整理完成'});
    expect(calls).toEqual([{inputs:{text:input.text},response_mode:'blocking',user:expect.stringMatching(/^draft-/)}]);
    expect((await post('workflow',input)).statusCode).toBe(503);
  });
});

it.runIf(process.env.CRM_AGENT_TEST_DATABASE)('persists grants until stopped and invalidates grants after a credential change',async()=>{
  const advisor='human_'+randomUUID();
  const token=randomUUID();
  const open=async(t:string)=>{
    const handle=await buildApp({storage:'postgres',databaseUrl:process.env.CRM_AGENT_TEST_DATABASE,
      authMode:'bearer',agentKeys:{[advisor]:human},deliveryIntervalSeconds:0,remindersAutoSyncIntervalSec:0,
      assistant:{connections:[{id:'dify',advisor,token:t,customers:'all',max_mode:'propose'}]}});
    running.push(handle);
    const {app}=handle;
    const set=async(mode:string)=>app.inject({method:'POST',url:api+'connections/dify',headers:{authorization:'Bearer '+human},payload:{mode}});
    const check=async()=>app.inject({method:'POST',url:path,headers:{authorization:'Bearer '+t},payload:{jsonrpc:'2.0',method:'tools/list',id:3}});
    return {app,set,check};
  };
  const a=await open(token);
  expect((await a.app.inject({url:'/ready'})).statusCode).toBe(200);
  expect((await a.set('read')).statusCode).toBe(200);
  expect((await a.set('propose')).statusCode).toBe(200);
  expect((await a.check()).json().result.tools).toHaveLength(5);
  const b=await open(token);
  expect((await b.check()).json().result.tools).toHaveLength(5);
  await b.set('off');
  expect((await a.check()).statusCode).toBe(401);
  await b.set('read');
  const rotated=await open(randomUUID());
  expect((await rotated.check()).statusCode).toBe(401);
  expect((await rotated.set('read')).statusCode).toBe(200);
  expect((await b.check()).statusCode).toBe(401);
});
