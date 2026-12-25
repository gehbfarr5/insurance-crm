import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { phoneOwners } from '../components/PhoneReview.js';
import { customerNumber } from './customer-identity.js';
import { normalizePhone } from '@insurance-crm/shared';
import { phoneRestriction } from '@insurance-crm/shared/desk';
import { api } from '../api.js';
import type { PersonRef } from '../components/CustomerPicker.js';
import { dismissToast, pushToast } from './toast-bus.js';
import type { DeskLocation } from './workspace-navigation.js';
import { callStorageKey, type CallDraft, type CallOutcome, hasCallDraftContent, isAppointmentDraft, isBlockingCallDraft, newCall, readQueue, updateQueue } from './call-queue.js';

export type CallProgress={draft:CallDraft;next:boolean;skipped:boolean;};
const notify=(text:string)=>pushToast({text,durationMs:3500});
const DIAL_TOAST_PREFIX='dial-return:';
const DIAL_RECENT_MS=60*60_000;
const DIAL_REUSE_MS=10*60_000;

export function useCallQueue(){
  const [callDrafts,setQueue]=useState<CallDraft[]>(readQueue);
  const [call,setCall]=useState<CallDraft|null>(()=>callDrafts.find(d=>d.pending)??null);
  const [showCall,setShow]=useState(Boolean(call));
  const [progress,setProgress]=useState<CallProgress|null>(null);
  const state=useRef(callDrafts);
  const selected=useRef(call?.id);
  const active=useRef(true);
  const pendingDial=useRef('');
  const checking=useRef<{id:string;phone?:string;controller:AbortController}|null>(null);
  const cancelDial=useCallback(()=>{
    checking.current?.controller.abort();
    checking.current=null;
  },[]);
  function write(id:string,next?:CallDraft){
    if(!active.current) return;
    const list=updateQueue(state.current,id,next);
    state.current=list;
    setQueue(list);
    try {
      if(list.length)sessionStorage.setItem(callStorageKey,JSON.stringify(list));
      else sessionStorage.removeItem(callStorageKey);
    }catch{notify('此设备无法保存临时草稿，刷新前请先核对通话。')}
    if(selected.current===id)setCall(next??null);
  }
  function select(d:CallDraft,show=true){
    cancelDial();
    // A prior success message must not cover actions in the next dialog.
    // Undo prompts and unconfirmed receipts have their own IDs.
    dismissToast('call-result');
    dismissToast(DIAL_TOAST_PREFIX+d.id);
    selected.current=d.id;
    pendingDial.current=show?'':d.id;
    write(d.id,d);
    setShow(show);
  }
  function showDialReturnToast(draft:CallDraft){
    const id=draft.id;
    const name=draft.person?.name??'客户';
    pushToast({
      id:DIAL_TOAST_PREFIX+id,
      text:'刚拨打 '+name+'？',
      durationMs:0,
      actions:[
        {
          label:'未接',
          onClick:()=>{
            const cur=state.current.find(r=>r.id===id);
            if(cur)select({...cur,outcome:'no_answer',fromDial:undefined},true);
          },
        },
        {
          label:'登记通话',
          primary:true,
          onClick:()=>{
            const cur=state.current.find(r=>r.id===id);
            if(cur)select({...cur,fromDial:undefined},true);
          },
        },
      ],
      dismissLabel:'未拨出，关闭',
      onDismiss:()=>{
        const cur=state.current.find(r=>r.id===id);
        if(cur && !hasCallDraftContent(cur))write(cur.id);
      },
    });
  }
  useLayoutEffect(()=>{
    active.current=true;
    // Recover a recent dial prompt non-blockingly if the mobile browser reloaded
    // while returning from the system phone app, and prune stale untouched dials.
    const now=Date.now();
    const staleUntouched=state.current.filter(
      d=>d.fromDial && !d.verified && !hasCallDraftContent(d) && !(now-Date.parse(d.occurred)<DIAL_RECENT_MS),
    );
    for(const d of staleUntouched)write(d.id);
    if(!selected.current){
      const recentDial=state.current.find(
        d=>d.fromDial && !d.verified && !hasCallDraftContent(d) && now-Date.parse(d.occurred)<DIAL_RECENT_MS,
      );
      if(recentDial)showDialReturnToast(recentDial);
    }
    const returned=()=>{
      if(document.visibilityState!=='visible'){cancelDial();return}
      if(pendingDial.current && pendingDial.current===selected.current){
        const dialId=pendingDial.current;
        pendingDial.current='';
        selected.current=undefined;
        setCall(null);
        setShow(false);
        const draft=state.current.find(r=>r.id===dialId);
        if(draft && !draft.verified)showDialReturnToast(draft);
      }
    };
    // Invalidate before a second confirmation dialog, a jump over an
    // archived row, an overlay or a preference change, even without routing.
    const otherAction=(event:Event)=>{
      if(!checking.current)return;
      const button=event.target instanceof Element && event.target.closest('[data-direct-dial]');
      if(!button || button.getAttribute('data-direct-dial')!==checking.current.id)cancelDial();
    };
    document.addEventListener('pointerdown',otherAction,true);
    document.addEventListener('click',otherAction,true);
    document.addEventListener('input',cancelDial,true);
    document.addEventListener('visibilitychange',returned);
    window.addEventListener('pagehide',cancelDial);
    window.addEventListener('focus',returned);
    window.addEventListener('pageshow',returned);
    return ()=>{
      active.current=false;
      cancelDial();
      window.removeEventListener('pagehide',cancelDial);
      document.removeEventListener('pointerdown',otherAction,true);
      document.removeEventListener('click',otherAction,true);
      document.removeEventListener('input',cancelDial,true);
      document.removeEventListener('visibilitychange',returned);
      window.removeEventListener('focus',returned);
      window.removeEventListener('pageshow',returned);
    };
  },[cancelDial]);
  function saveCall(next:CallDraft){
    if(state.current.some(r=>r.id===next.id))write(next.id,next);
  }
  function resumeCall(d:CallDraft){
    const current=state.current.find(c=>c.id===d.id);
    if(current)select(current.fromDial?{...current,fromDial:undefined}:current,true);
  }
  function startCall(c:PersonRef|null,outcome:CallOutcome|''='',origin?:DeskLocation,cursor?:CallDraft['cursor']){
    const prior=state.current.find(r=>c && r.person?.id===c.id && !r.verified);
    if(prior){
      if(isBlockingCallDraft(prior)){
        notify(isAppointmentDraft(prior)?'这位客户有未完成的预约，请先核对。':'前一通仍待登记，请核实客户及时间。');
        select(prior);
        return;
      }
      dismissToast(DIAL_TOAST_PREFIX+prior.id);
      const freshDial=Boolean(prior.fromDial) && (Date.now()-Date.parse(prior.occurred)<DIAL_REUSE_MS);
      write(prior.id);
      const fresh=newCall(c,outcome,origin);
      select({...fresh,...(freshDial?{occurred:prior.occurred}:{}),cursor});
      return;
    }
    select({...newCall(c,outcome,origin),cursor});
  }
  function closeCall(d:CallDraft,next=false,skipped=false,silentDiscard=false,onMissedWechat?:(person:PersonRef)=>void) {
    if(!active.current) return false;
    dismissToast(DIAL_TOAST_PREFIX+d.id);
    const selectedNow=selected.current===d.id;
    if(selectedNow){
      selected.current=undefined;
      pendingDial.current='';
      setShow(false);
      setCall(null);
    }
    if(silentDiscard && !hasCallDraftContent(d)){write(d.id);return false}
    if(!d.person&&!d.pending&&!d.summary.trim()&&!d.outcome){write(d.id);return false}
    if(d.pending || (!skipped && !d.verified)){
      write(d.id,!d.pending && isAppointmentDraft(d)?{...d,fromDial:undefined,appointmentDraft:true}:{...d,fromDial:undefined});
    }else write(d.id);
    if(selectedNow && d.person && d.origin)setProgress({draft:d,next,skipped});
    if(d.verified && !d.pending)pushToast({
      id:'call-result',
      text:d.appointment ? (d.person?.name??'')+' · 已转为 CRM 预约，未记通话' : d.replyChanged ? (d.person?.name??'')+' · 原通话已核实，场次答复已有更正，已保留最新记录。'
        : '已核实 · '+(d.person?.name??'')+' · '+(d.members?.length?d.members.length+' 场答复':'通话记录')+(d.next?' · 已关联待办':''),
      durationMs:d.outcome==='no_answer' && onMissedWechat ? 5000 : 3500,
      ...(d.outcome==='no_answer' && d.person && onMissedWechat && !d.appointment ? {
        actions:[{label:'微信补说明', onClick:()=>onMissedWechat(d.person!)}],
      } : {}),
    });
    else if(!skipped)notify(d.pending?'待核对，已保留原编号':isAppointmentDraft(d)?'已暂存预约草稿，未写入待办或通话':'已留在待补录，未写入通话');
    return selectedNow;
  }
  function dismissDraft(id:string){
    const cur=state.current.find(r=>r.id===id);
    if(!cur || cur.pending)return;
    dismissToast(DIAL_TOAST_PREFIX+id);
    if(selected.current===id){
      selected.current=undefined;
      pendingDial.current='';
      setShow(false);
      setCall(null);
    }
    write(id);
  }
  function discardCustomerDrafts(customerId:string){
    for(const d of state.current){
      if(d.person?.id===customerId && !d.pending)dismissDraft(d.id);
    }
  }
  const consumeProgress=useCallback((done:CallProgress)=>{
    setProgress(current=>current===done?null:current);
  },[]);
  function dial(c:PersonRef,origin?:DeskLocation,cursor?:CallDraft['cursor']){
    const original=c.phone??(c as {primary_phone?:string}).primary_phone;
    if(checking.current?.id===c.id && checking.current.phone===original)return false;
    cancelDial();
    if(!active.current || document.visibilityState!=='visible')return false;
    const old=state.current.find(r=>r.person?.id===c.id && !r.verified);
    if(old && isBlockingCallDraft(old)){select(old);notify(isAppointmentDraft(old)?'这位客户有未完成的预约，请先核对。':'此人已有待补通话，请先核对。');return false}
    const controller=new AbortController();
    checking.current={id:c.id,phone:original,controller};
    let notice:string|undefined;
    const waiting=setTimeout(()=>{
      if(checking.current?.controller===controller)
        notice=pushToast({text:'正在核对号码…',durationMs:0,undoLabel:'取消拨号',onUndo:()=>{if(checking.current?.controller===controller)cancelDial()}});
    },350);
    const deadline=setTimeout(()=>{
      if(checking.current?.controller!==controller)return;
      cancelDial();
      notify('号码核对超时，未拨号，请重试。');
    },8000);
    const clearWait=()=>{
      clearTimeout(waiting);
      clearTimeout(deadline);
      if(notice){dismissToast(notice);notice=undefined}
    };
    controller.signal.addEventListener('abort',clearWait,{once:true});
    const path=window.history.state?.crmWorkspaceEntry;
    void api.getCustomer360(c.id,undefined,controller.signal).then(async ({customer})=>{
      if(!active.current || checking.current?.controller!==controller || document.visibilityState!=='visible' || window.history.state?.crmWorkspaceEntry!==path)return;
      if(customer.id!==c.id || original!==customer.primary_phone || c.name!==customer.name) throw new Error('客户或号码已变更，请刷新名单并重新核实。');
      const reason=phoneRestriction(customer);
      if(reason)throw new Error(reason);
      const safe = normalizePhone(original);
      const owners=await phoneOwners(safe,controller.signal);
      if(!active.current || checking.current?.controller!==controller || document.visibilityState!=='visible' ||
         window.history.state?.crmWorkspaceEntry!==path)return;
      if(!owners.some(x=>x.id===c.id))throw new Error('未能核对号码归属，请刷新名单。');
      if(owners.length>1 && !window.confirm('以下客户共用号码尾号 '+safe.slice(-4)+'，请核对通话对象。\n'+
        owners.map(x=>x.name+' · '+customerNumber(x.id,owners.map(y=>y.id))).join('\n')+
        '\n确认拨给 '+c.name+' · '+customerNumber(c.id,owners.map(x=>x.id))+'？'))return;
      const stale=state.current.find(r=>r.person?.id===c.id && !r.verified && !isBlockingCallDraft(r));
      if(stale){dismissToast(DIAL_TOAST_PREFIX+stale.id);write(stale.id)}
      const draft=newCall({id:c.id,name:c.name,phone:original},'',origin);
      checking.current=null;
      select({...draft,cursor,fromDial:true},false);
      window.location.href='tel:'+safe;
    }).catch(e=>{if(active.current && !controller.signal.aborted)notify(e instanceof Error?e.message:'无法核查号码，请稍后再试。')})
      .finally(()=>{clearWait();if(checking.current?.controller===controller)checking.current=null});
    return false;
  }
  return {call,callDrafts,progress,consumeProgress,resumeCall,startCall,dial,cancelDial,saveCall,closeCall,dismissDraft,discardCustomerDrafts,showCall};
}
