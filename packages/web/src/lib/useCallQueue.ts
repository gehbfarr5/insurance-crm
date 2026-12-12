import { useEffect, useRef, useState } from 'react';
import { phoneRestriction } from '@insurance-crm/shared/desk';
import { api } from '../api.js';
import type { PersonRef } from '../components/CustomerPicker.js';
import { pushToast } from './toast-bus.js';
import type { DeskLocation } from './workspace-navigation.js';
import { callStorageKey, type CallDraft, type CallOutcome, newCall, readQueue, updateQueue } from './call-queue.js';

export type CallProgress={draft:CallDraft;next:boolean;skipped:boolean;};
const notify=(text:string)=>pushToast({text,durationMs:3500});

export function useCallQueue(){
  const [callDrafts,setQueue]=useState<CallDraft[]>(readQueue);
  const [call,setCall]=useState<CallDraft|null>(()=>callDrafts[0]??null);
  const [showCall,setShow]=useState(Boolean(call));
  const [progress,setProgress]=useState<CallProgress|null>(null);
  const state=useRef(callDrafts);
  const selected=useRef(call?.id);
  const active=useRef(true);
  const pendingDial=useRef('');
  const checking=useRef(0);
  const revision=useRef(0);
  useEffect(()=>{
    active.current=true;
    const returned=()=>{
      if(document.visibilityState==='visible' && pendingDial.current && pendingDial.current===selected.current){
        pendingDial.current='';setShow(true);
      }
    };
    document.addEventListener('visibilitychange',returned);
    window.addEventListener('focus',returned);
    window.addEventListener('pageshow',returned);
    return ()=>{
      active.current=false;
      document.removeEventListener('visibilitychange',returned);
      window.removeEventListener('focus',returned);
      window.removeEventListener('pageshow',returned);
    };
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
  function saveCall(next:CallDraft){
    if(state.current.some(r=>r.id===next.id))write(next.id,next);
  }
  function select(d:CallDraft,show=true){
    revision.current++;
    selected.current=d.id;
    pendingDial.current=show?'':d.id;
    write(d.id,d);
    setShow(show);
  }
  function resumeCall(d:CallDraft){
    const current=state.current.find(c=>c.id===d.id);
    if(current)select(current);
  }
  function startCall(c:PersonRef|null,outcome:CallOutcome|''='',origin?:DeskLocation){
    const prior=state.current.find(r=>c && r.person?.id===c.id && !r.verified);
    if(prior){notify('前一通仍待登记，请核实客户及时间。');select(prior);return}
    select(newCall(c,outcome,origin));
  }
  function closeCall(d:CallDraft,next=false,skipped=false) {
    if(!active.current) return;
    const selectedNow=selected.current===d.id;
    if(selectedNow){
      selected.current=undefined;
      pendingDial.current='';
      setShow(false);
      setCall(null);
    }
    if(!d.person&&!d.pending&&!d.summary.trim()&&!d.outcome){write(d.id);return}
    if(d.pending || (!skipped && !d.verified)){
      write(d.id,d);
    }else write(d.id);
    if(selectedNow && d.person && d.origin)setProgress({draft:d,next,skipped});
    if(d.verified && !d.pending) notify('已核实 · '+(d.person?.name??'')+' · '+(d.members?.length?d.members.length+' 场答复':'通话记录')+(d.next?' · 已关联待办':''));
    else if(!skipped)notify(d.pending?'待核对，已保留原编号':'已留在待补录，未写入通话');
  }
  function dial(c:PersonRef,origin?:DeskLocation){
    if(checking.current) return false;
    const old=state.current.find(r=>r.person?.id===c.id && !r.verified);
    if(old){select(old);notify('此人已有待补通话，请先核对。');return false}
    const original=c.phone??(c as {primary_phone?:string}).primary_phone;
    const epoch=++revision.current;
    checking.current=epoch;
    const path=window.history.state?.crmWorkspaceEntry;
    void api.getCustomer360(c.id).then(({customer})=>{
      if(!active.current || revision.current!==epoch || document.visibilityState!=='visible' || window.history.state?.crmWorkspaceEntry!==path)return;
      if(customer.id!==c.id || original!==customer.primary_phone || c.name!==customer.name) throw new Error('客户或号码已变更，请刷新名单并重新核实。');
      const reason=phoneRestriction(customer);
      if(reason)throw new Error(reason);
      const safe=original?.replace(/[\s()-]/g,'');
      if(!safe || !/^\+?\d{3,18}$/.test(safe))throw new Error('请先核对电话号码。');
      const draft=newCall({id:c.id,name:c.name,phone:original},'',origin);
      select(draft,false);
      window.location.href='tel:'+safe;
    }).catch(e=>{if(active.current)notify(e instanceof Error?e.message:'无法核查号码，请稍后再试。')})
      .finally(()=>{if(checking.current===epoch)checking.current=0});
    return false;
  }
  return {call,callDrafts,progress,resumeCall,startCall,dial,saveCall,closeCall,showCall};
}
