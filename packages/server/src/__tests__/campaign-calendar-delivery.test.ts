import {randomUUID} from 'node:crypto';
import {describe,it,expect,vi} from 'vitest';
import type {CalendarEntry,EventBinding} from '@insurance-crm/shared';
import {createDbClient} from '../db/client.js';
import {migrateCrmDatabase} from '../db/migrate.js';
import {IdVault} from '../crypto/id-vault.js';
import {AppleDeliveryJournal} from '../services/apple-deliveries.js';
import {CampaignDeliveryWorker} from '../services/campaign-delivery.js';
import {ConflictError,InMemoryDemoStore,PostgresStore,type CrmStore} from '../services/store.js';
import {AppleWorkCalendar,type WorkCalendar} from '../services/work-calendar.js';

const actor={actorId:'campaign-test',actorType:'human'} as const;
const initialStart='2026-12-08T02:00:00.000Z',nextStart='2026-12-10T03:00:00.000Z',laterStart='2026-12-11T01:00:00.000Z';
const vault=()=>new IdVault('a1'.repeat(32),'b2'.repeat(32));

function setup(store:CrmStore,journal:AppleDeliveryJournal) {
  const uid=randomUUID();
  const binding:EventBinding={event_uid:uid,calendar_id:'https://caldav.icloud.com/work/',etag:'"1"',verified_at:new Date().toISOString()};
  let revision=1,interrupt=false;
  const entry:CalendarEntry={id:binding.calendar_id+uid+'.ics',uid,calendar_id:binding.calendar_id,etag:binding.etag!,
    title:'✅ 合成活动',description:'原始描述\n保留原文',start:initialStart,end:'2026-12-08T03:15:00.000Z',
    location:'原地点',status:'confirmed',all_day:false,editable:true};
  const writes:string[]=[];
  const calendar:WorkCalendar={
    list:async()=>[structuredClone(entry)],get:async id=>{expect(id).toBe(entry.id);return structuredClone(entry);},
    resolveBinding:async b=>{expect(b.event_uid).toBe(uid);return structuredClone(entry);},
    update:async(item,dispatch)=>{
      if(item.target_id!==entry.id || item.etag!==entry.etag) throw new ConflictError('版本不一致');
      dispatch?.();writes.push(item.etag);
      Object.assign(entry,{start:item.start??entry.start,end:item.end??entry.end,etag:'"'+(++revision)+'"',title:item.title,
        description:item.body,status:item.status??entry.status});
      if(interrupt) {interrupt=false;throw new Error('写后断网');}
      return structuredClone(entry);
    },
  };
  return {binding,entry,writes,calendar,worker:new CampaignDeliveryWorker(store,journal,calendar,true),
    interrupt:()=>{interrupt=true;},journal,store};
}
async function create(f:ReturnType<typeof setup>) {
  return f.store.createCampaign({request_id:randomUUID(),name:'合成活动',event_date:initialStart,event_binding:f.binding},actor);
}
function memory(){
  const journal=new AppleDeliveryJournal();
  return setup(new InMemoryDemoStore(vault(),undefined,journal),journal);
}

