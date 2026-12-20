import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { CampaignMember, CallResultInput, DeskResponse, InviteReply } from '@insurance-crm/shared';
import { buildApp } from '../app.js';
import { createDbClient } from '../db/client.js';
import { queryDesk } from '../services/desk.js';

const databaseUrl = process.env.CRM_WORKFLOW_TEST_DATABASE;
const stores = databaseUrl ? ['memory', 'postgres'] as const : ['memory'] as const;
const actor = {actorType:'human', actorId:'human_web', crmOnly:true} as const;
const afternoon = '2026-11-21T14:00:00+08:00';
const morning = '2026-11-21T03:00:00Z'; // 11:00 in Shanghai
const call = (occurred_at: string) => ({
  source_call_id:randomUUID(), occurred_at, summary:'合成通话', outcome:'connected' as const,
});

describe.each(stores)('CRM 2.0.1 %s', storage => {
  let h: Awaited<ReturnType<typeof buildApp>>;
  beforeAll(async () => {
    h = await buildApp({storage, databaseUrl, authMode:'dev', remindersAutoSyncIntervalSec:0, deliveryIntervalSeconds:0});
  });
  afterAll(async () => { await h?.close(); });

  const event = (event_date?:string) => h.store.createCampaign({request_id:randomUUID(),name:'合成场次',event_date},actor);
  const yesterday = () => new Date(Date.now()-86400_000).toISOString();
  const customer = async (prefix = '合成回归', phone?: string) => {
    const c = await h.store.createCustomer({name:prefix+randomUUID(),source_type:'manual',primary_phone:phone??'137'+String(Math.floor(Math.random()*1e8)).padStart(8,'0')},actor);
    if (!c.created) throw new Error('Expected a unique synthetic customer');
    return c.customer;
  };
  const read = async (id: string) => (await h.store.listCampaigns()).find(c => c.id === id)!.members;
  const post = (path:string,payload:object) => h.app.inject({method:'POST',url:'/api/v1'+path,payload});
  const mcp = async (name:string,args:object) => (await h.app.inject({
    method:'POST',url:'/crm-mcp',payload:{jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}},
  })).json().result;
  const record = (customerId:string, campaign_id:string, source:CallResultInput['call'], reply:InviteReply, previous?:CampaignMember) =>
    h.store.confirmCallResult(customerId,{request_id:randomUUID(),call:source,
      members:[{campaign_id,expected_updated_at:previous?.updated_at ?? null,reply}]},actor);

  it('T04 counts a recorded attempt even with clock skew and waits for actual time before reporting contact',async()=>{
    vi.useFakeTimers({toFake:['Date']});
    try {
      const midnight = Date.parse('2026-12-12T00:00:00+08:00');
      vi.setSystemTime(midnight);
      const c = await customer();
      const when = new Date(midnight+1000).toISOString();
      await h.store.logInteraction(c.id,{request_id:randomUUID(),channel:'phone',outcome:'connected',
        occurred_at:when,summary:'时钟快一秒',crm_only:true},actor);
      // Read the card's own input for this customer, independent of concurrent fixtures.
      const cardFacts = () => h.store.withDeskSnapshot(async reader =>
        (await reader.facts([c.id],new Date(),{start:midnight})).get(c.id));
      const contacts = () => queryDesk(h.store,{query:c.name,view:'contacted',contact_from:'2026-12-12'});
      expect((await queryDesk(h.store,{query:c.name,call_filter:'never_called'})).total).toBe(0);
      expect((await queryDesk(h.store,{query:c.name})).items[0]).toMatchObject({call_count:1,last_contact_at:null});
      expect((await contacts()).total).toBe(0);
      expect(await cardFacts()).toMatchObject({called:true,lastContactAt:null});
      vi.setSystemTime(midnight+1000);
      expect(await cardFacts()).toMatchObject({called:true,lastContactAt:when,contactedInRange:true});
      expect((await contacts()).total).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('P1-02 rejects changes beyond the visible page even when the order is unchanged and replays a saved list',async()=>{
    const query = '合成名单'+randomUUID();
    const number = '138'+String(Math.floor(Math.random()*1e8)).padStart(8,'0');
    await customer(query+'甲');
    const second = await customer(query+'乙',number);
    const filters = {query};
    const preview = () => queryDesk(h.store,{query,limit:1});
    const page = await preview();
    expect(page.total).toBe(2);
    expect(page.items[0]!.id).not.toBe(second.id);
    const input = {id:randomUUID(),name:'合成名单',selection_key:page.selection_key,filters};
    const save = (payload:typeof input) => post('/screenings',payload);
    const changed = await h.store.updateCustomer(second.id,{expected_version:second.version,primary_phone:null},actor);
    const stale = await save(input);
    expect(stale.statusCode).toBe(409);
    expect(stale.json().message).toMatch(/刷新/);
    const fresh = {...input,selection_key:(await preview()).selection_key};
    const first = await save(fresh);
    expect(first.statusCode).toBe(200);
    await h.store.updateCustomer(second.id,{expected_version:changed.version,primary_phone:number},actor);
    expect((await save(fresh)).json()).toEqual(first.json());
    expect((await save(input)).statusCode).toBe(409);
    const original = (await h.app.inject({url:'/api/v1/screenings/'+input.id+'/customers?positions=original'})).json<DeskResponse>();
    expect(original.items[1]).toMatchObject({id:second.id,phone_review:'changed'});
    expect(original).not.toHaveProperty('phone_marks');
  });

  it('P1-02 invalidates stale versions after a phone-preference edit without reordering the preview',async()=>{
    const c = await customer();
    const filters = {query:c.name};
    const page = await queryDesk(h.store,filters);
    await h.store.updateCustomer(c.id,{expected_version:c.version,tags:['仅微信']},actor);
    expect((await post('/screenings',{id:randomUUID(),name:'合成偏好',filters,selection_key:page.selection_key})).statusCode).toBe(409);
  });

  if (storage==='postgres') it.each([true,false])('P1-02 detects concurrent edits at the final insert (increment version %s)',async increment=>{
    const c = await customer();
    const filters = {query:c.name};
    const { pool } = createDbClient(databaseUrl!);
    const lock = await pool.connect();
    const writes = [];
    try {
      const preview = async () => ({id:randomUUID(), name:'合成并发', filters, selection_key:(await queryDesk(h.store,filters)).selection_key});
      const before = await preview();
      await lock.query("UPDATE customers SET primary_phone='10000000001' WHERE id=$1",[c.id]);
      expect((await post('/screenings',before)).statusCode).toBe(409);
      const input = await preview();
      await lock.query('BEGIN');
      await lock.query("UPDATE customers SET primary_phone=NULL,version=version+$2 WHERE id=$1",[c.id,increment ? 1 : 0]);
      const pending = Promise.resolve(post('/screenings',input));
      writes.push(pending);
      const {rows:[{pid}]} = await lock.query('SELECT pg_backend_pid() AS pid');
      await vi.waitFor(async () => {
        const blocked = await pool.query(`SELECT 1 FROM pg_stat_activity WHERE datname=current_database()
          AND $1=ANY(pg_blocking_pids(pid)) AND query ILIKE '%customers%'`,[pid]);
        expect(blocked.rowCount).toBeGreaterThan(0);
      });
      await lock.query('COMMIT');
      expect((await pending).statusCode).toBe(409);
      expect((await pool.query('SELECT id FROM crm_saved_screenings WHERE id=$1',[input.id])).rowCount).toBe(0);
    } finally {
      await lock.query('ROLLBACK');
      await Promise.allSettled(writes);
      lock.release();
      await pool.end();
    }
  });

  it('P1-03 closes every individual/batch member write path after cancellation and allows existing member notices',async()=>{
    const a = await event(), old = await customer(), newcomer = await customer(), other = await customer();
    const path = '/campaigns/'+a.id+'/members';
    await h.store.updateCampaignMember(a.id,old.id,{stage:'invited'},actor);
    await h.store.updateCampaign(a.id,{expected_updated_at:a.updated_at,status:'cancelled',
      cancellation_reason:'演练',cancellation_source:'合成记录'},actor);
    const results = await Promise.all([newcomer,other].map(c=>post(path,{customer_id:c.id,stage:'screened_in',expected_updated_at:null})));
    expect(results.map(r=>r.statusCode)).toEqual([409,409]);
    await expect(record(newcomer.id,a.id,call(afternoon),'accepted')).rejects.toMatchObject({code:'CONFLICT'});
    const [retained] = await read(a.id);
    const notice = await post(path,{customer_id:old.id,notified_at:afternoon,expected_updated_at:retained!.updated_at});
    expect(notice.statusCode).toBe(200);
    expect(await read(a.id)).toMatchObject([{customer_id:old.id,notified_at:new Date(afternoon).toISOString()}]);
    expect((await h.store.getCustomer360(newcomer.id)).interactions).toHaveLength(0);
  });

  it('P1-03 blocks archived roster additions just like the read-only roster in the UI',async()=>{
    const a = await event(), c = await customer();
    await h.store.updateCampaign(a.id,{expected_updated_at:a.updated_at,status:'archived'},actor);
    const add = await post('/campaigns/'+a.id+'/members',{customer_id:c.id,stage:'screened_in',expected_updated_at:null});
    expect(add.statusCode).toBe(409);
    expect(await read(a.id)).toHaveLength(0);
  });

  it('P1-03 rejects new members from MCP after cancellation',async()=>{
    const a = await event(), c = await customer();
    await h.store.updateCampaign(a.id,{expected_updated_at:a.updated_at,status:'cancelled',
      cancellation_reason:'演练',cancellation_source:'合成记录'},actor);
    const result = await mcp('crm_update_campaign_member',{campaign_id:a.id,customer_id:c.id,stage:'invited'});
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text).error).toBe('CONFLICT');
    expect(await read(a.id)).toHaveLength(0);
  });

  if (storage==='postgres') it('P1-03 waits on a second connection and observes the committed cancellation', async()=>{
    const a = await event(), c = await customer();
    const {pool} = createDbClient(databaseUrl!);
    const lock = await pool.connect();
    const writes = [];
    try {
      await lock.query('BEGIN');
      await lock.query("UPDATE campaigns SET status='cancelled',cancellation_reason='演练',cancellation_source='合成记录' WHERE id=$1",[a.id]);
      const pending = Promise.resolve(post('/campaigns/'+a.id+'/members',{customer_id:c.id,stage:'screened_in'}));
      writes.push(pending);
      const {rows:[{pid}]} = await lock.query('SELECT pg_backend_pid() AS pid');
      await vi.waitFor(async () => {
        const blocked = await pool.query(`SELECT 1 FROM pg_stat_activity WHERE datname=current_database()
          AND $1=ANY(pg_blocking_pids(pid)) AND query ILIKE '%campaigns%'`,[pid]);
        expect(blocked.rowCount).toBeGreaterThan(0);
      });
      await lock.query('COMMIT');
      expect((await pending).statusCode).toBe(409);
      expect(await read(a.id)).toHaveLength(0);
    } finally {
      await lock.query('ROLLBACK');
      await Promise.allSettled(writes);
      lock.release();
      await pool.end();
    }
  });

  it('P1-04 uses occurrence time, preserves correction history and does not let a backfill replace the latest reply',async()=>{
    const a = await event(), c = await customer();
    const latest = await record(c.id,a.id,call(afternoon),'declined');
    const backfill = await record(c.id,a.id,call(morning),'accepted',latest.members[0]);
    expect(backfill.members[0]).toMatchObject({invite_reply:'declined',call_attempts:2,last_call_at:new Date(afternoon).toISOString()});
    const earlier = await record(c.id,a.id,{interaction_id:backfill.interaction.id},'tentative',backfill.members[0]);
    expect(earlier.members[0]?.invite_reply).toBe('declined');
    const correction = await record(c.id,a.id,{interaction_id:latest.interaction.id},'withdrawn',earlier.members[0]);
    expect(correction.members[0]).toMatchObject({invite_reply:'withdrawn',call_attempts:2});
    expect((await h.store.getCustomer360(c.id)).call_links).toEqual(expect.arrayContaining([
      expect.objectContaining({interaction_id:backfill.interaction.id,reply:'tentative'}),
      expect.objectContaining({interaction_id:latest.interaction.id,reply:'withdrawn'}),
    ]));
    expect((await h.store.listAuditLogs(50)).some(log => log.entity_id===correction.members[0]!.id &&
      log.metadata.interaction_id===backfill.interaction.id && log.metadata.previous_reply==='accepted' &&
      log.metadata.reply==='tentative')).toBe(true);
  });

  it('P1-04 protects a manual correction from a later entry for an earlier call',async()=>{
    const a = await event(), c = await customer();
    const first = await record(c.id,a.id,call(morning),'accepted');
    const manual = await h.store.updateCampaignMember(a.id,c.id,{expected_updated_at:first.members[0]!.updated_at,invite_reply:'declined'},actor);
    const later = await record(c.id,a.id,call(afternoon),'accepted',manual);
    expect(later.members[0]!.invite_reply).toBe('declined');
    expect((await read(a.id))[0]).toMatchObject({invite_reply:'declined',call_attempts:2});
  });

  it('P1-04 keeps two distinct same-time calls and serializes conflicting corrections from separate devices',async()=>{
    const a = await event(), c = await customer();
    const first = await record(c.id,a.id,call(afternoon),'accepted');
    const second = await record(c.id,a.id,call(afternoon),'declined',first.members[0]);
    const corrected = await record(c.id,a.id,{interaction_id:first.interaction.id},'withdrawn',second.members[0]);
    expect(corrected.members[0]).toMatchObject({invite_reply:'declined',call_attempts:2});
    const results = await Promise.allSettled((['tentative','accepted'] as const).map(reply=>
      record(c.id,a.id,{interaction_id:second.interaction.id},reply,corrected.members[0])));
    expect(results.filter(r=>r.status==='fulfilled')).toHaveLength(1);
    expect(results.find(r=>r.status==='rejected')).toMatchObject({reason:{code:'CONFLICT'}});
    const profile = await h.store.getCustomer360(c.id);
    const winner = profile.call_links?.find(link=>link.interaction_id===second.interaction.id)?.reply;
    expect(['tentative','accepted']).toContain(winner);
    expect(await read(a.id)).toMatchObject([{invite_reply:winner,call_attempts:2}]);
    expect(profile.interactions).toHaveLength(2);
  });

  if (storage==='postgres') it('P1-04 upgrades a 2.0 member with links but no recorded source without treating recording time as occurrence time',async()=>{
    const c = await customer(), a = await event();
    const {pool} = createDbClient(databaseUrl!);
    try {
      const latest = await record(c.id,a.id,call(afternoon),'declined');
      await pool.query("UPDATE audit_logs SET metadata=metadata-'reply_source'-'member_version' WHERE entity_type='campaign_member' AND entity_id=$1",[latest.members[0]!.id]);
      const old = await record(c.id,a.id,call(morning),'accepted',latest.members[0]);
      expect(old.members[0]).toMatchObject({invite_reply:'declined',call_attempts:2});
      const newer = await record(c.id,a.id,call('2026-11-21T15:00:00+08:00'),'tentative',old.members[0]);
      expect(newer.members[0]).toMatchObject({invite_reply:'tentative',call_attempts:3});
    } finally {
      await pool.end();
    }
  });

  it('P1-04 prevents generic deletion from discarding the only trace of a campaign reply',async()=>{
    const a = await event(), c = await customer();
    const saved = await record(c.id,a.id,call(afternoon),'accepted');
    await expect(h.store.deleteInteraction(saved.interaction.id,actor)).rejects.toThrow(/更正/);
    const profile = await h.store.getCustomer360(c.id);
    expect(profile.interactions).toHaveLength(1);
    expect(profile.call_links).toHaveLength(1);
    expect((await read(a.id))[0]?.invite_reply).toBe('accepted');
  });

  it('P1-05 counts a two-event call once and matches direct invites, older phone outcomes and MCP without treating attendance as consent',async()=>{
    const query = '合成邀约'+randomUUID();
    const [direct,old,two,attendee] = await Promise.all(['甲','乙','丙','丁'].map(s=>customer(query+s)));
    const a = await event(yesterday()), b = await event();
    await h.store.logInteraction(old!.id,{channel:'phone',summary:'旧通话',outcome:'invited'},actor);
    await h.store.updateCampaignMember(a.id,direct!.id,{invite_reply:'accepted'},actor);
    await h.store.updateCampaignMember(a.id,attendee!.id,{stage:'screened_in'},actor);
    await h.store.recordCampaignAttendance(a.id,attendee!.id,{outcome:'attended',previous_attendance_id:null},actor);
    const saved = await h.store.confirmCallResult(two!.id,{request_id:randomUUID(),call:call(afternoon),
      members:[{campaign_id:a.id,expected_updated_at:null,reply:'accepted'},
        {campaign_id:b.id,expected_updated_at:null,reply:'declined'}]},actor);
    expect(saved.members.map(m=>m.invite_reply)).toEqual(['accepted','declined']);
    const filters = {query, call_filter:'invited'};
    const desk = await queryDesk(h.store,filters);
    expect(desk.total).toBe(3);
    expect(desk.items.map(i=>i.id).sort()).toEqual([direct!.id,old!.id,two!.id].sort());
    expect(desk.items.find(i=>i.id===two!.id)).toMatchObject({call_count:1,ever_invited:true,last_call_outcome:'connected'});
    expect(desk.items.find(i=>i.id===direct!.id)).toMatchObject({call_count:0,ever_invited:true,last_call_outcome:null});
    const candidates = (await mcp('crm_filter_candidates',filters)).structuredContent;
    expect(candidates.map((x:{customer:{id:string}})=>x.customer.id)).toEqual(desk.items.map(i=>i.id));
  });

  it('P1-05 retains a legacy invitation through attendance and review without inferring one from attendance alone',async()=>{
    const query = '合成历史'+randomUUID(), a = await event(yesterday()), b = await event();
    const c = await customer(query), other = await customer(query), corrected = await customer(query);
    const legacy = await h.store.updateCampaignMember(a.id,c.id,{stage:'invited'},actor);
    await h.store.updateCampaignMember(b.id,c.id,{stage:'screened_in'},actor);
    await h.store.updateCampaignMember(a.id,other.id,{stage:'screened_in'},actor);
    const edit = await h.store.updateCampaignMember(a.id,corrected.id,{stage:'invited'},actor);
    await h.store.updateCampaignMember(a.id,corrected.id,{stage:'screened_in',expected_updated_at:edit.updated_at},actor);
    const filters = {query, call_filter:'invited'};
    const check = async () => {
      const desk = await queryDesk(h.store,filters);
      expect(desk.items).toMatchObject([{id:c.id,ever_invited:true,call_count:0}]);
      const result = await mcp('crm_filter_candidates',{...filters,campaign_id:a.id});
      expect(result.structuredContent).toMatchObject([{customer:{id:c.id},member:{id:legacy.id,ever_invited:true}}]);
      const roster = await read(a.id);
      expect(roster.filter(m=>m.ever_invited).map(m=>m.customer_id)).toEqual([c.id]);
      expect((await read(b.id))[0]?.ever_invited).toBe(false);
    };
    for(const person of [c,other,corrected]) {
      await h.store.recordCampaignAttendance(a.id,person.id,{outcome:'attended',previous_attendance_id:null},actor);
    }
    await check();
    const member = (await read(a.id)).find(m=>m.id===legacy.id)!;
    expect(member).toMatchObject({stage:'attended',invite_reply:null});
    await h.store.reviewCampaignMember(a.id,c.id,{request_id:randomUUID(),expected_updated_at:member.updated_at,
      stage:'nurture',judgment:'只保留原邀约事实'},actor);
    await check();
  });

  it('P1-05 uses the same selection for the manual assistant and the customer desk', async()=>{
    const c = await customer(), a = await event();
    await record(c.id,a.id,call(afternoon),'accepted');
    const desk = await queryDesk(h.store,{call_filter:'invited',limit:5});
    const result = await post('/today/query',{text:'筛选已邀约的客户',provider:'manual'});
    expect(result.statusCode).toBe(200);
    expect(result.json()).toMatchObject({kind:'screening',filters:{call_filter:'invited'},total:desk.total,selection_key:desk.selection_key});
    expect(result.json().items.map((i:{id:string})=>i.id)).toEqual(desk.items.map(i=>i.id));
  });
});
