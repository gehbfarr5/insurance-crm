import { allowsWechat, conflictsWithPreference, wechatTitle, ageFromBirthday, aggregateCallStats, EMPTY_CALL_STATS, type WechatTouchScenario } from '@insurance-crm/shared';
import { PreCallBrief } from './PreCallBrief.js';
import { taskTitleField, preferredPlan } from '../lib/contact-plan.js';
import { useCallContact } from '../lib/call-contact.js';
import { appointmentRequest, saveAppointment } from '../lib/call-appointment.js';
import { identityHint } from '../lib/customer-identity.js';
import { PhoneReview } from './PhoneReview.js';
import { useScheduleReview } from './ScheduleReview.js';
import type { CampaignListItem, Followup, Interaction, TodayResult } from '@insurance-crm/shared';
import { ArrowRight, CalendarDays, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { api, ApiRequestError, req } from '../api.js';
import { useDialogControl } from '../lib/dialog.js';
import { beijingInputToIso, beijingTime, dueAt } from '../lib/campaign-workflow.js';
import { plannedTime, sameDeadline, timeFields } from '../lib/task-workflow.js';
import { TaskDateFields } from './TaskSchedule.js';
import { eventKey, eventTime } from '../lib/today-date.js';
import { btn, btnPrimary, inputCls } from '../lib/ui.js';
import { callLabels, changeCall, followupRequest, fortnight, hasCallDraftContent, isAppointmentDraft, replies, type CallDraft, type CallOutcome, type Reply } from '../lib/call-queue.js';
import { CustomerPicker, type PersonRef } from './CustomerPicker.js';

type Candidate = Pick<Interaction,'id'|'occurred_at'|'outcome'>;
type Preview = {status:'ready'|'already_recorded'|'needs_review';customer?:PersonRef;interaction?:Candidate;candidates?:Candidate[]};
const format=(s:string, dateOnly=false, seconds=false)=>new Date(s).toLocaleString('zh-CN',{
  timeZone:'Asia/Shanghai',month:'numeric',day:'numeric',
  ...(dateOnly?{}:{hour:'2-digit',minute:'2-digit',second:seconds?'2-digit':undefined}),
});
const message=(e:unknown)=>e instanceof Error?e.message:String(e);
const campaignTitle=(c:CampaignListItem)=>c.name+' · '+(c.event_date?format(c.event_date):'时间待定');

function Dates(){
  const [range]=useState(()=>fortnight());
  const [result,setResult]=useState<TodayResult['calendar']>();
  const [error,setError]=useState('');
  useEffect(()=>{
    const controller=new AbortController();
    req<TodayResult>('api/v1/today?'+new URLSearchParams(range),{signal:controller.signal})
      .then(r=>setResult(r.calendar)).catch(e=>{if(!controller.signal.aborted)setError(message(e))});
    return ()=>controller.abort();
  },[range]);
  return <section className="v2-call-days">
    <strong>{format(range.from,true)} – {format(new Date(Date.parse(range.to)-1).toISOString(),true)} · 北京时间</strong>
    {error || result?.status==='unavailable'? <p role="alert">日历未读全，空档未知。{error||result?.message}</p>
      : !result ? <p role="status">正在核对工作日历…</p> :
      result.items.length ? <ol>{result.items.slice().sort((a,b)=>a.start.localeCompare(b.start)).map(e=><li key={eventKey(e)}>
        <time>{e.all_day ? format(e.start,true)+' 全天' : eventTime(e)}</time>
        <span>{e.title}{e.status.toLowerCase()==='cancelled'?' · 已取消':''}{e.location?' · '+e.location:''}</span>
      </li>)}</ol>:<p>工作日历这两周暂无已登记的安排。</p>}
  </section>;
}

export function CallRecorder({draft:d,onChange,onClose,onSaved,onWechatTouch}:{
  draft:CallDraft;onChange:(d:CallDraft)=>void;
  onClose:(d:CallDraft,next?:boolean,skip?:boolean,silentDiscard?:boolean)=>void;
  onSaved:()=>void;
  onWechatTouch?:(person:PersonRef, scenario?:WechatTouchScenario)=>void;
}){
  const hasContent=hasCallDraftContent(d);
  const dismiss=()=>onClose(d,false,false,!hasContent);
  const {ref}=useDialogControl(true,dismiss);
  const [error,setError]=useState('');
  const [candidates,setCandidates]=useState<Candidate[]>([]);
  const [dates,setDates]=useState(false);
  const [busy,setBusy]=useState(false);
  const [expand,setExpand]=useState(Boolean(d.members?.length || d.interactionId));
  const [callback,setCallback]=useState(!!d.next);
  const [choices,setChoices]=useState<{id:string;campaigns:CampaignListItem[];tasks:Followup[]}>();
  const [choiceError,setChoiceError]=useState('');
  const [reload,setReload]=useState(0);
  const lock=useRef(false);
  const alive=useRef(true);
  const personId=d.person?.id;
  const linked=!!d.members?.length || !!d.next;
  const locked=busy || !!d.pending;
  const checkChoices=expand || callback || d.next?.kind==='existing';
  useEffect(()=>{alive.current=true;return ()=>{alive.current=false}},[]);
  useEffect(()=>{
    // A rotation or a wrapped action row can reduce the visible form height.
    const reveal=()=>{
      const field=ref.current?.querySelector('.crm-modal-inner :focus');
      if (!field) return;
      const target=field.matches('input[type=checkbox]') ? field.closest('label') ?? field : field;
      target.scrollIntoView({block:'nearest',inline:'nearest'});
    };
    window.addEventListener('resize',reveal);
    return ()=>window.removeEventListener('resize',reveal);
  },[ref]);
  useEffect(()=>{
    if (d.next?.kind !== 'new') return;
    const frame = window.requestAnimationFrame(() => {
      ref.current?.querySelector<HTMLElement>('.task-time-fields')?.scrollIntoView({block:'nearest'});
    });
    return () => window.cancelAnimationFrame(frame);
  },[d.next?.kind]);
  useEffect(()=>{
    setChoices(undefined);setChoiceError('');
    if(!checkChoices || !personId)return;
    let current=true;
    Promise.all([api.getCampaigns(),api.getCustomer360(personId)]).then(([campaigns,detail])=>{
      if(current && detail.customer.id===personId)setChoices({
        id:personId,campaigns:campaigns.filter(c=>c.status==='active'),
        tasks:detail.followups.filter(f=>f.status==='open' && f.customer_id===personId)
      });
    }).catch(e=>{if(current)setChoiceError(message(e))});
    return ()=>{current=false};
  },[checkChoices,personId,reload]);

  const contact=useCallContact(d.person,reload,!!d.interactionId);
  const {restriction,review}=contact;
  const future=isAppointmentDraft(d);
  const elapsed=future && !d.appointment && Date.parse(d.occurred)<=Date.now();
  const proposed=preferredPlan(restriction);
  const nextTitle=d.next?.kind==='new'?taskTitleField(d.next):null;
  const schedule=useScheduleReview(d.pending || elapsed?null:future?d.occurred:d.next?.kind==='new'?d.next.due_at:null,personId);
  const needsReason=!!restriction && !d.interactionId && !d.reason?.trim();
  const invalidNext=d.next?.kind==='new' && conflictsWithPreference(d.next,restriction);
  const existing=d.next?.kind==='existing'?d.next:undefined;
  const prior=existing && choices?.id===personId ? choices?.tasks.find(t=>t.id===existing.id) : undefined;
  const invalidPrior=existing && (choiceError || (choices && (!prior || prior.version!==existing.expected_version
    ? '原待办已变更，请重新选择。' : conflictsWithPreference(prior,restriction) ? '原待办与当前联系偏好冲突，请选择其他跟进方式。' : '')));
  const blocked=!d.pending && (contact.blocked || needsReason || invalidNext || (existing && (!prior || !!invalidPrior)) || schedule.blocked);
  const when=beijingTime(d.occurred);
  const canBook=!!d.person && !busy && !elapsed && (!!d.appointment || (!locked && !contact.blocked && !schedule.blocked));

  async function book() {
    if (!canBook || lock.current || !d.person || !future) return;
    if (!d.appointment && Date.parse(d.occurred)<=Date.now()) {setError('预约时间已到，请核对实际情况。');return}
    if (!d.appointment && linked && !window.confirm('转为预约只保留预约时间和备注，不提交原来另选的待办或场次答复。继续吗？'))return;
    const payload=appointmentRequest(d,restriction);
    if(payload.customer_id!==d.person.id){setError('预约与所选客户不一致，请核对原草稿。');return}
    lock.current=true;
    setBusy(true);setError('');
    const processing={...d,pending:true,appointment:payload};
    onChange(processing);
    try{
      await saveAppointment(payload);
      onSaved();
      onClose({...processing,origin:undefined,pending:false,verified:true});
    } catch(e) {
      const rejected=!d.appointment && e instanceof ApiRequestError && [400,403,404,422].includes(e.status);
      if(rejected){onChange(d); setReload(x=>x+1)}
      setError(message(e)+(rejected?'。未转为预约，已保留草稿。':'。请按原编号核对预约，不要重复新建。'));
    } finally {lock.current=false;setBusy(false)}
  }

  function patch(value:Partial<CallDraft>){
    if(locked)return;
    setCandidates([]);setError('');
    onChange(changeCall(d,value));
  }
  async function save(nextPerson=false,quickMiss=false){
    if(lock.current||!d.person||blocked||future)return;
    const c=d.person;
    const next:CallDraft=quickMiss?{...d,outcome:'no_answer',summary:'',members:[],next:undefined}:d;
    if(!next.outcome&&!next.interactionId)return;
    if(next.next?.kind==='new' && ref.current?.querySelector<HTMLInputElement>('.task-time-fields input:invalid')) {
      ref.current.querySelector<HTMLInputElement>('.task-time-fields input:invalid')?.reportValidity();
      return;
    }
    if(next.next?.kind==='new'&&!next.next.title.trim()){setError(restriction?'请写下跟进内容。':'请写下回电内容。');return}
    lock.current=true;
    setBusy(true);setError('');setCandidates([]);
    let processing=next;
    let accepted=false;
    try{
      if(!next.pending && !next.interactionId && contact.number){
        const pre=await req<Preview>('api/v1/interactions/call-intake/preview',{method:'POST',body:JSON.stringify({
          phone:contact.number,occurred_at:next.occurred,time_precision:'minute',source_call_id:next.id,
          shared_phone:review.proof,selected_customer_id:review.proof?c.id:undefined
        })});
        if(!alive.current)return;
        if(pre.customer?.id!==c.id)throw new Error('号码与档案不唯一，请核实客户和号码后再登记。');
        if(pre.status!=='ready'){
          setCandidates(pre.interaction?[pre.interaction]:(pre.candidates??[]));
          throw new Error('请核对同一时段的原通话，选择原记录或更正通话时间。');
        }
      }
      if(!alive.current)return;
      const original=next.interactionId;
      const append=original && next.annotation?.trim();
      const attach=!!next.members?.length || !!next.next;
      if(original&&!append&&!attach)throw new Error('请填写补充内容、选择场次或下一步。');
      // A pending 1.8.2 call has only the source receipt. Keep that retry contract
      // even if the first readback after upgrading is interrupted again.
      const legacy=next.pending && !next.requestId && !original && !attach;
      processing={...next,pending:true,
        ...(!next.pending && !original ? {expectedPhone:contact.customer?.primary_phone??contact.number??null,sharedPhone:review.proof}:{}),
        requestId:legacy?undefined:next.requestId??crypto.randomUUID(),annotationId:append?next.annotationId??crypto.randomUUID():undefined};
      onChange(processing);
      let interactionId=original;
      let followupId:string|undefined;
      let replayed=false;
      if(legacy && next.outcome){
        const result=await api.logInteraction(c.id,{crm_only:true,channel:'phone',source_call_id:next.id,
          occurred_at:next.occurred,outcome:next.outcome,summary:next.summary.trim()||callLabels[next.outcome]});
        accepted=true;
        if(result.interaction.customer_id!==c.id)throw new Error('旧版通话与原客户不符，请核对。');
        interactionId=result.interaction.id;
      }else if(!original || attach){
        const result=await req<{interaction:Interaction;followup?:Followup;replayed?:boolean}>('api/v1/customers/'+c.id+'/call-results',{
          method:'POST',body:JSON.stringify(followupRequest(processing))
        });
        accepted=true;
        interactionId=result.interaction.id;
        followupId=result.followup?.id;
        replayed=result.replayed===true;
        if(result.interaction.customer_id!==c.id || (original&&interactionId!==original))throw new Error('回执与原客户或通话不符，请核对。');
      }
      if(!interactionId)throw new Error('未取得原通话编号。');
      if(append && processing.annotationId){
        await api.annotateCall(interactionId,processing.annotationId,append,c.id);
        accepted=true;
      }
      const detail=await api.getCustomer360(c.id,interactionId);
      const row=detail.interactions.find(i=>i.id===interactionId && i.customer_id===c.id && i.channel==='phone');
      if(!row || (!original&&(row.outcome!==next.outcome || row.summary!==(next.summary.trim()||callLabels[next.outcome as CallOutcome]))))throw new Error('通话尚未核实，请保留本次编号。');
      if(append&&!detail.interaction_annotations?.some(a=>a.interaction_id===interactionId&&a.text===append&&a.id===processing.annotationId))
        throw new Error('尚未核对到原通话的补充内容。');
      let replyChanged=false;
      for(const m of next.members??[]){
        const link=detail.call_links?.find(l=>l.interaction_id===interactionId && l.campaign_id===m.campaign_id);
        if(!link || (link.reply!==m.reply && !replayed))throw new Error('通话已登记，待核对场次关联。');
        // An exact receipt replay verifies the old submission. A newer edit to
        // this same call and event must survive the retry.
        if(link.reply!==m.reply)replyChanged=true;
      }
      const planned=next.next;
      if(planned && (!followupId||!detail.followups.some(f=>f.id===followupId && f.customer_id===c.id &&
        (planned.kind==='existing' ? planned.id===f.id : f.interaction_id===interactionId &&
          (replayed || (f.title===planned.title.trim() && sameDeadline(f.due_at,planned.due_at)))))
        || !detail.followup_links?.some(l=>l.interaction_id===interactionId&&l.followup_id===followupId)))throw new Error('通话已登记，待核对回电任务。');
      onSaved();
      onClose({...processing,pending:false,verified:true,interactionId,...(replyChanged?{replyChanged}: {})},nextPerson);
    }catch(e){
      // A generic 409 can mean a duplicate receipt. Only the call transaction
      // can distinguish that from a rolled-back task or member selection.
      const rejected = !accepted && processing.pending && e instanceof ApiRequestError &&
        ((processing.requestId && e.writeState==='not_committed') ||
          (!d.pending && [400,403,404,422].includes(e.status)));
      if(rejected){
        const callbackDraft=processing.next?.kind==='new'?processing.next:undefined;
        onChange({...processing,pending:false,requestId:undefined,members:[],next:callbackDraft});
        if(processing.members?.length)setExpand(true);
        if(processing.next)setCallback(true);
        setReload(n=>n+1); review.retry?.();
        setError(message(e)+'。本次未写入，'+(callbackDraft?'已保留回电草稿。请核对后再保存。':'请重新核对关联选择。'));
      }else setError(message(e)+(processing.pending?'。待核对，请保留原编号。':''));
    }finally{lock.current=false;setBusy(false)}
  }
  const canSave=!blocked && !future && !!d.person && !!(d.interactionId?(d.annotation?.trim()||linked):d.outcome) && !busy;
  // Quick entry and changing the customer have no list to advance through.
  const hasList=!!(d.origin && d.person);
  const advanceOnDefer=hasList && !locked;
  const selected=d.members??[];
  const memberOptions=choices?.id===personId?choices?.campaigns:[];
  const isOpen=!!d.interactionId;
  const heading=isOpen?'补充原通话':future?'核对预约':'登记通话';
  return <dialog ref={ref} className="crm-modal v2-call" aria-label={heading}>
    <div className="crm-modal-inner">
      <div className="flex items-center justify-between gap-3">
        <h2>{heading}</h2>
        <button type="button" className={btn} aria-label={future?'收起并稍后核对预约':hasContent?'收起并稍后补录':'关闭'} onClick={dismiss}><X size={15}/></button>
      </div>
      <fieldset disabled={locked} className="crm-fields">
        {isOpen?<strong>{d.person?.name} · {identityHint(personId,d.person?.phone)} · 已选原通话</strong>:<CustomerPicker person={d.person} onChange={person=>patch({person})}/>}
        {!d.pending && contact.loading && <small role="status">正在核对客户资料与电话偏好…</small>}
        {!d.pending && contact.error && <p className="workflow-warn" role="alert">{contact.error} <button type="button" className={btn} onClick={()=>setReload(x=>x+1)}>重读档案</button></p>}
        {!d.pending && contact.changed && contact.customer && <div className="crm-phone-review">
          档案姓名或号码已变。现为 {contact.customer.name} · {identityHint(personId,contact.number)}
          <button type="button" className={btn} onClick={()=>{
            const c=contact.customer!;
            onChange({...d,person:{id:c.id,name:c.name,phone:c.primary_phone??undefined},sharedPhone:undefined});
          }}>确认是同一客户，保留草稿</button>
        </div>}
        {!d.pending && !contact.changed && <PhoneReview review={review}/>}
        {!isOpen && !future && !d.pending && contact.detail && (() => {
          const det = contact.detail;
          const phoneStats = aggregateCallStats(det.interactions.filter(i => i.channel === 'phone')).get(det.customer.id) ?? EMPTY_CALL_STATS;
          const wechatRows = det.interactions.filter(i => i.channel === 'wechat' && !i.record_kind);
          const briefCustomer = {
            ...det.customer,
            ...phoneStats,
            age: ageFromBirthday(det.customer.birthday, det.customer.age_override),
            id_no: det.customer.id_no ?? null,
            wechat_count: wechatRows.length,
            last_wechat_at: wechatRows[0]?.occurred_at ?? null,
          };
          return <PreCallBrief mode="compact" customer={briefCustomer} detail={det} />;
        })()}
        {restriction && !d.pending && <div className="crm-phone-review">
          <strong>{restriction} · 不安排主动回电</strong>
          {!isOpen && !future && <>
            <small>只补记已经发生的电话。可先到原档编辑资料补号码，或说明本次来源。</small>
            <label>通话来源
              <select data-call-source className={inputCls} value={d.reason??''} onChange={e=>patch({reason:e.target.value})}>
                <option value="">请选择真实来源</option><option>客户主动来电</option>
                <option>档外号码</option><option>联系偏好变更前的历史补录</option>
              </select>
            </label>
          </>}
        </div>}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <small>{!d.person?'请核对客户':isOpen?'只补充原记录':<>
            {future?'拟预约 · ':'本次实际 · '}<span className="whitespace-nowrap">{when} 北京时间</span>
          </>}</small>
          <button className={btn} aria-expanded={dates} onClick={()=>setDates(v=>!v)}><CalendarDays size={14}/>{dates?'返回本次通话':'查两周排期'}</button>
        </div>
        {dates && <Dates/>}
        {d.person && !isOpen && !future && !restriction && !contact.loading && !d.outcome && !d.summary && !linked && <div className="v2-call-fast">
          <button className={btnPrimary} disabled={blocked} onClick={()=>void save(hasList,true)}>
            {hasList?'未接并下一位':'保存为未接'}{hasList && <ArrowRight aria-hidden size={14}/>}
          </button>
          <button className={btn} onClick={()=>patch({outcome:'connected'})}>接通登记</button>
        </div>}
        {!isOpen && <><label>{future?'预约时间，改回过去可补记通话':'实际通话时间'} · 北京时间
          <input type="datetime-local" step="1" className={inputCls} value={beijingTime(d.occurred).replace(' ','T')}
            onChange={e=>{const value=beijingInputToIso(e.target.value);if(value)patch({occurred:value})}}/>
        </label>
        {!future && <label>通话结果
          <select className={inputCls} value={d.outcome} onChange={e=>{const value=e.target.value as CallOutcome;patch({outcome:value,...(value==='no_answer'?{members:[]}: {})})}}>
            <option value="">请按实际情况选择</option>
            {Object.entries(callLabels).map(([id,label])=><option key={id} value={id}>{label}</option>)}
          </select>
        </label>}
        {!future && d.outcome === 'no_answer' && d.person && allowsWechat(restriction) && onWechatTouch && (
          <button type="button" className="crm-link self-start text-[12px]"
            onClick={() => { if (d.person) onWechatTouch(d.person, 'missed_call'); }}>
            未接？发一条微信补说明
          </button>
        )}</>}
        <label>{isOpen?'补充同一通话':future?'预约备注':'沟通摘要'}
          <textarea className={inputCls} rows={2} placeholder={future?'可选，写下约定事项':'可选，客户原话或沟通结果'} value={isOpen?d.annotation??'':d.summary}
            onChange={e=>patch(isOpen?{annotation:e.target.value}:{summary:e.target.value})}/>
        </label>
        {elapsed && <div className="crm-phone-review">
          <strong>预约草稿的时间已到，尚未登记通话。</strong>
          <p>请改约未来时间。若已通话，先核实实际时间和结果。</p>
          <button type="button" className={btn} onClick={()=>patch({appointmentDraft:false,outcome:''})}>已实际通话，改为补记</button>
        </div>}
        {future && !elapsed && <div className="crm-phone-review">
          <strong>{d.appointment?'预约已提交，请按原编号核对待办。':'这是未来时间，不能登记成已通话。'}</strong>
          <p>预约 {d.appointment?.title??proposed.title} · <span className="whitespace-nowrap">{when} 北京时间</span>。仅存 CRM 待办和备注。</p>
          {schedule.panel}
        </div>}
        {!future && invalidNext && <div className="crm-phone-review">原草稿与当前联系偏好冲突。
          <button type="button" className={btn} onClick={()=>{
            if(d.next?.kind==='new')patch({next:{...d.next,action_type:'other',title:restriction?.includes('仅微信')?wechatTitle(d.next.title):proposed.title}});
          }}>改为{proposed.title}，保留时间</button>
        </div>}
        {candidates.map(c=><button key={c.id} className={btn} onClick={()=>{setExpand(true);patch({interactionId:c.id,annotation:d.summary,outcome:c.outcome as CallOutcome,occurred:c.occurred_at,...(c.outcome==='no_answer'?{members:[]}: {})})}}>
          补充原通话 · {format(c.occurred_at,false,true)} 北京时间 · {callLabels[c.outcome as CallOutcome]??c.outcome}
          {candidates.length>1 && ' · 编号末六位 '+c.id.slice(-6)}
        </button>)}
        {isOpen && !linked && !d.annotation?.trim() && <button className={btn} onClick={()=>onClose({...d,verified:true})}>沿用原通话，不新增记录</button>}
        {!future && d.person && (d.outcome||d.interactionId) && <>
          <div className="crm-actions">
            <button type="button" className={btn} aria-expanded={callback} onClick={()=>setCallback(v=>!v)}>{callback?(restriction?'收起跟进':'收起回电'):restriction?'安排下次跟进':'约下次回电'}</button>
            {d.outcome!=='no_answer' && <button type="button" className={btn} aria-expanded={expand} onClick={()=>setExpand(v=>!v)}>{expand?'收起场次':'关联平台会'}</button>}
          </div>
          {(callback || expand) && (choiceError?<p role="alert">{choiceError} <button type="button" className="crm-link" onClick={()=>setReload(n=>n+1)}>重新读取</button></p>:!choices?<p role="status">核对已有场次和待办…</p>:null)}
          {callback && <div className="crm-fields">
            <label>下一步<select className={inputCls} value={d.next?.kind==='existing'?d.next.id:d.next?.kind??''}
              onChange={e=>{
                const id=e.target.value,t=choices?.tasks.find(f=>f.id===id);
                patch({next:id==='new'?{kind:'new',title:proposed.title,action_type:proposed.action_type==='call'?'call':'other',due_at:null}:t?{kind:'existing',id:t.id,expected_version:t.version,label:t.title+' · '+plannedTime(t.due_at)}:undefined});
              }}>
              <option value="">只记本次沟通</option>
              {existing && (!prior || invalidPrior) && <option disabled value={existing.id}>
                {invalidPrior?'需重新选择':'正在核对'} · {existing.label}</option>}
              {choices?.tasks.filter(t=>!conflictsWithPreference(t,restriction) && !(invalidPrior && t.id===existing?.id)).map(f=><option key={f.id} value={f.id}>沿用 · {f.title} · {plannedTime(f.due_at)}</option>)}
              <option value="new">新建{proposed.title}待办</option>
            </select></label>
            {d.next?.kind==='new' && nextTitle && <><label>{nextTitle.wechat?'微信跟进内容 · 可选':restriction?'跟进内容':'回电内容'}
              <input className={inputCls} value={nextTitle.value} maxLength={nextTitle.maxLength}
                onChange={e=>{if(d.next?.kind==='new')patch({next:{...d.next,title:nextTitle.write(e.target.value)}})}}/></label>
              <TaskDateFields prefix={restriction?'跟进':'回电'} value={timeFields(d.next.due_at)} change={({day,time})=>{
                if(d.next?.kind!=='new')return;
                try {patch({next:{...d.next,due_at:dueAt(day,time)}})}
                catch(e){setError(message(e))}
              }}/>
              <small>时间可选。只选日期会保留为未定时。</small>
            </>}
          </div>}
          {schedule.panel}
          {expand && <div className="crm-fields">
            {d.outcome!=='no_answer' && <>{memberOptions?.length===0 && choices && <small>暂无进行中的场次</small>}
            {memberOptions?.map(c=>{
              const member=c.members.find(m=>m.customer_id===personId);
              const item=selected.find(m=>m.campaign_id===c.id);
              return <label key={c.id}>{campaignTitle(c)}{member?'':' · 选择后加入本场'}
                <select className={inputCls} value={item?.reply??''} onChange={e=>{
                  const remove=selected.filter(m=>m.campaign_id!==c.id);
                  patch({members:e.target.value?[...remove,{campaign_id:c.id,expected_updated_at:member?.updated_at??null,reply:e.target.value as Reply,label:campaignTitle(c)}]:remove});
                }}><option value="">本次不登记</option>{Object.entries(replies).map(([v,t])=><option key={v} value={v}>{t}</option>)}</select>
              </label>
            })}</>}
          </div>}
          {invalidPrior && <p className="workflow-warn" role="alert">{invalidPrior}
            <button className="crm-link" onClick={()=>patch({next:undefined})}>取消沿用，保留通话内容</button></p>}
          {linked && <div className="v2-call-recap">
            {selected.map(m=><p key={m.campaign_id}>{m.label} · {replies[m.reply]}{!m.expected_updated_at?' · 新增成员':''}</p>)}
            {d.next?.kind==='new' && <p>新建 · {d.next.title} · <span className="whitespace-nowrap">{plannedTime(d.next.due_at,true)}</span></p>}
            {existing && <p>沿用 · {prior && prior.version===existing.expected_version
              ? <>{prior.title} · <span className="whitespace-nowrap">{plannedTime(prior.due_at)}</span></>
              : existing.label}</p>}
            <button className="crm-link" onClick={()=>patch({members:[],next:undefined})}>清除关联选择</button>
          </div>}
        </>}
      </fieldset>
      {error&&<p className="crm-error" role="alert">{error}</p>}
      {!locked && review.shared && !review.approved && <button type="button" className="crm-link"
        onClick={()=>ref.current?.querySelector<HTMLInputElement>('.crm-phone-review input[type=checkbox]')?.focus()}>
        返回核对共用号码后再{future?'预约':'保存'}</button>}
      {!locked && needsReason && !future && <button type="button" className="crm-link"
        onClick={()=>ref.current?.querySelector<HTMLSelectElement>('[data-call-source]')?.focus()}>
        请先选择通话来源</button>}
      <small>仅写入 CRM · 不会自动触达客户或修改出席</small>
    </div>
    <div className="crm-actions v2-call-buttons">
      {!locked&&<button className={btn} onClick={()=>onClose(d,false,true)}>{isOpen?'放弃补充':future?'放弃草稿':'未拨出／跳过'}</button>}
      <button className={btn} onClick={()=>onClose(d,advanceOnDefer)}>{d.pending||future?'稍后核对':'稍后补录'}{advanceOnDefer && '并下一位'}</button>
      {future ? <button className={btnPrimary} disabled={!canBook} onClick={()=>void book()}>
        {busy?'正在核对…':d.appointment?'按原编号核对预约':'转为预约'}
      </button> : <><button className={hasList?btn:btnPrimary} disabled={!canSave} onClick={()=>void save()}>{busy?'核对中…':d.pending?'按原编号核对':isOpen?'保存补充':'保存'}</button>
      {hasList && <button className={btnPrimary} disabled={!canSave} onClick={()=>void save(true)}>{d.pending?'按原编号核对并下一位':'保存并下一位'}</button>}</>}
    </div>
  </dialog>
}
