// Exercise the actual form handlers with synthetic CRM data. Effects do not run in server rendering.
import {Children, isValidElement, type ReactNode, type FormEvent} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {it, expect, vi, afterEach} from 'vitest';
import {assistantRouteRequest, type AgentProviderList} from '@insurance-crm/shared';
import {TodayAgent} from '../src/components/TodayAgent.js';
import {QuickAgentOverlay} from '../src/components/QuickAgentOverlay.js';
import {resolveAgent} from '../src/components/ProviderChoice.js';
import {req} from '../src/api.js';
import {useTodayQuery,type TodayQuery} from '../src/lib/useTodayQuery.js';
import {useAssistantSession} from '../src/lib/assistant.js';

vi.mock('../src/api.js',async original=>({...await original<typeof import('../src/api.js')>(),req:vi.fn()}));
vi.mock('../src/components/ProviderChoice.js',async original=>{
  const real=await original<typeof import('../src/components/ProviderChoice.js')>();
  return {...real,useAgentProvider:()=>({...real.resolveAgent({list,preference}),refresh:vi.fn()})};
});
const list:AgentProviderList={default_provider:'codex',providers:[
  {id:'antigravity',label:'Antigravity CLI',configured:true,verified:false},
  {id:'codex',label:'Codex',configured:true,verified:true},
  {id:'custom',label:'外部服务',configured:false,verified:false},
]};
let preference:string|null='manual';
afterEach(()=>{vi.resetAllMocks();preference='manual';});

it('uses the server default for legacy manual preferences only, with no silent failover',()=>{
  for(const pref of [null,'manual'])expect(resolveAgent({list,preference:pref})).toMatchObject({provider:'codex',ready:true});
  expect(resolveAgent({list,preference:'antigravity'})).toMatchObject({provider:'antigravity',ready:true});
  for(const pref of ['custom','removed'])expect(resolveAgent({list,preference:pref})).toMatchObject({status:'暂不可用',ready:false});
  expect(resolveAgent({error:'连接失败'})).toMatchObject({status:'暂不可用',ready:false,reason:'连接失败'});
  expect(resolveAgent({list:{...list,providers:[{...list.providers[1],worker_status:'busy'}]}}))
    .toMatchObject({status:'忙碌',ready:false,provider:'codex'});
});

type FormProps={children?:ReactNode;onSubmit?:(e:FormEvent<HTMLFormElement>)=>void};
function findForm(n:ReactNode):FormProps['onSubmit']{
  for(const child of Children.toArray(n)){
    if(!isValidElement<FormProps>(child))continue;
    if(child.type==='form' && child.props.onSubmit)return child.props.onSubmit;
    const fn=findForm(child.props.children);
    if(fn)return fn;
  }
}
const noop=()=>{};
function probe(entry:string,text='记录明天回电',patch:Partial<TodayQuery>={}){
  const open=vi.fn(),start=vi.fn(),clearComposer=vi.fn();
  let submit:FormProps['onSubmit'],edit:TodayQuery['setText'];
  function Form(){
    const query={...useTodayQuery(),text,clearComposer,...patch};
    edit=query.setText;
    const session={...useAssistantSession(),selected:{customer_id:'previous-person'} as never,start};
    const shared={query,session,disabled:false,onEvent:noop,onCustomer:noop,onScreening:noop,onCalendar:noop};
    const tree=entry==='首页'?TodayAgent({...shared,onOpenIntake:open}):QuickAgentOverlay({...shared,open:true,
      currentId:'another-person',onClose:noop,onNavigate:noop,onQuickCall:noop,onStartIntake:open,onSaved:noop});
    submit=findForm(tree);
    return tree;
  }
  const html=renderToStaticMarkup(<Form/>);
  expect(html).not.toContain('手动整理');
  expect(html).not.toContain('整理方式');
  return {open,start,clearComposer,submit:()=>submit!({preventDefault:noop} as FormEvent<HTMLFormElement>),edit:(s:string)=>edit(s)};
}

for(const entry of ['首页','快捷聊天']) {
  it(entry+' 一次请求返回跟进建议，不沿用上次客户，不自动写入',async()=>{
    const suggestion={text:'记录明天回电',replies:[]};
    vi.mocked(req).mockResolvedValueOnce({kind:'follow',query:'合成甲',suggestion});
    const page=probe(entry);
    page.submit();page.submit();
    await Promise.resolve();
    expect(req).toHaveBeenCalledTimes(1);
    const [url,init]=vi.mocked(req).mock.calls[0];
    expect(url).toBe('api/v1/assistant/route');
    const body=JSON.parse(String(init?.body));
    expect(assistantRouteRequest.parse(body)).toEqual({provider:'codex',text:suggestion.text});
    expect(page.start).toHaveBeenCalledWith({mode:'follow',query:'合成甲',suggestion,provider:'codex',customerId:undefined});
    expect(page.open).not.toHaveBeenCalled();
    expect(page.clearComposer).not.toHaveBeenCalled();
  });
  it(entry+' 服务不可用时保留输入，不走其他模型或空白明细',()=>{
    preference='custom';
    const page=probe(entry);
    page.submit();
    expect(req).not.toHaveBeenCalled();
    expect(page.open).not.toHaveBeenCalled();
    expect(page.clearComposer).not.toHaveBeenCalled();
  });
  it(entry+' 不接受迟到的草稿或查客结果',async()=>{
    vi.mocked(req).mockResolvedValueOnce({kind:'customer',query:'合成甲'});
    const page=probe(entry);
    page.submit();page.edit('别的事情');
    await Promise.resolve();
    expect(vi.mocked(req).mock.calls[0][1]?.signal?.aborted).toBe(true);
    expect(page.start).not.toHaveBeenCalled();
    expect(page.clearComposer).not.toHaveBeenCalled();
  });
  it(entry+' 整理出错时不移交或清空原文',async()=>{
    vi.mocked(req).mockRejectedValueOnce(new Error('服务不可用'));
    const page=probe(entry);
    page.submit();
    await Promise.resolve();
    expect(req).toHaveBeenCalledTimes(1);
    expect(page.start).not.toHaveBeenCalled();
    expect(page.open).not.toHaveBeenCalled();
    expect(page.clearComposer).not.toHaveBeenCalled();
  });
}

it('长文本附件全文进入 Agent，生成的预览只移交核对一次',async()=>{
  const file={name:'合成.md',id:'1',kind:'text' as const,size:2048,textExcerpt:'文'.repeat(1000)+'末尾'};
  const preview={draft_id:'synthetic',model_status:'configured',items:[{id:'a'}]};
  vi.mocked(req).mockResolvedValueOnce({kind:'intake',preview});
  const page=probe('首页','记工作备忘',{files:[file]});
  page.submit();
  await Promise.resolve();
  expect(req).toHaveBeenCalledTimes(1);
  expect(JSON.parse(String(vi.mocked(req).mock.calls[0][1]?.body)).text).toContain('文末尾');
  expect(page.open).toHaveBeenCalledWith(expect.objectContaining({preview,provider:'codex'}));
  expect(page.clearComposer).toHaveBeenCalledTimes(1);
});
it('待办查询传递日期和筛选条件',async()=>{
  const due={kind:'due',from:'2026-12-15',through:'2026-12-16',address_query:'合成区',exclude_paused:true,action_type:'call'};
  vi.mocked(req).mockResolvedValueOnce(due);
  const page=probe('首页','明后天哪些人需要回电？');
  page.submit();
  await Promise.resolve();
  expect(page.start).toHaveBeenCalledWith({mode:'due',conditions:{from:due.from,through:due.through,address:'合成区',exclude:true,action:'call'}});
});
