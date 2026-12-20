import { identityHint } from '../lib/customer-identity.js';
import { useScheduleReview } from './ScheduleReview.js';
import { useState } from 'react';
import { assistantClients, type AgentProposal, type AgentPlan, type AgentReceipt } from '@insurance-crm/shared';
import { assistantRequest, useAssistantRequest } from '../lib/assistant.js';
import { beijingTime } from '../lib/campaign-workflow.js';
import { btn, btnGhost, btnPrimary } from '../lib/ui.js';
import { PlanFields, PlanSummary, planProblem } from './AgentPlanFields.js';
import { WorkflowPanel } from './WorkflowPanel.js';
import './assistant-workflow.css';

export const statusLabels={
  pending:'待核对',needs_input:'待补充',ready:'待确认',verified:'已核实',partial:'部分完成',
  needs_review:'回执待核对',rejected:'已拒绝',expired:'已过期',
};
export const isClosed=(p:AgentProposal)=>['verified','rejected','expired'].includes(p.status);
const receiptLabels={call:'通话',annotation:'补充记录',memo:'备忘',campaign:'活动答复',task:'待办',reschedule:'改期'};
function receipt(item:AgentReceipt) {
  return receiptLabels[item.kind]+' · '+({verified:'已核实',needs_review:'待复核',blocked:'未执行'})[item.status]+' · '+item.message;
}
export function sourceLabel(name:string) {
  if(name==='web')return '保顾助手';
  return Object.hasOwn(assistantClients,name)?assistantClients[name as keyof typeof assistantClients]:name;
}
export function proposalRequest(id:string,action:'preview'|'confirm'|'reject',signal:AbortSignal,body:unknown) {
  return assistantRequest<AgentProposal>('proposals/'+encodeURIComponent(id)+'/'+action,signal,body);
}

export function AgentProposalReview({initial,onClose,onChanged,onCustomer}:{
  initial:AgentProposal;onClose:()=>void;onChanged:()=>void;onCustomer:(id:string)=>void;
}) {
  const [item,setItem]=useState(initial);
  const [edit,setEdit]=useState<AgentPlan|null>(null);
  const [agreed,setAgreed]=useState(false);
  const [rejecting,setRejecting]=useState(false);
  const [reason,setReason]=useState('');
  const {busy,error,run}=useAssistantRequest();
  const done=isClosed(item);
  const retry=item.status==='partial'||item.status==='needs_review';
  const problem=edit ? planProblem(edit,item.brief?.restriction) : '';
  const next=(edit??item.plan).next;
  const schedule=useScheduleReview(!done && !retry && !rejecting && next?.kind!=='existing' ? next?.due_at : null,
    item.customer_id,next?.kind==='reschedule'?next.id:undefined);
  const ready=(item.status==='ready' && !!item.brief)||retry;
  function send(action:'preview'|'confirm'|'reject'){
    if((action==='confirm'&&(!ready||!agreed||edit||rejecting||schedule.blocked)) || (action==='preview' && problem))return;
    const {proposal_id,revision}=item;
    const body=action==='confirm'?{revision,confirmed:true}:action==='reject'?{revision,reason}:edit?{revision,edit}:{};
    setAgreed(false);
    void run(signal=>proposalRequest(proposal_id,action,signal,body),updated=>{
      if(updated.proposal_id!==item.proposal_id||updated.customer_id!==item.customer_id)throw new Error('建议归属不一致，请刷新核对。');
      setItem({...updated,brief:updated.brief??item.brief});
      setEdit(null);
      setRejecting(false);
      if(action!=='preview')onChanged();
    });
  }
  return <WorkflowPanel title={'核对建议 · '+item.customer_name} busy={busy} onClose={onClose}
    onSubmit={()=>{}} actions={<>
      {done ? <button type="button" className={btnPrimary} onClick={onClose}>完成</button> :
        rejecting ? <>
          <button type="button" className={btnGhost} disabled={busy} onClick={()=>setRejecting(false)}>取消</button>
          <button type="button" className={btn} disabled={busy} onClick={()=>send('reject')}>确认拒绝</button>
        </> : edit ? <>
          <button type="button" className={btnGhost} disabled={busy} onClick={()=>setEdit(null)}>取消修改</button>
          <button type="button" className={btnPrimary} disabled={busy||!!problem} onClick={()=>send('preview')}>重新预览</button>
        </> : <>
          {!retry && <button type="button" className={btnGhost} disabled={busy} onClick={()=>{setAgreed(false);setRejecting(true)}}>拒绝</button>}
          {!retry && item.brief && <button type="button" className={btn} disabled={busy} onClick={()=>{setAgreed(false);setEdit(item.plan)}}>修改</button>}
          {ready ? <button type="button" className={btnPrimary} disabled={busy||!agreed||schedule.blocked} onClick={()=>send('confirm')}>{retry?'核对回执':'确认写入 CRM'}</button> :
            <button type="button" className={btnPrimary} disabled={busy} onClick={()=>send('preview')}>核对最新资料</button>}
        </>}
    </>}>
    <div className="workflow-summary">
      <strong>{item.customer_name} · {identityHint(item.customer_id,item.brief?.phone_last4)}</strong>
      <p className="workflow-sub">{sourceLabel(item.connection)} · {beijingTime(item.created_at)} · 第 {item.revision} 版</p>
      {!done && <p className="workflow-sub">有效至 {beijingTime(item.expires_at)} · 北京时间</p>}
      {item.brief?.restriction && <p className="workflow-warn">{item.brief.restriction}</p>}
    </div>
    <p role="status">{statusLabels[item.status]} · {item.message}</p>
    <details className="assistant-details"><summary>查看最初建议与原话</summary>
      <PlanSummary plan={item.original} brief={item.brief}/></details>
    {edit && item.brief ? <fieldset className="assistant-fields" disabled={busy}>
      <label>跟进内容<textarea aria-label="跟进内容" className="crm-field" value={edit.text} maxLength={4000} rows={4}
        onChange={e=>setEdit({...edit,text:e.target.value})}/></label>
      <PlanFields plan={edit} change={setEdit} brief={item.brief} candidates={item.candidates}/>
      {problem && <p role="status" className="workflow-warn">{problem}</p>}
    </fieldset>: <PlanSummary plan={item.plan} brief={item.brief}/>}
    {schedule.panel}
    {item.results.map((row,index)=><p key={index} className={row.status==='verified'?'workflow-sub':'workflow-warn'}>{receipt(row)}</p>)}
    {rejecting && <label>拒绝原因 · 可选<textarea className="crm-field" disabled={busy} rows={2} maxLength={500} value={reason} onChange={e=>setReason(e.target.value)}/></label>}
    {!done&&!edit&&!rejecting&&ready && <label className="workflow-check"><input type="checkbox" disabled={busy}
      checked={agreed} onChange={e=>setAgreed(e.target.checked)}/>
      {retry?'按原建议核对回执，继续处理未完成项':'已核对客户、原话及变更，只更新 CRM'}</label>}
    {busy && <p role="status">正在核对，请稍候…</p>}
    {error && <p role="alert" className="workflow-warn">{error} 请在「待核对」刷新这条建议的状态。</p>}
    {!edit && <button type="button" className="crm-link" disabled={busy} onClick={()=>onCustomer(item.customer_id)}>查看客户档案</button>}
  </WorkflowPanel>;
}
