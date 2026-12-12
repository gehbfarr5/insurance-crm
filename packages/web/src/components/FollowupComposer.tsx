import { useEffect, useState } from 'react';
import type { AgentBrief, AgentPlan, AssistantConnections, FollowupInterpretation } from '@insurance-crm/shared';
import { assistantRequest, type SessionDraft, useAssistantRequest } from '../lib/assistant.js';
import { beijingTime, responseLabel } from '../lib/campaign-workflow.js';
import { callLabels } from '../lib/call-queue.js';
import { btn } from '../lib/ui.js';
import { PlanFields, taskLabel } from './AgentPlanFields.js';
import { useProviderAvailability, type Provider } from './ProviderChoice.js';

const providerLabels={manual:'手动整理 · 本地规则',custom:'自定义兼容 API',deepseek:'DeepSeek',antigravity:'Antigravity CLI'};
function Suggestions({suggestion,brief,plan,update}:{
  suggestion:FollowupInterpretation;brief:AgentBrief;plan:AgentPlan;update:(value:AgentPlan)=>void;
}) {
  const {next}=suggestion;
  const events=brief.campaigns.filter(item=>item.status==='active'||item.status==='draft');
  return <div className="workflow-summary assistant-fields">
    <strong>整理建议 · 请在下方逐项核对</strong>
    {suggestion.outcome && <p>通话 · {callLabels[suggestion.outcome]}</p>}
    {suggestion.replies.map(({event,reply},index)=><label key={index}>{event} · {responseLabel[reply]}
      <select className="crm-field" value="" onChange={e=>{
        const campaign_id=e.target.value;
        if(!campaign_id)return;
        update({...plan,members:[...plan.members??[],{campaign_id,reply}]});
      }}>
        <option value="">选择场次并填入答复</option>
        {events.map(row=><option key={row.campaign_id} value={row.campaign_id}
          disabled={plan.members?.some(item=>item.campaign_id===row.campaign_id)}>
          {[beijingTime(row.event_date),row.name].filter(Boolean).join(' · ')}</option>)}
      </select>
    </label>)}
    {next && <p>{[{new:'新增',reschedule:'改期',existing:'沿用原待办'}[next.kind],next.title,beijingTime(next.due_at)].filter(Boolean).join(' · ')}</p>}
    {!plan.next && next?.kind==='new' && <button type="button" className={btn} onClick={()=>update({...plan,
      next:{kind:'new',title:next.title,due_at:next.due_at,action_type:/回电|回访|打给/.test(next.title)?'call':'other'}})}>用作新待办草稿</button>}
    {!plan.next && next && next.kind!=='new' && <label>选择原待办并带入
      <select className="crm-field" value="" onChange={e=>{
        const id=e.target.value;
        if(!id)return;
        update({...plan,next:next.kind==='existing'?{id,kind:'existing'}:{id,kind:'reschedule',due_at:next.due_at??''}});
      }}>
        <option value="">请选择</option>{brief.followups.map(row=><option key={row.id} value={row.id}>{taskLabel(row)}</option>)}
      </select>
    </label>}
    {suggestion.question && <p>{suggestion.question}</p>}
    <p className="workflow-sub">请核对实际通话时间、具体场次和原待办。不会拨打电话或发消息。</p>
  </div>;
}

function WorkflowDraft({onUse}:{onUse:(value:string)=>void}) {
  const [workflow,setWorkflow]=useState<AssistantConnections['workflow']>();
  const [text,setText]=useState('');
  const [agreed,setAgreed]=useState(false);
  const [draft,setDraft]=useState('');
  const {busy,error,run}=useAssistantRequest();
  useEffect(()=>{
    void run(signal=>assistantRequest<AssistantConnections>('connections',signal),data=>setWorkflow(data.workflow));
  },[run]);
  return <div className="workflow-summary assistant-fields">
    <strong>Dify · {workflow?.label||'工作流拟稿'}</strong>
    {workflow && !workflow.configured && <p>尚未配置。请在设置中的「外部助手」查看连接。</p>}
    {workflow?.configured && <>
      <p>仅发送下面的片段。请去掉姓名、号码、证件、地址、病史及其他可识别信息。客户资料与附件不会随附。</p>
      <label>脱敏片段<textarea aria-label="脱敏片段" className="crm-field" disabled={busy} rows={4} maxLength={2000} value={text}
        onChange={e=>{setText(e.target.value);setAgreed(false);setDraft('')}}/></label>
      <label className="workflow-check"><input type="checkbox" disabled={busy||!text.trim()} checked={agreed} onChange={e=>setAgreed(e.target.checked)}/>
        已核对脱敏片段，同意发给 Dify</label>
      <button type="button" className={btn} disabled={!text.trim()||!agreed||busy} onClick={()=>{
        setAgreed(false);
        setDraft('');
        void run(signal=>assistantRequest<{draft:string}>('workflow',signal,{text,confirmed:true}),row=>setDraft(row.draft));
      }}>发送至 Dify 整理</button>
      {draft && <>
        <p>{draft}</p>
        <button type="button" className={btn} onClick={()=>onUse(draft)}>追加到本地草稿</button>
      </>}
    </>}
    {busy && <p role="status">正在请求…</p>}
    {error && <p role="alert">{error}</p>}
  </div>;
}

