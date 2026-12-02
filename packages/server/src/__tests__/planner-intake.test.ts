import {randomUUID} from 'node:crypto';
import pg from 'pg';
import {describe,it,expect,vi} from 'vitest';
import {intakePreviewInput} from '@insurance-crm/shared';
import {IdVault} from '../crypto/id-vault.js';
import {migrateCrmDatabase} from '../db/migrate.js';
import {InMemoryDemoStore} from '../services/store.js';
import {DEMO_IDS} from '../services/seed-demo.js';
import {IntakeJournal} from '../services/intake-journal.js';
import {PlannerIntake, type PlannerOptions} from '../services/planner-intake.js';
import {parseVcard} from '../services/carddav-client.js';
import {appendContactFacts} from '../services/intake-writing-rules.js';
import {RemindersSyncService,workReminderRecordId} from '../services/reminders-sync.js';
import {AppleWorkCalendar} from '../services/work-calendar.js';
import {buildApp} from '../app.js';

const human={actorType:'human',actorId:'human_fixture'} as const;
function fixture(opts:{journal?:IntakeJournal; readbackBreak?:boolean; model?:PlannerOptions['model']; cardDav?:PlannerOptions['cardDav']}={}) {
  const store=new InMemoryDemoStore(new IdVault('ab'.repeat(32),'cd'.repeat(32)));
  const reminders:Array<Record<string,unknown>>=[];
  let interrupted=opts.readbackBreak;
  const bridge=vi.fn(async(path:URL|string|Request,init?:RequestInit)=>{
    const url = new URL(String(path));
    const list = {list_title:'工作待办 Work',list_id:'work-list'};
    if(init?.method==='POST') {
      expect(url.pathname).toBe('/reminders/identified');
      const data=JSON.parse(String(init.body));
      const row={...data,...list,id:data.record_id,completed:false,due_date:data.due_date??null};
      reminders.push(row); return Response.json(row);
    }
    if(interrupted && reminders.length) { interrupted=false;return new Response(null,{status:503}); }
    if (url.pathname==='/reminders/identified') {
      const match=reminders.find(row=>row.id===url.searchParams.get('record_id'));
      return match ? Response.json(match) : Response.json({error:'REMINDER_NOT_FOUND'},{status:404});
    }
    if (url.searchParams.get('include_completed')!=='true') throw new Error('Unexpected bridge request');
    return Response.json({...list,reminders});
  });
  const service=new PlannerIntake({store,journal:opts.journal??new IntakeJournal(),calendarWrite:false,contactsWrite:!!opts.cardDav,
    model:opts.model,cardDav:opts.cardDav,
    reminders:new RemindersSyncService(store,{bridgeUrl:'http://fixture.invalid',bridgeToken:'fixture',writeEnabled:true,fetchImpl:bridge})});
  return {store,service,bridge,reminders};
}
describe('confirmed planner intake',()=>{
  it('checks manual and model work reminders equally and writes only a confirmed action at the supplied date precision',async()=>{
    const action={destination:'icloud_reminder',operation:'create',title:'回电',body:'来源：顾问电话安排',due_at:'2026-12-04'} as const;
    const {service,bridge}=fixture({model:()=>({organize:async()=>({items:[action]})})});
    const request={text:'写工作提醒，周五回电',customer_id:DEMO_IDS.cust1};
    const ai=await service.preview(intakePreviewInput.parse(request),human);
    const manual=await service.preview(intakePreviewInput.parse({...request,items:[action]}),human);
    expect(ai.items[0].message).toBe(manual.items[0].message);
    expect(ai.items[0]).toMatchObject({ready:false,message:expect.stringContaining('具体动作')});
    const title='林致远 回电确认时间';
    const valid={...action,title};
    const draft=await service.preview(intakePreviewInput.parse({...request,items:[
      valid,{...valid,body:''},{...valid,due_at:'2026-02-30'},{...valid,title:'林致远'},
    ]}),human);
    expect(draft.items.map(i=>i.ready)).toEqual([true,false,false,false]);
    expect(bridge.mock.calls.filter(c=>c[1]?.method==='POST')).toHaveLength(0);
    const result=await service.confirm(draft.draft_id,draft.revision,[draft.items[0].id],human);
    expect(result.items[0].status).toBe('verified');
    const post=bridge.mock.calls.find(c=>c[1]?.method==='POST');
    expect(JSON.parse(String(post?.[1]?.body))).toMatchObject({title,desc:action.body,due_date:'2026-12-04',all_day:true});
  });
  it('accepts ordinary work actions and completing historical reminders; blocks a stale noncompliant draft before dispatch',async()=>{
    const journal=new IntakeJournal();
    const {service,bridge,reminders}=fixture({journal});
    reminders.push({id:'old',title:'旧记录',desc:'',due_date:null,completed:false});
    const draft=await service.preview(intakePreviewInput.parse({text:'准备周报并勾选旧记录',items:[
      {destination:'icloud_reminder',title:'准备周报',body:'本周主管例会安排'},
      {destination:'icloud_reminder',operation:'update',target_id:'old',status:'done'},
    ]}),human);
    expect(draft.items.map(i=>i.ready)).toEqual([true,true]);
    const stored=await journal.read(draft.draft_id,human.actorId);
    stored.preview.items[0].body='';
    stored.preview.revision++;
    await journal.save(stored,human.actorId,draft.revision);
    const result=await service.confirm(draft.draft_id,stored.preview.revision,[draft.items[0].id],human);
    expect(result.items[0]).toMatchObject({status:'blocked',message:expect.stringContaining('来源')});
    expect(bridge.mock.calls.some(c=>c[1]?.method==='POST')).toBe(false);
  });
  it('preserves the original note byte for byte and accepts only distinct dated facts outside structured CRM fields',()=>{
    const original='  姓名：合成客户  \r\n旧格式 保单：历史留存  ';
    const fact='2026-12-02 约好见面整理保单';
    const merged=appendContactFacts(original,fact+'\n'+fact);
    expect(merged).toBe(original+'\r\n\r\n'+fact);
    expect(appendContactFacts(original,merged.replace(/\r\n/g,'\n'))).toBe(merged);
    expect(appendContactFacts(merged,fact)).toBe(merged);
    expect(appendContactFacts(merged,'2026-12-03 确认时间')).toBe(merged+'\r\n2026-12-03 确认时间');
    for(const invalid of ['回电','2026-02-30 回电','2026-12-02 客户 ID：内部编号','2026-12-02 保费：100']) {
      expect(()=>appendContactFacts(original,invalid)).toThrow();
    }
  });
  it('shows the entire contact note for approval, reads it back, and rejects historical drafts that would erase a line',async()=>{
    let note='姓名：林致远\n保单：原历史';
    const href='/fixture.vcf';
    const rawVcard='BEGIN:VCARD\r\nVERSION:3.0\r\nFN:林致远\r\nTEL:13800001001\r\nEND:VCARD';
    const card=()=>({href,etag:'"v1"',rawVcard,parsed:{...parseVcard(rawVcard),note}});
    const write=vi.fn(async(_href:string,_etag:string|null,_raw:string,_patch:object,body:string|null)=>{
      note=body!;return {href,etag:'"v1"'};
    });
    const journal=new IntakeJournal();
    const {service}=fixture({journal,cardDav:{listContacts:async()=>[card()],getCard:async()=>card(),updateCardSurgical:write,
      createCard:vi.fn(),deleteCard:vi.fn(),discoverAddressBook:vi.fn()}});
    const fact='2026-12-02 约好见面整理保单';
    const input=intakePreviewInput.parse({text:fact,customer_id:DEMO_IDS.cust1,
      items:[{destination:'contact_note',operation:'update',body:fact}]});
    const draft=await service.preview(input,human);
    expect(draft.items[0]).toMatchObject({ready:true,before:{body:note},body:note+'\n\n'+fact});
    expect(write).not.toHaveBeenCalled();
    expect((await service.confirm(draft.draft_id,draft.revision,[draft.items[0].id],human)).items[0].status).toBe('verified');
    const stale=await service.preview(input,human);
    const stored=await journal.read(stale.draft_id,human.actorId);
    stored.preview.items[0].body=fact;
    stored.preview.revision++;
    await journal.save(stored,human.actorId,stale.revision);
    expect((await service.confirm(stale.draft_id,stored.preview.revision,[stale.items[0].id],human)).items[0].status).toBe('blocked');
    expect(write).toHaveBeenCalledTimes(1);
  });
  it('shares an in-flight work list across Today date ranges and reads again after the bridge recovers',async()=>{
    const {service,bridge}=fixture();
    let release!:()=>void;
    const gate=new Promise<void>(resolve=>{release=resolve;});
    bridge.mockImplementationOnce(async()=>{await gate;return new Response(null,{status:503});});
    const from='2026-12-02T00:00:00+08:00';
    const results=Promise.all([service.today(from,'2026-12-03T00:00:00+08:00'),service.today(from,'2026-12-09T00:00:00+08:00')]);
    expect(bridge).toHaveBeenCalledTimes(1);
    release();
    expect((await results).map(s=>s.reminders.status)).toEqual(['unavailable','unavailable']);
    expect((await service.today(from,'2026-12-03T00:00:00+08:00')).reminders.status).toBe('ready');
    expect(bridge).toHaveBeenCalledTimes(2);
  });
  it('requires a human confirmation and submits only final stored fields via the same REST and MCP executor',async()=>{
    const h=await buildApp({storage:'memory',authMode:'bearer',agentKeys:{human_a:'fake-a',human_b:'fake-b',reader:'fake-reader'},
      intakeModel:{organize:async()=>({items:[{destination:'crm_work_memo',operation:'create',body:'模型草稿'}]})}});
    const headers={authorization:'Bearer fake-a'};
    try {
      const invalidProbe=await h.app.inject({method:'POST',url:'/api/v1/intake/providers/invalid/probe',headers});
      expect(invalidProbe.statusCode).toBe(400);
      const deniedProbe=await h.app.inject({method:'POST',url:'/api/v1/intake/providers/antigravity/probe',
        headers:{authorization:'Bearer fake-reader'}});
      expect(deniedProbe.statusCode).toBe(403);
      const initial=await h.app.inject({method:'POST',url:'/api/v1/intake/preview',headers,payload:{text:'记工作备忘'}});
      expect(initial.statusCode).toBe(200);
      const p=initial.json();
      expect(p.model_status).toBe('configured');
      expect(await h.store.listMemos()).toHaveLength(0);
      const edited=await h.app.inject({method:'POST',url:'/api/v1/intake/preview',headers,payload:{
        text:p.text,draft_id:p.draft_id,revision:p.revision,items:[{...p.items[0],body:'顾问最终原文'}],
      }});
      const d=edited.json(), args={draft_id:d.draft_id,revision:d.revision,item_ids:[d.items[0].id],confirmed:true};
      const denied=await h.app.inject({method:'POST',url:'/api/v1/intake/confirm',headers:{authorization:'Bearer fake-reader'},payload:args});
      expect(denied.statusCode).toBe(403);
      expect((await h.app.inject({method:'GET',url:'/api/v1/intake/'+d.draft_id,headers:{authorization:'Bearer fake-b'}})).statusCode).toBe(404);
      expect((await h.app.inject({method:'POST',url:'/api/v1/intake/confirm',headers,payload:{...args,body:'篡改'}})).statusCode).toBe(400);
      const response=await h.app.inject({method:'POST',url:'/crm-mcp',headers,
        payload:{jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'crm_intake_confirm',arguments:args}}});
      expect(response.json().result.structuredContent.items[0].status).toBe('verified');
      expect((await h.app.inject({method:'POST',url:'/api/v1/intake/confirm',headers,payload:args})).json().items[0].record_id).toBe(d.items[0].id);
      expect((await h.store.listMemos()).map(m=>m.body)).toEqual(['顾问最终原文']);
    } finally {await h.close();}
  });
  it('keeps revisions actor-owned, requires explicit destinations, and never exports a CRM-only note',async()=>{
    const {store,service,bridge}=fixture();
    const empty=await service.preview(intakePreviewInput.parse({text:'只记一下'}),human);
    expect(empty).toMatchObject({model_status:'unavailable',items:[]});
    await expect(service.read(empty.draft_id,{...human,actorId:'other'})).rejects.toThrow();
    const p=await service.preview(intakePreviewInput.parse({draft_id:empty.draft_id,revision:1,text:'只记原客户时间轴',
      customer_id:DEMO_IDS.cust1,items:[{destination:'crm_timeline',body:'客户暂不确定时间'}]}),human);
    expect(p.items[0].ready).toBe(true);
    await expect(service.confirm(p.draft_id,1,[p.items[0].id],human)).rejects.toThrow('最新');
    const submit=()=>service.confirm(p.draft_id,p.revision,[p.items[0].id],human);
    await Promise.all([submit(),submit()]);
    expect((await submit()).items[0]).toMatchObject({status:'verified',record_id:p.items[0].id});
    expect((await store.listMemos({id:p.items[0].id}))).toHaveLength(1);
    const allowed=await store.listRecentInteractionsByCustomerIds([DEMO_IDS.cust1],30,true);
    expect(allowed.get(DEMO_IDS.cust1)?.some(i=>i.id===p.items[0].id)).toBe(false);
    expect(bridge).not.toHaveBeenCalled();
  });
  it('retains separate receipts and reconciles the original native reminder after an interrupted read without a second POST',async()=>{
    const {service,bridge}=fixture({readbackBreak:true});
    const p=await service.preview(intakePreviewInput.parse({text:'记工作备忘，再将周五回电写入 iCloud 工作提醒',items:[
      {destination:'crm_work_memo',body:'工作备忘'},{destination:'icloud_reminder',title:'示例客户 回电',body:'来源：顾问指令',due_at:'2026-12-04'},
      {destination:'apple_note',body:'独立 Apple 备忘录'}]}),human);
    expect(p.items.map(i=>i.ready)).toEqual([true,true,false]);
    const submit=()=>service.confirm(p.draft_id,p.revision,p.items.map(i=>i.id),human);
    expect((await submit()).items.map(r=>r.status)).toEqual(['verified','needs_review','blocked']);
    expect((await submit()).items[1].record_id).toBe(workReminderRecordId(p.items[1].id));
    expect((await service.reconcile(p.draft_id,human)).items.find(r=>r.id===p.items[1].id)?.status).toBe('verified');
    expect(bridge.mock.calls.filter(c=>c[1]?.method==='POST')).toHaveLength(1);
  });
  it('discovers the actual collection and requires an exact version and original object on reschedule',async()=>{
    let version='"1"';
    let ics='BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:fixture\r\nSUMMARY:示例活动\r\nDTSTART:20261202T060000Z\r\nDTEND:20261202T070000Z\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n';
    const dav=(href:string,props:string)=>new Response('<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:response><d:href>'+href+'</d:href><d:propstat><d:prop>'+props+'</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>',{status:207});
    const transport=vi.fn(async(url:URL|string|Request,init?:RequestInit)=>{
      const path=new URL(String(url)).pathname;
      if(init?.method==='PROPFIND'){
        if(path==='/')return dav('/','<d:current-user-principal><d:href>/user/</d:href></d:current-user-principal>');
        if(path==='/user/')return dav(path,'<c:calendar-home-set><d:href>/cal/</d:href></c:calendar-home-set>');
        return dav('/cal/work/','<d:resourcetype><d:collection/><c:calendar/></d:resourcetype><d:displayname>工作</d:displayname>');
      }
      if(init?.method==='REPORT')return dav('/cal/work/fixture.ics','<d:getetag>'+version+'</d:getetag><c:calendar-data><![CDATA['+ics+']]></c:calendar-data>');
      if(init?.method==='PUT'){expect(new Headers(init.headers).get('if-match')).toBe(version);version='"2"';ics=String(init.body);return new Response(null,{status:204});}
      return new Response(ics,{headers:{etag:version}});
    });
    const cal=new AppleWorkCalendar('fixture','fixture',transport);
    const [old]=await cal.list('2026-12-01T00:00:00+08:00','2026-12-04T00:00:00+08:00');
    expect(old).toMatchObject({uid:'fixture',title:'示例活动',editable:true});
    await expect(cal.get('https://example.org/other.ics')).rejects.toThrow();
    const item={id:randomUUID(),ready:true,destination:'icloud_calendar' as const,operation:'update' as const,target_id:old.id,
      etag:old.etag!,start:'2026-12-03T14:00:00+08:00',end:'2026-12-03T15:00:00+08:00'};
    expect(await cal.update(item)).toMatchObject({id:old.id,uid:'fixture',start:'2026-12-03T06:00:00.000Z',etag:'"2"'});
    await expect(cal.update(item)).rejects.toThrow('变化');
    expect(transport.mock.calls.filter(c=>c[1]?.method==='PUT')).toHaveLength(1);
  });
  it('blocks title-only, unchanged time and cancellation that loses the previous event description',async()=>{
    const {store}=fixture();
    const event={id:'original',calendar_id:'work',uid:'u',etag:'"v1"',title:'原活动',description:'历史已邀约',
      start:'2026-12-01T02:00:00Z',end:'2026-12-01T03:00:00Z',all_day:false,location:'',status:'confirmed',editable:true};
    const calendar={get:vi.fn(async()=>event),list:vi.fn(async()=>[event]),update:vi.fn()};
    const service=new PlannerIntake({store,calendar,calendarWrite:true,contactsWrite:false,journal:new IntakeJournal(),
      reminders:new RemindersSyncService(store,{})});
    const item={destination:'icloud_calendar',operation:'update',target_id:event.id};
    const p=await service.preview(intakePreviewInput.parse({text:'只处理原日程',items:[
      {...item,title:'擅自改名'}, {...item,start:event.start,end:event.end},
      {...item,status:'cancelled',body:'只有新原因'}, {...item,status:'cancelled',body:'活动取消，顾问确认。\n\n历史已邀约'},
      {...item,start:'2026-12-02T02:00:00Z',end:'2026-12-02T03:00:00Z'},
    ]}),human);
    expect(p.items.map(i=>i.ready)).toEqual([false,false,false,true,true]);
    expect(p.items[3].title).toBe('❌ 原活动');
    expect(calendar.update).not.toHaveBeenCalled();
  });
  it.skipIf(!process.env.CRM_INTAKE_TEST_DATABASE)('keeps per-actor drafts and one execution claim across independent PostgreSQL connections',async()=>{
    const pool=new pg.Pool({connectionString:process.env.CRM_INTAKE_TEST_DATABASE});
    try {
      await migrateCrmDatabase(pool);
      const first=new IntakeJournal(pool),second=new IntakeJournal(pool),id=randomUUID(),key=randomUUID();
      const input=intakePreviewInput.parse({text:'隔离测试'});
      await first.save({input,preview:{draft_id:id,revision:1,text:input.text,model_status:'manual',items:[]}},human.actorId);
      await expect(second.read(id,'other')).rejects.toThrow();
      const claims=await Promise.all([first.claim(id,1,human.actorId,key),second.claim(id,1,human.actorId,key)]);
      expect(claims.filter(x=>x===null)).toHaveLength(1);
      const stale=await first.read(id,human.actorId);
      await expect(second.save({...stale,preview:{...stale.preview,revision:2}},human.actorId,1,[])).rejects.toThrow('草稿');
      await first.finish(id,{id:key,status:'verified',record_id:'isolated-receipt'});
      expect(await second.claim(id,1,human.actorId,key)).toMatchObject({status:'verified',record_id:'isolated-receipt'});
    } finally {await pool.end();}
  });
});
