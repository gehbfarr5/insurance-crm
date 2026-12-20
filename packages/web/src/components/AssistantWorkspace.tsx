import { identityHint } from '../lib/customer-identity.js';
import { useEffect, useRef, useState } from 'react';
import type { AgentBrief, AgentOpenFollowups, AssistantRouteResult, AgentProposal, AgentSearchResult } from '@insurance-crm/shared';
import { assistantTool, assistantRequest, dateRange, dueConditions, dueFilters, type Conditions, type AssistantSession, useAssistantRequest } from '../lib/assistant.js';
import type { TodayQuery } from '../lib/useTodayQuery.js';
import { beijingTime, responseLabel, actionLabels } from '../lib/campaign-workflow.js';
import { btn, btnPrimary } from '../lib/ui.js';
import { WorkflowPanel } from './WorkflowPanel.js';
import { AgentProposalReview, proposalRequest } from './AgentProposalReview.js';
import { AgentTaskLine, contactLabel, planProblem } from './AgentPlanFields.js';
import { followupProblem, prepareFollowup } from '../lib/agent-followup.js';
import { FollowupComposer } from './FollowupComposer.js';
import { AgentStatus, useAgentProvider } from './ProviderChoice.js';

function CustomerBrief({brief}:{brief:AgentBrief}) {
  const campaigns=brief.campaigns.filter(item=>item.related!==false);
  return <>
    <div className="workflow-summary"><strong>最近一次电话记录</strong><p>{contactLabel(brief.last_attempt)}</p>
      <strong>最近一次有效联系</strong><p>{contactLabel(brief.last_contact)}</p></div>
    <div className="workflow-summary"><strong>未完成承诺</strong>
      {!brief.followups.length && <p>未查到未完成待办。</p>}
      {brief.followups.map(task=><p key={task.id}><AgentTaskLine task={task}/></p>)}</div>
    <div className="workflow-summary"><strong>活动答复与到场情况</strong>
      {!campaigns.length && <p>没有已关联的活动。</p>}
      {campaigns.map(item=><p key={item.campaign_id}>{[beijingTime(item.event_date),item.name,
        item.needs_reconfirmation?'新时间待确认':item.reply?responseLabel[item.reply]:'暂无答复',
        item.attendance==='attended'?'已到场':item.attendance==='not_attended'?'未到场':'到场未登记'].filter(Boolean).join(' · ')}</p>)}</div>
    <p className="workflow-sub">CRM 档案 · {beijingTime(brief.read_at)} 读取 · 北京时间<br/>{brief.coverage}</p>
  </>;
}

function loadDue(c:Conditions,signal:AbortSignal){
  return assistantTool('open_followups',signal,dueFilters(c));
}

