import { areaHint, identityHint } from '../lib/customer-identity.js';
import {campaignFactBlock, campaignPhase, type CampaignListItem, type CampaignMember, type Customer, type Followup} from '@insurance-crm/shared';
import { useMemo, useRef, useState, type FormEvent } from 'react';
import { Check, ChevronDown, Columns3, List, Plus, Search, X } from 'lucide-react';
import { ApiUnauthorizedError, api } from '../api.js';
import {
  beijingTime, dateFromForm, needsReconfirmation, replySlot, filters, groupMember, lanes, matchMember, mayNeedNotice, outcomeLabel, responseLabel, rosterSearch,
  type Answer, type Member, type MemberEdit, type RosterFilter,
} from '../lib/campaign-workflow.js';
import { badgeCls, btn, btnGhost, btnPrimary, inputCls } from '../lib/ui.js';
import { InteractionSource } from './TaskSchedule.js';
import { plannedTime } from '../lib/task-workflow.js';
import { MemberReview } from './MemberReview.js';
import { WorkflowPanel } from './WorkflowPanel.js';

const stageNames:Record<Member['stage'], string>={
  imported:'待筛查',screened_in:'已入选',screened_out:'未入选',invited:'已邀约',attended:'已到场',
  round2_qualified:'进入二轮',nurture:'待培育',closed:'已结束',
};
const attendanceNames = { attended:'已到场',not_attended:'未到场' };
type Attendance=keyof typeof attendanceNames;
export type MemberSelection = {id:string; name:string; hint?:string; existing?:Member};
type SaveMember=(selection:MemberSelection,fields:MemberEdit)=>Promise<boolean>;

function hint(c:Customer) {
  const phone=c.primary_phone??c.phones[0]?.value;
  return identityHint(c.id, phone);
}
function identity(m:Member){
  return identityHint(m.customer_id, m.customer_phone_last4);
}
function memberAction(member:Member,frozen:boolean,filter:RosterFilter) {
  if(!frozen && filter!=='pending' && filter!=='notified')return '编辑邀约';
  if(member.notified_at)return '更正通知';
  return mayNeedNotice(member)?'登记通知':'补充说明';
}

