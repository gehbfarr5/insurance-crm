import {randomUUID} from 'node:crypto';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {buildApp, type BuildAppOptions} from '../app.js';
import {configuredIntakeModel, configuredJsonPrompt} from '../services/intake-model.js';
import {DEMO_IDS} from '../services/seed-demo.js';

const keys={human_a:randomUUID(),human_b:randomUUID(),agent:randomUUID()};
const counts=(internal:number,external:number)=>({count:internal+external,by_source:{internal,external}});
const sessions:Awaited<ReturnType<typeof buildApp>>[]=[];
afterEach(async()=>{
  while(sessions.length)await sessions.pop()!.close();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

async function setup(options:BuildAppOptions={}) {
  const h=await buildApp({storage:'memory',authMode:'bearer',agentKeys:keys,deliveryIntervalSeconds:0,...options});
  sessions.push(h);
  const send=(path:string,payload?:object,token=keys.human_a)=>h.app.inject({
    url:'/api/v1/'+path,method:payload?'POST':'GET',payload,headers:token?{authorization:'Bearer '+token}:{},
  });
  const route=(text:string,extra:object={},token=keys.human_a)=>send('assistant/route',{text,provider:'codex',...extra},token);
  return {...h,send,route};
}

describe('home Agent routing',()=>{
  it('requires an advisor and an explicit provider, and rejects unsupported requests before sending any text',async()=>{
    const prompt=vi.fn();
    const {route,send}=await setup({todayQueryPrompt:prompt});
    expect((await route('测试',{},'')).statusCode).toBe(401);
    expect((await route('测试',{},keys.agent)).statusCode).toBe(403);
    expect((await send('assistant/pending-count',undefined,keys.agent)).statusCode).toBe(403);
    for(const body of [{text:'测试'},{provider:'manual',text:'原话'},{provider:'codex',text:' '.repeat(5)},
      {provider:'codex',text:'原话',confirmed:true},{provider:'codex',text:'原话',customer_id:'not-an-id'},
      {provider:'codex',text:'字'.repeat(16001)}]){
      expect((await send('assistant/route',body)).statusCode).toBe(400);
    }
    expect(prompt).not.toHaveBeenCalled();
  });

  it('uses a single model interpretation per read and only trusts actual CRM and calendar results',async()=>{
    const choices=[
      {kind:'customer',query:'林先生'},
      {kind:'due',from:'2026-12-16',through:'2026-12-17',action_type:'call',address_query:'白云',exclude_paused:true},
      {kind:'calendar',from:'2026-12-16',through:'2026-12-16'},
      {kind:'screening',filters:{address_query:'模拟市'}},
      {kind:'clarify',question:'想查哪天？'},
    ];
    const list=vi.fn(async()=>[]);
    let next=0;
    const prompt=vi.fn(async()=>JSON.stringify(choices[next++]));
    const {route,store}=await setup({todayQueryPrompt:prompt,workCalendar:{list,get:vi.fn(),update:vi.fn()}});
    expect((await route('林先生最后一次接通是什么时候？')).json()).toEqual(choices[0]);
    expect((await route('16 日到 17 日白云区要回电的谁，排除暂停电话')).json()).toEqual(choices[1]);
    expect((await route('16 日有什么安排')).json()).toMatchObject({...choices[2],calendar:{status:'ready',items:[]}});
    expect(list).toHaveBeenCalledWith('2026-12-15T16:00:00.000Z','2026-12-16T16:00:00.000Z');
    const result=(await route('筛模拟市的客户')).json();
    expect(result).toMatchObject({...choices[3],total:expect.any(Number),selection_key:expect.any(String)});
    expect(result.items.length).toBeGreaterThan(0);
    expect(result.items[0]).not.toHaveProperty('primary_phone');
    expect((await route('查查')).json()).toEqual(choices[4]);
    expect(prompt).toHaveBeenCalledTimes(choices.length);
    expect(await store.listMemos()).toEqual([]);
  });

  it('merges only changed due filters and allows an explicit reset without leaking the result list',async()=>{
    const prompt=vi.fn();
    const {route}=await setup({todayQueryPrompt:prompt});
    const dates={from:'2026-12-15',through:'2026-12-21'};
    const current={...dates,action_type:'call',address_query:'城南',exclude_paused:false};
    const refine=async(text:string,patch:object)=>{
      prompt.mockResolvedValueOnce(JSON.stringify({kind:'due',...patch}));
      return (await route(text,{due_context:current})).json();
    };
    expect(await refine('再排除暂停电话的',{exclude_paused:true})).toEqual({kind:'due',...current,exclude_paused:true});
    expect(prompt.mock.calls[0][0]).toContain('当前条件为 ');
    expect(JSON.parse(prompt.mock.calls[0][0].split('当前条件为 ')[1])).toEqual(current);
    expect(prompt.mock.calls[0][1]).toBe('再排除暂停电话的');
    const change={from:'2026-12-16',through:'2026-12-16',address_query:'城北',action_type:'visit'};
    expect(await refine('换成 16 日住城北的拜访',change)).toEqual({kind:'due',...current,...change});
    expect(await refine('不限地区和服务类型',{address_query:null,action_type:null})).toEqual({kind:'due',...dates,exclude_paused:false});
    expect(prompt).toHaveBeenCalledTimes(3);
  });

  it('confines a due refinement to due or clarification and rejects IDs, lists and invalid contexts',async()=>{
    const prompt=vi.fn();
    const list=vi.fn();
    const {route,store}=await setup({todayQueryPrompt:prompt,workCalendar:{list,get:vi.fn(),update:vi.fn()}});
    const dates={from:'2026-12-01',through:'2026-12-31'};
    const refine=()=>route('再看看',{due_context:dates});
    for(const extra of [{selection_id:randomUUID()},{items:[]},{from:'2026-11-30'},{through:'2026-11-30'},{action_type:'invalid'}]){
      expect((await route('再看看',{due_context:{...dates,...extra}})).statusCode).toBe(400);
    }
    expect((await route('再看看',{due_context:dates,customer_id:DEMO_IDS.cust1})).statusCode).toBe(400);
    expect(prompt).not.toHaveBeenCalled();
    const question={kind:'clarify',question:'请补充待办日期。'};
    prompt.mockResolvedValueOnce(JSON.stringify(question));
    expect((await refine()).json()).toEqual(question);
    for(const output of [
      {kind:'intake',draft:{items:[{destination:'crm_work_memo',body:'不应生成'}]}},
      {kind:'calendar',...dates}, {kind:'follow',suggestion:{replies:[]}}, {kind:'customer',query:'林女士'},
      {kind:'due',selection_id:randomUUID()}, {kind:'due',address_query:'原话未提及'},
      {kind:'due',from:'2026-12-03'}, {kind:'due',...dates,through:'2027-01-01'},
    ]){
      prompt.mockResolvedValueOnce(JSON.stringify(output));
      expect((await refine()).json()).toMatchObject({kind:'clarify'});
    }
    expect(list).not.toHaveBeenCalled();
    expect(await store.listMemos()).toEqual([]);
  });

  it('preserves the quote and extracts follow-up details without disclosing the selected ID or creating a proposal',async()=>{
    const text='已经接通，周四答应来，周六待定，16 号回电。';
    const suggestion={outcome:'connected',replies:[{event:'周四',reply:'accepted'},{event:'周六',reply:'tentative'}],
      next:{kind:'new',title:'回电',due_at:'2026-12-16'}};
    const prompt=vi.fn(async()=>JSON.stringify({kind:'follow',suggestion}));
    const {route,send}=await setup({todayQueryPrompt:prompt});
    const answer=await route(text,{customer_id:DEMO_IDS.cust1});
    expect(answer.headers['cache-control']).toBe('no-store');
    expect(answer.json()).toEqual({kind:'follow',suggestion:{...suggestion,text}});
    expect(prompt.mock.calls).toEqual([[expect.stringContaining('顾问已选中'),text]]);
    expect(JSON.stringify(prompt.mock.calls)).not.toContain(DEMO_IDS.cust1);
    expect((await send('assistant/pending-count')).json()).toEqual(counts(0,0));
    expect((await route(text+'甲'.repeat(4000))).json()).toMatchObject({kind:'clarify'});
    const long=text.padEnd(4000,'甲');
    prompt.mockResolvedValueOnce(JSON.stringify(suggestion));
    expect((await send('assistant/interpret',{provider:'codex',text:long})).json()).toEqual({...suggestion,text:long});
  });

  it('validates a single model draft with the ordinary planner and only commits after advisor confirmation',async()=>{
    const text='只记工作备忘，正文原样保留：「测试待办。」';
    const prompt=vi.fn(async()=>JSON.stringify({kind:'intake',draft:{items:[{destination:'crm_work_memo',body:'测试待办'}]}}));
    const organize=vi.fn();
    const {route,send,store}=await setup({todayQueryPrompt:prompt,intakeModel:{organize}});
    const {kind,preview}= (await route(text,{customer_id:DEMO_IDS.cust1})).json();
    expect(kind).toBe('intake');
    expect(preview).toMatchObject({text,model_status:'configured',items:[{ready:true,body:'测试待办。'}]});
    expect(preview.items[0]).not.toHaveProperty('customer_id');
    expect(prompt).toHaveBeenCalledOnce();
    expect(organize).not.toHaveBeenCalled();
    expect(await store.listMemos()).toHaveLength(0);
    const args={draft_id:preview.draft_id,revision:preview.revision,item_ids:[preview.items[0].id],confirmed:true};
    expect((await send('intake/confirm',args,keys.agent)).statusCode).toBe(403);
    expect((await send('intake/confirm',args,keys.human_b)).statusCode).toBe(404);
    for(let i=0;i<2;i++)expect((await send('intake/confirm',args)).json().items[0].status).toBe('verified');
    expect((await store.listMemos()).map(row=>row.body)).toEqual(['测试待办。']);
  });

  it('uses only an explicit selection for customer records and accepts a 16,000 character source without truncation',async()=>{
    const text='记到客户时间轴。'.padEnd(16000,'甲');
    const prompt=vi.fn(async()=>JSON.stringify({kind:'intake',draft:{items:[{destination:'crm_timeline',body:'合成记录'}]}}));
    const {route}=await setup({todayQueryPrompt:prompt});
    expect((await route(text)).json().preview.items[0]).toMatchObject({ready:false,message:'请选择原客户'});
    expect((await route(text,{customer_id:DEMO_IDS.cust1})).json().preview.items[0])
      .toMatchObject({ready:true,customer_id:DEMO_IDS.cust1});
    expect(prompt).toHaveBeenCalledWith(expect.any(String),text);
  });

  it('reports invalid output and model failures explicitly, never reinterpreting them as manual work',async()=>{
    const prompt=vi.fn();
    const {route,store,send}=await setup({todayQueryPrompt:prompt});
    for (const output of [
      {kind:'follow',suggestion:{replies:[{event:'周五',reply:'accepted'}]}},
      {kind:'customer',query:'顾问没说的姓名'}, {kind:'customer',customer_id:DEMO_IDS.cust2},
      {kind:'intake',draft:{items:[{destination:'crm_timeline',customer_id:DEMO_IDS.cust2}]}},
      {kind:'intake',draft:{items:[{destination:'apple_note',operation:'delete'}]}},
      {kind:'intake',draft:{items:[]}}, {kind:'screening',filters:{}},
      {kind:'due',from:'2026-12-01',through:'2027-01-01'},
      {kind:'due',from:'2026-12-01',through:'2026-12-01',selection_id:randomUUID()},
      {kind:'calendar',from:'2026-12-01',through:'2026-12-01',calendar:{items:[]}},
      {kind:'confirm',confirmed:true},null,
    ]) {
      prompt.mockResolvedValueOnce(JSON.stringify(output));
      const response=await route('合成原文');
      expect(response.statusCode).toBe(503);
      expect(response.json().message).toContain('重试');
    }
    prompt.mockRejectedValueOnce(new Error('private provider response'));
    const failure=await route('合成原文');
    expect(failure.statusCode).toBe(503);
    expect(failure.body).not.toContain('private');
    expect(await store.listMemos()).toHaveLength(0);
    expect((await send('assistant/proposals')).json()).toEqual({proposals:[]});
  });

  it('counts only this advisor’s actionable proposals, respecting expiry, rejection and authorization',async()=>{
    const {send}=await setup();
    const contact=(await send('assistant/find_customers',{customer_id:DEMO_IDS.cust1})).json().items[0];
    const propose=async()=> (await send('assistant/propose_followup',{
      selection_id:contact.selection_id,request_id:randomUUID(),text:'仅供当前顾问查看',
    })).json();
    const first=await propose();
    await propose();
    const count=async(token=keys.human_a)=>(await send('assistant/pending-count',undefined,token)).json();
    expect(await count()).toEqual(counts(2,0));
    expect(await count(keys.human_b)).toEqual(counts(0,0));
    expect((await send('assistant/proposals/'+first.proposal_id+'/reject',{revision:1})).statusCode).toBe(200);
    expect(await count()).toEqual(counts(1,0));
    vi.spyOn(Date,'now').mockReturnValue(Date.now()+8*86400000);
    expect(await count()).toEqual(counts(0,0));
  });
});

it.runIf(process.env.CRM_AGENT_TEST_DATABASE)('recovers routed drafts and advisor-only pending counts across PostgreSQL connections',async()=>{
  const databaseUrl=process.env.CRM_AGENT_TEST_DATABASE;
  const advisor='human_'+randomUUID();
  const agentKeys={[advisor]:keys.human_a,human_other:keys.human_b};
  const options={databaseUrl,storage:'postgres' as const,agentKeys,remindersAutoSyncIntervalSec:0};
  const text='工作备忘 '+randomUUID();
  const first=await setup({...options,todayQueryPrompt:async()=>JSON.stringify({
    kind:'intake',draft:{items:[{destination:'crm_work_memo',body:text}]},
  })});
  const second=await setup(options);
  const preview=(await first.route(text)).json().preview;
  expect((await second.send('intake/'+preview.draft_id)).json()).toMatchObject({text,model_status:'configured',receipts:[]});
  expect((await second.send('intake/'+preview.draft_id,undefined,keys.human_b)).statusCode).toBe(404);
  const row=await first.store.createCustomer({source_type:'manual',name:'合成'+randomUUID()},
    {actorType:'human',actorId:advisor,crmOnly:true});
  if(!row.created)throw new Error('Expected a synthetic customer');
  const picked=(await first.send('assistant/find_customers',{customer_id:row.customer.id})).json().items[0];
  const proposed=(await first.send('assistant/propose_followup',{
    selection_id:picked.selection_id,text:'合成建议',request_id:randomUUID(),
  })).json();
  expect((await second.send('assistant/pending-count')).json()).toEqual(counts(1,0));
  expect((await second.send('assistant/pending-count',undefined,keys.human_b)).json()).toEqual(counts(0,0));
  expect((await second.send('assistant/proposals/'+proposed.proposal_id+'/reject',{revision:1})).statusCode).toBe(200);
  expect((await first.send('assistant/pending-count')).json()).toEqual(counts(0,0));
});

it('keeps the configured Agent pinned and carries Codex through its own CLI queue for routing and drafting',async()=>{
  vi.stubEnv('CRM_INTAKE_WORKER_TOKEN','worker-test');
  vi.stubEnv('CRM_AGENT_DEFAULT_PROVIDER',undefined);
  vi.stubEnv('CRM_DEEPSEEK_API_KEY','unused-test');
  const network=vi.fn();
  vi.stubGlobal('fetch',network);
  const {route,send,app}=await setup();
  const catalog=async()=> (await send('intake/providers')).json();
  expect((await catalog()).default_provider).toBe('antigravity');
  expect(configuredJsonPrompt()).toBeUndefined();
  expect(configuredIntakeModel()).toBeUndefined();
  expect((await route('未上线的 Codex')).statusCode).toBe(503);
  vi.stubEnv('CRM_AGENT_DEFAULT_PROVIDER','invalid');
  expect((await send('intake/providers')).statusCode).toBe(503);
  expect(configuredJsonPrompt()).toBeUndefined();
  vi.stubEnv('CRM_AGENT_DEFAULT_PROVIDER','codex');
  const worker=(path:string,payload:object)=>app.inject({method:'POST',url:'/intake-worker/v1/'+path,
    headers:{authorization:'Bearer worker-test'},payload});
  expect((await worker('heartbeat',{providers:['codex']})).statusCode).toBe(200);
  const models=await catalog();
  expect(models.default_provider).toBe('codex');
  expect(models.providers).toContainEqual(expect.objectContaining({id:'codex',configured:true,worker_status:'online'}));
  expect(configuredJsonPrompt('antigravity')).toBeUndefined();
  const result=route('查尾号 1001').then(res=>res.json());
  const take=()=>vi.waitFor(async()=>{
    const job=(await worker('claim',{providers:['codex']})).json().job;
    expect(job).not.toBeNull();
    return job;
  });
  const job=await take();
  expect(job.provider).toBe('codex');
  expect(job.instructions).toContain('items 固定为空数组');
  expect((await worker('claim',{providers:['antigravity']})).json().job).toBeNull();
  const answer={kind:'customer',query:'1001'};
  await worker('result',{id:job.id,raw:JSON.stringify({items:[],question:JSON.stringify(answer)})});
  expect(await result).toEqual(answer);
  const draft=configuredIntakeModel()!.organize('只记工作备忘：合成资料');
  const second=await take();
  expect(second.provider).toBe('codex');
  const items=[{destination:'crm_work_memo',operation:'create',body:'合成资料'}];
  await worker('result',{id:second.id,raw:JSON.stringify({items})});
  expect(await draft).toEqual({items});
  expect(network).not.toHaveBeenCalled();
});
