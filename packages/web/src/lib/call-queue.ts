import { isFutureCall, type SharedPhone, type UpsertFollowupInput } from '@insurance-crm/shared';
import type { PersonRef } from '../components/CustomerPicker.js';
import type { DeskLocation } from './workspace-navigation.js';
import { loadFilters } from './desk-filters.js';

export type CallOutcome = 'connected' | 'no_answer' | 'rejected' | 'invited';
export type Reply = 'invited' | 'accepted' | 'tentative' | 'declined' | 'withdrawn';
export type MemberChoice = {campaign_id:string;expected_updated_at:string|null;reply:Reply;label:string};
export type NextChoice =
  | {kind:'existing';id:string;expected_version:number;label:string}
  | {kind:'new';title:string;due_at:string|null;action_type:'call'|'other'};
export interface CallDraft {
  id:string;
  occurred:string;
  person:PersonRef|null;
  outcome:CallOutcome|'';
  summary:string;
  requestId?:string;
  reason?:string;
  expectedPhone?:string|null;
  sharedPhone?:SharedPhone;
  // A deferred appointment is still a plan when its time passes.
  appointmentDraft?:boolean;
  appointment?:UpsertFollowupInput;
  pending?:boolean;
  interactionId?:string;
  annotation?:string;
  annotationId?:string;
  annotated?:boolean;
  verified?:boolean;
  members?:MemberChoice[];
  next?:NextChoice;
  origin?:DeskLocation;
  cursor?:{index:number;previousId?:string;nextId?:string;originalPosition?:number};
  replyChanged?:boolean;
  fromDial?:boolean;
}
export const callStorageKey='crm.v1.pendingCall';
export const deskStorageKey='crm.v2.lastDesk';
export const anchorStorageKey='crm.v2.deskAnchor';

export function newCall(c:PersonRef|null, outcome:CallOutcome|''='', origin?:DeskLocation):CallDraft {
  const phone = c?.phone ?? (c as {primary_phone?:string}|null)?.primary_phone;
  return {id:crypto.randomUUID(),occurred:new Date().toISOString(),person:c && {id:c.id,name:c.name,phone,...(c.hint?{hint:c.hint}:{})},outcome,summary:'',origin};
}
export function isAppointmentDraft(d:CallDraft) {
  return !!d.appointment || (!d.interactionId && !d.pending && (d.appointmentDraft===true || isFutureCall(d.occurred)));
}
/** True when the draft carries any user-selected outcome, notes, links, appointment, or in-flight receipt. */
export function hasCallDraftContent(d:CallDraft) {
  return Boolean(
    d.pending ||
    d.appointment ||
    d.interactionId ||
    d.outcome ||
    d.summary.trim() ||
    d.annotation?.trim() ||
    d.reason?.trim() ||
    d.members?.length ||
    d.next ||
    isAppointmentDraft(d),
  );
}
/** True when the draft holds substantive work or an in-flight receipt that should block starting a new call for the same customer. */
export function isBlockingCallDraft(d:CallDraft) {
  return Boolean(
    d.pending ||
    d.appointment ||
    d.interactionId ||
    d.summary.trim() ||
    d.annotation?.trim() ||
    d.reason?.trim() ||
    d.members?.length ||
    d.next ||
    isAppointmentDraft(d),
  );
}
export function changeCall(d:CallDraft, value:Partial<CallDraft>):CallDraft {
  if(d.pending || d.verified) return d;
  const changedPerson='person' in value && (value.person?.id!==d.person?.id || value.person?.phone!==d.person?.phone);
  if(changedPerson) return {...newCall(value.person??null), id:d.id, occurred:d.occurred,
    ...(isAppointmentDraft(d)?{appointmentDraft:true}:{})};
  const changedTime='occurred' in value && d.occurred!==value.occurred;
  const changedMatch='interactionId' in value && value.interactionId!==d.interactionId;
  // Clear the prior match first. Choosing a candidate sets its exact time and ID together.
  const reset=changedTime || changedMatch ? {interactionId:undefined,annotation:undefined,annotationId:undefined,annotated:false,
    ...(isAppointmentDraft(d) && value.occurred && !isFutureCall(value.occurred) ? {outcome:'' as const} : {}),
    appointmentDraft:!value.interactionId && !!value.occurred && isFutureCall(value.occurred)} : {};
  return {...d,...reset,...value,fromDial:undefined,requestId:undefined};
}
export function decodeQueue(raw:string|null):CallDraft[] {
  if (!raw) return [];
  try{
    const saved=JSON.parse(raw);
    return (Array.isArray(saved)?saved:[saved]).filter(d=>d && typeof d.id==='string' && Number.isFinite(Date.parse(d.occurred))
      && (!d.person || (typeof d.person.id==='string' && typeof d.person.name==='string')));
  }catch{return []}
}
export function readQueue() {
  try {return decodeQueue(sessionStorage.getItem(callStorageKey));} catch {return [];}
}
export function updateQueue(rows:CallDraft[],id:string,next?:CallDraft) {
  const rest=rows.filter(row=>row.id!==id);
  return next ? [next,...rest] : rest;
}
export function readLastDesk():DeskLocation {
  try {
    const item=JSON.parse(sessionStorage.getItem(deskStorageKey)??'null');
    if(item?.filters && typeof item.filters.query==='string' && Number.isInteger(item.offset) && item.offset>=0
      && (!item.screening || typeof item.screening.id==='string')) return item;
  } catch {/* storage unavailable */}
  return {filters:loadFilters(),offset:0,screening:null};
}
export function saveOrigin(key:string,item:unknown) {
  try {sessionStorage.setItem(key,JSON.stringify(item));} catch {/* the live view still works */}
}
export function clearDialSession(){
  for(const k of [callStorageKey,deskStorageKey,anchorStorageKey,'crm.v2.views','crm.v2.progress']) sessionStorage.removeItem(k);
  localStorage.removeItem('crm_desk_filters_v1');
  localStorage.removeItem('crm.v2.views');
}
export function followupRequest(d:CallDraft) {
  if (isAppointmentDraft(d)) throw new Error('预约草稿不能作为实际通话提交');
  if (!d.requestId || !d.person || (!d.interactionId && !d.outcome)) throw new Error('请选择客户及通话结果');
  const next=d.next;
  const call=d.interactionId ? {interaction_id:d.interactionId} : {
    source_call_id:d.id,occurred_at:d.occurred,summary:d.summary.trim()||callLabels[d.outcome as CallOutcome], outcome:d.outcome,
  };
  return {request_id:d.requestId,call,
    ...(!d.interactionId && d.expectedPhone !== undefined ? { expected_phone:d.expectedPhone } : {}),
    ...(d.sharedPhone ? { shared_phone:d.sharedPhone } : {}),
    ...(d.reason?.trim() ? { call_reason:d.reason.trim() } : {}),
    members:(d.members??[]).map(({campaign_id,reply,expected_updated_at})=>({campaign_id,reply,expected_updated_at})),
    next:next?.kind==='existing'?{kind:next.kind,id:next.id,expected_version:next.expected_version}:next};
}
export const callLabels={connected:'已接通',no_answer:'未接',rejected:'拒绝本次',invited:'已发出邀约'};
export const replies:Record<Reply,string>={invited:'已发出邀请',tentative:'待定',accepted:'明确答应',declined:'谢绝本场',withdrawn:'退出本场'};
export function fortnight(now = new Date()){
  const day = 86_400_000;
  const t = Math.floor((now.valueOf()+8*3_600_000)/day)*day-8*3_600_000;
  return {from:new Date(t).toISOString(),to:new Date(t+day*14).toISOString()};
}
