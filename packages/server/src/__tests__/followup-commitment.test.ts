import { randomInt, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { formatMuseReminderPayload, type Followup, type IntakePreview } from '@insurance-crm/shared';
import { buildApp } from '../app.js';

const databaseUrl=process.env.CRM_WORKFLOW_TEST_DATABASE;
const stores=databaseUrl?['memory','postgres'] as const:['memory'] as const;
const actor={actorType:'human',actorId:'human_regression'} as const;
const day='2027-01-04';
const when='2026-12-18T08:00:00.000Z';
const moved='2026-12-18T08:30:00.000Z';
const list='工作待办 Work';

type Native={id:string;title:string;desc:string;due_date:string|null;completed:boolean;priority:number;all_day:boolean};

describe.each(stores)('keeping the same promise · %s',storage=>{
  let h:Awaited<ReturnType<typeof buildApp>>;
  const native=new Map<string,Native>();
  const writes=new Map<string,Record<string,unknown>[]>();
  let offline=false,afterPatch:(()=>Promise<void>)|undefined;
  // Each case owns its IDs. Only this in-process bridge can handle reminder operations.
  const bridge:typeof fetch=async(path,init)=>{
    const url=new URL(String(path));
    if(url.pathname==='/reminders' && (!init?.method || init.method==='GET')){
      if(offline)return new Response(null,{status:503});
      return Response.json({list_id:'test-work',list_title:list,reminders:[...native.values()]});
    }
    if(init?.method!=='PATCH' || !url.pathname.startsWith('/reminders/'))throw new Error('unexpected '+url.pathname);
    const id=decodeURIComponent(url.pathname.slice('/reminders/'.length));
    const row=native.get(id);
    if(!row)return new Response(null,{status:404});
    const {expected,list_title,...change}=JSON.parse(String(init.body));
    if(list_title!==list || !expected || Object.entries(expected).some(([k,v])=>row[k as keyof Native]!==v))
      return new Response(null,{status:409});
    writes.get(id)!.push(change);
    Object.assign(row,change);
    const hook=afterPatch;afterPatch=undefined;
    await hook?.();
    return Response.json(row);
  };
  beforeAll(async()=>{
    h=await buildApp({storage,databaseUrl,authMode:'dev',deliveryIntervalSeconds:0,remindersAutoSyncIntervalSec:0,
      remindersBridgeUrl:'http://fixture.invalid',remindersBridgeToken:'fixture',remindersFetch:bridge,icloudRemindersWriteEnabled:true});
  });
  afterAll(async()=>{await h?.close()});
  async function person(){
    const result=await h.store.createCustomer({name:'合成客户'+randomUUID().slice(-6),source_type:'manual',
      primary_phone:'139'+randomInt(10000000,99999999)},actor);
    if(!result.created)throw new Error('synthetic customer was not unique');
    return result.customer;
  }
  async function linked(){
    const c=await person(), id='Reminder/'+randomUUID();
    const task=await h.store.upsertFollowup({customer_id:c.id,title:'核对投保材料',priority:'high',notes:'按原清单',
      due_at:when,icloud_reminder_id:id,icloud_list_id:list,sync_state:'in_sync'},actor);
    const payload=formatMuseReminderPayload(task,c.name,c.legacy_group_key);
    const row:Native={id,title:payload.title,desc:payload.notes,priority:1,due_date:payload.dueDate,all_day:false,completed:false};
    native.set(id,row);const changes:Record<string,unknown>[]=[];writes.set(id,changes);
    return {task,row,changes};
  }
  const post=(path:string,payload:object)=>h.app.inject({method:'POST',url:'/api/v1/'+path,payload});
  const patch=(f:Followup,fields:object)=>h.app.inject({method:'PATCH',url:'/api/v1/followups/'+f.id,
    payload:{expected_version:f.version,destination:'crm_only',request_id:randomUUID(),...fields}});
  async function preview(task:Followup,fields:object){
    const result=await post('intake/preview',{text:'核对原工作提醒',items:[{operation:'update',destination:'icloud_reminder',
      customer_id:task.customer_id,target_id:task.icloud_reminder_id,...fields}]});
    expect(result.statusCode,result.body).toBe(200);
    const draft=result.json<IntakePreview>();
    expect(draft.items[0],draft.items[0].message).toMatchObject({ready:true,linked_followup:{id:task.id,version:task.version}});
    return draft;
  }
  async function confirm(draft:IntakePreview){
    const result=await post('intake/confirm',{draft_id:draft.draft_id,revision:draft.revision,confirmed:true,item_ids:[draft.items[0].id]});
    expect(result.statusCode,result.body).toBe(200);
    return result.json().items[0];
  }
  const reconcile=(draft:IntakePreview)=>post('intake/'+draft.draft_id+'/reconcile',{});

  it('projects a masked owner on request, keeps time and source across a move, completion, replay and undo',async()=>{
    const a=await person(),b=await person();
    const {interaction}=await h.store.logInteraction(a.id,{channel:'wechat',summary:'下午四点再联系',outcome:'followed_up'},actor);
    const fields={title:'保单检视',action_type:'policy_review',priority:'high',notes:'不修改原备注',due_at:when,crm_only:true} as const;
    const task=await h.store.upsertFollowup({...fields,customer_id:a.id,interaction_id:interaction.id},actor);
    const other=await h.store.upsertFollowup({...fields,customer_id:b.id,priority:'medium'},actor);
    const read=async(q:string)=>(await h.app.inject({url:'/api/v1/followups?customer_id='+a.id+q})).json();
    expect((await read(''))[0]).not.toHaveProperty('customer_name');
    const rows=await read('&with_customer=1');
    expect(rows).toMatchObject([{id:task.id,customer_name:a.name,customer_phone_last4:a.primary_phone!.slice(-4)}]);
    expect(JSON.stringify(rows)).not.toContain(a.primary_phone);
    const change=await patch(task,{due_at:moved});
    expect(change.statusCode,change.body).toBe(200);
    const v2=change.json<Followup>();
    expect(v2).toMatchObject({id:task.id,due_at:moved,version:2,title:fields.title,priority:'high',notes:fields.notes,
      interaction_id:interaction.id,action_type:'policy_review',external_sync_allowed:false});
    const request_id=randomUUID();
    const v3=(await patch(v2,{status:'done',request_id})).json<Followup>();
    expect(v3).toMatchObject({status:'done',version:3,due_at:moved,completed_at:expect.any(String)});
    expect((await patch(v2,{status:'done',request_id})).json()).toMatchObject({replayed:true,version:3});
    expect((await patch(v3,{status:'open'})).json()).toMatchObject({status:'open',version:4,due_at:moved,completed_at:null});
    expect(await h.store.getFollowup(other.id)).toEqual(other);
    expect((await h.store.getCustomer360(a.id)).followups).toHaveLength(1);
  });

  it('applies at most one edit from two tabs and rejects an undo against a newer record',async()=>{
    const c=await person();
    const task=await h.store.upsertFollowup({customer_id:c.id,title:'回电',crm_only:true,due_at:when},actor);
    const race=await Promise.all([patch(task,{due_at:moved}),patch(task,{due_at:day})]);
    expect(race.map(r=>r.statusCode).sort()).toEqual([200,409]);
    const current=await h.store.getFollowup(task.id);
    expect([moved,day]).toContain(current.due_at);
    const done=(await patch(current,{status:'done'})).json<Followup>();
    const newer=(await patch(done,{notes:'另一页补充'})).json<Followup>();
    expect((await patch(done,{status:'open'})).statusCode).toBe(409);
    expect(await h.store.getFollowup(task.id)).toEqual(newer);
  });

  it.each([when,day])('retains the call and a single callback for %s after a lost response',async due_at=>{
    const c=await person(),path='customers/'+c.id+'/call-results';
    const request={request_id:randomUUID(),call:{occurred_at:new Date(Date.now()-3600000).toISOString(),
      summary:'按客户原话约下次回电',outcome:'connected',source_call_id:randomUUID()},members:[],
      next:{kind:'new',title:'回电',action_type:'call',due_at}};
    const first=await post(path,request);
    expect([200,201],first.body).toContain(first.statusCode);
    const {interaction,followup}=first.json();
    expect(followup).toMatchObject({due_at,customer_id:c.id,interaction_id:interaction.id});
    const replay=await post(path,request);
    expect(replay.json()).toMatchObject({replayed:true,interaction:{id:interaction.id},followup:{id:followup.id,due_at}});
    const detail=await h.store.getCustomer360(c.id);
    expect(detail.interactions).toHaveLength(1);
    expect(detail.followups).toHaveLength(1);
    expect(detail.followup_links).toMatchObject([{interaction_id:interaction.id,followup_id:followup.id}]);
  });

  it('allows an initial shortcut binding to be acknowledged once the original has an identifier',async()=>{
    const c=await person(), id='Reminder/'+randomUUID();
    const task=await h.store.upsertFollowup({customer_id:c.id,title:'新提醒的首次配对'},actor);
    const res=await post('sync/reminders/shortcut-ack',{items:[{followup_id:task.id,icloud_reminder_id:id,
      icloud_list_id:list,status:'open'}]});
    expect(res.statusCode,res.body).toBe(200);
    expect(await h.store.getFollowup(task.id)).toMatchObject({icloud_reminder_id:id,status:'open',sync_state:'in_sync'});
  });

  it('prevents CRM writes or shortcut reassignment from settling an unread original',async()=>{
    const {task,changes,row}=await linked();
    native.delete(row.id);
    expect((await patch(task,{title:'不能把已有原件悄悄改成仅 CRM'})).statusCode).toBe(409);
    for(const change of [{status:'done'},{due_at:day},{icloud_reminder_id:null}]){
      expect((await patch(task,change)).statusCode).toBe(409);
      expect((await post('followups',{id:task.id,customer_id:task.customer_id,title:task.title,expected_version:task.version,...change})).statusCode).toBe(409);
    }
    for(const id of [undefined,'wrong']){
      expect((await post('sync/reminders/shortcut-ack',{items:[{followup_id:task.id,icloud_reminder_id:id,status:'done'}]})).statusCode).toBe(409);
    }
    const pre=await post('intake/preview',{text:'仅按原编号完成',items:[{destination:'icloud_reminder',operation:'update',
      target_id:row.id,linked_followup:{id:task.id,version:task.version},status:'done'}]});
    expect(pre.json().items[0].ready).toBe(false);
    expect(await h.store.getFollowup(task.id)).toEqual(task);
    expect(changes).toHaveLength(0);
  });

  it('verifies and replays the same reminder, reopens it, then changes just the deadline',async()=>{
    const {task,changes,row}=await linked();
    const done=await preview(task,{status:'done'});
    expect(changes).toHaveLength(0);
    expect(await confirm(done)).toMatchObject({status:'verified',record_id:row.id,message:expect.stringContaining('完成状态')});
    expect((await confirm(done)).status).toBe('verified');
    const completed=await h.store.getFollowup(task.id);
    expect(completed).toMatchObject({version:2,status:'done',sync_state:'in_sync',due_at:when});
    expect((await patch(completed,{status:'open'})).statusCode).toBe(409);
    expect((await confirm(await preview(completed,{status:'open'}))).status).toBe('verified');
    const opened=await h.store.getFollowup(task.id);
    expect(opened).toMatchObject({status:'open',version:3,completed_at:null});
    expect((await confirm(await preview(opened,{due_at:moved}))).status).toBe('verified');
    expect(await h.store.getFollowup(task.id)).toMatchObject({version:4,status:'open',due_at:moved,priority:'high',
      notes:task.notes,icloud_reminder_id:row.id});
    expect(changes).toHaveLength(3);
    expect(changes[2]).not.toHaveProperty('completed');
    expect(row).toMatchObject({completed:false,due_date:moved});
  });

  it('recovers a lost readback by original ID without sending the action again',async()=>{
    const {task,changes}=await linked(),draft=await preview(task,{status:'done'});
    afterPatch=async()=>{offline=true};
    try {
      expect((await confirm(draft)).status).toBe('needs_review');
      expect((await h.store.getFollowup(task.id)).status).toBe('open');
    } finally {offline=false}
    expect((await reconcile(draft)).json().items[0]).toMatchObject({status:'verified',message:expect.stringContaining('完成状态')});
    expect((await confirm(draft)).status).toBe('verified');
    expect(await h.store.getFollowup(task.id)).toMatchObject({status:'done',version:2});
    expect(changes).toHaveLength(1);
  });

  it('does not claim a full match when CRM already has the requested status and the original differs',async()=>{
    const {task,row,changes}=await linked();
    row.completed=true;
    row.desc='手机上单独修改过的备注';
    const draft=await preview(task,{status:'open'});
    expect(await confirm(draft)).toMatchObject({status:'verified',message:expect.stringContaining('其他字段仍需核对')});
    expect(await h.store.getFollowup(task.id)).toMatchObject({status:'open',sync_state:'conflict',notes:task.notes});
    expect(changes).toHaveLength(1);
  });

  it('reconciles a legacy reopen after the original changed but the readback was lost',async()=>{
    const {task,changes,row}=await linked();
    await confirm(await preview(task,{status:'done'}));
    const done=await h.store.getFollowup(task.id);
    expect(done.status).toBe('done');
    afterPatch=async()=>{offline=true};
    try {
      const result=await h.app.inject({method:'PATCH',url:'/api/v1/followups/'+done.id,
        payload:{status:'open',expected_version:done.version}});
      expect(result.statusCode,result.body).toBe(409);
      expect(row.completed).toBe(false);
      expect((await h.store.getFollowup(task.id)).status).toBe('done');
    } finally {offline=false;afterPatch=undefined}
    const list=await h.app.inject({url:'/api/v1/apple-deliveries?status=needs_review'});
    const entry=list.json().items.find((r:{after:{crm_followup_id?:string}})=>r.after.crm_followup_id===task.id);
    expect(entry).toBeDefined();
    const path='apple-deliveries/'+entry.id+'/reconcile';
    expect((await post(path,{})).json().item.status).toBe('verified');
    const current=await h.store.getFollowup(task.id);
    expect(current).toMatchObject({status:'open',completed_at:null,version:done.version+1,icloud_reminder_id:row.id});
    expect((await post(path,{})).json().item.status).toBe('verified');
    expect(await h.store.getFollowup(task.id)).toEqual(current);
    expect(changes).toHaveLength(2);
  });

  it('blocks changed originals before dispatch and keeps concurrent CRM edits after dispatch',async()=>{
    const {task,row,changes}=await linked(),draft=await preview(task,{status:'done'});
    row.desc='外部刚刚更改';
    expect((await confirm(draft)).status).toBe('blocked');
    expect(changes).toHaveLength(0);
    const fresh=await preview(task,{status:'done'});
    afterPatch=async()=>{await h.store.upsertFollowup({id:task.id,customer_id:task.customer_id,
      notes:'保留并发改动',expected_version:task.version},actor)};
    expect((await confirm(fresh)).status).toBe('needs_review');
    expect((await reconcile(fresh)).json().items[0].status).toBe('needs_review');
    expect((await confirm(fresh)).status).toBe('needs_review');
    expect(changes).toHaveLength(1);
    expect(await h.store.getFollowup(task.id)).toMatchObject({status:'open',notes:'保留并发改动',version:2});
  });

  it('rejects collateral changes and reports any remaining differences after verified actions',async()=>{
    const {task,row,changes}=await linked();
    afterPatch=async()=>{row.due_date=day;row.all_day=true};
    const draft=await preview(task,{status:'done'});
    expect((await confirm(draft)).status).toBe('needs_review');
    expect(await h.store.getFollowup(task.id)).toEqual(task);
    row.due_date=when;row.all_day=false;
    expect((await reconcile(draft)).json().items[0].status).toBe('verified');
    row.desc='外部备注，与 CRM 不同';
    const current=await h.store.getFollowup(task.id);
    const opened=await confirm(await preview(current,{status:'open'}));
    expect(opened).toMatchObject({status:'verified',message:expect.stringContaining('其他字段仍需核对')});
    expect(await h.store.getFollowup(task.id)).toMatchObject({status:'open',sync_state:'conflict',notes:task.notes});
    expect(changes).toHaveLength(2);
  });
});
