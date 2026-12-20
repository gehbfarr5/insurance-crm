import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ageFromBirthday, phoneRestriction, type Customer } from '@insurance-crm/shared';
import { IdVault } from '../crypto/id-vault.js';
import { createDbClient } from '../db/client.js';
import { migrateCrmDatabase } from '../db/migrate.js';
import { RecentWorkService, summarizeWork } from '../services/recent-work.js';
import { queryDesk, querySavedDesk } from '../services/desk.js';
import { effectiveContact, windows } from '../services/desk-facts.js';
import { InMemoryDemoStore, PostgresStore, type CrmStore } from '../services/store.js';

const actor = {actorType:'human' as const, actorId:'screening_test', crmOnly:true};
const vault = () => new IdVault('77'.repeat(32), '55'.repeat(32));
const reference = new Date('2026-12-13T16:00:00.000Z'); // Monday in China, Sunday in UTC
let store: InMemoryDemoStore;
beforeEach(() => {
  vi.useFakeTimers({toFake:['Date']});
  vi.setSystemTime(reference);
  store = new InMemoryDemoStore(vault());
});
afterEach(() => vi.useRealTimers());

async function add(name:string, data:Partial<Pick<Customer,'birthday'|'visit_priority'|'tags'|'age_override'|'primary_phone'>> = {}) {
  const created = await store.createCustomer({source_type:'manual', name, ...data},actor);
  if (!created.created) throw new Error('Expected synthetic profile');
  return created.customer;
}
async function verifyBuckets(s:CrmStore) {
  const insights = await s.getTodayInsights();
  for (const bucket of insights.funnel) {
    const page = await queryDesk(s,bucket.filters);
    expect(page.total,bucket.key).toEqual(bucket.count);
    expect(page.selection_key,bucket.key).toEqual(bucket.selection_key);
  }
  const vip = await queryDesk(s,{view:'vip_dormant'});
  expect(vip.total).toBe(insights.vip_uncontacted_30d);
  expect(vip.selection_key).toBe(insights.vip_selection_key);
}
describe('R08–R11 · 顾问业务口径',() => {
  it('keeps all card IDs and ordered selection digests aligned at the 7/30-day boundaries',async () => {
    const name = '日期边界合成';
    const contacted = await add(name+'甲');
    const stale = await add(name+'乙',{visit_priority:'high'});
    const missed = await add(name+'丙');
    const recent = await add(name+'丁');
    for (const [id,days,outcome] of [[contacted.id,7,'connected'],[stale.id,30,'rejected'],
        [missed.id,1,'no_answer'],[recent.id,0,'connected']] as const) {
      await store.logInteraction(id,{channel:'phone',call_reason:'历史补录',summary:'测试',outcome,
        occurred_at:new Date(reference.valueOf()-days*86_400_000).toISOString()},actor);
    }
    await verifyBuckets(store);
    const page = await queryDesk(store,{query:name});
    expect(page.view_counts).toMatchObject({contacted_7d:2,contacted:1,no_contact_30d:1,never_contacted:1,vip_dormant:1});
    const reports = await new RecentWorkService(store).facts('2026-11-01T00:00:00Z',actor.actorId);
    const report = summarizeWork(reports,undefined,reference);
    const contactedGroup = (await queryDesk(store,{view:'contacted_7d'})).total;
    expect(report.week.contacted).toEqual(contactedGroup);
    expect((await queryDesk(store,{query:name,call_filter:'exclude_7d'})).items.map(c=>c.id)).toEqual([stale.id]);
    expect((await queryDesk(store,{query:name,view:'never_contacted'})).items.map(c=>c.id)).toEqual([missed.id]);
  });

  it('finds earlier contacts across Shanghai midnight independently of the latest contact',async () => {
    const c = await add('合成区间');
    for (const at of ['2026-12-10T16:00:00Z','2026-12-13T16:00:00Z']) {
      await store.logInteraction(c.id,{channel:'phone',call_reason:'档外号码',summary:'已接听',outcome:'connected',occurred_at:at},actor);
    }
    const q = {query:c.name,view:'contacted',contact_from:'2026-12-11',contact_through:'2026-12-11'};
    const page = await queryDesk(store,q);
    expect(page.view_counts?.contacted).toBe(1);
    expect(page.items[0]).toMatchObject({id:c.id,last_contact_at:reference.toISOString()});
    expect((await queryDesk(store,{...q,contact_from:undefined,contact_through:'2026-12-10'})).total).toBe(0);
    expect((await queryDesk(store,{...q,contact_from:'2026-12-12',contact_through:'2026-12-13'})).total).toBe(0);
    await expect(queryDesk(store,{...q,contact_from:'2026-12-12'})).rejects.toThrow(/日期/);
    await expect(queryDesk(store,{...q,contact_from:'2026-02-29'})).rejects.toThrow();
  });

  it('shows all open dates, rolls to the next promise and protects unfinished work from deletion',async()=>{
    const c = await add('合成待办履约',{primary_phone:'13700000123'});
    const task = (due_at:string|null) => store.upsertFollowup({request_id:randomUUID(),customer_id:c.id,
      title:'确认回电',action_type:'call',due_at},actor);
    const first = await task('2026-12-14');
    const next = await task('2026-12-20T16:00:00.000Z');
    const unknown = await task(null);
    const page = () => queryDesk(store,{query:c.name});
    expect((await page()).view_counts).toMatchObject({today:1,next_week:1,overdue:0});
    expect((await page()).items[0].next_action_at).toBe(first.due_at);
    expect((await store.getCustomer360(c.id)).customer.next_action_at).toBe(first.due_at);
    await expect(store.deleteCustomer(c.id,actor)).rejects.toThrow(/未完成待办/);
    await store.upsertFollowup({id:first.id,customer_id:c.id,status:'done'},actor);
    expect((await page()).items[0].next_action_at).toBe(next.due_at);
    expect((await page()).view_counts?.today).toBe(0);
    for (const t of [next,unknown]) await store.upsertFollowup({id:t.id,customer_id:c.id,status:'cancelled'},actor);
    await store.deleteCustomer(c.id,actor);
    expect((await page()).items).toHaveLength(0);
  });

  it('matches candidate ages, all tags and stage before pagination',async()=>{
    const tag = '合成边界';
    const campaign = await store.createCampaign({name:'试验场',request_id:randomUUID()},actor);
    await add('合成候选甲',{birthday:'1965-12-14',tags:[tag]});
    await add('合成候选乙',{tags:[tag]});
    const c = await add('合成候选丙',{birthday:'1966-12-13',age_override:61,tags:[tag,'已核对']});
    const d = await add('合成候选丁',{birthday:'1966-12-14',tags:[tag,'已核对']});
    await store.updateCampaignMember(campaign.id,d.id,{stage:'screened_in'},actor);
    await add('合成候选戊',{age_override:55,tags:['不符']});
    const q = {query:'合成候选',tags:[tag],max_age:60};
    const desk = await queryDesk(store,q);
    const filtered = await store.filterCandidates(q);
    expect(desk.total).toBe(2);
    expect(filtered.map(x=>x.customer.id)).toEqual(desk.items.map(x=>x.id));
    expect(new Set(filtered.map(x=>x.customer.id))).toEqual(new Set([c.id,d.id]));
    const staged = await store.filterCandidates({...q,tags:[tag,'已核对'],stage:'screened_in',campaign_id:campaign.id,limit:1});
    expect(staged.map(x=>x.customer.id)).toEqual([d.id]);
    expect((await store.filterCandidates({...q,offset:1,limit:1}))[0].customer.id).toEqual(desk.items[1].id);
  });

  it('shows policy anniversaries beyond 16 birthdays and does not infer payments',async()=>{
    vi.setSystemTime(new Date('2026-04-01T12:00:00+08:00'));
    for(let i=0;i<18;i++) await add('生日样本'+i,{birthday:'1988-04-01'});
    const info = await store.getTodayInsights();
    expect(info.upcoming_birthdays_30d).toBeGreaterThanOrEqual(18);
    expect(info.upcoming_anniversaries_30d).toBeGreaterThan(0);
    expect(info.care_moments.filter(m=>m.kind==='policy_anniversary')).toHaveLength(info.upcoming_anniversaries_30d);
    expect(info.care_moments.every(m=>!m.detail.includes('年缴'))).toBe(true);
    expect(info.upcoming_renewals_30d.count).toBe(0);
  });

  it('preserves original positions and does not infer a permanent stop from a rejected invitation',async()=>{
    const a = await add('名单甲');
    const b = await add('名单乙',{tags:['仅微信']});
    const c = await add('名单丙');
    await store.deleteCustomer(a.id,actor);
    const list = await querySavedDesk(store,[a.id,b.id,c.id],0,20);
    expect(list).toMatchObject({original_total:3,total:2,unavailable_count:1,unavailable_positions:[1]});
    expect(list.items.map(c=>c.original_position)).toEqual([2,3]);
    expect(phoneRestriction({...b,primary_phone:'0000'})).toContain('暂停');
    expect(phoneRestriction({...c,primary_phone:'0000'})).toContain('格式');
    expect(phoneRestriction({...c,primary_phone:'138 0000 0000'})).toBeNull();
    expect(phoneRestriction(c)).toContain('号码');
  });

  it('T12 keeps all 100 positions across pages, with 97 reachable numbers and 96 eligible for direct dialing',async()=>{
    const work=new RecentWorkService(store);
    const filters={query:'外呼快照样本'};
    for(let i=1;i<=100;i++){
      const number=String(i).padStart(3,'0');
      await add(filters.query+number,{primary_phone:'13900000'+number});
    }
    const list=await queryDesk(store,{...filters,limit:100});
    const input={id:randomUUID(),name:'固定顺序',selection_key:list.selection_key!,filters};
    const summary=await work.save(input,actor.actorId);
    expect(summary.count).toBe(100);
    expect(summary).not.toHaveProperty('phone_marks');
    const saved=await work.snapshot(input.id,actor.actorId);
    expect(saved.customer_ids).toEqual(list.items.map(c=>c.id));
    expect(saved.phone_marks).toHaveLength(100);

    const at=(position:number)=>list.items[position-1]!;
    await store.deleteCustomer(at(38).id,actor);
    await store.updateCustomer(at(39).id,{expected_version:at(39).version,tags:['暂停电话']},actor);
    await store.updateCustomer(at(50).id,{expected_version:at(50).version,primary_phone:null},actor);
    await store.updateCustomer(at(51).id,{expected_version:at(51).version,primary_phone:'13900000999'},actor);
    await store.logInteraction(at(52).id,{channel:'phone',outcome:'rejected',summary:'只谢绝上次活动'},actor);
    await store.updateCustomer(at(53).id,{expected_version:at(53).version,address:'新地址'},actor);

    expect(await work.save(input,actor.actorId)).toEqual(summary);
    const retry=await work.snapshot(input.id,actor.actorId);
    expect(retry.phone_marks).toEqual(saved.phone_marks);
    const page=(offset:number)=>querySavedDesk(store,retry.customer_ids,offset,50,{phoneMarks:retry.phone_marks,originalPage:true});
    const [first,second]=await Promise.all([page(0),page(50)]);
    expect(first).toMatchObject({original_total:100,original_page:true,total:99,unavailable_positions:[38]});
    expect(first.items).toHaveLength(49);
    expect(second.items[0]).toMatchObject({id:at(51).id,original_position:51,phone_review:'changed'});
    const rows=[...first.items,...second.items];
    expect(rows.map(c=>[c.original_position,c.id])).toEqual(
      saved.customer_ids.map((id,i)=>[i+1,id]).filter(([n])=>n!==38));
    const available=rows.filter(c=>!phoneRestriction(c));
    expect(available).toHaveLength(97);
    expect(available.filter(c=>c.phone_review).map(c=>c.original_position)).toEqual([51]);
    const direct=available.filter(c=>!c.phone_review);
    expect(direct).toHaveLength(96);
    expect(direct.find(c=>c.id===at(52).id)?.ever_rejected).toBe(true);
    expect(direct.some(c=>c.id===at(53).id)).toBe(true);
    const legacy=await querySavedDesk(store,saved.customer_ids,50,2,{phoneMarks:null,originalPage:true});
    expect(legacy.items.map(c=>c.phone_review)).toEqual(['unknown','unknown']);
  });

  it('uses China civil dates, rejects impossible birthdays and excludes one-way reminders and attendance',()=>{
    expect(windows(reference).monday).toBe(reference.getTime());
    expect(ageFromBirthday('1965-12-14',null,reference)).toBe(61);
    expect(ageFromBirthday('1965-02-29',null,reference)).toBeNull();
    expect(effectiveContact({channel:'wechat',outcome:'invited'})).toBe(false);
    expect(effectiveContact({channel:'platform_event',outcome:'attended'})).toBe(false);
    expect(effectiveContact({channel:'phone',outcome:'rejected'})).toBe(true);
    expect(effectiveContact({channel:'policy_review',outcome:'followed_up'})).toBe(true);
  });
});