describe('background updates of the existing bound campaign event',()=>{
  it('preserves duration, then cancels the same event without a second appointment or reminder',async()=>{
    const f=memory(),campaign=await create(f);
    const moved=await f.store.updateCampaign(campaign.id,{expected_updated_at:campaign.updated_at,event_date:nextStart},actor);
    await f.store.updateCampaign(campaign.id,{expected_updated_at:moved.updated_at,status:'cancelled',
      cancellation_reason:'场地调整',cancellation_source:'负责人微信通知'},actor);
    await f.journal.setRule('calendar',false,'fixture');
    await f.worker.run();expect(f.writes).toEqual([]);
    await f.journal.setRule('calendar',true,'fixture');
    await f.worker.run();
    expect(f.writes).toEqual(['"1"','"2"']);
    expect(f.entry).toMatchObject({uid:f.binding.event_uid,start:nextStart,end:'2026-12-10T04:15:00.000Z',
      status:'cancelled',title:'❌ 合成活动',description:'取消原因：场地调整\n决定来源：负责人微信通知\n\n原始描述\n保留原文'});
    expect((await f.store.getCampaignBinding(campaign.id))?.etag).toBe('"3"');
    const {items}=await f.journal.list();
    expect(items).toHaveLength(2);
    for(const item of items) expect(item).toMatchObject({status:'verified',reconcile_kind:'campaign_binding',actor_id:actor.actorId,
      history:[{status:'queued'},{status:'running'},{status:'verified'}]});
  });
  it('saves recap, unbound activities and explicitly CRM-only edits locally',async()=>{
    const f=memory(),campaign=await create(f);
    const recap=await f.store.updateCampaign(campaign.id,{expected_updated_at:campaign.updated_at,notes:'复盘备注'},actor);
    await f.store.updateCampaign(campaign.id,{expected_updated_at:recap.updated_at,event_date:nextStart,sync_destination:'crm_only'},actor);
    const unbound=await f.store.createCampaign({request_id:randomUUID(),name:'无关联',event_date:initialStart},actor);
    await f.store.updateCampaign(unbound.id,{expected_updated_at:unbound.updated_at,event_date:laterStart},actor);
    await f.worker.run();expect(f.writes).toEqual([]);expect((await f.journal.list()).items).toHaveLength(0);
  });
  it('preserves an external edit and requires review, including on retry',async()=>{
    const f=memory(),campaign=await create(f);
    await f.store.updateCampaign(campaign.id,{expected_updated_at:campaign.updated_at,event_date:nextStart},actor);
    f.entry.description='手机已修改';f.entry.etag='"outside"';
    await f.worker.run();
    const [row]=(await f.journal.list()).items;
    expect(row).toMatchObject({status:'blocked',observed:{body:'手机已修改'}});
    await f.worker.retry(row.id);await f.worker.run();
    expect(f.writes).toEqual([]);expect((await f.journal.get(row.id))?.status).toBe('blocked');
  });
  it('reads back an interrupted write by its original UID without writing again',async()=>{
    const f=memory(),campaign=await create(f);
    await f.store.updateCampaign(campaign.id,{expected_updated_at:campaign.updated_at,event_date:nextStart},actor);
    f.interrupt();await f.worker.run();
    const [row]=(await f.journal.list()).items;
    expect(row.status).toBe('needs_review');
    f.calendar.resolveBinding=async()=>{throw new Error('原场次已移出已知窗口，应通过原资源编号读回');};
    expect((await f.worker.reconcile(row.id))?.status).toBe('verified');
    expect(f.writes).toEqual(['"1"']);
    expect((await f.store.getCampaignBinding(campaign.id))?.etag).toBe('"2"');
  });
  it.skipIf(!process.env.CRM_CAMPAIGN_TEST_DATABASE)('commits the change and queue in one PostgreSQL transaction, then resumes on concurrent instances',async()=>{
    const {db,pool}=createDbClient(process.env.CRM_CAMPAIGN_TEST_DATABASE!);
    try {
      await migrateCrmDatabase(pool);
      const store=new PostgresStore(db,vault(),false,true),journal=new AppleDeliveryJournal(pool);
      const f=setup(store,journal),campaign=await create(f);
      const moved=await store.updateCampaign(campaign.id,{expected_updated_at:campaign.updated_at,event_date:nextStart},actor);
      const late=await store.updateCampaign(campaign.id,{expected_updated_at:moved.updated_at,event_date:laterStart},actor);
      const second=new CampaignDeliveryWorker(store,new AppleDeliveryJournal(pool),f.calendar,true);
      await Promise.all([f.worker.run(),second.run()]);
      expect(f.writes).toEqual(['"1"','"2"']);expect(f.entry.start).toBe(laterStart);
      const logs=await pool.query('SELECT status, work FROM crm_apple_deliveries WHERE work->>\'campaignId\'=$1',[campaign.id]);
      expect(logs.rows).toHaveLength(2);
      expect(logs.rows.every(row=>row.status==='verified' && row.work.plan.uid===f.entry.uid)).toBe(true);
      expect((await store.getCampaignBinding(campaign.id))?.etag).toBe('"3"');
      const trigger='campaign_test_'+campaign.id.replace(/-/g,'');
      // The synthetic trigger faults exactly this campaign, proving the CRM edit
      // is rolled back when its durable delivery cannot be committed.
      await pool.query('CREATE FUNCTION '+trigger+"() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'synthetic outbox failure'; END $$");
      try {
        await pool.query('CREATE TRIGGER '+trigger+" BEFORE INSERT ON crm_apple_deliveries FOR EACH ROW WHEN (NEW.work->>'campaignId'='"+campaign.id+"') EXECUTE FUNCTION "+trigger+'()');
        await expect(store.updateCampaign(campaign.id,{expected_updated_at:late.updated_at,event_date:nextStart},actor)).rejects.toThrow();
        const saved=(await store.listCampaigns()).find(c=>c.id===campaign.id);
        expect(saved?.event_date).toBe(laterStart);expect(saved?.updated_at).toBe(late.updated_at);
      } finally {await pool.query('DROP FUNCTION '+trigger+'() CASCADE');}
    } finally {await pool.end();}
  });
});

