// Real installed CLI clients against the in-memory CRM only. Never load a .env file.
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { runClient } from './agent-connect-clients.mjs';

for (const key of Object.keys(process.env)) {
  if (!['PATH', 'HOME', 'LANG', 'TMPDIR'].includes(key)) delete process.env[key];
}
const {buildApp}=await import('../../packages/server/src/app.ts');
const advisor='human_web';
const publicBase='https://demo.invalid/crm';
const actor={actorType:'human',actorId:advisor,crmOnly:true};
const clients=['codex','claude-code','gemini','antigravity'];
const targets=process.argv.length>2?process.argv.slice(2):clients;
for(const client of targets)assert.ok(clients.includes(client)||client==='openclaw');
const human=randomUUID(), legacyKey=randomUUID();
const connections=targets.map(id=>({id,advisor,customers:'all',max_mode:'propose',token:'synthetic-'+randomUUID()}));
const {app,store,close}=await buildApp({
  authMode:'bearer',storage:'memory',agentKeys:{[advisor]:human,muse:legacyKey},
  deliveryIntervalSeconds:0,remindersAutoSyncIntervalSec:0,
  assistant:{connections,publicBase,request:async()=>{throw Error('No outgoing requests allowed');}}
});

async function web(path,payload) {
  const result=await app.inject({method:payload?'POST':'GET',url:'/api/v1/assistant/'+path,payload,
    headers:{authorization:'Bearer '+human}});
  assert.equal(result.statusCode,200,path+' returned HTTP '+result.statusCode);
  return result.json();
}
async function checkOff(token) {
  const result=await app.inject({method:'POST',url:'/crm-agent-mcp',headers:{authorization:'Bearer '+token},
    payload:{id:1,jsonrpc:'2.0',method:'tools/list'}});
  assert.equal(result.statusCode,401);
}

// Synthetic replay of the documented MUSE contract. No MUSE client or account.
async function legacy(name,args) {
  const res=await app.inject({method:'POST',url:'/crm-mcp',headers:{authorization:'Bearer '+legacyKey},
    payload:{id:1,jsonrpc:'2.0',method:'tools/call',params:{name,arguments:args}}});
  assert.equal(res.statusCode,200);
  const {result}=res.json();
  assert.ok(result && !result.isError,name);
  return result.structuredContent;
}

async function reuseLegacy(call) {
  const phone='10000000002';
  const {customer}=await store.createCustomer({name:'合成旧通话',source_type:'manual',primary_phone:phone},actor);
  const events=[];
  for(const name of ['合成第一场','合成第二场']){
    const event=await store.createCampaign({name,request_id:randomUUID()},actor);
    await store.updateCampaignMember(event.id,customer.id,{stage:'screened_in'},actor);
    events.push(event);
  }
  const task=await store.upsertFollowup({customer_id:customer.id,title:'合成旧任务',due_at:'2026-12-18',crm_only:true},actor);
  const ref={source_call_id:randomUUID(),occurred_at:'2026-11-14T12:15:02+08:00'};
  const preview=()=>legacy('crm_preview_call_intake',{...ref,phone,time_precision:'second'});
  assert.equal((await preview()).status,'ready');
  const {interaction}=await legacy('crm_log_interaction',{...ref,customer_id:customer.id,channel:'phone',
    outcome:'connected',summary:'合成原始记录'});
  assert.equal((await preview()).interaction.id,interaction.id);
  const {items}=await call('find_customers',{query:customer.name});
  const {selection_id}=items[0];
  const brief=await call('customer_brief',{selection_id});
  assert.equal(brief.last_contact.outcome,'connected');
  assert.equal(brief.followups[0].id,task.id);
  const suggestion={selection_id,request_id:randomUUID(),text:'合成独立补充',call:{...ref,time_precision:'second',outcome:'connected'},
    members:events.map((event,i)=>({campaign_id:event.id,reply:i?'tentative':'accepted'})),
    next:{kind:'existing',id:task.id}};
  const {proposal_id}=await call('propose_followup',suggestion);
  const prefix='proposals/'+proposal_id+'/';
  const review=await web(prefix+'preview',{});
  assert.equal(review.status,'ready');
  const saved=await web(prefix+'confirm',{revision:review.revision,confirmed:true});
  assert.equal(saved.status,'verified');
  assert.equal(saved.results[0].id,interaction.id);
  const receipt=await call('proposal_status',{proposal_id});
  assert.equal(receipt.status,'verified');
  assert.deepEqual(receipt.results.map(r=>r.kind),['call','campaign','campaign','task','annotation']);
  const after=await store.getCustomer360(customer.id);
  assert.deepEqual(after.interactions.map(i=>[i.id,i.summary]),[[interaction.id,'合成原始记录']]);
  assert.deepEqual(after.interaction_annotations.map(a=>[a.interaction_id,a.text]),[[interaction.id,suggestion.text]]);
  assert.deepEqual(after.followups.map(f=>f.id),[task.id]);
  assert.equal(after.call_links.length,2);
  for(const m of suggestion.members)assert.ok(after.call_links.some(link=>link.interaction_id===interaction.id &&
    link.campaign_id===m.campaign_id && link.reply===m.reply));
  const replay=await preview();
  assert.equal(replay.status,'already_recorded');
  assert.equal(replay.interaction.id,interaction.id);
  console.log(JSON.stringify({client:'codex',source:'legacy MUSE protocol replay',reusedCalls:1,annotations:1,
    originalPreserved:true,replies:2,reusedTasks:1,receipt:receipt.status,scenario:'PASS'}));
}

