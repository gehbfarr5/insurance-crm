import type { DeskCustomer } from '@insurance-crm/shared';
import { phoneRestriction } from '@insurance-crm/shared';
import type { DeskLocation } from './workspace-navigation.js';
import type { CallDraft } from './call-queue.js';
import { anchorStorageKey, isAppointmentDraft, saveOrigin } from './call-queue.js';

export function batchKey(location:DeskLocation){
  return location.screening ? 'saved-'+location.screening.id : 'live-'+JSON.stringify(location.filters);
}
type ProgressMap=Record<string,Record<string,'已登记'|'已跳过'>>;
export function readProgress():ProgressMap {
  try{return JSON.parse(sessionStorage.getItem('crm.v2.progress')??'{}')??{}}catch{return {}}
}
export function markProgress(history:ProgressMap,draft:CallDraft,skipped:boolean):ProgressMap {
  if(!draft.person || !draft.origin || isAppointmentDraft(draft) || !(draft.verified||skipped))return history;
  const key=batchKey(draft.origin);
  const previous=history[key]?.[draft.person.id];
  return {...history,[key]:{...history[key],[draft.person.id]:skipped?(previous??'已跳过'):'已登记'}};
}
export function deskRows(items:DeskCustomer[], unavailable:number[] = []): (DeskCustomer|number)[] {
  if (!unavailable.length) return items;
  const position=(c:DeskCustomer|number)=>typeof c==='number'?c:(c.original_position??Infinity);
  return [...items,...unavailable].sort((a,b)=>position(a)-position(b));
}
export function directDial(c:DeskCustomer) {
  return !phoneRestriction(c) && !c.phone_review;
}
export function rowState(c:DeskCustomer,progress:ProgressMap[string]|undefined,drafts:CallDraft[]){
  const old=drafts.find(r=>r.person?.id===c.id && (!r.fromDial || r.pending || r.outcome || r.summary.trim() || r.members?.length || r.next || isAppointmentDraft(r)));
  return old?(old.pending?'待核对':isAppointmentDraft(old)?'拟预约':'待补录'):progress?.[c.id]??(phoneRestriction(c)?'不可拨':c.phone_review?'待核号':'');
}
export type DeleteNavigation =
  | { kind: 'customer'; customer: DeskCustomer }
  | { kind: 'page'; direction: 1 | -1 }
  | { kind: 'close' };

export function nextCustomerAfterDelete(
  visible: DeskCustomer[],
  deletedId: string,
  offset: number,
  pageSize: number,
  total: number,
  standalone: boolean,
): DeleteNavigation {
  if (standalone) return { kind: 'close' };
  const idx = visible.findIndex(c => c.id === deletedId);
  if (idx < 0) return { kind: 'close' };
  const next = visible[idx + 1];
  if (next) return { kind: 'customer', customer: next };
  if (offset + pageSize < total) return { kind: 'page', direction: 1 };
  const prev = visible[idx - 1];
  if (prev) return { kind: 'customer', customer: prev };
  if (offset > 0) return { kind: 'page', direction: -1 };
  return { kind: 'close' };
}
export function nextRow(
  items:DeskCustomer[], afterId:string, progress:ProgressMap[string]|undefined,
  drafts:CallDraft[], cursor?:CallDraft['cursor'],
) {
  const available=(c:DeskCustomer)=>c.id!==afterId && directDial(c) && !rowState(c,progress,drafts);
  const index=items.findIndex(c=>c.id===afterId);
  if(!cursor)return index<0 ? null : items.slice(index+1).find(available)??null;
  const {originalPosition,nextId,previousId}=cursor;
  if(originalPosition!==undefined){
    return items.find(c=>(c.original_position??0)>originalPosition && available(c))??null;
  }
  // Live filters can drop the saved row, and sorting by calls can move it
  // to the top. Resume from the old neighbours, never the new sort position.
  const next=items.findIndex(c=>c.id===nextId);
  if(next>=0)return items.slice(next).find(available)??null;
  const previous=items.findIndex(c=>c.id===previousId);
  const start=previous>=0 ? previous+1 : cursor.index+Number(index>=0 && index<=cursor.index);
  return items.slice(start).find(available)??null;
}
export function rememberAnchor(location:DeskLocation,id:string,position?:number){
  saveOrigin(anchorStorageKey,{id,key:batchKey(location),offset:location.offset,position});
}
function savedAnchor(location:DeskLocation):{id:string;position?:number}|null {
  try{
    const data=JSON.parse(sessionStorage.getItem(anchorStorageKey)??'null');
    return data?.key===batchKey(location)&&data?.offset===location.offset?data:null;
  } catch{return null}
}
export function readAnchor(location:DeskLocation) {
  return savedAnchor(location)?.id??null;
}
export function readAnchorPosition(location:DeskLocation,id:string) {
  const data=savedAnchor(location);
  return data?.id===id?data.position:undefined;
}
