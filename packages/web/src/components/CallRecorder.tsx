import type { CampaignListItem, Followup, Interaction, TodayResult } from '@insurance-crm/shared';
import { ArrowRight, CalendarDays, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { api, ApiRequestError, req } from '../api.js';
import { useDialogControl } from '../lib/dialog.js';
import { eventKey } from '../lib/today-date.js';
import { btn, btnPrimary, inputCls } from '../lib/ui.js';
import { callLabels, changeCall, followupRequest, fortnight, replies, type CallDraft, type CallOutcome, type Reply } from '../lib/call-queue.js';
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
        <time>{format(e.start,e.all_day)}{e.all_day?' 全天':' – '+format(e.end).split(' ').pop()}</time>
        <span>{e.title}{e.status.toLowerCase()==='cancelled'?' · 已取消':''}{e.location?' · '+e.location:''}</span>
      </li>)}</ol>:<p>工作日历这两周暂无已登记的安排。</p>}
  </section>;
}

export function CallRecorder({draft:d,onChange,onClose,onSaved}:{
  draft:CallDraft;onChange:(d:CallDraft)=>void;
  onClose:(d:CallDraft,next?:boolean,skip?:boolean)=>void;
  onSaved:()=>void;
}){
  const {ref}=useDialogControl(true,()=>onClose(d));
  const [error,setError]=useState('');
  const [candidates,setCandidates]=useState<Candidate[]>([]);
  const [dates,setDates]=useState(false);
  const [busy,setBusy]=useState(false);
  const [expand,setExpand]=useState(Boolean(d.members?.length || d.next || d.interactionId));
  const [choices,setChoices]=useState<{id:string;campaigns:CampaignListItem[];tasks:Followup[]}>();
  const [choiceError,setChoiceError]=useState('');
  const [reload,setReload]=useState(0);
  const lock=useRef(false);
  const alive=useRef(true);
  const personId=d.person?.id;
  const linked=!!d.members?.length || !!d.next;
  const locked=busy || !!d.pending;
  useEffect(()=>{alive.current=true;return ()=>{alive.current=false}},[]);
  useEffect(()=>{
    setChoices(undefined);setChoiceError('');
    if(!expand || !personId)return;
    let current=true;
    Promise.all([api.getCampaigns(),api.getCustomer360(personId)]).then(([campaigns,detail])=>{
      if(current && detail.customer.id===personId)setChoices({
        id:personId,campaigns:campaigns.filter(c=>c.status==='active'),
        tasks:detail.followups.filter(f=>f.status==='open' && f.customer_id===personId)
      });
    }).catch(e=>{if(current)setChoiceError(message(e))});
    return ()=>{current=false};
  },[expand,personId,reload]);

  function patch(value:Partial<CallDraft>){
    if(locked)return;
    setCandidates([]);setError('');
    onChange(changeCall(d,value));
  }
  async function save(nextPerson=false,quickMiss=false){
    if(lock.current||!d.person)return;
    const c=d.person;
    const next:CallDraft=quickMiss?{...d,outcome:'no_answer',summary:'',members:[],next:undefined}:d;
    if(!next.outcome&&!next.interactionId)return;
    if(next.next?.kind==='new'&&!next.next.title.trim()){setError('请写下回电内容。');return}
    lock.current=true;
    setBusy(true);setError('');setCandidates([]);
    let processing=next;
    let accepted=false;
    try{
      if(!next.pending && !next.interactionId && c.phone){
        const pre=await req<Preview>('api/v1/interactions/call-intake/preview',{method:'POST',body:JSON.stringify({
          phone:c.phone,occurred_at:next.occurred,time_precision:'minute',source_call_id:next.id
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
      processing={...next,pending:true,requestId:legacy?undefined:next.requestId??crypto.randomUUID(),annotationId:append?next.annotationId??crypto.randomUUID():undefined};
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
      if(next.next && (!followupId||!detail.followups.some(f=>f.id===followupId&&f.customer_id===c.id)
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
        onChange({...processing,pending:false,requestId:undefined,members:[],next:undefined});
        setExpand(true);
        setReload(n=>n+1);
        setError(message(e)+'。本次未写入，请重新选择场次和回电后保存。');
      }else setError(message(e)+(processing.pending?'。待核对，请保留原编号。':''));
    }finally{lock.current=false;setBusy(false)}
  }
  const canSave=!!d.person && !!(d.interactionId?(d.annotation?.trim()||linked):d.outcome) && !busy;
  // Quick entry and changing the customer have no list to advance through.
  const hasList=!!(d.origin && d.person);
  const advanceOnDefer=hasList && !locked;
  const selected=d.members??[];
  const memberOptions=choices?.id===personId?choices?.campaigns:[];
  const isOpen=!!d.interactionId;
  return <dialog ref={ref} className="crm-modal v2-call" aria-label="登记通话">
    <div className="crm-modal-inner">
      <div className="flex items-center justify-between gap-3">
        <h2>{isOpen?'补充原通话':'登记通话'}</h2>
        <button type="button" className={btn} aria-label="收起并稍后补录" onClick={()=>onClose(d)}><X size={15}/></button>
      </div>
      <fieldset disabled={locked} className="crm-fields">
        {isOpen?<strong>{d.person?.name} · 已选原通话</strong>:<CustomerPicker person={d.person} onChange={person=>patch({person})}/>}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <small>{d.person?.phone?'尾号 '+d.person.phone.slice(-4):'请核对客户'}</small>
          <button className={btn} aria-expanded={dates} onClick={()=>setDates(v=>!v)}><CalendarDays size={14}/>{dates?'返回本次通话':'查两周排期'}</button>
        </div>
        {dates && <Dates/>}
        {d.person && !isOpen && !d.outcome && !d.summary && !linked && <div className="v2-call-fast">
          <button className={btnPrimary} onClick={()=>void save(hasList,true)}>
            {hasList?'未接并下一位':'保存为未接'}{hasList && <ArrowRight aria-hidden size={14}/>}
          </button>
          <button className={btn} onClick={()=>patch({outcome:'connected'})}>接通登记</button>
        </div>}
        {!isOpen && <><label>实际通话时间 · 设备本地
          <input type="datetime-local" step="1" className={inputCls} value={new Date(Date.parse(d.occurred)-new Date(d.occurred).getTimezoneOffset()*60000).toISOString().slice(0,19)}
            onChange={e=>{if(e.target.value)patch({occurred:new Date(e.target.value).toISOString()})}}/>
        </label>
        <label>通话结果
          <select className={inputCls} value={d.outcome} onChange={e=>{const value=e.target.value as CallOutcome;patch({outcome:value,...(value==='no_answer'?{members:[]}: {})})}}>
            <option value="">请按实际情况选择</option>
            {Object.entries(callLabels).map(([id,label])=><option key={id} value={id}>{label}</option>)}
          </select>
        </label></>}
        <label>{isOpen?'补充同一通话':'沟通摘要'}
          <textarea className={inputCls} rows={2} placeholder="可选，客户原话或沟通结果" value={isOpen?d.annotation??'':d.summary}
            onChange={e=>patch(isOpen?{annotation:e.target.value}:{summary:e.target.value})}/>
        </label>
        {candidates.map(c=><button key={c.id} className={btn} onClick={()=>{setExpand(true);patch({interactionId:c.id,annotation:d.summary,outcome:c.outcome as CallOutcome,occurred:c.occurred_at,...(c.outcome==='no_answer'?{members:[]}: {})})}}>
          补充原通话 · {format(c.occurred_at,false,true)} 北京时间 · {callLabels[c.outcome as CallOutcome]??c.outcome}
          {candidates.length>1 && ' · 编号末六位 '+c.id.slice(-6)}
        </button>)}
        {isOpen && !linked && !d.annotation?.trim() && <button className={btn} onClick={()=>onClose({...d,verified:true})}>沿用原通话，不新增记录</button>}
        {d.person && (d.outcome||d.interactionId) && <>
          <button type="button" className={btn} aria-expanded={expand} onClick={()=>setExpand(v=>!v)}>{expand?'收起选择':d.outcome==='no_answer'?'安排下一步':'关联平台会与回电'}</button>
          {expand && <div className="crm-fields">
            {choiceError?<p role="alert">{choiceError} <button className="crm-link" onClick={()=>setReload(n=>n+1)}>重新读取</button></p>:!choices?<p role="status">核对已有场次和待办…</p>:null}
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
            <label>下一步<select className={inputCls} value={d.next?.kind==='existing'?d.next.id:d.next?.kind??''}
              onChange={e=>{
                const id=e.target.value,t=choices?.tasks.find(f=>f.id===id);
                patch({next:id==='new'?{kind:'new',title:'回电',action_type:'call',due_at:null}:t?{kind:'existing',id:t.id,expected_version:t.version,label:t.title}:undefined});
              }}>
              <option value="">只记本次沟通</option>
              {choices?.tasks.map(f=><option key={f.id} value={f.id}>沿用 · {f.title} · {f.due_at?format(f.due_at,true):'未定日期'}</option>)}
              <option value="new">新建回电待办</option>
            </select></label>
            {d.next?.kind==='new' && <><label>回电内容<input className={inputCls} value={d.next.title} onChange={e=>{if(d.next?.kind==='new')patch({next:{...d.next,title:e.target.value}})}}/></label>
              <label>仅日期 · 可留空<input className={inputCls} type="date" value={d.next.due_at??''} onChange={e=>{if(d.next?.kind==='new')patch({next:{...d.next,due_at:e.target.value||null}})}}/></label></>}
          </div>}
          {linked && <div className="v2-call-recap">
            {selected.map(m=><p key={m.campaign_id}>{m.label} · {replies[m.reply]}{!m.expected_updated_at?' · 新增成员':''}</p>)}
            {d.next && <p>{d.next.kind==='existing'?'沿用 · '+d.next.label:'新建 · '+d.next.title+' · '+(d.next.due_at??'未定日期')}</p>}
            <button className="crm-link" onClick={()=>patch({members:[],next:undefined})}>清除关联选择</button>
          </div>}
        </>}
      </fieldset>
      {error&&<p className="crm-error" role="alert">{error}</p>}
      <small>仅写入 CRM · 不会自动触达客户或修改出席</small>
      <div className="crm-actions v2-call-buttons">
        {!locked&&<button className={btn} onClick={()=>onClose(d,false,true)}>{isOpen?'放弃补充':'未拨出／跳过'}</button>}
        <button className={btn} onClick={()=>onClose(d,advanceOnDefer)}>{d.pending?'稍后核对':'稍后补录'}{advanceOnDefer && '并下一位'}</button>
        <button className={hasList?btn:btnPrimary} disabled={!canSave} onClick={()=>void save()}>{busy?'核对中…':d.pending?'按原编号核对':isOpen?'保存补充':'保存'}</button>
        {hasList && <button className={btnPrimary} disabled={!canSave} onClick={()=>void save(true)}>{d.pending?'按原编号核对并下一位':'保存并下一位'}</button>}
      </div>
    </div>
  </dialog>
}