function MemberSheet({selection,campaign,busy,onSave,onClose,onSelect,issue,draft,filter}:{
  selection:MemberSelection;
  campaign:CampaignListItem;
  busy:boolean;
  onSave:SaveMember;
  onClose:()=>void;
  onSelect:(s:MemberSelection)=>void;
  issue:string;
  draft?:Partial<MemberEdit>;
  filter:RosterFilter;
}) {
  const member=selection.existing;
  const before = member?.prior_acceptances?.[0];
  const pending = !!member && needsReconfirmation(member);
  const [draftStage,setStage]=useState<CampaignMember['stage']>(draft?.stage??member?.stage??'screened_in');
  const [draftReply,setReply]=useState<Answer|''>(draft?.invite_reply??member?.invite_reply??'');
  const [notes,setNotes]=useState(member?.invite_result??'');
  const [notice,setNotice]=useState(!!member?.notified_at);
  const current=campaign.members.find(m=>m.customer_id===selection.id);
  const conflict=current?.updated_at!==member?.updated_at;
  const canNotify=member && (member.notified_at || mayNeedNotice(member));
  const frozen=campaign.status==='cancelled' || campaign.status==='archived';
  const locked=busy || conflict;
  const stage=frozen && member ? member.stage : draftStage;
  const reply=frozen && member ? member.invite_reply??'' : draftReply;
  const title=member?memberAction(member,frozen,draft?'all':filter):'加入名单';
  const changed=!member || stage!==member.stage || reply!==(member.invite_reply??'') || notes.trim()!==(member.invite_result??'') || notice!==!!member.notified_at;
  async function save(){
    if(locked || !changed) return;
    const ok=await onSave(selection,{
      stage,invite_result:notes.trim(),...(reply?{invite_reply:reply}:{}),
      ...(notice!==!!member?.notified_at ? {notified_at:notice?new Date().toISOString():null} : {}),
    });
    if(ok)onClose();
  }
  return <WorkflowPanel title={title} busy={busy} onClose={onClose} onSubmit={()=>void save()}
    actions={<><button type="button" className={btn} disabled={busy} onClick={onClose}>取消</button>
      <button className={btnPrimary} disabled={locked || !changed}>{busy?'核对中…':member?'保存本场记录':'确认加入'}</button></>}>
    <div className="workflow-summary"><strong>{selection.name} · {member?identity(member):selection.hint||identityHint(selection.id)}</strong>
      <p>{campaign.name} · {beijingTime(campaign.event_date) || '时间待定'}</p>
      {frozen && member && <p>{stageNames[member.stage]} · {outcomeLabel(member)}</p>}
      {pending && before && <>
        <p>原时段 {beijingTime(before.event_date)||'时间待定'} · 明确答应{before.quote && (before.interaction_id?' · 当时的补充 · ':' · ')+before.quote}</p>
        {before.interaction_id && <InteractionSource customerId={selection.id} memberId={member?.id}
          slot={replySlot(member,before.interaction_id,campaign.event_date)} interactionId={before.interaction_id}/>}
        <p>新时间待确认。只登记通知不会计为答应，请根据客户对新时段的答复选择。</p>
      </>}
    </div>
    {conflict && <p role="alert" className="workflow-warn">名单已更新。
      {current && <button className={btn} type="button" onClick={()=>onSelect({ ...selection,existing:current })}>读取当前记录</button>}
    </p>}
    {!!draft && !frozen && <p className="workflow-sub">已预览新的位置，确认后才会更新本场。</p>}
    <fieldset className="workflow-fields" disabled={locked}>
      {!frozen && <>
        <label>跟进阶段
          <select className={inputCls} value={stage} onChange={e=>setStage(e.target.value as Member['stage'])}>
            {Object.entries(stageNames).filter(([key])=>key!=='attended' || member?.stage==='attended').map(([key,label])=>
              <option key={key} value={key}>{label}</option>)}
          </select>
        </label>
        <label>客户对本场的答复
          <select className={inputCls} value={reply} onChange={e=>{
            const value=e.target.value as Answer|'';
            setReply(value);
            if(value && ['imported','screened_in'].includes(stage))setStage('invited');
          }}>
            {!member?.invite_reply && <option value="">{pending?'新时间待确认':'未登记答复'}</option>}
            {Object.entries(responseLabel).map(([value,label])=><option value={value} key={value}>{label}</option>)}
          </select>
        </label>
        {reply==='withdrawn' && <p className="workflow-sub">只登记此人退出。其他成员、整场活动和已发生的出席不受影响。</p>}
      </>}
      <label>{campaignFactBlock(campaign,'review')?'会前沟通与答复补充':'答复补充'}
        <textarea className={inputCls} value={notes} maxLength={2000} rows={3} onChange={e=>setNotes(e.target.value)} placeholder="保留客户的原话"/>
      </label>
      {canNotify && <label className="workflow-check">
        <input type="checkbox" checked={notice} onChange={e=>setNotice(e.target.checked)}/>
        已实际告知这位客户场次变更
      </label>}
      {member?.notified_at && <p className="workflow-sub">通知登记于 {beijingTime(member.notified_at)}。{!notice && '保存后将撤销该通知登记。'}</p>}
      <p className="workflow-sub">这里仅更新 CRM 名单。既不会联系客户，也不会自动登记签到。</p>
    </fieldset>
    {issue && <p role="alert" className="crm-error">{issue}</p>}
  </WorkflowPanel>;
}

