import { randomInt, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { AgentPlan, AgentProposal, Customer } from '@insurance-crm/shared';
import type { Pool } from 'pg';
import { buildApp } from '../app.js';
import { createDbClient } from '../db/client.js';
import { AgentService, AgentForbiddenError, type AgentScope } from '../services/agent-service.js';
import { ConflictError, NotFoundError, ValidationError } from '../services/store-errors.js';

// PostgreSQL is opt-in, with a dedicated synthetic database. Never use DATABASE_URL.
const databaseUrl=process.env.CRM_AGENT_TEST_DATABASE;
const stores=databaseUrl ? ['memory','postgres'] as const : ['memory'] as const;
const phone=()=>'139'+String(randomInt(100_000_000)).padStart(8,'0');
const call=()=>({source_call_id:randomUUID(),occurred_at:'2026-11-14T12:00:00+08:00',outcome:'connected' as const});
const confirmation=(p:AgentProposal)=>({revision:p.revision,confirmed:true});

describe.each(stores)('Agent business · %s',storage=>{
  let h:Awaited<ReturnType<typeof buildApp>>;
  let service:AgentService;
  let pool:Pool|undefined;
  const actor={actorType:'human',actorId:'human_'+randomUUID(),crmOnly:true} as const;
  const human:AgentScope={connection:'web',advisor:actor.actorId,external:false};
  const agent=(...customerIds:string[]):AgentScope=>({...human,external:true,customerIds,connection:'demo'});
  beforeAll(async()=>{
    h=await buildApp({storage,databaseUrl,authMode:'dev',remindersAutoSyncIntervalSec:0,deliveryIntervalSeconds:0});
    if(storage==='postgres')pool=createDbClient(databaseUrl!).pool;
    service=new AgentService(h.store,pool);
  });
  afterAll(async()=>{await pool?.end();await h?.close();});
  const otherDevice=()=>new AgentService(h.store,pool);
  const customer=async(prefix='合成',tags:string[]=[],address='合成北区某小区')=>{
    const result=await h.store.createCustomer({name:prefix+randomUUID(),source_type:'manual',
      primary_phone:phone(),tags,address,manual_summary:'保密资料'},actor);
    if(!result.created)throw new Error('Expected a new synthetic customer');
    return result.customer;
  };
  const task=(customer_id:string,due_at='2026-12-18')=>h.store.upsertFollowup({
    customer_id,due_at,title:'原待办保密标题',crm_only:true},actor);
  const event=()=>h.store.createCampaign({name:'合成私有场次',request_id:randomUUID()},actor);
  const select=async(c:Customer,s=agent(c.id))=>
    (await service.call(s,'find_customers',{query:c.name})).items[0]!.selection_id;
  const propose=async(c:Customer,plan:AgentPlan,s=agent(c.id))=>
    service.call(s,'propose_followup',{request_id:randomUUID(),selection_id:await select(c,s),...plan});

  it('limits masked matches, enforces customer/connection scope and invalidates stale selections',async()=>{
    const prefix='林'+randomUUID();
    const records=await Promise.all(Array.from({length:7},()=>customer(prefix)));
    const scope=agent(...records.map(c=>c.id));
    const found=await service.call(scope,'find_customers',{query:prefix});
    expect(found.total).toBe(7);
    expect(found.items).toHaveLength(5);
    expect(found.items[0]).toMatchObject({name:'林＊＊'});
    expect(found.items[0]).not.toHaveProperty('customer_id');
    const c=records[0]!;
    expect((await service.call(agent(),'find_customers',{query:prefix})).total).toBe(0);
    await expect(service.call(scope,'find_customers',{})).rejects.toThrow();
    await expect(service.call(scope,'find_customers',{query:c.primary_phone})).rejects.toThrow(ValidationError);
    await expect(service.call(scope,'find_customers',{customer_id:c.id})).rejects.toThrow(ValidationError);
    const own=await service.call(human,'find_customers',{customer_id:c.id});
    expect(own.items[0]).toMatchObject({customer_id:c.id,name:c.name});
    const {selection_id}=(await service.call(agent(c.id),'find_customers',{query:c.primary_phone!.slice(-4)})).items[0]!;
    for(const other of [agent(records[1]!.id),{...scope,connection:'other'},{...scope,advisor:'other'},human]){
      await expect(service.call(other,'customer_brief',{selection_id})).rejects.toThrow(NotFoundError);
    }
    const pending=await propose(c,{text:'建议正文'});
    await h.store.updateCustomer(c.id,{expected_version:c.version,primary_phone:phone()},actor);
    await expect(service.call(scope,'customer_brief',{selection_id})).rejects.toThrow(ConflictError);
    expect((await service.preview(human,pending.proposal_id)).status).toBe('needs_input');
  });

  it('separates last attempt, last actual contact, related events and bounded open commitments',async()=>{
    const c=await customer(), paused=await customer('停',['暂停电话']), south=await customer('南',[],'合成南区');
    const scope=agent(c.id,paused.id,south.id);
    await h.store.logInteraction(c.id,{channel:'phone',summary:'秘密原话',outcome:'connected',occurred_at:'2026-11-01T02:00:00Z'},actor);
    await h.store.logInteraction(c.id,{channel:'phone',summary:'未接原话',outcome:'no_answer',occurred_at:'2026-11-02T02:00:00Z'},actor);
    const e=await event(),other=await event();
    await h.store.updateCampaignMember(e.id,c.id,{stage:'invited'},actor);
    await task(c.id,'2026-12-17T16:00:00Z');
    await task(c.id,'2026-12-18T16:00:00Z');
    await task(paused.id);
    await task(south.id);
    const brief=await service.call(scope,'customer_brief',{selection_id:await select(c,scope)});
    expect(brief).toMatchObject({last_attempt:{outcome:'no_answer'},last_contact:{outcome:'connected'}});
    expect(brief.campaigns.map(x=>x.campaign_id)).toEqual([e.id]);
    expect(brief.followups).toHaveLength(2);
    const web=await service.call(human,'customer_brief',{selection_id:await select(c,human)});
    expect(web.last_contact?.summary).toBe('秘密原话');
    expect(web.campaigns.find(x=>x.campaign_id===other.id)?.related).toBe(false);
    const range={from:'2026-12-18',through:'2026-12-18',address_query:'北区'};
    const open=await service.call(scope,'open_followups',{...range,action_type:'call',exclude_paused:true});
    expect(open.total).toBe(1);
    expect(open.items[0]).toMatchObject({status:'open',source:'crm'});
    expect(open.items[0]).not.toHaveProperty('customer_id');
    expect(open.items[0]).not.toHaveProperty('phone_restriction');
    const internal=await service.call(human,'open_followups',range);
    expect(internal.items.find(row=>row.customer_id===paused.id)?.phone_restriction).toContain('暂停电话');
    expect(internal.items.find(row=>row.customer_id===c.id)?.phone_last4).toBe(c.primary_phone?.slice(-4));
    expect((await service.call(scope,'open_followups',range)).total).toBe(2);
    expect((await service.call(scope,'open_followups',{...range,address_query:undefined})).total).toBe(3);
    expect((await service.call(scope,'open_followups',{selection_id:brief.selection_id,address_query:'南区'})).total).toBe(0);
    await expect(service.call(scope,'open_followups',{...range,through:'2027-01-18'})).rejects.toThrow();
    for(const secret of [c.id,c.primary_phone!,c.name,'某小区','原话','私有场次','保密']){
      expect(JSON.stringify({brief,open})).not.toContain(secret);
    }
  });

  it('binds selections, request replay and receipt visibility to the same authorization grant',async()=>{
    const c=await customer();
    const s={...agent(c.id),grant:'original-synthetic-grant'};
    const replacement={...s,grant:'replacement-synthetic-grant'};
    const selection_id=await select(c,s);
    const args={selection_id,request_id:randomUUID(),text:'授权复核'};
    const {proposal_id}=await otherDevice().call(s,'propose_followup',args);
    await expect(service.call(replacement,'customer_brief',{selection_id})).rejects.toThrow(NotFoundError);
    await expect(service.call(replacement,'propose_followup',args)).rejects.toThrow(NotFoundError);
    await expect(service.call(replacement,'proposal_status',{proposal_id})).rejects.toThrow(NotFoundError);
    const review=await service.preview(human,proposal_id);
    expect(review.status).toBe('ready');
    expect(JSON.stringify([review,await service.list(human)])).not.toContain(s.grant);
    await expect(service.pendingCount(s)).rejects.toThrow(AgentForbiddenError);
    await propose(c,{text:'顾问的本地建议'},human);
    expect(await otherDevice().pendingCount({...human,customerIds:[c.id]}))
      .toEqual({count:2,by_source:{internal:1,external:1}});
    expect(await service.pendingCount({...human,customerIds:[]})).toEqual({count:0,by_source:{internal:0,external:0}});
  });

  it('resumes an interrupted preview after reselecting the same person, including after the first selection expires',async()=>{
    const c=await customer(),other=await customer();
    const original={selection_id:await select(c,human),request_id:randomUUID(),text:'提交原件',
      call:call(),next:{kind:'new',title:'约定回电',due_at:'2026-12-21'}};
    const {proposal_id}=await service.call(human,'propose_followup',original);
    const revised=await service.preview(human,proposal_id,{revision:1,edit:{
      text:'核对后修改',call:original.call,next:original.next,
    }});
    vi.useFakeTimers({toFake:['Date']});
    try{
      vi.setSystemTime(Date.now()+16*60_000);
      await expect(service.call(human,'customer_brief',{selection_id:original.selection_id})).rejects.toThrow(NotFoundError);
      const refreshed={...original,selection_id:await select(c,human)};
      for(const input of [original,refreshed]){
        expect(await otherDevice().call(human,'propose_followup',input)).toMatchObject({proposal_id,status:'ready'});
      }
      await expect(service.call(human,'propose_followup',{...refreshed,selection_id:await select(other,human)}))
        .rejects.toThrow(ConflictError);
      await expect(service.call(human,'propose_followup',{...refreshed,text:revised.plan.text})).rejects.toThrow(ConflictError);
      await expect(service.call(human,'propose_followup',{...refreshed,next:{...original.next,due_at:'2026-12-22'}}))
        .rejects.toThrow(ConflictError);
      expect((await service.list(human)).filter(row=>row.customer_id===c.id)).toHaveLength(1);
      expect((await h.store.getCustomer360(c.id)).interactions).toHaveLength(0);
      await service.confirm(human,proposal_id,confirmation(revised));
      expect(await otherDevice().call(human,'propose_followup',original)).toMatchObject({proposal_id,status:'verified'});
      expect((await h.store.getCustomer360(c.id)).interactions.map(row=>row.summary)).toEqual(['核对后修改']);
    }finally{vi.useRealTimers();}
  });

  it('coalesces concurrent deliveries from renewed selections on the same connection',async()=>{
    const c=await customer(),s=agent(c.id);
    const args={request_id:randomUUID(),text:'相同建议'};
    const selections=await Promise.all([select(c,s),select(c,s)]);
    const results=await Promise.all(selections.map(selection_id=>
      otherDevice().call(s,'propose_followup',{...args,selection_id})));
    expect(results[0]).toEqual(results[1]);
    expect((await service.list(human)).filter(row=>row.customer_id===c.id)).toHaveLength(1);
    const foreign=await select(c,{...s,connection:'separate'});
    await expect(service.call(s,'propose_followup',{...args,selection_id:foreign})).rejects.toThrow(NotFoundError);
  });

  it('finds the last effective contact before a full page of missed calls, from both entry points',async()=>{
    const c=await customer();
    const {interaction}=await h.store.logInteraction(c.id,{channel:'wechat',outcome:'connected',
      summary:'私有原话',occurred_at:'2026-09-10T04:00:00Z'},actor);
    for(let i=0;i<21;i++)await h.store.logInteraction(c.id,{channel:'phone',outcome:'no_answer',
      summary:'未接原话',occurred_at:new Date(Date.UTC(2026,9,i+1,5)).toISOString()},actor);
    for(const scope of [human,agent(c.id)]){
      const brief=await service.call(scope,'customer_brief',{selection_id:await select(c,scope)});
      expect(brief.last_contact).toMatchObject({id:interaction.id,channel:'wechat',outcome:'connected'});
      expect(brief.last_attempt?.outcome).toBe('no_answer');
      expect(brief.coverage).toContain('22 条');
      if(scope.external)expect(JSON.stringify(brief)).not.toContain('原话');
    }
  });

  it('cannot save two competing suggestions for the same minute or the same new commitment',async()=>{
    for(const recordCall of [true,false]){
      const c=await customer();
      const make=async()=>{
        const {proposal_id}=await propose(c,{text:'约好周末',...(recordCall?{call:call()}:{
          next:{kind:'new',title:'拜访',action_type:'visit',due_at:'2026-12-20'},
        })});
        return service.preview(human,proposal_id);
      };
      const plans=await Promise.all([make(),make()]);
      const results=await Promise.allSettled(plans.map(p=>otherDevice().confirm(human,p.proposal_id,confirmation(p))));
      expect(results.filter(r=>r.status==='fulfilled' && r.value.status==='verified')).toHaveLength(1);
      expect(results.filter(r=>r.status==='rejected' && r.reason instanceof ConflictError)).toHaveLength(1);
      const second=plans[results.findIndex(r=>r.status==='rejected')]!;
      await expect(service.confirm(human,second.proposal_id,confirmation(second))).rejects.toThrow(ConflictError);
      expect((await service.preview(human,second.proposal_id)).status).toBe('needs_input');
      const d=await h.store.getCustomer360(c.id);
      expect(d.interactions).toHaveLength(1);
      expect(d.followups).toHaveLength(recordCall?0:1);
    }
  });

  it('accepts ten deliveries once, requires advisor preview and commits one call, two replies and no duplicate task',async()=>{
    const c=await customer(),s=agent(c.id), a=await event(),b=await event(),original=await task(c.id);
    for(const e of [a,b])await h.store.updateCampaignMember(e.id,c.id,{stage:'screened_in'},actor);
    const input={selection_id:await select(c,s),request_id:randomUUID(),text:'原话保密',call:call(),
      members:[{campaign_id:a.id,reply:'accepted'},{campaign_id:b.id,reply:'tentative'}],
      next:{kind:'existing',id:original.id}};
    const responses=await Promise.all(Array.from({length:10},()=>service.call(s,'propose_followup',input)));
    const {proposal_id}=responses[0]!;
    expect(new Set(responses.map(item=>item.proposal_id)).size).toBe(1);
    expect((await service.list(human)).filter(x=>x.proposal_id===proposal_id)).toHaveLength(1);
    await expect(service.call(s,'propose_followup',{...input,text:'different'})).rejects.toThrow(ConflictError);
    await expect(service.list(s)).rejects.toThrow(AgentForbiddenError);
    await expect(service.preview(s,proposal_id)).rejects.toThrow(AgentForbiddenError);
    await expect(service.preview({...human,advisor:'other'},proposal_id)).rejects.toThrow(NotFoundError);
    await expect(service.call({...s,connection:'other'},'proposal_status',{proposal_id})).rejects.toThrow(NotFoundError);
    await expect(service.call(agent(),'proposal_status',{proposal_id})).rejects.toThrow(NotFoundError);
    await expect(service.confirm(human,proposal_id,{revision:1,confirmed:true})).rejects.toThrow(ConflictError);
    const p=await otherDevice().preview(human,proposal_id);
    expect(p.status).toBe('ready');
    await expect(service.confirm(s,proposal_id,confirmation(p))).rejects.toThrow(AgentForbiddenError);
    await expect(service.confirm(human,proposal_id,{revision:p.revision})).rejects.toThrow();
    expect((await h.store.getCustomer360(c.id)).interactions).toHaveLength(0);
    const confirm=()=>otherDevice().confirm(human,proposal_id,confirmation(p));
    const attempts=await Promise.allSettled([confirm(),confirm()]);
    expect(attempts.some(x=>x.status==='fulfilled' && x.value.status==='verified')).toBe(true);
    for(const x of attempts)if(x.status==='rejected')expect(x.reason).toBeInstanceOf(ConflictError);
    const saved=await confirm();
    expect(saved.results.map(x=>x.kind)).toEqual(['call','campaign','campaign','task']);
    const status=await otherDevice().call(s,'proposal_status',{proposal_id});
    expect(status.status).toBe('verified');
    expect(JSON.stringify(status)).not.toContain(original.id);
    expect(JSON.stringify(status)).not.toContain('保密');
    const detail=await h.store.getCustomer360(c.id);
    expect(detail.interactions).toHaveLength(1);
    expect(detail.interactions[0]).toMatchObject({external_sync_allowed:false,recorded_by_actor:actor.actorId});
    expect(detail.followups.map(x=>x.id)).toEqual([original.id]);
    expect(detail.call_links).toHaveLength(2);
    const events=await h.store.listCampaigns();
    for(const m of input.members){
      const member=events.find(x=>x.id===m.campaign_id)!.members[0]!;
      expect(member).toMatchObject({call_attempts:1,invite_reply:m.reply});
      expect(member.attendance).toBeUndefined();
    }
  });

  it('blocks cross-customer tasks, unknown events, attendance fields and unsupported choices before submission',async()=>{
    const c=await customer(),s=agent(c.id),wrong=await task((await customer()).id),unrelated=await event();
    const input={selection_id:await select(c,s),request_id:randomUUID(),text:'原话',call:call()};
    for(const extra of [{next:{kind:'existing',id:wrong.id}}, {members:[{campaign_id:unrelated.id,reply:'accepted'}]},
      {attendance:'attended'},{call:{...input.call,interaction_id:randomUUID()}}]){
      await expect(service.call(s,'propose_followup',{...input,...extra})).rejects.toThrow();
    }
    expect((await h.store.getCustomer360(c.id)).interactions).toHaveLength(0);
  });

  it('preserves original text and records an explicitly chosen same-minute call as an annotation only',async()=>{
    const c=await customer();
    const {interaction}=await h.store.logInteraction(c.id,{channel:'phone',summary:'旧原话',outcome:'connected',
      occurred_at:'2026-11-14T04:00:33Z',source_call_id:randomUUID()},actor);
    const {proposal_id}=await propose(c,{text:'外部建议',call:call()});
    const p=await service.preview(human,proposal_id);
    expect(p.status).toBe('needs_input');
    expect(p.candidates?.map(i=>i.id)).toEqual([interaction.id]);
    const review=await service.preview(human,proposal_id,{revision:p.revision,edit:{
      ...p.plan,text:'人工订正',call:{...p.plan.call,interaction_id:interaction.id},
    }});
    expect(review.status).toBe('ready');
    expect(review.original.text).toBe('外部建议');
    await expect(service.confirm(human,proposal_id,confirmation(p))).rejects.toThrow(ConflictError);
    const result=await service.confirm(human,proposal_id,confirmation(review));
    expect(result.status).toBe('verified');
    expect(result.results.map(x=>x.kind)).toEqual(['call','annotation']);
    const after=await h.store.getCustomer360(c.id);
    expect(after.interactions.map(x=>x.summary)).toEqual(['旧原话']);
    expect(after.interaction_annotations.map(x=>x.text)).toEqual(['人工订正']);
    expect(after.followups).toHaveLength(0);
  });

  it('creates no task by inference and validates stale or duplicate task proposals before writing',async()=>{
    const c=await customer();
    const first=await propose(c,{text:'下次再说',call:call()});
    const initial=await service.preview(human,first.proposal_id);
    expect((await service.confirm(human,first.proposal_id,confirmation(initial))).status).toBe('verified');
    expect((await h.store.getCustomer360(c.id)).followups).toHaveLength(0);
    const plan:AgentPlan={text:'合成备忘',next:{kind:'new',title:'回电',due_at:'2026-12-20'}};
    const {proposal_id}=await propose(c,plan,human);
    const p=await service.preview(human,proposal_id);
    const done=await service.confirm(human,proposal_id,confirmation(p));
    expect(done.status).toBe('verified');
    const detail=await h.store.getCustomer360(c.id);
    expect(detail.followups).toHaveLength(1);
    const t=detail.followups[0]!;
    expect(t).toMatchObject({title:'回电',due_at:'2026-12-20',external_sync_allowed:false,interaction_id:done.results[0]!.id});
    expect((await service.preview(human,(await propose(c,plan)).proposal_id)).status).toBe('needs_input');
    const changed=await propose(c,{text:'改期',next:{kind:'reschedule',id:t.id,due_at:'2026-12-21'}});
    const view=await service.preview(human,changed.proposal_id);
    await h.store.upsertFollowup({customer_id:c.id,id:t.id,expected_version:t.version,due_at:'2026-12-22'},actor);
    await expect(service.confirm(human,changed.proposal_id,confirmation(view))).rejects.toThrow(ConflictError);
    const fresh=await service.preview(human,changed.proposal_id);
    expect(fresh.revision).toBeGreaterThan(view.revision);
    expect((await h.store.listMemos({customer_id:c.id})).map(m=>m.body)).toEqual(['合成备忘']);
  });

  it('registers one new commitment for a new call, including date-only deadlines',async()=>{
    const c=await customer();
    const {proposal_id}=await propose(c,{text:'确认周六',call:call(),next:{kind:'new',title:'客户回电',due_at:'2026-12-18'}});
    const p=await service.preview(human,proposal_id);
    const result=await service.confirm(human,proposal_id,confirmation(p));
    expect(result.status).toBe('verified');
    const after=await h.store.getCustomer360(c.id);
    expect(after.followups).toHaveLength(1);
    expect(after.followups[0]).toMatchObject({title:'客户回电',due_at:'2026-12-18',external_sync_allowed:false});
    expect(after.pending_jobs).toHaveLength(0);
  });

  it('shows partial results for interrupted rescheduling, then verifies by original receipt without double writes',async()=>{
    const c=await customer(), t=await task(c.id);
    const {proposal_id}=await propose(c,{text:'约好改期',call:call(),next:{kind:'reschedule',id:t.id,due_at:'2026-12-21'}});
    const p=await service.preview(human,proposal_id);
    const write=h.store.upsertFollowup.bind(h.store);
    const spy=vi.spyOn(h.store,'upsertFollowup').mockImplementationOnce(async(...args)=>{
      await write(...args);
      throw new Error('模拟响应中断');
    });
    try{
      const interrupted=await service.confirm(human,proposal_id,confirmation(p));
      expect(interrupted.status).toBe('partial');
      expect(interrupted.results.map(x=>[x.kind,x.status])).toEqual([
        ['call','verified'],['task','verified'],['reschedule','needs_review'],
      ]);
    }finally{spy.mockRestore();}
    const result=await otherDevice().confirm(human,proposal_id,confirmation(p));
    expect(result.status).toBe('verified');
    const after=await h.store.getCustomer360(c.id);
    expect(after.interactions).toHaveLength(1);
    expect(after.followups).toHaveLength(1);
    expect(after.followups[0]).toMatchObject({id:t.id,version:t.version+1,due_at:'2026-12-21'});
  });

  it('rejects and expires unclaimed suggestions without writes or leaking a review reason',async()=>{
    const c=await customer(),s=agent(c.id);
    const id=(await propose(c,{text:'不同意此项'})).proposal_id;
    await service.reject(human,id,{revision:1,reason:'私人备注'});
    const status=await service.call(s,'proposal_status',{proposal_id:id});
    expect(status.status).toBe('rejected');
    expect(JSON.stringify(status)).not.toContain('私人备注');
    await expect(service.confirm(human,id,{confirmed:true,revision:1})).rejects.toThrow(ConflictError);
    const selection_id=await select(c,s);
    const {proposal_id}=await propose(c,{text:'即将失效'});
    const p=await service.preview(human,proposal_id);
    vi.useFakeTimers({toFake:['Date']});
    try{
      vi.setSystemTime(Date.now()+16*60_000);
      await expect(service.call(s,'customer_brief',{selection_id})).rejects.toThrow(NotFoundError);
      vi.setSystemTime(Date.now()+7*86400_000);
      expect((await service.call(s,'proposal_status',{proposal_id})).status).toBe('expired');
      await expect(service.confirm(human,proposal_id,confirmation(p))).rejects.toThrow(ConflictError);
    }finally{vi.useRealTimers();}
    expect((await h.store.getCustomer360(c.id)).interactions).toHaveLength(0);
  });
});
