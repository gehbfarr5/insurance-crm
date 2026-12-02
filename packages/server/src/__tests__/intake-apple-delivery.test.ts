import {randomUUID} from 'node:crypto';
import pg from 'pg';
import {migrateCrmDatabase} from '../db/migrate.js';
import {describe,it,expect,vi} from 'vitest';
import {intakePreviewInput} from '@insurance-crm/shared';
import {IdVault} from '../crypto/id-vault.js';
import {InMemoryDemoStore} from '../services/store.js';
import {DEMO_IDS} from '../services/seed-demo.js';
import {IntakeJournal} from '../services/intake-journal.js';
import {PlannerIntake,type PlannerOptions} from '../services/planner-intake.js';
import {AppleDeliveryJournal} from '../services/apple-deliveries.js';
import {RemindersSyncService,workReminderRecordId} from '../services/reminders-sync.js';
import {AppleWorkCalendar} from '../services/work-calendar.js';
import {parseVcard,patchVcardSurgical,type CardDavTransport} from '../services/carddav-client.js';

const advisor={actorType:'human',actorId:'synthetic-advisor'} as const;
const start='2026-12-10T09:00:00+08:00', end='2026-12-10T10:00:00+08:00';
function workCalendar(){
  const files=new Map<string,string>();
  let puts=0,failRead=false,rev=0;
  function xml(href:string,props:string) {
    return new Response('<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">'+
      (href ? '<d:response><d:href>'+href+'</d:href><d:propstat><d:prop>'+props+'</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>' : '')+
      '</d:multistatus>',{status:207});
  }
  const dav=vi.fn(async(url:string|URL|Request,init?:RequestInit)=>{
    const path=new URL(String(url)).pathname,headers=new Headers(init?.headers);
    if(init?.method==='PROPFIND'){
      if(path==='/')return xml('/','<d:current-user-principal><d:href>/user/</d:href></d:current-user-principal>');
      if(path==='/user/')return xml(path,'<c:calendar-home-set><d:href>/cal/</d:href></c:calendar-home-set>');
      return xml('/cal/work/','<d:resourcetype><d:collection/><c:calendar/></d:resourcetype><d:displayname>工作</d:displayname>');
    }
    if(init?.method==='REPORT') return xml('','');
    if(init?.method==='PUT'){
      if(files.has(path)) {
        if(headers.get('if-none-match')==='*' || headers.get('if-match')!=='"'+rev+'"') return new Response(null,{status:412});
      } else expect(headers.get('if-none-match')).toBe('*');
      rev++;puts++;files.set(path,String(init.body));
      return new Response(null,{status:201});
    }
    if(failRead){failRead=false;throw new Error('synthetic network error');}
    return files.has(path)?new Response(files.get(path),{headers:{etag:'"'+rev+'"'}}):new Response(null,{status:404});
  });
  return {calendar:new AppleWorkCalendar('fixture','fixture',dav),writes:()=>puts,interruptRead:()=>{failRead=true;}};
}

