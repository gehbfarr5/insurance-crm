import { randomInt, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { type CallResultInput, type CreateCustomerInput, type Customer } from '@insurance-crm/shared';
import { buildApp } from '../app.js';
import { createDbClient } from '../db/client.js';
import { DEMO_IDS } from '../services/seed-demo.js';
import { queryDesk } from '../services/desk.js';
import { validPlan } from '../services/agent-plan.js';

const databaseUrl = process.env.CRM_WORKFLOW_TEST_DATABASE;
const stores = databaseUrl ? ['memory','postgres'] as const : ['memory'] as const;
const actor = {actorType:'human',actorId:'advisor-test',crmOnly:true} as const;
const number = () => '136' + randomInt(1e8).toString().padStart(8,'0');
const call = (time = Date.now()-3600_000):CallResultInput => ({
  request_id:randomUUID(),call:{source_call_id:randomUUID(),occurred_at:new Date(time).toISOString(),outcome:'connected',summary:'核实保障缺口'},members:[],
});

describe.each(stores)('第二批顾问日常操作 · %s',storage=>{
  let h:Awaited<ReturnType<typeof buildApp>>;
  beforeAll(async()=>{h=await buildApp({storage,databaseUrl,authMode:'dev',remindersAutoSyncIntervalSec:0,deliveryIntervalSeconds:0})});
  afterAll(async()=>{await h.close()});
  const send=(url:string,payload:object,method:'POST'|'PATCH'='POST')=>h.app.inject({method,url:'/api/v1'+url,payload});
  const person=async(extra:Partial<CreateCustomerInput>={}):Promise<Customer>=>{
    const result=await h.store.createCustomer({name:'合成第二轮'+randomUUID(),source_type:'manual',primary_phone:number(),...extra},actor);
    if(!result.created) throw new Error('合成号码冲突');
    return result.customer;
  };
  const detail=(c:Customer)=>h.store.getCustomer360(c.id);
  it('C01 拒绝短号与含杂字号码，缺号可建，座机统一，导入不能绕开校验',async()=>{
    for(const primary_phone of ['123','+86 138-xxxx-0000','13800001234转5']){
      expect((await send('/customers',{name:'合成拒绝',primary_phone})).statusCode).toBe(400);
      const item=await h.store.stageImportDraft({source_kind:'excel_upload',normalized_draft:{name:'合成拒绝',primary_phone}},actor);
      await expect(h.store.commitStaging(item.id,actor)).rejects.toThrow(/手机|座机/);
    }
    const c=await person({primary_phone:null});
    expect((await send('/customers/'+c.id,{expected_version:1,primary_phone:'123'},'PATCH')).statusCode).toBe(400);
    expect((await detail(c)).customer).toMatchObject({version:1,primary_phone:null});
    const updated=await h.store.updateCustomer(c.id,{expected_version:1,primary_phone:'+86 (21) 6123-4567'},actor);
    expect(updated.primary_phone).toBe('02161234567');
    expect((await h.store.phoneOwners('0086 21 61234567')).map(x=>x.id)).toContain(c.id);
  });
  it('C01 主号备用号共用先核对、一次只给选中的客户入账，变更归属后旧确认失效',async()=>{
    const phone=number(), a=await person({phones:[{value:'+86 '+phone,label:'work',is_primary:false}]}), b=await person();
    const proof={phone,owner_ids:[a.id]};
    const endpoint='/customers/'+b.id;
    const patch={expected_version:b.version,primary_phone:'0086 '+phone,crm_only:true};
    const lookup=await send('/customers/phone-review',{phone});
    expect(lookup.json()).toEqual({owners:[{name:a.name,id:a.id}]});
    expect((await send('/customers',{name:'合成同号',primary_phone:phone})).statusCode).toBe(409);
    expect((await send(endpoint,patch,'PATCH')).statusCode).toBe(409);
    expect((await send(endpoint,{...patch,shared_phone:proof},'PATCH')).json()).toMatchObject({id:b.id,primary_phone:phone});
    const selected={phone,owner_ids:[a.id,b.id]};
    const input=call();
    const preview={phone,occurred_at:new Date().toISOString(),time_precision:'minute' as const};
    expect(await h.store.previewCallIntake(preview)).toMatchObject({status:'needs_review',reason:'ambiguous_phone_match'});
    expect(await h.store.previewCallIntake({...preview,shared_phone:selected,selected_customer_id:b.id},actor))
      .toMatchObject({status:'ready',customer:{id:b.id}});
    expect((await send(endpoint+'/call-results',input)).json()).toMatchObject({write_state:'not_committed'});
    await expect(h.store.confirmCallResult(b.id,{...input,shared_phone:selected},{...actor,actorType:'agent'})).rejects.toThrow(/共用/);
    const submitted={...input,shared_phone:selected,expected_phone:phone};
    const saved=await h.store.confirmCallResult(b.id,submitted,actor);
    expect((await detail(a)).interactions).toHaveLength(0);
    expect((await detail(b)).interactions.map(i=>i.id)).toEqual([saved.interaction.id]);
    expect((await h.store.listAuditLogs(500)).some(row=>row.entity_id===saved.interaction.id && row.metadata.family_phone_verified)).toBe(true);
    const c=await person({primary_phone:phone,shared_phone:selected});
    expect(c.primary_phone).toBe(phone);
    await expect(h.store.confirmCallResult(b.id,{...call(),shared_phone:selected},actor)).rejects.toThrow(/归属/);
    await expect(h.store.confirmCallResult(b.id,submitted,actor)).resolves.toMatchObject({replayed:true});
    expect((await detail(b)).interactions).toHaveLength(1);
  });
  it('C01 并发改为同一个新号时只有一人无确认写入，旧号不能提交',async()=>{
    const a=await person(), b=await person(), primary_phone=number();
    const result=await Promise.allSettled([a,b].map(c=>h.store.updateCustomer(c.id,{expected_version:c.version,primary_phone},actor)));
    expect(result.filter(x=>x.status==='fulfilled')).toHaveLength(1);
    const [owner]=await h.store.phoneOwners(primary_phone);
    expect(owner).toBeDefined();
    await expect(h.store.confirmCallResult(owner.id,{...call(),expected_phone:number()},actor)).rejects.toThrow(/号码已变化/);
  });
  it('C01 全角备用号参与核对，相同通话编号不能更换已核实的对象或来电原因',async()=>{
    const phone=number();
    const value=[...phone].map(n=>String.fromCharCode(0xff10+Number(n))).join('');
    const c=await person({phones:[{value,label:'other',is_primary:false}],tags:['仅微信']});
    expect(await h.store.phoneOwners(phone)).toEqual([{id:c.id,name:c.name}]);
    for (const key of ['source_call_id','request_id']){
      const data={channel:'phone' as const,occurred_at:new Date(Date.now()-3600_000).toISOString(),
        summary:'核对材料',outcome:'connected' as const,call_reason:'客户主动来电',[key]:randomUUID()};
      const {interaction}=await h.store.logInteraction(c.id,data,actor);
      expect((await h.store.logInteraction(c.id,data,actor)).interaction.id).toBe(interaction.id);
      await expect(h.store.logInteraction(c.id,{...data,call_reason:'档外号码'},actor)).rejects.toThrow(/不同内容/);
    }
    expect((await detail(c)).interactions).toHaveLength(2);
  });
  it('C02 生日更正后保留估龄，筛选和读取均为 43；无生日仍可按估龄筛选',async()=>{
    vi.useFakeTimers({toFake:['Date']});
    try {
      vi.setSystemTime(new Date('2026-12-17T00:03:00+08:00'));
      const c=await person({age_override:34});
      const eligible=async(age:number)=>(await queryDesk(h.store,{query:c.name,min_age:age,max_age:age})).items.map(x=>x.id);
      expect(await eligible(34)).toEqual([c.id]);
      for (const birthday of ['2028-02-29','2026-02-29']) {
        expect((await send('/customers',{name:'生日拒绝',birthday})).statusCode).toBe(400);
        expect((await send('/customers/'+c.id,{birthday,expected_version:1},'PATCH')).statusCode).toBe(400);
        const item=await h.store.stageImportDraft({source_kind:'excel_upload',normalized_draft:{name:'生日拒绝',birthday}},actor);
        await expect(h.store.commitStaging(item.id,actor)).rejects.toThrow(/出生日期/);
      }
      const updated=await h.store.updateCustomer(c.id,{expected_version:1,birthday:'1983-12-17',birthday_source:'manual'},actor);
      expect(updated.age_override).toBe(34);
      expect(await eligible(43)).toEqual([c.id]);
      expect(await eligible(34)).toEqual([]);
      await h.store.updateCustomer(c.id,{expected_version:2,age_override:55},actor);
      expect(await eligible(55)).toEqual([]);
      expect(await eligible(43)).toEqual([c.id]);
    }finally{vi.useRealTimers()}
  });
  it('L01 未来通话在普通、来源、确认与助手入口均不入库，原请求可按真实时间继续',async()=>{
    const c=await person(),path='/customers/'+c.id;
    const occurred_at=new Date(Date.now()+86400_000).toISOString();
    const input={channel:'phone',outcome:'connected',summary:'预约误填',occurred_at};
    for (const payload of [input,{...input,source_call_id:randomUUID()}])
      expect((await send(path+'/interactions',payload)).statusCode).toBe(400);
    const data=call(Date.now()+86400_000);
    data.next={kind:'new',action_type:'call',title:'不应出现',due_at:occurred_at};
    expect((await send(path+'/call-results',data)).statusCode).toBe(400);
    const empty=await detail(c);
    expect(empty.interactions).toEqual([]);
    expect(empty.followups).toEqual([]);
    expect(()=>validPlan({text:'预约误填',call:{occurred_at,source_call_id:randomUUID(),outcome:'connected'}},empty,[],false)).toThrow(/预约/);
    if (!('occurred_at' in data.call)) throw new Error('缺少合成通话');
    data.call.occurred_at=new Date(Date.now()-86400_000).toISOString();
    expect((await send(path+'/call-results',data)).statusCode).toBe(201);
    expect((await detail(c)).interactions).toHaveLength(1);
  });
  it('L01 旧通话的时区表示不影响并发检查，向前更正也更新该场的最近电话',async()=>{
    let customer_id=DEMO_IDS.cust3, campaign_id=DEMO_IDS.campaign1;
    const stamp='2026-11-23T11:20:00+08:00';
    if(storage==='postgres'){
      customer_id=(await person()).id;
      campaign_id=(await h.store.createCampaign({request_id:randomUUID(),name:'历史电话回归'},actor)).id;
      await h.store.updateCampaignMember(campaign_id,customer_id,{stage:'screened_in'},actor);
      await h.store.logInteraction(customer_id,{channel:'phone',outcome:'connected',summary:'历史电话',campaign_id,occurred_at:stamp},actor);
      const {pool}=createDbClient(databaseUrl!);
      try {
        await pool.query('UPDATE campaign_members SET last_call_at=$1,call_attempts=1 WHERE campaign_id=$2 AND customer_id=$3',
          [stamp,campaign_id,customer_id]);
      } finally { await pool.end(); }
    }
    const member=async()=>(await h.store.listCampaigns()).find(c=>c.id===campaign_id)!.members.find(m=>m.customer_id===customer_id)!;
    const original=(await h.store.getCustomer360(customer_id)).interactions.find(i=>i.channel==='phone'&&i.campaign_id===campaign_id)!;
    const before=await member();
    expect(Date.parse(before.last_call_at!)).toEqual(Date.parse(stamp));
    const path='/interactions/'+original.id+'/correct-time';
    const input={request_id:randomUUID(),customer_id,expected_occurred_at:stamp,
      occurred_at:'2026-11-23T03:16:00.000Z',reason:'电话记录核实早四分钟'};
    expect((await send(path,input)).statusCode).toBe(200);
    expect((await send(path,{...input,expected_occurred_at:new Date(stamp).toISOString()})).statusCode).toBe(200);
    expect(before.call_attempts).toBe(1);
    const updated=await member();
    expect(Date.parse(updated.updated_at)).toBeGreaterThan(Date.parse(before.updated_at));
    expect(updated).toEqual({...before,last_call_at:input.occurred_at,updated_at:updated.updated_at});
    expect((await send(path,{...input,request_id:randomUUID()})).statusCode).toBe(409);
  });
  it('L01 原通话核对客户和时间后更正，保留补充、审计和来源，重放只写一次',async()=>{
    const c=await person(), other=await person();
    const original=(await h.store.confirmCallResult(c.id,call(),actor)).interaction;
    const path='/interactions/'+original.id+'/correct-time';
    const input={request_id:randomUUID(),customer_id:c.id,expected_occurred_at:original.occurred_at,
      occurred_at:new Date(Date.now()-7200_000).toISOString(),reason:'核对手机原记录'};
    expect((await send(path,{...input,customer_id:other.id})).statusCode).toBe(409);
    expect((await send(path,{...input,reason:'  '})).statusCode).toBe(400);
    expect((await send(path,{...input,occurred_at:new Date(Date.now()+86400_000).toISOString()})).statusCode).toBe(400);
    for(let i=0;i<2;i++)expect((await send(path,input)).statusCode).toBe(200);
    expect((await send(path,{...input,request_id:randomUUID()})).statusCode).toBe(409);
    const read=await detail(c);
    expect(read.interactions).toMatchObject([{id:original.id,occurred_at:input.occurred_at,summary:original.summary}]);
    expect(read.interaction_annotations).toMatchObject([{interaction_id:original.id,text:expect.stringContaining(input.reason)}]);
    expect((await h.store.listAuditLogs(500)).filter(r=>r.entity_id===original.id && r.action==='更正实际通话时间'))
      .toMatchObject([{before_state:{occurred_at:original.occurred_at},after_state:{occurred_at:input.occurred_at}}]);
    expect((await queryDesk(h.store,{query:c.name})).items[0]).toMatchObject({call_count:1,last_call_at:input.occurred_at});
  });
  it.each(['仅微信','暂停电话','无号'])('L02 %s 可以说明来源补记，禁止顺带新建电话提醒且不能半写入',async(tag)=>{
    const c=await person(tag==='无号'?{primary_phone:null}:{tags:[tag]});
    const input=call();
    await expect(h.store.confirmCallResult(c.id,input,actor)).rejects.toThrow(/来源/);
    const next={kind:'new',title:'电话回访',action_type:'call',due_at:new Date(Date.now()+86400_000).toISOString()} as const;
    const record={...input,call_reason:'客户主动来电'};
    await expect(h.store.confirmCallResult(c.id,{...record,next},actor)).rejects.toThrow(/跟进方式/);
    await expect(h.store.upsertFollowup({...next,customer_id:c.id},actor)).rejects.toThrow(/跟进方式/);
    expect((await detail(c)).interactions).toEqual([]);
    const saved=await h.store.confirmCallResult(c.id,{...record,next:{...next,action_type:'other',title:'微信跟进'}},actor);
    expect(saved.followup).toMatchObject({action_type:'other',title:'微信跟进',interaction_id:saved.interaction.id});
    expect((await h.store.listAuditLogs(500)).some(row=>row.entity_id===saved.interaction.id && row.metadata.call_reason==='客户主动来电')).toBe(true);
    expect((await detail(c)).followups).toHaveLength(1);
  });
  it('L02 原位转换保留时刻、优先级、备注和原沟通，转换后仍可完成和恢复',async()=>{
    const c=await person(), original=(await h.store.confirmCallResult(c.id,call(),actor)).interaction;
    const due_at=new Date(Date.now()+86400_000).toISOString();
    const saved=await h.store.upsertFollowup({customer_id:c.id,interaction_id:original.id,
      title:'回电 · 核实资料',action_type:'call',due_at,priority:'high',notes:'带清单',crm_only:true},actor);
    await h.store.updateCustomer(c.id,{expected_version:c.version,tags:['仅微信']},actor);
    const item=(await h.store.listFollowups({customer_id:c.id,withCustomer:true}))[0]!;
    expect(item.phone_restriction).toContain('仅微信');
    await expect(h.store.confirmCallResult(c.id,{...call(),call_reason:'客户主动来电',
      next:{kind:'existing',id:saved.id,expected_version:saved.version}},actor)).rejects.toThrow(/跟进方式/);
    expect((await detail(c)).interactions).toHaveLength(1);
    const path='/followups/'+saved.id;
    const change={request_id:randomUUID(),expected_version:1,title:'微信跟进 · 核实资料',action_type:'other',destination:'crm_only'};
    expect((await send(path,change,'PATCH')).statusCode).toBe(200);
    expect((await send(path,change,'PATCH')).statusCode).toBe(200);
    expect((await detail(c)).followups).toMatchObject([{id:saved.id,version:2,action_type:'other',title:change.title,
      customer_id:c.id,interaction_id:original.id,due_at,priority:'high',notes:'带清单'}]);
    expect((await send(path,{status:'done',expected_version:2},'PATCH')).statusCode).toBe(200);
    expect((await send(path,{status:'open',expected_version:3},'PATCH')).statusCode).toBe(200);
    expect((await h.store.listAuditLogs(500)).some(a=>a.entity_id===saved.id&&a.action==='更改待办跟进方式')).toBe(true);
  });
});
