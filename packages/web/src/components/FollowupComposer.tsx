import { useEffect, useState } from 'react';
import type { AgentBrief, AgentPlan, AssistantConnections, FollowupInterpretation } from '@insurance-crm/shared';
import { assistantRequest, type SessionDraft, useAssistantRequest } from '../lib/assistant.js';
import { prepareFollowup } from '../lib/agent-followup.js';
import { plannedTime } from '../lib/task-workflow.js';
import { beijingTime, responseLabel } from '../lib/campaign-workflow.js';
import { btn, btnPrimary } from '../lib/ui.js';
import { PlanFields } from './AgentPlanFields.js';
import { AgentStatus, useAgentProvider } from './ProviderChoice.js';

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
  const service=useAgentProvider();
  const [workflow,setWorkflow]=useState(false);
  const {busy,error,run,cancel}=useAssistantRequest(95000);
  const [notice,setNotice]=useState('');
  const plan=draft?.plan??{text:''};
  const agent=draft?.agent;
  const suggestion=agent?.suggestion;
  const occurred=plan.call?.occurred_at || draft?.occurredAt;
  const tooLong=plan.text.trim().length>4000;

  function replaceText(text:string) {
    cancel();
    setNotice(agent?'原话已改动，请重新整理后核对。':'');
    // Never mix an edited transcript with the previous task or event answers.
    change({plan:{text},requestId:crypto.randomUUID(),occurredAt:occurred});
  }
  function addText(text:string) {
    const value=[plan.text,text].filter(Boolean).join('\n');
    if(value.length>4000){setNotice('内容超过 4,000 字，请先缩短后再追加。');return;}
    replaceText(value);
    setWorkflow(false);
  }
  function update(value:AgentPlan) {
    cancel();
    setNotice('');
    change({plan:value,agent,requestId:crypto.randomUUID()});
  }
  function interpret(){
    const provider=service.provider;
    if(!provider||!service.ready||!plan.text.trim()||tooLong||busy)return;
    setNotice('');
    // An old revision must not be submitted while waiting, or after a failed retry.
    if(agent && draft)change({...draft,agent:undefined});
    void run(signal=>assistantRequest<FollowupInterpretation>('interpret',signal,{
      provider,text:plan.text,occurred_at:occurred||undefined,
    }),result=>{
      if(result.text!==plan.text.trim())throw new Error('返回的原话与本次输入不一致，请重试。');
      change(prepareFollowup(brief,result,provider,draft));
    });
  }

  return <>
    <AgentStatus agent={service} />
    <label>跟进原话 · 可用键盘听写
      <textarea aria-label="跟进原话 · 可用键盘听写" className="crm-field" value={plan.text} maxLength={4000} rows={4} placeholder="例如，周四答应来，周六待定，明天下午三点按原计划回电。"
        onChange={e=>replaceText(e.target.value)}/></label>
    {source && source!==plan.text.trim() && <details className="assistant-details" open>
      <summary>{plan.text?'已保留原草稿，查看这次输入':'查看助手输入框里的文字'}</summary><p>{source}</p>
      <button type="button" className={btn} onClick={()=>addText(source)}>确认属于{brief.name}，{plan.text?'追加':'带入'}文字</button>
    </details>}
    <div className="workflow-line">
      <span className="workflow-sub">{occurred?'相对日期按通话当天 '+beijingTime(occurred).slice(0,10)+' 计算。':'相对日期按北京时间的今天计算。'}</span>
      <button type="button" className={agent?btn:btnPrimary} disabled={busy||!service.ready||!plan.text.trim()||tooLong} onClick={interpret}>
        {busy?'正在整理…':error?'重试':agent?'重新整理':'交给 Agent 整理'}</button>
    </div>
    {tooLong && <p className="workflow-warn" role="alert">单次跟进原话最多 4,000 字，请拆分后再整理。</p>}
    {error && <p role="alert" className="workflow-warn">{error} 原话已保留，尚未写入。</p>}
    {notice && <p role="status" className="workflow-warn">{notice}</p>}
    {agent && draft && suggestion && <>
      <div className="workflow-summary assistant-fields">
        <strong>Agent 已整理 · 待核对</strong>
        {agent.provider!==service.provider && <p>本次由 {agent.provider} 整理。重新整理将使用当前服务。</p>}
        {suggestion.question && <p>{suggestion.question}</p>}
        {!!plan.members?.length && <p>已匹配 {plan.members.length} 场活动，请核对各场答复。</p>}
        {plan.next && <p>{plan.next.kind==='new'?'已拟好新待办':plan.next.kind==='existing'?'已匹配原待办，不会重复新建':'已匹配需要改期的待办'}</p>}
        {agent.pending.map(({event,reply},index)=><label key={index}>{event} · {responseLabel[reply]}
          <select className="crm-field" value="" onChange={e=>{
            const id=e.target.value;
            if(!id)return;
            const members=id==='skip'?plan.members:[...plan.members??[],{campaign_id:id,reply}];
            change({plan:{...plan,members},requestId:crypto.randomUUID(),
              agent:{...agent,pending:agent.pending.filter((_,i)=>i!==index)}});
          }}>
            <option value="">请核对对应场次</option>
            {brief.campaigns.filter(c=>c.status==='active'||c.status==='draft').map(c=>
              <option key={c.campaign_id} value={c.campaign_id} disabled={plan.members?.some(m=>m.campaign_id===c.campaign_id)}>
                {[beijingTime(c.event_date),c.name].filter(Boolean).join(' · ')}</option>)}
            <option value="skip">不登记这条答复</option>
          </select>
        </label>)}
        {agent.checkNext && suggestion.next && <>
          <p>待办需核对 · {suggestion.next.title} {plannedTime(suggestion.next.due_at)}。请在下方核实原待办，避免重复。</p>
          <button className={btn} type="button" onClick={()=>change({...draft,agent:{...agent,checkNext:false}})}>
            {plan.next?'已核对下方待办':'本次不变更待办'}</button>
        </>}
        <p className="workflow-sub">以下内容可修改。只有最终确认后才会写入 CRM。</p>
      </div>
      <fieldset disabled={busy} className="assistant-fields">
        <PlanFields brief={brief} plan={plan} change={update}/>
      </fieldset>
    </>}
    <button type="button" className="crm-link" aria-expanded={workflow} onClick={()=>setWorkflow(!workflow)}>
      {workflow?'收起 Dify 工作流':'用 Dify 整理脱敏片段'}</button>
    {workflow && <WorkflowDraft onUse={addText}/>}
    <p className="workflow-sub">草稿按客户保留在本次会话中。生成预览后可在「待核对」中继续。</p>
  </>;
}