function fixture(options:Partial<PlannerOptions>={}){
  const store=new InMemoryDemoStore(new IdVault('aa'.repeat(32),'bb'.repeat(32)));
  const journal=new IntakeJournal(),deliveries=new AppleDeliveryJournal();
  const service=new PlannerIntake({store,journal,deliveries,reminders:new RemindersSyncService(store,{}),
    calendarWrite:true,calendarCreate:true,contactsWrite:true,...options});
  return {service,store,deliveries};
}
describe('confirmed Apple delivery paths',()=>{
  it('survives a paused rule and concurrent workers, then appends calendar remarks without creating an extra appointment',async()=>{
    const apple=workCalendar(),{service,deliveries}=fixture(apple);
    const draft=await service.preview(intakePreviewInput.parse({text:'新增合成约见',items:[
      {destination:'icloud_calendar',title:'合成约见',body:'原备注',start,end}]}),advisor);
    const [item]=draft.items;
    expect(item.ready).toBe(true);
    await deliveries.setRule('calendar',false,advisor.actorId);
    const confirm=()=>service.confirm(draft.draft_id,draft.revision,[item.id],advisor,'background');
    expect((await confirm()).items[0].status).toBe('queued');
    await service.runQueued();
    expect(apple.writes()).toBe(0);
    await deliveries.setRule('calendar',true,advisor.actorId);
    await Promise.all([service.runQueued(),service.runQueued()]);
    expect((await confirm()).items[0].status).toBe('verified');
    const log=await deliveries.get(item.id);
    expect(log?.history.map(e=>e.status)).toEqual(['queued','running','verified']);
    expect(log?.after.start).toBe(start);
    expect(log?.observed).toMatchObject({start:'2026-12-10T01:00:00.000Z',end:'2026-12-10T02:00:00.000Z',
      uid:'crm-'+item.id,etag:'"1"',status:'confirmed',body:'原备注'});
    const orig=await apple.calendar.get(item.target_id!);
    const change=await service.preview(intakePreviewInput.parse({text:'只补充备注',items:[
      {destination:'icloud_calendar',operation:'update',target_id:orig.id,etag:orig.etag,body:'另附资料'}]}),advisor);
    expect(change.items[0]).toMatchObject({ready:true,body:'原备注\n另附资料'});
    await service.confirm(change.draft_id,1,[change.items[0].id],advisor);
    const final=await apple.calendar.get(orig.id);
    expect(final).toMatchObject({id:orig.id,uid:orig.uid,start:orig.start,end:orig.end,description:'原备注\n另附资料'});
    expect(apple.writes()).toBe(2);
  });
  it('reconciles interrupted create by its preallocated href and UID without a second PUT',async()=>{
    const apple=workCalendar(),{service,deliveries}=fixture(apple);
    const draft=await service.preview(intakePreviewInput.parse({text:'约见',items:[{destination:'icloud_calendar',title:'约见',start,end}]}),advisor);
    apple.interruptRead();
    const submit=()=>service.confirm(draft.draft_id,1,[draft.items[0].id],advisor);
    expect((await submit()).items[0].status).toBe('needs_review');
    expect((await submit()).items[0].status).toBe('needs_review');
    expect((await service.reconcile(draft.draft_id,advisor)).items[0].status).toBe('verified');
    expect(apple.writes()).toBe(1);
    expect((await deliveries.get(draft.items[0].id))?.status).toBe('verified');
  });
  it('remembers the reminder ID before dispatch and recovers from a lost create reply after restart',async()=>{
    const database = process.env.CRM_INTAKE_TEST_DATABASE;
    const pool = database ? new pg.Pool({connectionString:database}) : undefined;
    const journal = new IntakeJournal(pool);
    const deliveries = new AppleDeliveryJournal(pool);
    if (pool) await migrateCrmDatabase(pool);
    const first = fixture({journal,deliveries});
    const list = '工作待办 Work', list_id = 'List/fixture';
    const records = new Map<string,{id:string;title:string;desc:string;completed:boolean;due_date:string;all_day:boolean}>();
    let accepted = 0, draftId: string;
    const mock: typeof fetch = async (request,init) => {
      const url = new URL(String(request));
      if (url.pathname === '/reminders') return Response.json({list_title:list,list_id,reminders:[...records.values()]});
      expect(url.pathname).toBe('/reminders/identified');
      if (init?.method === 'POST') {
        const body = JSON.parse(String(init.body));
        const [receipt] = await journal.results(draftId,advisor.actorId);
        expect(receipt.record_id).toBe(body.record_id);
        expect(receipt.status).toBe('needs_review');
        ++accepted;
        const row={id:body.record_id,title:body.title,desc:body.desc,completed:false,all_day:true,
          due_date:body.due_date+'T00:00:00Z'};
        records.set(row.id,row);
        const decoy={...row,id:'Reminder/'+randomUUID().toUpperCase()};
        records.set(decoy.id,decoy);
        throw new Error('fixture dropped HTTP reply after accepting the record');
      }
      const row = records.get(url.searchParams.get('record_id')!);
      return row ? Response.json({...row,list_title:list,list_id}) :
        Response.json({error:'REMINDER_NOT_FOUND'},{status:404});
    };
    const reminders = new RemindersSyncService(first.store,{bridgeUrl:'https://reminder.fixture.invalid',
      bridgeToken:'fixture',writeEnabled:true,fetchImpl:mock});
    const serve = (receipts: IntakeJournal) => fixture({store:first.store,journal:receipts,reminders,deliveries}).service;
    try {
      const service = serve(journal);
      const draft=await service.preview(intakePreviewInput.parse({text:'合成独立提醒',items:[
        {destination:'icloud_reminder',title:'检查合成归档',body:'合成工作核验',due_at:'2026-12-12'}]}),advisor);
      draftId=draft.draft_id;
      const item=draft.items[0];
      expect(item.ready).toBe(true);
      const id=workReminderRecordId(item.id);
      const submit = (process:PlannerIntake) => process.confirm(draftId,draft.revision,[item.id],advisor);
      expect((await submit(service)).items[0]).toMatchObject({status:'needs_review',record_id:id});
      const restarted = serve(pool ? new IntakeJournal(pool) : journal);
      expect((await submit(restarted)).items[0]).toMatchObject({status:'needs_review',record_id:id});
      const original = records.get(id)!;
      records.delete(id);
      expect((await restarted.reconcile(draftId,advisor)).items[0]).toMatchObject({status:'needs_review',record_id:id});
      records.set(id,{...original,desc:'手机已经修改'});
      expect((await restarted.reconcile(draftId,advisor)).items[0].status).toBe('needs_review');
      records.set(id,original);
      expect((await restarted.reconcile(draftId,advisor)).items[0]).toMatchObject({status:'verified',record_id:id});
      expect((await deliveries.get(item.id))?.observed).toMatchObject({id,body:'合成工作核验',due_at:'2026-12-12'});
      expect(accepted).toBe(1);
    } finally { await pool?.end(); }
  });

  it.skipIf(!process.env.CRM_INTAKE_TEST_DATABASE)('resumes a durable confirmation from another worker and records attempts in the same PostgreSQL transaction',async()=>{
    const pool=new pg.Pool({connectionString:process.env.CRM_INTAKE_TEST_DATABASE}),apple=workCalendar();
    try {
      await migrateCrmDatabase(pool);
      const first=fixture({...apple,journal:new IntakeJournal(pool),deliveries:new AppleDeliveryJournal(pool)});
      const second=fixture({...apple,journal:new IntakeJournal(pool),deliveries:new AppleDeliveryJournal(pool)});
      const p=await first.service.preview(intakePreviewInput.parse({text:'后台测试',items:[
        {destination:'icloud_calendar',title:'数据库合成测试',start,end}]}),advisor);
      const id=p.items[0].id;
      expect((await first.service.confirm(p.draft_id,1,[id],advisor,'background')).items[0].status).toBe('queued');
      expect((await second.service.read(p.draft_id,advisor)).receipts[0].status).toBe('queued');
      await Promise.all([first.service.runQueued(),second.service.runQueued()]);
      expect(apple.writes()).toBe(1);
      const log=await new AppleDeliveryJournal(pool).get(id);
      expect(log?.history.map(r=>r.status)).toEqual(['queued','running','verified']);
      expect((await second.service.read(p.draft_id,advisor)).receipts[0].status).toBe('verified');

      const j=new IntakeJournal(pool);
      const q=await first.service.preview(intakePreviewInput.parse({text:'模拟日志故障',items:[
        {destination:'icloud_calendar',title:'单独草稿',start,end}]}),advisor);
      const key=q.items[0].id;
      await expect(j.claim(q.draft_id,1,advisor.actorId,key,{id:key,status:'queued'},async()=>{throw new Error('模拟日志失败');})).rejects.toThrow();
      expect(await j.results(q.draft_id,advisor.actorId)).toEqual([]);
    } finally {await pool.end();}
  });
  it('updates only the approved fields of a bound contact and stops on an intervening phone edit',async()=>{
    const href='https://contacts.icloud.com/customers/example.vcf',uid=randomUUID();
    let v=1,card=['BEGIN:VCARD','VERSION:3.0','UID:'+uid,'FN:合成人','TEL:13800001234','ORG:原单位','NOTE:历史沟通','END:VCARD',''].join('\r\n');
    const transport:CardDavTransport={discoverAddressBook:vi.fn(),listContacts:vi.fn(),createCard:vi.fn(),deleteCard:vi.fn(),
      getCard:vi.fn(async id=>id!==href?null:{href,etag:String(v),rawVcard:card,parsed:parseVcard(card)}),
      updateCardSurgical:vi.fn(async(id,etag,raw,patch,note)=>{
        expect([id,etag,raw,note]).toEqual([href,String(v),card,null]);
        card=patchVcardSurgical(raw,patch,note);v++;return {href,etag:String(v)};
      })};
    const {service,store,deliveries}=fixture({cardDav:transport});
    await store.upsertExternalLink({customer_id:DEMO_IDS.cust1,system:'icloud_contact',external_id:href,secondary_key:uid,
      sync_status:'linked',remote_etag:'1',last_synced_hash:null,last_synced_payload:null,last_synced_at:null});
    const fieldDraft=()=>service.preview(intakePreviewInput.parse({text:'只改苹果联系人单位',customer_id:DEMO_IDS.cust1,
      items:[{destination:'contact_fields',operation:'update',contact_fields:{company:'新单位'}}]}),advisor);
    const old=await fieldDraft();v++;
    expect((await service.confirm(old.draft_id,1,[old.items[0].id],advisor)).items[0].status).toBe('blocked');
    const fresh=await fieldDraft();
    expect(fresh.items[0].before_contact_fields).toEqual({company:'原单位'});
    expect((await service.confirm(fresh.draft_id,1,[fresh.items[0].id],advisor)).items[0].status).toBe('verified');
    expect(parseVcard(card)).toMatchObject({uid,company:'新单位',note:'历史沟通'});
    expect((await deliveries.get(fresh.items[0].id))?.observed).toMatchObject({company:'新单位'});
  });
});