export function AssistantWorkspace({session,query,onCustomer,onChanged}:{
  session:AssistantSession;query:TodayQuery;onCustomer:(id:string)=>void;onChanged:()=>void;
}) {
  const launch=session.launch!;
  const {select,close}=session;
  const [phrase,setPhrase]=useState(launch.query??'');
  const [exclude,setExclude]=useState(false);
  const [matches,setMatches]=useState<AgentSearchResult>();
  const [brief,setBrief]=useState<AgentBrief|null>(null);
  const [writing,setWriting]=useState(launch.mode==='follow');
  const due=launch.mode==='due';
  const [conditions,setConditions]=useState<Conditions>(()=>launch.conditions??({...dateRange(false),address:'',exclude:false,action:''}));
  const [tasks,setTasks]=useState<AgentOpenFollowups>();
  const [refine,setRefine]=useState('');
  const [hint,setHint]=useState('');
  const [proposal,setProposal]=useState<AgentProposal>();
  const service=useAgentProvider(due && !brief);
  const {run,cancel,error,busy}=useAssistantRequest(due?105000:45000);
  const customerId=brief?.customer_id;
  const sourceText=launch.mode==='follow'&&(!query.mentions.length||query.mentions.length===1&&query.mentions[0].id===customerId)
    ?launch.suggestion?.text.trim() || query.text.trim():'';
  const owner=session.sourceOwner;
  const allowSource=!!sourceText && (owner.current?.text!==sourceText||owner.current?.customer===customerId);
  useEffect(()=>{
    if(writing&&customerId&&allowSource)owner.current={customer:customerId,text:sourceText};
  },[writing,customerId,allowSource,owner,sourceText]);
  const draft=customerId?session.drafts[customerId]:undefined;
  const consumed=useRef(false);
  useEffect(()=>{
    if (consumed.current || !brief || !customerId || !writing || !allowSource || draft ||
        !launch.suggestion || !launch.provider) return;
    consumed.current=true;
    session.keep(customerId,prepareFollowup(brief,launch.suggestion,launch.provider));
    if(query.text.trim()===sourceText && !query.files.length)query.clearComposer();
  },[allowSource,brief,customerId,draft,launch,query,session,sourceText,writing]);
  const problem=followupProblem(draft)||planProblem(draft?.plan??{text:''},brief?.restriction);
  const showBrief=(row:AgentBrief)=>{select(row);setBrief(row)};
  function lookup(){
    cancel();
    setMatches(undefined);
    if(phrase.trim())void run(signal=>assistantTool('find_customers',signal,{query:phrase.trim(),exclude_paused:exclude}),setMatches);
  }
  function choose(selection_id:string) {
    void run(signal=>assistantTool('customer_brief',signal,{selection_id}),showBrief);
  }
  useEffect(()=>{
    if(launch.customerId && !launch.query){
      const customer_id=launch.customerId;
      void run(async signal=>{
        const result=await assistantTool('find_customers',signal,{customer_id});
        const found=result.items.find(row=>row.customer_id===customer_id);
        if(!found)throw new Error('未找到原客户，请重新选择。');
        return assistantTool('customer_brief',signal,{selection_id:found.selection_id});
      },row=>{select(row);setBrief(row)});
    } else if(launch.mode==='due'){
      const initial=launch.conditions??{...dateRange(false),address:'',exclude:false,action:''} as const;
      void run(signal=>loadDue(initial,signal),setTasks);
    } else if(launch.query){
      const initial=launch.query;
      void run(async signal=>{
        const rows=await assistantTool('find_customers',signal,{query:initial});
        // Only an exact name with a single result can open the summary directly.
        // Four digits, a surname or a partial name still need disambiguation.
        if(rows.total===1 && rows.items.length===1 && rows.items[0].name===initial){
          return {brief:await assistantTool('customer_brief',signal,{selection_id:rows.items[0].selection_id})};
        }
        return {matches:rows};
      },result=>{
        if(result.brief){select(result.brief);setBrief(result.brief);}
        else setMatches(result.matches);
      });
    }
  },[launch,run,select]);
  function update(patch:Partial<Conditions>){
    cancel();setTasks(undefined);setHint('');setRefine('');
    setConditions({...conditions,...patch});
  }
  function searchDue(){
    const text=refine.trim();
    const {provider,ready}=service;
    setHint('');
    if(!text){
      void run(signal=>loadDue(conditions,signal),setTasks);
      return;
    }
    if(!provider || !ready){setHint('Agent 暂不可用，追问已保留。');return;}
    void run(async signal=>{
      const result=await assistantRequest<AssistantRouteResult>('route',signal,{
        provider,text,due_context:dueFilters(conditions),
      });
      if(result.kind==='clarify')throw new Error(result.question);
      if(result.kind!=='due')throw new Error('未能识别待办条件，请重新追问。');
      const next=dueConditions(result);
      return {next,rows:await loadDue(next,signal)};
    },({next,rows})=>{
      setConditions(next);setTasks(rows);setRefine('');
    });
  }
  function preview(){
    if(!draft||!brief||!customerId||problem||busy)return;
    void run(async signal=>{
      const status=await assistantTool('propose_followup',signal,{
        ...draft.plan,request_id:draft.requestId,selection_id:brief.selection_id,
      });
      return proposalRequest(status.proposal_id,'preview',signal,{});
    },row=>{
      if(row.customer_id!==customerId)throw new Error('建议客户不一致，请在「待核对」复核。');
      session.keep(customerId);
      setProposal(row);
    });
  }
  if(proposal)return <AgentProposalReview initial={proposal} onCustomer={onCustomer} onChanged={onChanged} onClose={close}/>;
  function switchPerson(){
    cancel();
    setPhrase('');setMatches(undefined);setBrief(null);select(null);
    setWriting(false);
  }
  const title=brief ? (writing?'整理跟进':'客户摘要')+' · '+brief.name : due?'未完成承诺':writing?'先选择跟进客户':'查客户';
  return <WorkflowPanel title={title} busy={!!brief&&writing&&busy} onClose={close}
    onSubmit={()=>{if(!brief){if(due)searchDue();else lookup()}}}
    actions={<>
      {busy && <span role="status" className="workflow-sub">正在读取…</span>}
      {!brief ? <button type="submit" className={btnPrimary} disabled={busy||(!due&&!phrase.trim())||(due&&!!refine.trim()&&!service.ready)}>{due?'查看符合条件的待办':'查找客户'}</button> :
        writing ? <>
          <button type="button" className={btn} disabled={busy} onClick={()=>setWriting(false)}>返回摘要</button>
          <button type="button" className={btnPrimary} disabled={busy||!!problem} onClick={preview}>生成核对预览</button>
        </> : <>
          {customerId&&<button type="button" className={btn} onClick={()=>onCustomer(customerId)}>查看客户档案</button>}
          <button type="button" className={btnPrimary} disabled={!customerId} onClick={()=>setWriting(true)}>{draft?'继续跟进草稿':'整理跟进'}</button>
        </>}
    </>}>
    {brief ? <>
      <div className="workflow-line">
        <strong>{brief.name} · {identityHint(brief.customer_id,brief.phone_last4)}</strong>
        <button type="button" className="crm-link" disabled={busy} onClick={switchPerson}>{due?'返回待办':'切换客户'}</button>
      </div>
      {brief.restriction && <p role="status" className="workflow-warn">{brief.restriction}</p>}
      {writing && customerId ? <fieldset className="assistant-fields" key={customerId} disabled={busy}>
        <FollowupComposer brief={brief} draft={draft} change={value=>session.keep(customerId,value)}
          source={allowSource && !consumed.current ? sourceText : undefined}/>
        {problem && <p className="workflow-sub" role="status">{problem}</p>}
      </fieldset> : <CustomerBrief brief={brief}/>}
    </> : due ? <>
      <div className="workflow-date">
        <label>从<input type="date" className="crm-field" value={conditions.from} onChange={e=>update({from:e.target.value})}/></label>
        <label>至<input type="date" className="crm-field" value={conditions.through} onChange={e=>update({through:e.target.value})}/></label>
      </div>
      <p className="workflow-sub">北京时间 · 最多 31 天 · <button type="button" className="crm-link" onClick={()=>update(dateRange(true))}>换到下周</button></p>
      <label>服务类型<select className="crm-field" value={conditions.action} onChange={e=>update({action:e.target.value as Conditions['action']})}>
        <option value="">全部服务</option>{Object.entries(actionLabels).map(([id,label])=><option key={id} value={id}>{id==='other'?label+'（含微信）':label}</option>)}
      </select></label>
      <label>住宅地址含<input className="crm-field" maxLength={40} value={conditions.address} onChange={e=>update({address:e.target.value})}/></label>
      <label className="workflow-check"><input type="checkbox" checked={conditions.exclude} onChange={e=>update({exclude:e.target.checked})}/>排除暂停电话的客户</label>
      <AgentStatus agent={service} />
      <label>在现有条件上追问<input className="crm-field" maxLength={400} placeholder="只看城南 / 再排除暂停电话的" value={refine}
        onChange={e=>{cancel();setRefine(e.target.value);setHint('');setTasks(undefined)}}/></label>
      <p className="workflow-sub">追问只发送当前筛选条件和问题，不附带客户名单。</p>
      {hint&&<p role="alert">{hint}</p>}
      {tasks&&<>
        <p role="status">CRM 待办 · 共 {tasks.total} 项{tasks.total>tasks.items.length?'，仅列前 '+tasks.items.length+' 项，请缩小范围':''}</p>
        {tasks.items.map(item=><button key={item.id} className="assistant-option" type="button" disabled={busy} onClick={()=>choose(item.selection_id)}>
          <strong>{item.name} · {identityHint(item.customer_id,item.phone_last4)}</strong><span><AgentTaskLine task={item}/></span></button>)}
      </>}
    </> : <>
      <label>姓名或手机尾号<input className="crm-field" maxLength={80} placeholder="输入姓名或末四位" value={phrase}
        onChange={e=>{cancel();setPhrase(e.target.value);setMatches(undefined)}}/></label>
      <label className="workflow-check"><input type="checkbox" checked={exclude} onChange={e=>{cancel();setExclude(e.target.checked);setMatches(undefined)}}/>排除暂停电话的客户</label>
      {matches && <p role="status">匹配 {matches.total} 位{matches.total>matches.items.length?'，仅列前五位，请缩小范围':''}{matches.total>0?'。请选择要查看的客户。':''}</p>}
      {matches?.items.map(item=><button key={item.selection_id} className="assistant-option" type="button" disabled={busy}
        onClick={()=>choose(item.selection_id)}><strong>{item.name}</strong>
        <span>{identityHint(item.customer_id,item.phone_last4)}{item.customer_id&&session.drafts[item.customer_id]&&' · 有草稿'}</span></button>)}
    </>}
    {error && <p role="alert" className="workflow-warn">{error}{writing && brief?' 请先在「待核对」检查建议，或返回摘要重新选择客户。':''}</p>}
  </WorkflowPanel>;
}