const database = process.env.CRM_SCREENING_TEST_DATABASE;
if (database) it('applies the same snapshot filters and dated commitments to a PostgreSQL customer', async () => {
  const {db,pool} = createDbClient(database);
  const pg = new PostgresStore(db,vault());
  const id = randomUUID();
  const tag = '合成待测'+id;
  try {
    await migrateCrmDatabase(pool);
    await pool.query("INSERT INTO customers(id,name,visit_priority,tags,source_type,phones,manual_summary) VALUES($1,$2,'high',ARRAY[$2]::text[],'icloud_contact',$3::jsonb,'  ')",[id,tag,JSON.stringify([{value:'13800001234',label:'mobile',is_primary:true}])]);
    await pool.query("INSERT INTO interactions(customer_id,channel,outcome,summary,recorded_by_actor,occurred_at) VALUES ($1,'phone','connected','测试','fixture',$2)",[id,reference]);
    await pool.query("INSERT INTO followups(customer_id,title,action_type,due_at,due_date_only,status,created_by_actor) VALUES($1,'合成回电','call','2026-12-21T00:00:00Z',true,'open','fixture')",[id]);
    await verifyBuckets(pg);
    const range = {query:tag,view:'contacted',contact_from:'2026-12-14',contact_through:'2026-12-14'};
    expect((await queryDesk(pg,range)).total).toBe(1);
    expect((await queryDesk(pg,{...range,contact_from:undefined,contact_through:'2026-12-13'})).total).toBe(0);
    const page = await queryDesk(pg,{query:tag,view:'next_week'});
    expect(page.items[0]).toMatchObject({id,next_action_at:'2026-12-21'});
    expect((await pg.filterCandidates({tags:[tag],view:'contacted'}))[0].customer.id).toBe(id);
    expect((await pg.searchCustomers({query:'icloud_contact'})).customers.map(c => c.id)).toContain(id);
    expect((await pg.searchCustomers({query:tag})).customers.map(c => c.id)).toContain(id);
    expect((await pg.searchCustomers({query:'13800001234'})).customers.map(c => c.id)).toContain(id);
    expect((await pg.searchCustomers({only_with_phone:true})).customers.map(c => c.id)).toContain(id);
    expect((await pg.searchCustomers({has_manual_summary:true})).customers.map(c => c.id)).not.toContain(id);
    await expect(pg.deleteCustomer(id,actor)).rejects.toThrow(/未完成待办/);
  } finally {
    await pool.query('DELETE FROM customers WHERE id=$1',[id]);
    await pool.end();
  }
});