function MemberHistory({member,campaigns,onSelect,origins,eventDate}:{eventDate:string|null;member:Member;campaigns:CampaignListItem[];onSelect:(id:string)=>void;origins:CampaignListItem[]}) {
  const [tasks,setTasks]=useState<Followup[]>([]);
  const [message,setMessage]=useState('');
  const generation=useRef(0);
  const hasTask=member.reviews?.some(r=>r.followup_id);
  async function read(){
    const current=++generation.current;
    setMessage('正在核对后续待办…');setTasks([]);
    try {
      const result=await api.getCustomer360(member.customer_id);
      if(current!==generation.current)return;
      setTasks(result.followups.filter(t=>t.customer_id===member.customer_id));setMessage('');
    } catch(e) {if(current===generation.current)setMessage(e instanceof Error ? e.message : '待办未能读回')}
  }
  return <details className="roster-history" onToggle={e=>{if(e.currentTarget.open && hasTask)void read()}}>
    <summary>查看记录 <ChevronDown size={13} aria-hidden/></summary>
    <div>
      <p>本场电话记录 {member.call_attempts} 通 {member.last_call_at?' · 最近 '+beijingTime(member.last_call_at):''}</p>
      {origins.map(c=><button className="crm-link" key={c.id} type="button" onClick={()=>onSelect(c.id)}>来自 · {c.name} {beijingTime(c.event_date)}</button>)}
      {member.invite_result && <p>答复补充 · {member.invite_result}</p>}
      {member.reply_interaction_id && <InteractionSource key={member.reply_interaction_id}
        customerId={member.customer_id} memberId={member.id} slot={replySlot(member,member.reply_interaction_id,eventDate)}
        interactionId={member.reply_interaction_id}/>}
      {member.prior_acceptances?.map(old=><div key={old.changed_at}>
        <p>原时段 {beijingTime(old.event_date)||'时间待定'} · 明确答应{old.quote && (old.interaction_id?' · 当时的补充 · ':' · ')+old.quote}
          {'（'+beijingTime(old.changed_at)+' 改期前）'}</p>
        {old.interaction_id && <InteractionSource customerId={member.customer_id} memberId={member.id}
          slot={replySlot(member,old.interaction_id,eventDate)} interactionId={old.interaction_id}/>}
      </div>)}
      {member.notified_at && <p>已登记通知 · {beijingTime(member.notified_at)}</p>}
      {member.round2_notes && <p>原判断 · {member.round2_notes}</p>}
      {member.attendance_history?.map(h=><p key={h.id}>
        {beijingTime(h.occurred_at)} 发生 · {beijingTime(h.created_at)} 登记 · {h.previous_outcome ? attendanceNames[h.previous_outcome]+' → ' : ''}
        {attendanceNames[h.outcome]} · {h.recorded_by_actor}{h.correction_reason?' · '+h.correction_reason:''}
      </p>)}
      {member.reviews?.map(r=>{
        const next=r.next;
        const c=next?.kind==='campaign' ? campaigns.find(i=>i.id===next.campaign_id):undefined;
        const task=tasks.find(t=>t.id===r.followup_id);
        return <div key={r.interaction_id} className="workflow-summary">
          <small>{beijingTime(r.created_at)} · 会后沟通</small>
          {r.quote && <p>客户原话 · {r.quote}</p>}{r.judgment && <p>顾问判断 · {r.judgment}</p>}
          {next?.kind==='campaign' && (c ? <button type="button" className="crm-link" onClick={()=>onSelect(c.id)}>
            下一场 · {c.name} {beijingTime(c.event_date)}</button>:<p>下一场活动待核对</p>)}
          {next?.kind==='event' && <p>已关联原日程 · {next.event_binding.event_uid.slice(-8)} {next.event_binding.recurrence_id??''}</p>}
          {r.followup_id && <p>{task ? task.title+' · 计划 '+plannedTime(task.due_at)+
            (task.status==='done'?' · 已完成 '+beijingTime(task.completed_at):task.status==='cancelled'?' · 已取消':'')
            : '已关联待办 '+r.followup_id.slice(-6)+' · 待核对'}</p>}
        </div>;
      })}
      {message && <p role="status">{message}</p>}
    </div>
  </details>;
}

const glance:RosterFilter[]=['selected','invited','accepted','attended','review'];
type Lane=keyof typeof lanes;

