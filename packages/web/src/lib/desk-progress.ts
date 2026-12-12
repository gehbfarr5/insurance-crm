import type { DeskCustomer } from '@insurance-crm/shared';
import { phoneRestriction } from '@insurance-crm/shared';
import type { DeskLocation } from './workspace-navigation.js';
import type { CallDraft } from './call-queue.js';
import { anchorStorageKey, saveOrigin } from './call-queue.js';

export function batchKey(location:DeskLocation){
  return location.screening ? 'saved-'+location.screening.id : 'live-'+JSON.stringify(location.filters);
}
type ProgressMap=Record<string,Record<string,'已登记'|'已跳过'>>;
export function readProgress():ProgressMap {
  try{return JSON.parse(sessionStorage.getItem('crm.v2.progress')??'{}')??{}}catch{return {}}
}
export function markProgress(history:ProgressMap,draft:CallDraft,skipped:boolean):ProgressMap {
  if(!draft.person || !draft.origin || !(draft.verified||skipped))return history;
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
  const old=drafts.find(r=>r.person?.id===c.id);
  return old?(old.pending?'待核对':'待补录'):progress?.[c.id]??(phoneRestriction(c)?'不可拨':c.phone_review?'待核号':'');
}
export function nextRow(items:DeskCustomer[],afterId:string,progress:ProgressMap[string]|undefined,drafts:CallDraft[]){
  const index=items.findIndex(c=>c.id===afterId);
  if(index<0)return null;
  return items.slice(index+1).find(c=>!phoneRestriction(c) && !rowState(c,progress,drafts))??null;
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
