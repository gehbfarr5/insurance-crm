import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../app.js';
import { createDbClient } from '../db/client.js';
import type { CampaignListItem, Interaction, Memo } from '@insurance-crm/shared';

const databaseUrl = process.env.CRM_WORKFLOW_TEST_DATABASE;
const stores = databaseUrl ? ['memory', 'postgres'] as const : ['memory'] as const;
const actor = { actorType: 'human', actorId: 'human_test' } as const;
const headers = { authorization: 'Bearer workflow-synthetic-human' };

describe.each(stores)('CRM V1 %s workflow', storage => {
  let h: Awaited<ReturnType<typeof buildApp>>;
  let historicalId: string | undefined;
  let originalCustomer: string | undefined;
  beforeAll(async () => {
    if (storage === 'postgres') {
      // Explicitly provisioned, local test database. Seed against the old column contract before starting migration.
      const {pool} = createDbClient(databaseUrl!);
      try {
        historicalId = randomUUID(); originalCustomer = randomUUID();
        await pool.query("INSERT INTO campaigns(id,name) VALUES ($1,'合成历史场次')", [historicalId]);
        await pool.query("INSERT INTO customers(id,name) VALUES ($1,'合成历史客户')", [originalCustomer]);
        await pool.query("INSERT INTO campaign_members(campaign_id,customer_id,round2_notes) VALUES($1,$2,'历史二轮备注')",
          [historicalId, originalCustomer]);
      } finally { await pool.end(); }
    }
    h = await buildApp({storage, databaseUrl, authMode:'bearer',
      agentKeys:{human_test:'workflow-synthetic-human', other:'workflow-synthetic-other'}, remindersAutoSyncIntervalSec:0});
  });
  afterAll(async () => { await h?.close(); });

  async function customer() {
    const result = await h.store.createCustomer({name:'合成客户 '+randomUUID().slice(0,8), primary_phone: '135'+String(Math.floor(Math.random()*1e8)).padStart(8,'0'),source_type:'manual'},actor);
    if (!result.created) throw new Error('合成夹具应为新增客户');
    return result.customer.id;
  }
  const campaigns = async () => (await h.app.inject({method:'GET',url:'/api/v1/campaigns',headers})).json<CampaignListItem[]>();
  const post = (url:string, payload:object) => h.app.inject({method:'POST',url,headers,payload});
  const rpc = (name:string, args:object, human=true) => h.app.inject({method:'POST',url:'/crm-mcp',
    headers: human?headers:{authorization:'Bearer workflow-synthetic-other'},
    payload:{jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}}});
  const sqlLegacyTest = storage === 'postgres' ? it : it.skip;
  sqlLegacyTest('keeps original IDs, the legacy round-two note, and unbound events readable',async () => {
    const event=(await campaigns()).find(c=>c.id===historicalId)!;
    expect(event.event_binding).toBeNull();
    expect(event.members[0]).toMatchObject({customer_id:originalCustomer, round2_notes:'历史二轮备注',reviews:[]});
  });

  it('keeps an original phone call, its append-only details, client memos and independent work memos distinct',async () => {
    const c=await customer();
    const raw='原话逐字保留。';
    const payload={request_id:randomUUID(),body:raw,customer_id:c};
    const [a,b]=await Promise.all([post('/api/v1/memos',payload),post('/api/v1/memos',payload)]);
    expect([a.statusCode,b.statusCode]).toEqual([201,201]);
    const memo=a.json<Memo>();
    expect(memo).toMatchObject({id:payload.request_id,customer_id:c,body:raw});
    expect(b.json()).toEqual(memo);
    expect((await post('/api/v1/memos',{...payload,body:'另一份正文'})).statusCode).toBe(409);
    const work=await post('/api/v1/memos',{request_id:randomUUID(),body:'无客户工作备忘'});
    expect(work.json()).toMatchObject({customer_id:null});
    expect((await h.store.listMemos({id:work.json().id})).map(m=>m.body)).toEqual(['无客户工作备忘']);
    expect((await h.store.listMemos({customer_id:c})).map(m=>m.id)).toEqual([memo.id]);
    const call={source_call_id:randomUUID(),channel:'phone',outcome:'invited',summary:'已发出邀请',crm_only:true,occurred_at:'2026-12-02T07:00:00Z'};
    const log=(await post('/api/v1/customers/'+c+'/interactions',call)).json<{interaction:Interaction}>();
    expect((await post('/api/v1/customers/'+c+'/interactions',call)).json().interaction.id).toBe(log.interaction.id);
    const detail={request_id:randomUUID(),text:'客户说下次有空再约'};
    const path='/api/v1/interactions/'+log.interaction.id+'/annotations';
    expect((await post(path,detail)).statusCode).toBe(201);
    expect((await post(path,detail)).json()).toMatchObject({id:detail.request_id,interaction_id:log.interaction.id,text:detail.text});
    const profile=await h.store.getCustomer360(c);
    expect(profile.interaction_annotations).toHaveLength(1);
    expect(profile.interactions.filter(i=>i.channel==='phone')).toHaveLength(1);
    expect(profile.interactions.find(i=>i.id===memo.id)).toMatchObject({summary:raw,record_kind:'customer_memo'});
    expect(profile.followups).toEqual([]);
    expect((await h.store.listRecentInteractionsByCustomerIds([c],3,true)).get(c) ?? []).toEqual([]);
    const task=await h.store.upsertFollowup({customer_id:c,title:'CRM工作事项'},actor);
    const patch=await h.app.inject({method:'PATCH',url:'/api/v1/followups/'+task.id,headers,
      payload:{destination:'crm_only',expected_version:task.version,status:'done'}});
    expect(patch.json()).toMatchObject({id:task.id,status:'done',external_sync_allowed:false,completed_at:expect.any(String)});
    const patched=await h.store.upsertFollowup({id:task.id,customer_id:c,title:'确认原事项'},actor);
    expect(patched.external_sync_allowed).toBe(false);
    await h.store.deleteInteraction(memo.id,actor);
    expect((await post('/api/v1/memos',payload)).statusCode).toBe(409);
    expect(await h.store.listMemos({id:memo.id})).toEqual([]);
  });

  it('protects scoped attendance and reads corrections and the original followup from the same member',async () => {
    const c=await customer(), other=await customer();
    const campaign=await h.store.createCampaign({request_id:randomUUID(),name:'合成现场记录',event_date:new Date(Date.now()-3600_000).toISOString()},actor);
    const member=await h.store.updateCampaignMember(campaign.id,c,{stage:'screened_in',round2_notes:'旧版原文'},actor);
    const path='/api/v1/campaigns/'+campaign.id+'/members/'+c;
    const mark=(payload:object)=>h.app.inject({method:'PUT',url:path+'/attendance',headers,payload});
    const first=(await mark({outcome:'attended',previous_attendance_id:null})).json();
    expect(first.id).toBeTruthy();
    expect((await post('/api/v1/customers/'+c+'/interactions',{campaign_id:campaign.id,channel:'platform_event',
      outcome:'attended',summary:'仅作为普通备注'})).statusCode).toBe(400);
    expect((await h.app.inject({method:'DELETE',url:'/api/v1/interactions/'+first.id,headers})).statusCode).toBe(400);
    expect((await mark({outcome:'not_attended',previous_attendance_id:first.id})).statusCode).toBe(400);
    const correction={outcome:'not_attended',previous_attendance_id:first.id,correction_reason:'复核现场签到'};
    const [a,b]=await Promise.all([mark(correction),mark(correction)]);
    expect(a.json()).toEqual(b.json());
    const current=(await campaigns()).find(e=>e.id===campaign.id)!.members[0]!;
    expect(current.stage).toBe('screened_in');
    expect(current.attendance_history?.[0]).toMatchObject({previous_attendance_id:first.id,previous_outcome:'attended',
      outcome:'not_attended',correction_reason:correction.correction_reason,recorded_by_actor:actor.actorId});
    const source=await h.store.logInteraction(c,{channel:'phone',outcome:'connected',summary:'原跟进来源'},actor);
    const task=await h.store.upsertFollowup({customer_id:c,title:'原回电',interaction_id:source.interaction.id},actor);
    const wrong=await h.store.upsertFollowup({customer_id:other,title:'另一位的事项'},actor);
    const review={request_id:randomUUID(),expected_updated_at:current.updated_at,quote:'下周再联系',judgment:'由顾问确认后续',followup_id:task.id};
    expect((await post(path+'/reviews',{...review,followup_id:wrong.id})).statusCode).toBe(400);
    const [r1,r2]=await Promise.all([post(path+'/reviews',review),post(path+'/reviews',review)]);
    expect(r1.statusCode).toBe(200); expect(r2.json().interaction_id).toBe(review.request_id);
    expect((await post(path+'/reviews',{...review,request_id:randomUUID()})).statusCode).toBe(409);
    const latest=(await campaigns()).find(e=>e.id===campaign.id)!.members[0]!;
    expect(latest).toMatchObject({id:member.id,round2_notes:'旧版原文',reviews:[{followup_id:task.id,
      quote:review.quote,judgment:review.judgment,interaction_id:review.request_id}]});
    const detail=await h.store.getCustomer360(c);
    expect(detail.campaign_review_links).toEqual([{campaign_id:campaign.id,member_id:member.id,
      interaction_id:review.request_id,followup_id:task.id}]);
    expect(detail.followups).toHaveLength(1);
    expect(detail.followups[0]).toMatchObject({id:task.id,interaction_id:source.interaction.id});
    expect(detail.interactions.find(i=>i.id===review.request_id)).toMatchObject({attitude_note:review.judgment,summary:review.quote,
      record_kind:'member_review'});
  });

  it('binds the selected original calendar occurrence once and cancels just that campaign',async () => {
    const create=()=>h.store.createCampaign({request_id:randomUUID(),name:'同名合成活动'},actor);
    const [one,two]=await Promise.all([create(),create()]);
    const binding={calendar_id:'工作',event_uid:randomUUID(),recurrence_id:'20261202T090000',etag:'v1'};
    const submitted=await Promise.allSettled([one,two].map(c=>h.store.updateCampaign(c.id,{expected_updated_at:c.updated_at,event_binding:binding},actor)));
    expect(submitted.filter(r=>r.status==='fulfilled')).toHaveLength(1);
    expect(submitted.find(r=>r.status==='rejected')).toMatchObject({reason:{code:'CONFLICT'}});
    const bound=(await campaigns()).find(c=>c.event_binding?.event_uid===binding.event_uid)!;
    const payload={expected_updated_at:bound.updated_at,status:'cancelled',cancellation_reason:'主办方调整',cancellation_source:'顾问确认微信通知'};
    const patch=()=>h.app.inject({method:'PATCH',url:'/api/v1/campaigns/'+bound.id,headers,payload});
    const result=await patch(); expect(result.statusCode).toBe(200); expect((await patch()).json()).toEqual(result.json());
    expect(result.json()).toMatchObject({id:bound.id,event_binding:binding,status:'cancelled'});
    const alternative=(await campaigns()).find(c=>c.id===(bound.id===one.id?two.id:one.id))!;
    expect(alternative.status).toBe('active');
    const allowed=await rpc('crm_list_memos',{}); expect(allowed.json().result.isError).not.toBe(true);
    const denied=await rpc('crm_list_memos',{},false); expect(JSON.parse(denied.json().result.content[0].text).error).toBe('FORBIDDEN');
  });
});