export function CampaignRoster({
  campaign,campaigns,busy,readOnly,onUnauthorized,onSaveMember,onAttendance,onCustomer,onSelect,reload,issue,
}:{
  campaign:CampaignListItem;
  campaigns:CampaignListItem[];
  busy:boolean;
  readOnly:boolean;
  onUnauthorized:()=>void;
  onSaveMember:SaveMember;
  onAttendance:(member:Member,outcome:Attendance,reason?:string,occurred?:string)=>Promise<boolean>;
  onCustomer:(id:string)=>void;
  onSelect:(id:string)=>void;
  reload:()=>Promise<void>;
  issue:string;
}) {
  const [review,setReview]=useState<string|null>(null);
  const [attend,setAttend]=useState<{member:Member;outcome:Attendance}>();
  const [reason,setReason]=useState('');
  const [occurred,setOccurred]=useState('');
  const phase=campaignPhase(campaign);
  const history=phase==='past';
  const reviewBlock=campaignFactBlock(campaign,'review');
  const arrivalBlock=campaignFactBlock(campaign,'attended');
  const [query,setQuery]=useState('');
  const [results,setResults]=useState<Awaited<ReturnType<typeof api.searchCustomers>>>();
  const [searching,setSearching]=useState(false);
  const [searchError,setSearchError]=useState('');
  const [selection,setSelection]=useState<MemberSelection>();
  const [draft,setDraft]=useState<Partial<MemberEdit>>();
  const [adding,setAdding]=useState(false);
  const [term,setTerm]=useState('');
  const [filter,setFilter]=useState<RosterFilter>('all');
  const [board,setBoard]=useState(false);
  const [dragging,setDragging]=useState('');
  const [hintMessage,setHintMessage]=useState('');
  const generation=useRef(0);
  const sourceByCustomer=useMemo(()=>{
    const links=new Map<string, CampaignListItem[]>();
    for (const candidate of campaigns){
      if(candidate.id===campaign.id) continue;
      for(const m of candidate.members){
        if(!m.reviews?.some(r=>r.next?.kind==='campaign' && r.next.campaign_id===campaign.id))continue;
        const prior=links.get(m.customer_id)??[];
        prior.push(candidate);
        links.set(m.customer_id,prior);
      }
    }
    return links;
  },[campaign.id,campaigns]);
  const members=new Set(campaign.members.map(m=>m.customer_id));
  const candidates=results?.customers.filter(c=>c.status==='active' && !members.has(c.id))??[];
  const unavailable=(k:RosterFilter)=>k==='review' && !!reviewBlock;
  const count=(k:RosterFilter)=>unavailable(k)?0:campaign.members.filter(m=>matchMember(m,k)).length;
  const selectedFilter=unavailable(filter)?'all':filter;
  const visible=rosterSearch(campaign.members,term,selectedFilter);
  const frozen=campaign.status==='cancelled' || campaign.status==='archived';
  const reviewTarget=campaign.members.find(m=>m.id===review);
  const selectionChanged=frozen || (attend && (campaignFactBlock(campaign,attend.outcome)!==null ||
    campaign.members.find(m=>m.id===attend.member.id)?.updated_at!==attend.member.updated_at));

  async function search(e:FormEvent<HTMLFormElement>){
    e.preventDefault();
    if(!query.trim() || searching || busy)return;
    const current=++generation.current;
    setSearching(true);setSearchError('');setResults(undefined);
    try {
      const response=await api.searchCustomers({query:query.trim(),limit:30});
      if(current===generation.current)setResults(response);
    } catch(e) {
      if(current!==generation.current)return;
      if(e instanceof ApiUnauthorizedError)onUnauthorized();
      else setSearchError(e instanceof Error?e.message:'查找失败');
    }finally {if(current===generation.current)setSearching(false)}
  }

  function edit(m:Member,changes?:Partial<MemberEdit>) {
    setSelection({id:m.customer_id,name:m.customer_name,existing:m});setDraft(changes);
  }
  function previewMove(lane:Lane) {
    const person=visible.find(m=>m.id===dragging);
    setDragging('');
    if(!person || groupMember(person)===lane || frozen || busy)return;
    if(person.attendance || lane==='attended' || lane==='missed'){
      setHintMessage(campaignFactBlock(campaign,lane==='missed'?'not_attended':'attended') ?? '出席请通过「记到场」或「记未到场」登记，更正需保留原因。');return;
    }
    if(lane==='candidate') {
      setHintMessage('已发出的邀请需保留记录。可打开「编辑邀约」核对答复。');return;
    }
    setHintMessage('');
    edit(person,{stage:'invited',invite_reply:lane==='accepted'?'accepted':lane==='out'?'withdrawn':'tentative'});
  }
  function showPerson(m:Member){
    return <article key={m.id} className="roster-item" draggable={board && !readOnly && !busy && !frozen}
      onDragStart={e=>{e.dataTransfer.setData('text/plain',m.id);e.dataTransfer.effectAllowed='move';setDragging(m.id)}}
      onDragEnd={()=>setDragging('')}>
      <div className="roster-identity">
        <button type="button" className="crm-link" onClick={()=>onCustomer(m.customer_id)}>{m.customer_name}</button>
        <small>{identity(m)} · {stageNames[m.stage]}</small>
      </div>
      <div className="roster-answer">
        <span className={badgeCls(m.invite_reply==='accepted'?'info':'neutral')}>{outcomeLabel(m)}</span>
        <small>{m.call_attempts} 通 · {m.attendance?attendanceNames[m.attendance.outcome]:'未登记出席'}</small>
        {m.notified_at && <small>已通知</small>}
      </div>
      <div className="roster-controls" aria-label={m.customer_name+' '+identity(m)+'的名单操作'}>
        <button type="button" className={btn} disabled={busy || readOnly} onClick={()=>edit(m)}>
          {memberAction(m,frozen,filter)}
        </button>
        {!frozen && !readOnly && <>
          {!reviewBlock && <button type="button" className={btn} disabled={busy} onClick={()=>setReview(m.id)}>记会后沟通</button>}
          {(['attended','not_attended'] as const).filter(outcome=>m.attendance?.outcome!==outcome &&
            !(outcome==='attended'?arrivalBlock:reviewBlock)).map(outcome=>
            <button type="button" className={btnGhost} key={outcome} disabled={busy}
              aria-label={'将 '+m.customer_name+' '+identity(m)+' 标为'+attendanceNames[outcome]}
              onClick={()=>{
                setReason('');
                const oldTime=m.attendance?.occurred_at;
                const early=oldTime && campaign.event_date && Date.parse(oldTime)<Date.parse(campaign.event_date);
                const time=outcome==='not_attended' && early ? campaign.event_date : (oldTime ?? campaign.event_date);
                setOccurred(beijingTime(time).replace(' ','T'));
                setAttend({member:m,outcome});
              }}>
              {m.attendance?'更正为'+attendanceNames[outcome]:outcome==='attended'?'记到场':'记未到场'}
            </button>)}
        </>}
      </div>
      <MemberHistory member={m} eventDate={campaign.event_date} campaigns={campaigns} onSelect={onSelect} origins={sourceByCustomer.get(m.customer_id)??[]}/>
    </article>;
  }

  return <section aria-label="活动名单" className="roster">
    {!frozen && <p className="workflow-sub">
      {reviewBlock ? reviewBlock+'。' : history ? '历史补录 · 请核对实际发生时间，补录时间将另行保留。' : '已到开场时间，请按现场实际情况登记。'}
      {campaign.members.some(needsReconfirmation) && <button type="button" className="crm-link"
        onClick={()=>{setTerm('');setFilter('reconfirm')}}>新时间待确认 {campaign.members.filter(needsReconfirmation).length} 人</button>}
    </p>}
    <div className="roster-metrics">
      {glance.map(k=><button type="button" key={k} disabled={unavailable(k)} aria-pressed={selectedFilter===k} onClick={()=>{setTerm('');setFilter(k===filter?'all':k)}}>
        <small>{filters[k]}</small>
        <strong>{count(k)}</strong>
      </button>)}
    </div>
    <div className="roster-bar">
      <button type="button" className={btnGhost} aria-pressed={!board} onClick={()=>setBoard(false)}><List size={15} aria-hidden/>名单</button>
      <button type="button" className={btnGhost} aria-pressed={board} onClick={()=>setBoard(true)}><Columns3 size={15} aria-hidden/>看板</button>
      <span role="status" className="workflow-sub">{visible.length} / {members.size} 人</span>
      {!readOnly && !frozen && <button type="button" className={btn} style={{marginLeft:'auto'}} disabled={busy}
        aria-expanded={adding} onClick={()=>setAdding(!adding)}>
        {adding?<X size={14} aria-hidden/>:<Plus size={14} aria-hidden/>}加入客户
      </button>}
    </div>
    {adding && !readOnly && !frozen && <div className="roster-add">
      <form className="workflow-line" onSubmit={e=>void search(e)}>
        <input type="search" className={inputCls} placeholder="查找 CRM 客户，输入姓名或手机" aria-label="查找 CRM 客户" value={query} disabled={busy}
          onChange={e=>{generation.current++;setQuery(e.target.value);setSearching(false);setResults(undefined);setSearchError('')}}/>
        <button className={btn} disabled={busy || searching || !query.trim()}><Search size={14} aria-hidden/>查找</button>
      </form>
      {searching && <p role="status" className="workflow-sub">正在查找客户…</p>}
      {searchError && <p role="alert" className="crm-error">{searchError}</p>}
      {results?.truncated && <p className="workflow-sub">结果较多，请输入更完整的姓名或号码。</p>}
      {results && !candidates.length && <p className="workflow-sub">{results.customers.length?'匹配的客户已在名单中或不可用。':'没有匹配的客户。'}</p>}
      {candidates.map(c=><button key={c.id} type="button" className="roster-add-row" onClick={()=>{setDraft(undefined);setSelection({id:c.id,name:c.name,hint:hint(c)})}} disabled={busy}>
        <strong>{c.name}</strong> <span>{hint(c)} {areaHint(c.address)}</span> <Plus size={14} aria-hidden/>
      </button>)}
    </div>}
    <div className="roster-search workflow-line">
      <input type="search" className={inputCls} placeholder="搜本场姓名或尾号" aria-label="搜索本场名单" value={term} onChange={e=>setTerm(e.target.value)}/>
      <select className={inputCls} value={selectedFilter} aria-label="筛选本场成员" onChange={e=>setFilter(e.target.value as RosterFilter)}>
        {(Object.keys(filters) as RosterFilter[]).map(k=><option value={k} key={k} disabled={unavailable(k)}>{filters[k]} · {count(k)}</option>)}
      </select>
    </div>
    {(filter==='pending' || filter==='notified' || frozen) && <p className="workflow-sub">
      待通知按本场邀约和历史答复列出，已谢绝、退出或已登记通知的人不再列入。登记前先与客户确认，不会自动发消息。
    </p>}
    {hintMessage && board && <p role="status" className="workflow-warn">{hintMessage}</p>}
    {!visible.length ? <p className="roster-empty">{members.size?'没有符合当前条件的成员。':'名单为空。'}
      {members.size>0 && <button className={btn} onClick={()=>{setFilter('all');setTerm('')}}>清空筛选</button>}
    </p>: board ? <div className="roster-board">
      {(Object.keys(lanes) as Lane[]).map(lane=>{
        const group=visible.filter(m=>groupMember(m)===lane);
        return <section key={lane} className="roster-lane" onDrop={e=>{e.preventDefault();previewMove(lane)}}
          onDragOver={e=>{if(dragging)e.preventDefault()}}>
          <h3>{lanes[lane]} <small>{group.length}</small></h3>
          {group.map(showPerson)}
        </section>;
      })}
    </div>:<div className="roster-list">
      <div className="roster-head"><span>客户</span><span>答复与出席</span><span>本场操作</span></div>
      {visible.map(showPerson)}
    </div>}
    {!readOnly && selection && (!frozen || selection.existing) && <MemberSheet key={selection.id+(selection.existing?.updated_at??'')} selection={selection} campaign={campaign} busy={busy} filter={filter}
      onSave={onSaveMember} onClose={()=>setSelection(undefined)} onSelect={s=>{setDraft(undefined);setSelection(s)}} issue={issue} draft={draft}/>}
    {!readOnly && attend && <WorkflowPanel busy={busy} title={attend.member.attendance?'更正出席':history?'历史补录出席':'登记出席'} onClose={()=>setAttend(undefined)}
      onSubmit={()=>{if(!selectionChanged && (!attend.member.attendance || reason.trim()))void onAttendance(attend.member,attend.outcome,reason.trim(),history?dateFromForm(occurred)??undefined:undefined).then(ok=>{if(ok)setAttend(undefined)})}}
      actions={<><button className={btn} type="button" disabled={busy} onClick={()=>setAttend(undefined)}>取消</button>
        <button className={btnPrimary} disabled={busy || selectionChanged || (history && !occurred) || (!!attend.member.attendance && !reason.trim())}>
          <Check size={14} aria-hidden/>{busy?'正在核对…':attend.member.attendance?'确认更正':'确认登记'}</button></>}>
      <p>{campaign.name} · {beijingTime(campaign.event_date)}</p>
      <div className="workflow-summary">
        <strong>{attend.member.customer_name} · {identity(attend.member)}</strong>
        <p>{attend.member.attendance?attendanceNames[attend.member.attendance.outcome]+' → ':''}{attendanceNames[attend.outcome]}</p>
      </div>
      {phase==='arrival' && <p className="workflow-warn">还没开场。请确认客户已在现场，登记后不能直接撤回到未登记。</p>}
      {history && <label>实际发生时间 · 北京时间
        <input type="datetime-local" className={inputCls} disabled={busy || selectionChanged} required
          min={attend.outcome==='not_attended'?beijingTime(campaign.event_date).replace(' ','T'):undefined}
          value={occurred} max={beijingTime(new Date().toISOString()).replace(' ','T')} onChange={e=>setOccurred(e.target.value)}/>
        <small>默认填入原出席时间或开场时间，请核对后确认。</small>
      </label>}
      {attend.member.attendance && <label>更正原因<input className={inputCls} disabled={busy || selectionChanged} required maxLength={2000} value={reason} onChange={e=>setReason(e.target.value)}/></label>}
      {selectionChanged && <p role="alert" className="crm-error">名单已更新，请返回核对最新出席。</p>}
      {issue && <p role="alert" className="crm-error">{issue}</p>}
    </WorkflowPanel>}
    {!readOnly && reviewTarget && <MemberReview key={reviewTarget.id} member={reviewTarget} campaigns={campaigns} campaignId={campaign.id} frozen={frozen || !!reviewBlock} close={()=>setReview(null)} reload={reload}/>}
  </section>;
}