export function FollowupComposer({brief,draft,change,source}:{
  brief:AgentBrief;draft?:SessionDraft;change:(value:SessionDraft)=>void;source?:string;
}) {
  const [provider,setProvider]=useState<Provider>('manual');
  const [suggestion,setSuggestion]=useState<FollowupInterpretation>();
  const [workflow,setWorkflow]=useState(false);
  const {busy,error,run,cancel}=useAssistantRequest(95000);
  const available=useProviderAvailability(true);
  const [notice,setNotice]=useState('');
  const plan=draft?.plan??{text:''};
  function update(plan:AgentPlan){
    const timeChanged=(plan.call?.occurred_at||'')!==(draft?.plan.call?.occurred_at||'');
    if(plan.text!==draft?.plan.text||timeChanged){
      cancel();
      setSuggestion(undefined);
    }
    setNotice(timeChanged && plan.next?'通话时间已变，请重新核对已填待办的日期和时间。':'');
    change({plan,requestId:crypto.randomUUID()});
  }
  function addText(text:string) {
    const value=[plan.text,text].filter(Boolean).join('\n');
    if(value.length>4000){setNotice('内容超过 4,000 字，请先缩短后再追加。');return;}
    update({...plan,text:value});
    setWorkflow(false);
  }
  function interpret(){
    if(!plan.text.trim() || plan.text.length>2000 || available(provider).unavailable)return;
    setSuggestion(undefined);
    void run(signal=>assistantRequest<FollowupInterpretation>('interpret',signal,{
      provider,text:plan.text,occurred_at:plan.call?.occurred_at||undefined,
    }),setSuggestion);
  }
  return <>
    <label>跟进原话 · 可用键盘听写
      <textarea aria-label="跟进原话 · 可用键盘听写" className="crm-field" value={plan.text} maxLength={4000} rows={4} placeholder="例如，周四答应来，周六待定，明天下午三点按原计划回电。"
        onChange={e=>update({...plan,text:e.target.value})}/></label>
    {source && !plan.text && <details className="assistant-details" open>
      <summary>查看助手输入框里的文字</summary><p>{source}</p>
      <button type="button" className={btn} onClick={()=>addText(source)}>确认属于{brief.name}，带入文字</button>
    </details>}
    <div className="workflow-line">
      <select className="crm-field" aria-label="跟进整理方式" value={provider} onChange={e=>{
        cancel();setSuggestion(undefined);setProvider(e.target.value as Provider);
      }}>
        {(Object.keys(providerLabels) as Provider[]).map(id=>
          <option key={id} value={id} disabled={available(id).unavailable}>{providerLabels[id]} {available(id).message}</option>)}
      </select>
      <button type="button" className={btn} disabled={busy||available(provider).unavailable||!plan.text.trim()||plan.text.length>2000} onClick={interpret}>
        {busy?'整理中…':'整理建议'}</button>
    </div>
    <p className="workflow-sub">{plan.call?.occurred_at?'相对日期以通话当天 '+beijingTime(plan.call.occurred_at).slice(0,10)+' 为准。':'尚未选通话时间，相对日期按北京时间的今天解析。'}</p>
    {provider!=='manual' && <p className="workflow-warn">点击整理会将上面的文字及所选通话日期发给 {providerLabels[provider]}。请先移除客户隐私。</p>}
    {plan.text.length>2000 && <p className="workflow-sub">自动整理限 2,000 字。可直接手工填写下面的项目。</p>}
    {suggestion && <Suggestions suggestion={suggestion} brief={brief} plan={plan} update={update}/>}
    {error && <p role="alert" className="workflow-warn">{error} 可手工继续填写。</p>}
    <button type="button" className="crm-link" aria-expanded={workflow} onClick={()=>setWorkflow(!workflow)}>
      {workflow?'收起 Dify 工作流':'用 Dify 整理脱敏片段'}</button>
    {workflow && <WorkflowDraft onUse={addText}/>}
    {notice && <p role="alert" className="workflow-warn">{notice}</p>}
    <PlanFields brief={brief} plan={plan} change={update}/>
    <p className="workflow-sub">草稿仅保存在当前页面会话内，按客户分开。生成预览后可在「待核对」中继续。</p>
  </>;
}
