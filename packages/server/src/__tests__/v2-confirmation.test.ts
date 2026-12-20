import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { CallResultInput, CampaignListItem } from '@insurance-crm/shared';
import { buildApp } from '../app.js';
import { queryDesk } from '../services/desk.js';

const databaseUrl = process.env.CRM_WORKFLOW_TEST_DATABASE;
const stores = databaseUrl ? ['memory', 'postgres'] as const : ['memory'] as const;
const actor = { actorType: 'human', actorId: 'human_workflow' } as const;

describe.each(stores)('CRM 2.0 %s · call and service confirmations', storage => {
  let h: Awaited<ReturnType<typeof buildApp>>;
  beforeAll(async () => {
    h = await buildApp({ storage, databaseUrl, authMode: 'dev', remindersAutoSyncIntervalSec: 0, deliveryIntervalSeconds: 0 });
  });
  afterAll(async () => { await h?.close(); });

  const post = (path: string, payload: object) => h.app.inject({ method: 'POST', url: '/api/v1' + path, payload });
  const call = () => ({
    source_call_id: randomUUID(), occurred_at: '2026-12-12T16:00:00+08:00', summary: '合成接听记录', outcome: 'connected' as const,
  });
  async function customer() {
    const result = await h.store.createCustomer({ name: '测试客户' + randomUUID(), primary_phone: '135'+String(Math.floor(Math.random()*1e8)).padStart(8,'0'), source_type: 'manual' }, actor);
    if (!result.created) throw new Error('Expected unique test record');
    return result.customer;
  }
  const event = (event_date?:string) => h.store.createCampaign({ request_id: randomUUID(), name:'合成活动', event_date }, actor);
  async function read(id: string): Promise<CampaignListItem> {
    const result = (await h.store.listCampaigns()).find(c => c.id === id);
    if (!result) throw new Error('Expected test campaign');
    return result;
  }

  it('records one call with two replies exactly once, reuses an existing commitment and preserves its original source', async () => {
    const c = await customer(), a = await event(), b = await event();
    const member = await h.store.updateCampaignMember(a.id, c.id, { stage: 'screened_in' }, actor);
    const source = await h.store.logInteraction(c.id, { channel: 'wechat', summary: '上次提出', outcome: 'connected' }, actor);
    const task = await h.store.upsertFollowup({ customer_id: c.id, interaction_id: source.interaction.id,
      title: '原待办', due_at: '2026-12-18', crm_only: true }, actor);
    const input: CallResultInput = {
      request_id: randomUUID(), call: call(),
      members: [{ campaign_id: a.id, expected_updated_at: member.updated_at, reply: 'accepted' },
        { campaign_id: b.id, expected_updated_at: null, reply: 'tentative' }],
      next: { kind: 'existing', id: task.id, expected_version: task.version },
    };
    const path = '/customers/' + c.id + '/call-results';
    const results = await Promise.all([post(path,input), post(path,input)]);
    expect(results.map(r => r.statusCode).sort()).toEqual([200,201]);
    const result = results[0]!.json();
    expect(results[1]!.json().interaction.id).toBe(result.interaction.id);
    expect(result.interaction.external_sync_allowed).toBe(false);
    const cross = await h.app.inject({ method:'POST',url:'/crm-mcp',payload:{
      jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'crm_confirm_call_result',
        arguments:{customer_id:c.id,...input,request_id:input.request_id.toUpperCase()}},
    } });
    expect(cross.json().result.structuredContent).toMatchObject({ interaction:{id:result.interaction.id},replayed:true });
    expect(result.followup).toMatchObject({ id: task.id, interaction_id: source.interaction.id, due_at: '2026-12-18' });
    const first = (await read(a.id)).members[0]!, second = (await read(b.id)).members[0]!;
    expect(first).toMatchObject({ invite_reply:'accepted', call_attempts:1, stage:'invited' });
    expect(second).toMatchObject({ invite_reply:'tentative', call_attempts:1 });
    expect(first.attendance).toBeUndefined();
    const desk = await queryDesk(h.store, { query: c.name });
    expect(desk.items[0]?.call_count).toBe(1);
    expect((await post(path,{ ...input, next: undefined })).statusCode).toBe(409);
    expect((await post(path,{ ...input, request_id: randomUUID() })).statusCode).toBe(409);

    const corrected = await post(path, { request_id:randomUUID(), call:{ interaction_id:result.interaction.id },
      members:[{ campaign_id:b.id, expected_updated_at:second.updated_at, reply:'declined' }] });
    expect(corrected.statusCode).toBe(201);
    const got = await h.store.getCustomer360(c.id);
    expect(got.call_links).toHaveLength(2);
    expect(got.followup_links).toContainEqual({ interaction_id:result.interaction.id, followup_id:task.id });
    expect(got.followups).toHaveLength(1);
    expect((await read(b.id)).members[0]).toMatchObject({ call_attempts:1, invite_reply:'declined' });
    expect((await read(a.id)).members[0]?.invite_reply).toBe('accepted');
    expect((await post('/interactions/' + result.interaction.id + '/annotations',
      {request_id:randomUUID(),customer_id:(await customer()).id,text:'异客补充'})).statusCode).toBe(409);
    expect((await h.store.getCustomer360(c.id)).interaction_annotations).toHaveLength(0);
  });

  it('rolls back a call, both membership writes and the source receipt on incompatible references', async () => {
    const c = await customer(), other = await customer(), a = await event(), b = await event();
    const wrong = await h.store.upsertFollowup({ customer_id:other.id, title:'另一人的待办' },actor);
    const input = { request_id:randomUUID(), call:call(), members:[
      { campaign_id:a.id, expected_updated_at:null, reply:'invited' },
      { campaign_id:b.id, expected_updated_at:null, reply:'accepted' }] };
    const path = '/customers/' + c.id + '/call-results';
    expect((await post(path,{ ...input, next:{ kind:'existing',id:wrong.id,expected_version:wrong.version } })).statusCode).toBe(400);
    expect((await h.store.getCustomer360(c.id)).interactions).toHaveLength(0);
    expect((await read(a.id)).members).toHaveLength(0);
    expect((await read(b.id)).members).toHaveLength(0);
    expect((await post(path,{ ...input, call:{ ...input.call, outcome:'no_answer' } })).statusCode).toBe(400);
    expect((await post(path,{ ...input, next:{kind:'new',title:'补交资料',due_at:'2026-12-19'} })).statusCode).toBe(201);
    const profile = await h.store.getCustomer360(c.id);
    expect(profile.followups).toMatchObject([{ external_sync_allowed:false, due_at:'2026-12-19', interaction_id:profile.interactions[0]?.id }]);
    expect(profile.pending_jobs).toEqual([]);
  });

  it('replays CRM-only tasks by request, distinguishes date-only, supports completion and checks versions', async () => {
    const c = await customer();
    const input = { customer_id:c.id, request_id:randomUUID(), title:'保单检视', action_type:'policy_review',
      due_at:'2026-12-31', crm_only:true };
    const [a,b] = await Promise.all([post('/followups',input),post('/followups',input)]);
    expect(a.statusCode).toBe(201);
    expect(a.json().id).toBe(b.json().id);
    expect((await post('/followups',{ ...input, title:'内容变化' })).statusCode).toBe(409);
    const callSource = await h.store.logInteraction(c.id, { channel:'phone',summary:'已说明',outcome:'connected' },actor);
    const id = a.json().id;
    const complete = { id, customer_id:c.id, interaction_id:callSource.interaction.id,
      status:'done' as const, request_id:randomUUID(), expected_version:1 };
    expect(await h.store.upsertFollowup(complete,actor)).toMatchObject({ version:2, external_sync_allowed:false });
    expect(await h.store.upsertFollowup(complete,actor)).toMatchObject({ version:2, replayed:true });
    expect((await h.store.getCustomer360(c.id)).followups).toMatchObject([{ id, status:'done',
      due_at:input.due_at, interaction_id:callSource.interaction.id, completed_at:expect.any(String) }]);
    expect((await post('/customers/' + c.id + '/call-results',{ request_id:randomUUID(),call:call(),members:[],
      next:{kind:'existing',id,expected_version:2} })).statusCode).toBe(409);
  });

  it('distinguishes rolled back choices from duplicate receipts after reconnection',async()=>{
    const c=await customer(), path='/customers/'+c.id+'/call-results';
    const task=await h.store.upsertFollowup({customer_id:c.id,title:'回电',crm_only:true},actor);
    const payload={request_id:randomUUID(),call:call(),members:[],
      next:{kind:'existing',id:task.id,expected_version:task.version}};
    await h.store.upsertFollowup({id:task.id,customer_id:c.id,status:'done',expected_version:task.version},actor);
    for(let i=0;i<2;i++){
      const failed=await post(path,payload);
      expect(failed.statusCode).toBe(409);
      expect(failed.json().write_state).toBe('not_committed');
    }
    expect((await h.store.getCustomer360(c.id)).interactions).toHaveLength(0);
    const fixed={...payload,request_id:randomUUID(),next:undefined};
    expect((await post(path,fixed)).statusCode).toBe(201);
    expect((await post(path,fixed)).json().replayed).toBe(true);
    for(const conflict of [payload,{...payload,request_id:fixed.request_id}]){
      const unknown=await post(path,conflict);
      expect(unknown.statusCode).toBe(409);
      expect(unknown.json().write_state).toBeUndefined();
    }
    expect((await h.store.getCustomer360(c.id)).interactions).toHaveLength(1);
  });

  it('links a reviewed member to a subsequent event, existing calendar occurrence or a new CRM-only task', async () => {
    const c = await customer(), a = await event(new Date(Date.now()-86400_000).toISOString()),
      b = await event(new Date(Date.now()+86400_000).toISOString());
    const m = await h.store.updateCampaignMember(a.id,c.id,{stage:'screened_in'},actor);
    const route = '/campaigns/' + a.id + '/members/' + c.id + '/reviews';
    const next = { kind:'campaign',campaign_id:b.id };
    const input = { request_id:randomUUID(),expected_updated_at:m.updated_at,next };
    expect((await post(route,input)).statusCode).toBe(200);
    expect((await post(route,input)).statusCode).toBe(200);
    expect((await read(b.id)).members).toMatchObject([{ customer_id:c.id,stage:'screened_in' }]);
    const eventNext = {kind:'event',event_binding:{calendar_id:'work',event_uid:'example-instance',recurrence_id:'20261216'}};
    const linked = await post(route,{request_id:randomUUID(),expected_updated_at:(await read(a.id)).members[0]!.updated_at,
      next:eventNext });
    expect(linked.json().next).toEqual(eventNext);
    expect((await h.store.getCustomer360(c.id)).followups).toHaveLength(0);
    const newInput = { request_id:randomUUID(),expected_updated_at:linked.json().member.updated_at,
      next:{kind:'new',title:'再次联络',action_type:'invite',due_at:'2026-12-19'} };
    const created = await post(route,newInput);
    expect(created.statusCode).toBe(200);
    expect((await post(route,newInput)).json().followup_id).toBe(created.json().followup_id);
    const profile = await h.store.getCustomer360(c.id);
    expect(profile.followups).toMatchObject([{ id:created.json().followup_id,external_sync_allowed:false,due_at:'2026-12-19' }]);
    expect(profile.campaign_review_links.some(link => link.next?.kind === 'campaign' && link.next.campaign_id === b.id)).toBe(true);
    expect((await read(a.id)).members[0]?.reviews?.find(r => r.interaction_id === input.request_id)?.next).toEqual(next);
  });

  it('reads back older calls explicitly without displacing current records or mixing customers', async () => {
    const c = await customer(), other = await customer();
    const first = (await h.store.logInteraction(c.id,{ channel:'phone',occurred_at:'2026-10-01T10:30:00+08:00',
      summary:'合成旧通话',outcome:'connected' },actor)).interaction.id;
    for (let i = 0; i < 20; i++) await h.store.logInteraction(c.id, { channel:'wechat',
      occurred_at:'2026-11-01T10:30:00+08:00', summary:'合成沟通' + i,outcome:'connected' },actor);
    const initial = await h.store.getCustomer360(c.id);
    expect(initial.interactions).toHaveLength(20);
    expect(initial.interactions_truncated).toBe(true);
    const check = (id:string) => h.app.inject({method:'GET',url:'/api/v1/customers/'+id+'?include_interaction_id='+first});
    const selected = await check(c.id);
    expect(selected.json().interactions).toHaveLength(21);
    expect(selected.json().interactions_truncated).toBe(true);
    expect((await check(other.id)).json().interactions).toHaveLength(0);
    const page = await h.app.inject({method:'GET',url:'/api/v1/customers/'+c.id+'?interaction_offset=20&interaction_limit=20'});
    expect(page.json().interactions).toHaveLength(1);
    expect(page.json().interactions_truncated).toBe(false);
  });

  it('invalidates notifications when the schedule changes but not on a notes edit',async()=>{
    const c = await customer(), a = await event();
    const m = await h.store.updateCampaignMember(a.id,c.id,{notified_at:'2026-12-02T10:00:00.000Z',invite_reply:'accepted'},actor);
    const changed = await h.store.updateCampaign(a.id,{ expected_updated_at:a.updated_at,notes:'无时间变化' },actor);
    expect((await read(a.id)).members[0]?.notified_at).toBeTruthy();
    await h.store.updateCampaign(a.id,{ expected_updated_at:changed.updated_at,event_date:'2026-12-21T13:30:00+08:00' },actor);
    expect((await read(a.id)).members[0]?.notified_at).toBeNull();
    await expect(h.store.updateCampaignMember(a.id,c.id,{ expected_updated_at:m.updated_at,notified_at:new Date().toISOString() },actor))
      .rejects.toMatchObject({ code:'CONFLICT' });
  });
});
