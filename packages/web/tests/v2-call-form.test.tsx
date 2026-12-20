import {Children,isValidElement,type ReactNode} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {afterEach,describe,expect,it,vi} from 'vitest';
import {CallResultInputSchema} from '@insurance-crm/shared';
import {api,req,ApiRequestError} from '../src/api.js';
import {CallRecorder} from '../src/components/CallRecorder.js';
import {changeCall,newCall,type CallDraft} from '../src/lib/call-queue.js';
import {DEFAULT_FILTERS} from '../src/lib/desk-filters.js';
import {beijingInputToIso} from '../src/lib/campaign-workflow.js';

vi.mock('../src/api.js',async orig=>{
  const real=await orig<typeof import('../src/api.js')>();
  return {...real,req:vi.fn(),api:{...real.api,getCustomer360:vi.fn(),annotateCall:vi.fn(),logInteraction:vi.fn()}};
});
afterEach(()=>vi.resetAllMocks());
const c={id:crypto.randomUUID(),name:'模拟客户',phone:'13800000006'};
// These handler probes use server rendering (effects don't mount). Supply the
// resolved identity read; the actual preflight and write calls still run below.
vi.mock('../src/lib/call-contact.js',()=>({useCallContact:(person?:typeof c)=>({
  customer:person,number:person?.phone,review:{blocked:false},restriction:null,loading:false,blocked:false,
})}));
const origin={filters:DEFAULT_FILTERS,offset:0,screening:null};
const interactionId=crypto.randomUUID();
function press(n:ReactNode,label:string):undefined|(()=>void) {
  for(const child of Children.toArray(n)){
    if(!isValidElement<{children?:ReactNode;onClick?:()=>void;disabled?:boolean}>(child))continue;
    const kids=Children.toArray(child.props.children);
    if(child.type==='button'&&kids.some(k=>typeof k==='string'&&k.trim()===label)&&!child.props.disabled)return child.props.onClick;
    const found=press(child.props.children,label);
    if(found)return found;
  }
}
function form(draft:CallDraft,label:string){
  const change=vi.fn(),close=vi.fn(),saved=vi.fn();
  let activate:(()=>void)|undefined;
  function Probe(){
    activate=press(CallRecorder({draft,onChange:change,onClose:close,onSaved:saved}),label);
    return null;
  }
  renderToStaticMarkup(<Probe/>);
  expect(activate).toBeTypeOf('function');
  activate?.();
  return {close,saved,change};
}
function success(){
  const row={id:interactionId,customer_id:c.id,channel:'phone',outcome:'no_answer',summary:'未接'};
  vi.mocked(req).mockResolvedValueOnce({status:'ready',customer:c}).mockResolvedValueOnce({interaction:row});
  vi.mocked(api.getCustomer360).mockResolvedValue({interactions:[row]} as unknown as Awaited<ReturnType<typeof api.getCustomer360>>);
}
describe('外呼登记的实际提交路径',()=>{
  it('通话时间输入固定按北京时间解析，不随设备时区漂移',()=>{
    expect(beijingInputToIso('2026-12-18T10:00')).toBe('2026-12-18T02:00:00.000Z');
    expect(beijingInputToIso('2026-12-18T10:00:15')).toBe('2026-12-18T02:00:15.000Z');
    expect(beijingInputToIso('')).toBeNull();
  });
  const render=(draft:CallDraft)=>renderToStaticMarkup(<CallRecorder draft={draft} onChange={vi.fn()} onClose={vi.fn()} onSaved={vi.fn()}/>);
  it('未来预约隐藏通话结果，过了约定时刻也不会显示为已接通',()=>{
    const d=changeCall(newCall(c,'connected',origin),{occurred:new Date(Date.now()+86400_000).toISOString()});
    const markup=render(d);
    expect(markup).toContain('核对预约');
    expect(markup).toContain('预约备注');
    expect(markup).not.toMatch(/通话结果|已接通|未接并下一位|保存并下一位/);
    const old={...d,occurred:new Date(Date.now()-3600_000).toISOString()};
    expect(render(old)).toContain('已实际通话，改为补记');
    expect(render(old)).not.toContain('已接通');
    expect(form(old,'已实际通话，改为补记').change).toHaveBeenCalledWith(
      expect.objectContaining({outcome:'',appointmentDraft:false}));
  });
  it('回电核对的日期和时分完整显示，底部操作和滚动表单分开',()=>{
    const next={kind:'new',action_type:'call',title:'核实面谈资料',due_at:'2020-01-03T09:05:00Z'} as const;
    const draft:CallDraft={...newCall(c,'connected',origin),occurred:'2020-01-02T02:52:00Z',next};
    const html=render(draft);
    expect(html).toContain('<span class="whitespace-nowrap">2020-01-02 10:52 北京时间</span>');
    expect(html).toContain('<span class="whitespace-nowrap">2020-01-03 17:05 北京时间</span>');
    expect(html).toMatch(/<\/div><div class="crm-actions v2-call-buttons">.*<\/div><\/dialog>$/);
    expect(render({...draft,next:{...next,due_at:'2020-01-03'}})).toContain('2020-01-03 · 未定时');
  });
  it('快捷记通话和换人后的草稿没有原名单，未接只保存本次，不提示下一位',async()=>{
    const d=newCall(c);
    const replacement=changeCall(newCall(c,'',origin),{person:{...c,id:crypto.randomUUID()}});
    for(const draft of [d,replacement,newCall(null,'',origin)])expect(render(draft)).not.toContain('下一位');
    expect(form(d,'稍后补录').close).toHaveBeenCalledWith(d,false);
    expect(req).not.toHaveBeenCalled();
    success();
    const result=form(d,'保存为未接');
    await vi.waitFor(()=>expect(result.close).toHaveBeenCalledWith(expect.objectContaining({id:d.id,verified:true,outcome:'no_answer'}),false));
  });
  it('只有原名单中的待补通话才提示稍后补录并下一位，待核对不自动前进',()=>{
    const d=newCall(c,'connected',origin);
    expect(render(d)).toContain('稍后补录并下一位');
    const pending={...d,pending:true,requestId:crypto.randomUUID()};
    expect(render(pending)).not.toContain('稍后补录并下一位');
    expect(form(pending,'稍后核对').close).toHaveBeenCalledWith(pending,false);
  });
  it('未拨出不提交，稍后补录保留同一次尝试',()=>{
    const d=newCall(c,'',origin);
    expect(form(d,'未拨出／跳过').close).toHaveBeenCalledWith(d,false,true);
    expect(form(d,'稍后补录').close).toHaveBeenCalledWith(d,true);
    expect(req).not.toHaveBeenCalled();
  });
  it('快捷未接先核对号码，再登记一次；读回前不前进',async()=>{
    const d=newCall(c,'',origin);success();
    const callbacks=form(d,'未接并下一位');
    expect(callbacks.close).not.toHaveBeenCalled();
    await vi.waitFor(()=>expect(callbacks.close).toHaveBeenCalledTimes(1));
    expect(req).toHaveBeenCalledTimes(2);
    const [url,options]=vi.mocked(req).mock.calls[1]!;
    expect(url).toBe('api/v1/customers/'+c.id+'/call-results');
    const post=CallResultInputSchema.parse(JSON.parse(String(options?.body)));
    expect(post.call).toMatchObject({outcome:'no_answer',source_call_id:d.id});
    expect(post.members).toEqual([]);
    expect(post.next).toBeUndefined();
    expect(api.getCustomer360).toHaveBeenCalledWith(c.id,interactionId);
    expect(callbacks.close).toHaveBeenCalledWith(expect.objectContaining({id:d.id,verified:true,interactionId}),true);
  });
  it('1.8.2 未读回的登记在升级和再次中断后均沿用旧回执，不创建第二次通话',async()=>{
    const d={...newCall(c,'no_answer'),pending:true};
    const row={id:interactionId,customer_id:c.id,channel:'phone',outcome:'no_answer',summary:'未接'};
    vi.mocked(api.logInteraction).mockResolvedValue({interaction:row} as Awaited<ReturnType<typeof api.logInteraction>>);
    vi.mocked(api.getCustomer360).mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({interactions:[row]} as unknown as Awaited<ReturnType<typeof api.getCustomer360>>);
    const first=form(d,'按原编号核对');
    await vi.waitFor(()=>expect(api.getCustomer360).toHaveBeenCalledTimes(1));
    expect(first.close).not.toHaveBeenCalled();
    const retry=first.change.mock.calls[0]![0] as CallDraft;
    expect(retry.requestId).toBeUndefined();
    const second=form(retry,'按原编号核对');
    await vi.waitFor(()=>expect(second.close).toHaveBeenCalledTimes(1));
    expect(api.logInteraction).toHaveBeenCalledTimes(2);
    for(const args of vi.mocked(api.logInteraction).mock.calls)expect(args).toEqual([c.id,{
      source_call_id:d.id,channel:'phone',summary:'未接',outcome:'no_answer',occurred_at:d.occurred,crm_only:true,
    }]);
    expect(req).not.toHaveBeenCalled();
  });
  it('号码指向他人时不保存或推进',async()=>{
    vi.mocked(req).mockResolvedValue({status:'ready',customer:{id:crypto.randomUUID()}});
    const callbacks=form(newCall(c,'',origin),'未接并下一位');
    await new Promise(resolve=>setTimeout(resolve,0));
    expect(req).toHaveBeenCalledTimes(1);
    expect(callbacks.change).not.toHaveBeenCalled();
    expect(callbacks.close).not.toHaveBeenCalled();
  });
  it('丢失读回时保持原请求号和待核对状态',async()=>{
    const d=newCall(c,'',origin);success();
    vi.mocked(api.getCustomer360).mockRejectedValueOnce(new Error('offline'));
    const callbacks=form(d,'未接并下一位');
    await vi.waitFor(()=>expect(api.getCustomer360).toHaveBeenCalled());
    expect(callbacks.change).toHaveBeenLastCalledWith(expect.objectContaining({id:d.id,pending:true,requestId:expect.any(String)}));
    expect(callbacks.close).not.toHaveBeenCalled();
    expect(callbacks.saved).not.toHaveBeenCalled();
  });
  it.each(['not_committed',undefined] as const)('断网原编号重试 409，只解锁事务确认未写入的草稿 %s',async state=>{
    const d={...newCall(c,'connected',origin),summary:'约周二回电',pending:true,requestId:crypto.randomUUID(),
      next:{kind:'existing' as const,id:crypto.randomUUID(),expected_version:1,label:'回电'}};
    vi.mocked(req).mockRejectedValueOnce(new ApiRequestError('原待办已变化',409,state));
    const result=form(d,'按原编号核对');
    await new Promise(resolve=>setTimeout(resolve,0));
    expect(JSON.parse(String(vi.mocked(req).mock.calls[0]![1]?.body)).request_id).toBe(d.requestId);
    expect(result.close).not.toHaveBeenCalled();
    const last=result.change.mock.calls.at(-1)![0] as CallDraft;
    if(state){
      expect(last).toMatchObject({id:d.id,pending:false,summary:d.summary});
      expect(last.requestId).toBeUndefined();
      expect(last.next).toBeUndefined();
    }else expect(last).toMatchObject({id:d.id,pending:true,requestId:d.requestId,next:d.next});
  });
  it('明确未写入的场次冲突仍然保留新回电的时分和原话',async()=>{
    const next={kind:'new',title:'回电',action_type:'call',due_at:'2026-12-18T08:00:00Z'} as const;
    const d={...newCall(c,'connected',origin),summary:'周五四点回电',pending:true,requestId:crypto.randomUUID(),next};
    vi.mocked(req).mockRejectedValueOnce(new ApiRequestError('活动已变化',409,'not_committed'));
    const result=form(d,'按原编号核对');
    await vi.waitFor(()=>expect(result.change).toHaveBeenLastCalledWith(expect.objectContaining({
      pending:false,requestId:undefined,next,summary:d.summary})));
    expect(result.close).not.toHaveBeenCalled();
  });
  it('重放成功后读回原场次已更正，保留更新的结果并结束待核对',async()=>{
    const member={campaign_id:crypto.randomUUID(),expected_updated_at:null,label:'周末场',reply:'accepted' as const};
    const d={...newCall(c,'connected',origin),summary:'原答复',pending:true,requestId:crypto.randomUUID(),members:[member]};
    const row={id:interactionId,customer_id:c.id,channel:'phone',summary:d.summary,outcome:'connected'};
    vi.mocked(req).mockResolvedValueOnce({interaction:row,replayed:true});
    vi.mocked(api.getCustomer360).mockResolvedValueOnce({interactions:[row],call_links:[
      {interaction_id:interactionId,campaign_id:member.campaign_id,reply:'declined'}]} as unknown as Awaited<ReturnType<typeof api.getCustomer360>>);
    const retry=form(d,'按原编号核对');
    await vi.waitFor(()=>expect(retry.close).toHaveBeenCalledWith(expect.objectContaining({
      verified:true,pending:false,replyChanged:true,interactionId}),false));
    expect(req).toHaveBeenCalledTimes(1);
  });
  it('恢复待核对可以显式核对并下一位，未读回前不移动',async()=>{
    const d={...newCall(c,'no_answer',origin),pending:true,requestId:crypto.randomUUID()};
    const row={id:interactionId,customer_id:c.id,channel:'phone',summary:'未接',outcome:'no_answer'};
    vi.mocked(req).mockResolvedValueOnce({interaction:row,replayed:true});
    vi.mocked(api.getCustomer360).mockResolvedValueOnce({interactions:[row]} as unknown as Awaited<ReturnType<typeof api.getCustomer360>>);
    const retry=form(d,'按原编号核对并下一位');
    expect(retry.close).not.toHaveBeenCalled();
    await vi.waitFor(()=>expect(retry.close).toHaveBeenCalledWith(expect.objectContaining({id:d.id,verified:true}),true));
  });
  it('同一分钟内选择秒数不同的原通话，保留补充内容，只写原编号，手动改时则清空匹配',async()=>{
    const draft={...newCall(c,'connected',origin),occurred:'2026-12-12T01:01:02.000Z',summary:'回电时间已确认'};
    const selected=changeCall(draft,{interactionId,annotation:draft.summary,outcome:'connected',occurred:'2026-12-12T01:01:35.100Z'});
    expect(selected).toMatchObject({interactionId,annotation:draft.summary,occurred:'2026-12-12T01:01:35.100Z'});
    const edited=changeCall(selected,{occurred:'2026-12-12T01:01:36.000Z'});
    expect(edited.interactionId).toBeUndefined();
    expect(edited.annotation).toBeUndefined();

    const row={id:interactionId,customer_id:c.id,channel:'phone'};
    vi.mocked(api.annotateCall).mockImplementationOnce(async (interaction_id,id,text)=>{
      const annotation={interaction_id,id,text};
      vi.mocked(api.getCustomer360).mockResolvedValueOnce({interactions:[row],interaction_annotations:[annotation]} as unknown as Awaited<ReturnType<typeof api.getCustomer360>>);
      return annotation;
    });
    const callbacks=form(selected,'保存补充');
    await vi.waitFor(()=>expect(callbacks.close).toHaveBeenCalledWith(expect.objectContaining({interactionId,verified:true}),false));
    expect(api.annotateCall).toHaveBeenCalledWith(interactionId,expect.any(String),draft.summary,c.id);
    expect(api.getCustomer360).toHaveBeenCalledWith(c.id,interactionId);
    expect(req).not.toHaveBeenCalled();
  });
  it('补充旧通话时将当前客户编号传给服务端，禁止跨人补充',async()=>{
    const d={...newCall(c,'connected',origin),interactionId,annotation:'已核对'};
    vi.mocked(api.annotateCall).mockRejectedValueOnce(new Error('客户不一致'));
    const callbacks=form(d,'保存补充');
    await vi.waitFor(()=>expect(api.annotateCall).toHaveBeenCalledWith(interactionId,expect.any(String),'已核对',c.id));
    expect(callbacks.close).not.toHaveBeenCalled();
    expect(req).not.toHaveBeenCalled();
  });
});
