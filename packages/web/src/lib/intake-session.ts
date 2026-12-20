import type { IntakeItemInput, IntakePreview, IntakeReceipt, WorkReminder } from '@insurance-crm/shared';
import type { PersonRef } from '../components/CustomerPicker.js';
import type { Provider } from '../components/ProviderChoice.js';
import type { ReminderAction } from './task-workflow.js';

const localDraftKey = 'crm.v1.composer';
type LocalDraft = {
  text: string;
  person: PersonRef | null;
  items: (IntakeItemInput & {id:string})[];
  phone: string;
  occurred: string;
  origin: string;
  localId: string;
  reminderAction?: ReminderAction;
  memoOwnerId?: string;
  people?: PersonRef[];
  provider?: Provider;
  draft: IntakePreview | null;
  receipts: IntakeReceipt[];
  dirty: boolean;
  selected: string[];
  uncertain: boolean;
};
export function storedDrafts():LocalDraft[] {
  try {
    const raw=sessionStorage.getItem(localDraftKey);
    if(!raw)return [];
    const value=JSON.parse(raw);
    // A previous client stored a single object under this per-session key.
    const entries=Array.isArray(value)?value:[value];
    return entries.filter(row=>row && typeof row.origin==='string' && typeof row.text==='string' &&
      Array.isArray(row.items) && Array.isArray(row.receipts) && Array.isArray(row.selected))
      .map(row=>({...row,localId:row.localId??'legacy'}));
  } catch {return [];}
}

export function persistDraft(id:string, entry?:LocalDraft) {
  const existing=storedDrafts();
  const next=existing.filter(row=>row.localId!==id);
  if (entry) next.unshift(entry);
  else if (existing.length===next.length) return;
  if(next.length)sessionStorage.setItem(localDraftKey,JSON.stringify(next));
  else sessionStorage.removeItem(localDraftKey);
  window.dispatchEvent(new Event('crm:intake-draft-changed'));
}

// Only an outstanding operation on the same original and CRM row may resume
// here. A new CRM version must be reviewed on its own merits.
export function pendingReminderDrafts(drafts=storedDrafts()) {
  const pending=new Map<string,{original:WorkReminder;localId:string}>();
  for(const row of drafts) {
    const original=row.reminderAction?.original;
    if(!original?.followup_id || !row.draft || row.items.length!==1) continue;
    const [item]=row.items;
    if(item?.destination!=='icloud_reminder' || item.target_id!==original.id ||
       (!row.uncertain && !row.receipts.some(r=>r?.id===item.id &&
         (r.status==='needs_review' || r.status==='queued' || r.status==='running')))) continue;
    if(!pending.has(original.id)) pending.set(original.id,{original,localId:row.localId});
  }
  return (native?:WorkReminder) => {
    if(!native) return;
    const match=pending.get(native.id);
    if(match && match.original.list_id===native.list_id && match.original.followup_id===native.followup_id &&
      match.original.customer_id===native.customer_id && match.original.followup_version===native.followup_version) {
      return match.localId;
    }
  };
}

export function clearVerifiedReminder(groupId:string,items:IntakeReceipt[]) {
  window.dispatchEvent(new CustomEvent('crm:reminder-reconciled',{detail:{groupId,items}}));
  for(const row of storedDrafts()) {
    if(!row.reminderAction || row.draft?.draft_id!==groupId || row.items.length!==1) continue;
    if(items.some(i=>i.id===row.items[0]?.id && i.status==='verified')) persistDraft(row.localId);
  }
}