async function scenario(call,inventory) {
  assert.deepEqual(inventory.sort(),['customer_brief','find_customers','open_followups','proposal_status','propose_followup']);
  const {customer}=await store.createCustomer({name:'合成陈女士',source_type:'manual',primary_phone:'10000000001'},actor);
  const events=[];
  for(const name of ['合成周四','合成周六']){
    const event=await store.createCampaign({name,request_id:randomUUID()},actor);
    await store.updateCampaignMember(event.id,customer.id,{stage:'screened_in'},actor);
    events.push(event);
  }
  const task=await store.upsertFollowup({customer_id:customer.id,title:'合成既有回电',due_at:'2026-12-18',crm_only:true},actor);
  const matches=await call('find_customers',{query:customer.name});
  assert.equal(matches.total,1);
  assert.ok(!matches.items[0].customer_id);
  const selected={selection_id:matches.items[0].selection_id};
  const brief=await call('customer_brief',selected);
  const own=await web('find_customers',{customer_id:customer.id});
  const humanBrief=await web('customer_brief',{selection_id:own.items[0].selection_id});
  const facts=record=>({events:record.campaigns.map(e=>e.campaign_id).sort(),tasks:record.followups.map(f=>f.id)});
  // The advisor also sees unrelated events in the demo store.
  const related=humanBrief.campaigns.filter(item=>events.some(event=>event.id===item.campaign_id));
  assert.deepEqual(facts(brief),facts({...humanBrief,campaigns:related}));
  assert.deepEqual(facts(brief),{events:events.map(e=>e.id).sort(),tasks:[task.id]});
  const open=await call('open_followups',selected);
  assert.equal(open.total,1);
  assert.equal(open.items[0].id,task.id);
  const proposal={...selected,request_id:randomUUID(),text:'周四答应，周六待定，沿用原回电',
    call:{source_call_id:randomUUID(),occurred_at:'2026-11-14T12:00:00+08:00',time_precision:'second',outcome:'connected'},
    members:events.map((event,i)=>({campaign_id:event.id,reply:i?'tentative':'accepted'})),
    next:{kind:'existing',id:open.items[0].id}};
  const deliveries=[];
  for(let i=0;i<10;i++)deliveries.push(await call('propose_followup',proposal));
  const {proposal_id}=deliveries[0];
  assert.ok(deliveries.every(d=>d.proposal_id===proposal_id && d.status==='pending'));
  const reviewURL=publicBase+'/#inbox/proposal/'+proposal_id;
  assert.ok(deliveries.every(d=>d.review_url===reviewURL));
  assert.deepEqual((await web('proposals')).proposals.map(item=>item.proposal_id),[proposal_id]);
  const prefix='proposals/'+proposal_id+'/';
  const preview=await web(prefix+'preview',{});
  assert.equal(preview.status,'ready');
  assert.equal((await store.getCustomer360(customer.id)).interactions.length,0);
  const confirmed=await web(prefix+'confirm',{revision:preview.revision,confirmed:true});
  assert.equal(confirmed.status,'verified');
  const receipt=await call('proposal_status',{proposal_id});
  assert.equal(receipt.status,'verified');
  assert.equal(receipt.review_url,reviewURL);
  assert.deepEqual(receipt.results.map(r=>r.kind),['call','campaign','campaign','task']);
  const detail=await store.getCustomer360(customer.id);
  assert.equal(detail.interactions.length,1);
  assert.equal(detail.interactions[0].external_sync_allowed,false);
  assert.deepEqual(detail.followups.map(item=>item.id),[task.id]);
  assert.equal(detail.call_links.length,2);
  const saved=await store.listCampaigns();
  for(const {campaign_id,reply} of proposal.members){
    const member=saved.find(item=>item.id===campaign_id).members[0];
    assert.equal(member.invite_reply,reply);
    assert.equal(member.call_attempts,1);
  }
  console.log(JSON.stringify({client:'codex',tools:5,deliveries:10,proposals:1,calls:1,replies:2,
    reusedTasks:1,externalSync:false,reviewUrlMatched:true,receipt:receipt.status,scenario:'PASS'}));
  await reuseLegacy(call);
}
try {
  for(const {id,token} of connections){
    await checkOff(token);
    await web('connections/'+id,{mode:'read'});
    if(id==='codex')await web('connections/'+id,{mode:'propose'});
    await runClient(id,{app,token,onTools:scenario});
    const current=(await web('connections')).connections.find(row=>row.id===id);
    assert.ok(current.last_seen);
    if(id==='codex')assert.ok(current.last_query && current.last_proposal && current.last_receipt);
    await web('connections/'+id,{mode:'off'});
    await checkOff(token);
    console.log(JSON.stringify({client:id,offBeforeAndAfter:401,lastSeen:!!current.last_seen,revocation:'PASS'}));
  }
} finally { await close(); }