describe('work-calendar UID resolution',()=>{
  it('queries only the original time slot, discards different UIDs, and checks a fresh original GET',async()=>{
    const uid='fixture&exact',collection='https://caldav.icloud.com/work/';
    const ics=(value:string)=>'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:'+value+'\r\nSUMMARY:活动\r\nDTSTART:20261208T020000Z\r\nDTEND:20261208T031500Z\r\nEND:VEVENT\r\nEND:VCALENDAR';
    const part=(href:string,props:string)=>'<d:response><d:href>'+href+'</d:href><d:propstat><d:prop>'+props+'</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>';
    const multi=(xml:string)=>new Response('<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">'+xml+'</d:multistatus>',{status:207});
    const dav=vi.fn(async(url:string|Request|URL,options?:RequestInit)=>{
      const path=new URL(String(url)).pathname;
      if(options?.method==='PROPFIND') {
        if(path==='/')return multi(part('/','<d:current-user-principal><d:href>/p/</d:href></d:current-user-principal>'));
        if(path==='/p/')return multi(part(path,'<c:calendar-home-set><d:href>/home/</d:href></c:calendar-home-set>'));
        return multi(part('/work/','<d:displayname>工作</d:displayname><d:resourcetype><c:calendar/></d:resourcetype>'));
      }
      if(options?.method==='REPORT'){
        expect(path).toBe('/work/');expect(String(options.body)).toContain('start="20261208T015959Z" end="20261208T020001Z"');
        expect(String(options.body)).not.toContain('prop-filter');
        const resource=(id:string,uidValue:string)=>part('/work/'+id+'.ics','<d:getetag>"1"</d:getetag><c:calendar-data><![CDATA['+ics(uidValue)+']]></c:calendar-data>');
        return multi(resource('similar',uid+'-old')+resource('exact',uid));
      }
      expect(options?.method).toBe('GET');expect(path).toBe('/work/exact.ics');
      return new Response(ics(uid),{headers:{etag:'"current"'}});
    });
    const calendar=new AppleWorkCalendar('fixture','fixture',dav);
    expect(await calendar.resolveBinding({calendar_id:collection,event_uid:uid},initialStart)).toMatchObject({id:collection+'exact.ics',uid,etag:'"current"'});
    await expect(calendar.resolveBinding({calendar_id:collection,event_uid:uid,recurrence_id:'instance'},initialStart)).rejects.toThrow('单一场次');
  });
});
