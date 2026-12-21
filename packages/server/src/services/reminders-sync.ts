import { type Customer, type Followup, type IntakeItem, type WorkReminder, assertSafeLockscreenTitle, formatMuseReminderPayload } from '@insurance-crm/shared';
import { z } from 'zod';
import type { AppleDeliveryJournal } from './apple-deliveries.js';
import { deliverySeed, seedFromLog } from './legacy-apple-delivery.js';
import { IcloudWriteLockedError } from './icloud-sync.js';
import { type ActorContext, type CrmStore, ConflictError, NotFoundError, ValidationError } from './store.js';
import { checkWorkReminder } from './intake-writing-rules.js';

export interface RemindersSyncOptions {
  bridgeUrl?: string;
  bridgeToken?: string;
  writeEnabled?: boolean;
  backgroundStartAt?: string;
  fetchImpl?: typeof fetch;
}

const workList = '工作待办 Work';
const workReminderRow = z.object({id:z.string().min(1),title:z.string(),desc:z.string().default(''),
  due_date:z.string().nullable(),completed:z.boolean(),all_day:z.boolean().nullable().optional(),priority:z.number().optional()});

export function workReminderRecordId(itemId: string) {
  return 'Reminder/' + itemId.toUpperCase();
}

export function matchesWorkReminder(item: IntakeItem, row: WorkReminder) {
  if (item.operation === 'create') {
    item = {...item,body:item.body ?? '',due_at:item.due_at ?? null,status:item.status ?? 'open'};
  } else if (item.linked_followup && item.before) {
    // A status-only write may not clear a deadline, or a move reopen a task.
    item = {...item, due_at:item.due_at===undefined ? item.before.due_at : item.due_at,
      status:item.status ?? (item.before.status==='done'?'done':'open')};
  }
  const dueMatches = item.due_at === undefined || (item.due_at === null && row.due_at === null) ||
    (!!item.due_at && !!row.due_at && (item.due_at.length === 10
      ? row.all_day === true && row.due_at.slice(0,10) === item.due_at
      : row.all_day !== true && Date.parse(row.due_at) === Date.parse(item.due_at)));
  return dueMatches && (item.title === undefined || item.title === row.title) &&
    (item.body === undefined || item.body === row.notes) && (item.status === undefined || (item.status === 'done') === row.completed);
}

type NativeFollowup = {id:string;title:string;desc:string;completed:boolean;due_date:string|null;priority:number;all_day:boolean|null};
const reminderProjection = z.object({id:z.string().min(1),title:z.string(),desc:z.string().default(''),
  completed:z.boolean(),due_date:z.string().nullable().default(null),priority:z.number().default(0),all_day:z.boolean().nullable().default(null)});
type ReminderContent = Omit<NativeFollowup, 'id' | 'all_day'>;
const contentFields = ['title', 'desc', 'completed', 'due_date', 'priority'] as const;

function normalizeNativeReminder(r: NativeFollowup): NativeFollowup {
  return {
    ...r,
    due_date: r.all_day && r.due_date ? r.due_date.slice(0, 10) : r.due_date,
  };
}

function sameReminderField(field: typeof contentFields[number], a: ReminderContent, b: ReminderContent) {
  return a[field] === b[field] || (field === 'due_date' && a.due_date && b.due_date &&
    a.due_date.length>10 && b.due_date.length>10 && Date.parse(a.due_date) === Date.parse(b.due_date));
}

function sameReminder(actual: NativeFollowup, desired: ReminderContent) {
  const normalized = normalizeNativeReminder(actual);
  if(normalized.due_date && normalized.all_day!=null && normalized.all_day!==(desired.due_date?.length===10)) return false;
  return contentFields.every(field => sameReminderField(field, normalized, desired));
}

function followupReminder(followup: Followup, customer: Pick<Customer, 'name' | 'legacy_group_key'>) {
  const planned = formatMuseReminderPayload(followup, customer.name, customer.legacy_group_key);
  return {
    list: followup.icloud_list_id || planned.listName,
    desired: { title: planned.title, desc: planned.notes, completed: followup.status === 'done',
      due_date: planned.dueDate, priority: planned.priority === 'High' ? 1 : 0 },
  };
}

function reminderBaseline(value: unknown, id: string): NativeFollowup | undefined {
  const result = reminderProjection.safeParse(value);
  return result.success && result.data.id === id ? normalizeNativeReminder(result.data) : undefined;
}
export class RemindersSyncService {
  private deliveries?:AppleDeliveryJournal;
  setDeliveryJournal(journal:AppleDeliveryJournal) { this.deliveries=journal; }
  private readonly backgroundStart: number;
  private readonly bridgeUrl: string | null;
  private readonly bridgeToken: string | null;
  private readonly _writeEnabled: boolean;
  private readonly fetchFn: typeof fetch;
  private autoSyncTimer: ReturnType<typeof setInterval> | null = null;
  private autoSyncIntervalSec = 0;
  private syncInFlight = false;
  private lastAutoSyncAt: string | null = null;
  private lastAutoSyncResult: {
    pushed: number;
    updated: number;
    pulled_completed: number;
    errors: string[];
  } | null = null;

  constructor(
    private readonly store: CrmStore,
    opts: RemindersSyncOptions = {},
  ) {
    const rawUrl = opts.bridgeUrl?.trim().replace(/\/+$/, '') ?? '';
    const rawToken = opts.bridgeToken?.trim() ?? '';
    const start = opts.backgroundStartAt;
    this.backgroundStart = start ? Date.parse(start) : 0;
    if (!Number.isFinite(this.backgroundStart)) throw new Error('ICLOUD_DELIVERY_START_AT 必须是有效时间');
    this.bridgeUrl = rawUrl || null;
    this.bridgeToken = rawToken && rawToken !== 'replace-me' ? rawToken : null;
    this._writeEnabled = opts.writeEnabled === true;
    this.fetchFn = opts.fetchImpl ?? fetch;
  }

  get isConfigured(): boolean {
    return Boolean(this.bridgeUrl && this.bridgeToken);
  }

  get writeEnabled(): boolean {
    return this._writeEnabled;
  }

  async listWork(timeoutMs = 15_000): Promise<WorkReminder[]> {
    const res = await this.callBridge('/reminders?list_title='+encodeURIComponent(workList)+'&include_completed=true', {}, timeoutMs);
    if (!res.ok) throw new Error('iCloud 工作待办读取失败 HTTP '+res.status);
    const data = z.object({list_id:z.string().min(1),list_title:z.literal(workList),reminders:z.array(workReminderRow)}).parse(await res.json());
    const links = new Map((await this.store.listFollowups()).filter(f=>f.icloud_reminder_id).map(f=>[f.icloud_reminder_id,f]));
    return data.reminders.map(r=>{
      const linked=links.get(r.id);
      return {id:r.id,list_id:data.list_id,title:r.title,notes:r.desc,completed:r.completed,
        due_at:r.all_day && r.due_date ? r.due_date.slice(0,10) : r.due_date,all_day:r.all_day??null,priority:r.priority,
        editable:this.writeEnabled && linked?.external_sync_allowed!==false && linked?.status!=='cancelled',
        customer_id:linked?.customer_id ?? null,followup_id:linked?.id ?? null,followup_version:linked?.version};
    });
  }

  async readIdentifiedWorkReminder(id: string): Promise<WorkReminder | undefined> {
    const query = new URLSearchParams({list_title:workList,record_id:id});
    const res = await this.callBridge('/reminders/identified?'+query.toString());
    if (res.status === 404) {
      const missing = z.object({error:z.string()}).parse(await res.json());
      if (missing.error === 'REMINDER_NOT_FOUND') return;
    }
    if (!res.ok) throw new Error('原工作待办读取 HTTP '+res.status);
    const row = workReminderRow.extend({list_id:z.string().min(1),list_title:z.literal(workList)}).parse(await res.json());
    if (row.id !== id) throw new Error('原工作待办编号不一致');
    return {
      id:row.id,list_id:row.list_id,title:row.title,notes:row.desc,completed:row.completed,
      due_at:row.all_day && row.due_date ? row.due_date.slice(0,10) : row.due_date,all_day:row.all_day ?? null,
      editable:this.writeEnabled,customer_id:null,followup_id:null,
    };
  }

  async executeWork(item: IntakeItem, remember:(id:string)=>Promise<void>,dispatch:()=>void) {
    if (!this.writeEnabled) throw new IcloudWriteLockedError('iCloud 工作待办写入已关闭');
    const rows=await this.listWork();
    const old=item.target_id ? rows.find(r=>r.id===item.target_id) : undefined;
    if (item.operation==='update' && (!old?.editable || !item.before ||
        old.followup_id!==(item.linked_followup?.id ?? null) || old.followup_version!==item.linked_followup?.version || old.title!==item.before.title || old.notes!==item.before.body ||
        old.due_at!==item.before.due_at || (old.completed?'done':'open')!==item.before.status)) {
      throw new ValidationError('原待办已变化，请重新预览');
    }
    if (item.operation==='create' && rows.some(r=>r.title===item.title && !r.completed)) throw new ValidationError('已有同标题工作待办，请重新预览原事项');
    await checkWorkReminder(item,old?.customer_id??null,this.store);
    const payload: Record<string,unknown>={title:item.title,desc:item.body};
    if (item.due_at !== undefined) {
      payload.due_date=item.due_at;
      payload.all_day=!!item.due_at && /^\d{4}-\d{2}-\d{2}$/.test(item.due_at);
    }
    if (old) payload.expected = {title:old.title,desc:old.notes,completed:old.completed,
      due_date:old.due_at,...(old.all_day === null ? {} : {all_day:old.all_day})};
    if (item.status) payload.completed=item.status==='done';
    const plannedId = item.operation === 'create' ? workReminderRecordId(item.id) : undefined;
    if (plannedId) {
      payload.record_id = plannedId;
      await remember(plannedId);
    }
    dispatch();
    const res=await this.callBridge(old ? '/reminders/'+encodeURIComponent(old.id) : '/reminders/identified',{
      method:old?'PATCH':'POST',body:JSON.stringify({...payload,list_title:workList}),
    });
    if (!res.ok) throw new Error('iCloud 工作待办写入 HTTP '+res.status);
    const id=z.object({id:z.string().min(1)}).parse(await res.json()).id;
    if ((old?.id ?? plannedId) !== id) throw new Error('待办返回了不同对象');
    if (!plannedId) await remember(id);
    const read = plannedId ? await this.readIdentifiedWorkReminder(id) : (await this.listWork()).find(r=>r.id===id);
    if (!read || !matchesWorkReminder(item,read)) throw new Error('原工作待办写后读回未通过');
    const linkedState=await this.applyLinkedReadback(item,read);
    return {...read,linkedState};
  }

  // The intake preview pins both IDs and the CRM version. Never mark CRM done
  // on dispatch alone. A read-only reconciliation can finish a lost response.
  async applyLinkedReadback(item:IntakeItem, row:WorkReminder) {
    const link=item.linked_followup;
    if (!link || (item.status===undefined && item.due_at===undefined)) return;
    const task=await this.store.getFollowup(link.id);
    if (row.id!==item.target_id || row.followup_id!==link.id || task.icloud_reminder_id!==row.id ||
        task.customer_id!==row.customer_id || task.external_sync_allowed===false || task.status==='cancelled' ||
        !matchesWorkReminder(item,row)) throw new ConflictError('原提醒或关联已变化，请分别核对原件和 CRM');
    const status=item.status===undefined ? task.status : row.completed ? 'done' : 'open';
    const due=item.due_at===undefined ? task.due_at : row.due_at;
    const sameDue=task.due_at===due || (task.due_at && due && task.due_at.length>10 && due.length>10 &&
      Date.parse(task.due_at)===Date.parse(due));
    const applied=task.status===status && sameDue;
    if (!applied && task.version!==link.version) throw new ConflictError('原提醒已读回，CRM 版本已变化，请重新核对');
    const {customer}=await this.store.getCustomer360(task.customer_id);
    const {desired}=followupReminder({...task,status,due_at:due},customer);
    const observed={id:row.id,title:row.title,desc:row.notes,due_date:row.due_at,all_day:row.all_day??null,
      completed:row.completed,priority:row.priority??0};
    const matches=sameReminder(observed,desired);
    const state=matches?'in_sync':'conflict';
    // A retry may find the requested fields already in place. Recheck the
    // rest of the original instead of inheriting an old "in sync" label.
    if (applied && (task.version!==link.version || state===task.sync_state)) return state;
    await this.store.upsertFollowup({id:task.id,customer_id:task.customer_id,expected_version:link.version,
      status,due_at:due,sync_state:state,last_synced_payload:matches?observed:undefined},
      {actorType:'sync_daemon',actorId:'icloud_readback'},row.id);
    const saved=await this.store.getFollowup(link.id);
    if (saved.icloud_reminder_id!==row.id || saved.customer_id!==task.customer_id ||
        saved.version!==link.version+1 || saved.status!==status ||
        (saved.due_at!==due && (!saved.due_at || !due || saved.due_at.length<=10 || due.length<=10 ||
          Date.parse(saved.due_at)!==Date.parse(due)))) {
      throw new ConflictError('原提醒已读回，CRM 待办尚未核实，请按原编号核对');
    }
    return saved.sync_state;
  }

  startAutoSync(intervalSec: number): void {
    this.stopAutoSync();
    if (!Number.isFinite(intervalSec) || intervalSec < 30 || !this.isConfigured || !this._writeEnabled) {
      return;
    }
    this.autoSyncIntervalSec = Math.trunc(intervalSec);
    const timer = setInterval(() => {
      void this.runAutoSyncTick();
    }, this.autoSyncIntervalSec * 1000);
    timer.unref?.();
    this.autoSyncTimer = timer;
  }

  stopAutoSync(): void {
    if (this.autoSyncTimer) {
      clearInterval(this.autoSyncTimer);
      this.autoSyncTimer = null;
    }
    this.autoSyncIntervalSec = 0;
  }

  private async runAutoSyncTick(): Promise<void> {
    if (this.syncInFlight) return;
    this.syncInFlight = true;
    try {
      const res = await this.syncAll({ actorType: 'sync_daemon', actorId: 'reminders_poller' });
      this.lastAutoSyncAt = new Date().toISOString();
      this.lastAutoSyncResult = {
        pushed: res.pushed,
        updated: res.updated,
        pulled_completed: res.pulled_completed,
        errors: res.errors,
      };
    } catch (err) {
      this.lastAutoSyncAt = new Date().toISOString();
      this.lastAutoSyncResult = {
        pushed: 0,
        updated: 0,
        pulled_completed: 0,
        errors: [err instanceof Error ? err.message : String(err)],
      };
    } finally {
      this.syncInFlight = false;
    }
  }

  private async callBridge(
    path: string,
    init: RequestInit = {},
    timeoutMs = 15_000,
  ): Promise<Response> {
    if (!this.bridgeUrl || !this.bridgeToken) {
      throw new ValidationError('PyiCloud Reminders bridge is not configured');
    }
    return this.fetchFn(`${this.bridgeUrl}${path}`, {
      ...init,
      headers: {
        authorization: `Bearer ${this.bridgeToken}`,
        ...(init.body ? { 'content-type': 'application/json' } : {}),
        ...(init.headers as Record<string, string> | undefined),
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
  }

  async getStatus(): Promise<Record<string, unknown>> {
    if (!this.isConfigured) {
      return {
        configured: false,
        engine: 'none',
        macserver_dependency: false,
        shortcut_sync_available: true,
        write_enabled: this._writeEnabled,
      };
    }

    const autoSync = {
      enabled: this.autoSyncTimer !== null,
      interval_sec: this.autoSyncIntervalSec,
      last_run_at: this.lastAutoSyncAt,
      last_result: this.lastAutoSyncResult,
    };

    try {
      const healthRes = await this.callBridge('/health', {}, 25_000);
      const bridge = healthRes.ok
        ? ((await healthRes.json()) as Record<string, unknown>)
        : undefined;
      if (!healthRes.ok) {
        return {
          configured: true,
          ok: false,
          macserver_dependency: false,
          shortcut_sync_available: true,
          write_enabled: this._writeEnabled,
          auto_sync: autoSync,
          error: `Bridge HTTP health=${healthRes.status}`,
        };
      }
      if (bridge && (bridge.authenticated === false || bridge.status === 'degraded')) {
        return {
          configured: true,
          ok: false,
          macserver_dependency: false,
          shortcut_sync_available: true,
          write_enabled: this._writeEnabled,
          auto_sync: autoSync,
          bridge,
          active_lists: [],
          error:
            typeof bridge.error === 'string' && bridge.error
              ? bridge.error
              : 'PyiCloud Reminders bridge is degraded or unauthenticated',
        };
      }
      // Status only needs live incomplete counts; skip decoding historical completed records.
      const listsRes = await this.callBridge('/lists?include_completed=false', {}, 25_000);
      if (!listsRes.ok) {
        return {
          configured: true,
          ok: false,
          macserver_dependency: false,
          shortcut_sync_available: true,
          write_enabled: this._writeEnabled,
          auto_sync: autoSync,
          bridge,
          active_lists: [],
          error: `Bridge HTTP health=${healthRes.status} lists=${listsRes.status}`,
        };
      }
      const listsPayload = (await listsRes.json()) as { lists?: unknown[] };
      return {
        configured: true,
        ok: true,
        macserver_dependency: false,
        shortcut_sync_available: true,
        write_enabled: this._writeEnabled,
        auto_sync: autoSync,
        bridge,
        active_lists: listsPayload.lists ?? [],
      };
    } catch (err) {
      return {
        configured: true,
        ok: false,
        macserver_dependency: false,
        shortcut_sync_available: true,
        write_enabled: this._writeEnabled,
        auto_sync: autoSync,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  private async readFollowupList(list:string) {
    const res=await this.callBridge('/reminders?list_title='+encodeURIComponent(list)+'&include_completed=true');
    if(!res.ok)throw new Error('原提醒列表读取失败 HTTP '+res.status);
    return z.object({list_title:z.literal(list),reminders:z.array(reminderProjection)})
      .parse(await res.json())
      .reminders.map(normalizeNativeReminder);
  }

  private async baseline(followup: Followup, id: string): Promise<NativeFollowup | undefined> {
    return reminderBaseline(followup.last_synced_payload, id) ??
      reminderBaseline((await this.deliveries?.latestVerifiedReminder(followup.id))?.observed, id);
  }

  async reconcileDelivery(id:string) {
    const journal=this.deliveries;
    const entry=await journal?.get(id);
    if(!journal || entry?.reconcile_kind!=='legacy_reminder')throw new ValidationError('无法核对原提醒');
    if(entry.status==='verified')return entry;
    const after=entry.after;
    const desired = z.object({title:z.string(),desc:z.string(),due_date:z.string().nullable(),completed:z.boolean(),priority:z.number()}).parse(after);
    const crmId=z.string().uuid().parse(after.crm_followup_id);
    const list=z.string().min(1).parse(after.list_title);
    const items=(await this.readFollowupList(list)).filter(r=>after.native_id ? r.id===after.native_id :
      r.desc.split(/\r?\n/).includes('FollowupID: '+crmId));
    const exact=entry.operation==='delete' ? items.length===0 && !!after.native_id : items.length===1 && sameReminder(items[0]!,desired);
    const observed=items[0] ?? {status:'absent'};
    const seed=seedFromLog(entry);
    if(exact) {
      const follow=await this.store.getFollowup(crmId);
      const status=entry.operation==='delete' ? undefined : desired.completed ? 'done' : 'open';
      if(follow.version!==after.crm_version && (follow.icloud_reminder_id!==(items[0]?.id ?? null) ||
        follow.sync_state!=='in_sync' || (status && follow.status!==status)))
        throw new ValidationError('CRM 待办版本已变，请核对');
      if(follow.version===after.crm_version)await this.store.upsertFollowup({id:follow.id,customer_id:follow.customer_id,
        status,
        icloud_reminder_id:items[0]?.id ?? null,icloud_list_id:list,last_synced_payload:items[0] ?? null,
        sync_state:'in_sync',expected_version:follow.version},
        {actorType:'sync_daemon',actorId:'icloud_readback'},follow.icloud_reminder_id ?? undefined);
    }
    await journal.record({...seed,observed},exact?'verified':'needs_review',exact?'原提醒和关联已核对':'原提醒与确认内容仍有差异');
    return journal.get(id);
  }

  async pushFollowup(
    followup: Followup,
    customer: Pick<Customer, 'name' | 'legacy_group_key'>,
    actor: ActorContext,
    explicitStatus = false,
  ): Promise<{ synced: boolean; skipped?: boolean; followup?: Followup; error?: string }> {
    if (!this.isConfigured || !this._writeEnabled || followup.external_sync_allowed === false) {
      return { synced: false, skipped: true };
    }

    if (!followup.icloud_reminder_id && followup.status !== 'open') return {synced:false,skipped:true};
    if (actor.actorType==='sync_daemon' && this.deliveries && !await this.deliveries.backgroundAllowed('icloud_reminder')) {
      return {synced:false,skipped:true};
    }
    const { list, desired } = followupReminder(followup, customer);
    const remove = followup.status==='cancelled';
    const op = remove ? 'delete' : followup.icloud_reminder_id ? 'update':'create';
    const seed = deliverySeed(actor,'icloud_reminder',op,list+' · '+desired.title,
      op==='create' ? [followup.id,'create'] : [followup.id,followup.version,op],{...desired,list_title:list});
    seed.reconcileKind='legacy_reminder';
    seed.after={...seed.after,crm_followup_id:followup.id,crm_version:followup.version,native_id:followup.icloud_reminder_id};
    const readList = () => this.readFollowupList(list);
    let dispatched=false, claimed=false;
    try {
      assertSafeLockscreenTitle(desired.title);
      const rows=await readList();
      const matches = followup.icloud_reminder_id ? rows.filter(r=>r.id===followup.icloud_reminder_id)
        : rows.filter(r=>r.desc.split(/\r?\n/).includes('FollowupID: '+followup.id));
      if(matches.length>1)throw new Error('发现多条关联提醒，请核对原件');
      const old = matches[0];
      if(!old && followup.icloud_reminder_id && !remove)throw new Error('关联提醒已移除，请先核对，不会重新创建');
      seed.before=old ? {...old} : {};
      const base = old && followup.icloud_reminder_id ? await this.baseline(followup, old.id) : undefined;
      if (explicitStatus && old && followup.icloud_reminder_id && !sameReminder(old,{...desired,completed:old.completed})) {
        throw new ConflictError('原提醒内容与 CRM 不一致，请在待办中重新核对');
      }
      const pullCompletion = !remove && !explicitStatus && !!old?.completed && followup.status === 'open' && base?.completed !== true;
      if (pullCompletion) {
        desired.completed = true;
        seed.after.completed = true;
      }
      let observed: NativeFollowup | undefined=old;
      const alreadyApplied = remove ? !old : old && sameReminder(old,desired);
      if(!alreadyApplied) {
        if (old && base && contentFields.some(field => !(explicitStatus && field === 'completed') &&
          !sameReminderField(field, base, old) && !sameReminderField(field, desired, old))) {
          throw new Error('手机上的原提醒已变化，请核对后再保存');
        }
        if(old && !followup.icloud_reminder_id)throw new Error('原提醒存在但内容不同，请核对');
        const current = await this.store.getFollowup(followup.id);
        if (current.version !== followup.version || current.external_sync_allowed === false) {
          throw new ConflictError('CRM 待办已变化，须按当前版本同步');
        }
        if(this.deliveries && !await this.deliveries.claimLegacy(seed)) {
          return {synced:false,error:'同一笔写入已派发，原件结果待核对'};
        }
        claimed=true;
        dispatched=true;
        const path=old?'/reminders/'+encodeURIComponent(old.id):'/reminders';
        const allDay=Boolean(desired.due_date && desired.due_date.length===10);
        const expected=old ? {title:old.title,desc:old.desc,completed:old.completed,due_date:old.due_date,priority:old.priority,
          ...(old.all_day == null ? {} : {all_day:old.all_day})} : undefined;
        const body=JSON.stringify(remove ? {expected} : {...desired,all_day:allDay,list_title:list,expected});
        const res=await this.callBridge(path,{method:remove?'DELETE':old?'PATCH':'POST',body});
        if(!res.ok && !(remove && res.status===404)) {
          if(res.status===409 || res.status===403) dispatched=false;
          throw new Error('iCloud 提醒写入 HTTP '+res.status);
        }
        const nativeId=remove ? old!.id : z.object({id:z.string().min(1)}).parse(await res.json()).id;
        if(old && old.id!==nativeId)throw new Error('提醒返回了不同的原件');
        observed=(await readList()).find(r=>r.id===nativeId);
        if(remove ? !!observed : !observed || !sameReminder(observed,desired)) throw new Error('原提醒写后读回不一致');
      }
      const updated=await this.store.upsertFollowup({id:followup.id,customer_id:followup.customer_id,
        status:pullCompletion?'done':explicitStatus?followup.status:undefined,icloud_reminder_id:remove?null:observed!.id,icloud_list_id:list,
        last_synced_payload:remove?null:observed!,
        sync_state:'in_sync',expected_version:followup.version},actor,followup.icloud_reminder_id ?? undefined);
      await this.deliveries?.record({...seed,observed:observed ? {...observed} : {status:'absent'}},
        'verified','已按原件及列表核对提醒状态');
      return {synced:true,followup:updated};
    } catch(err) {
      const message=err instanceof Error?err.message:String(err);
      if (claimed || dispatched) await this.deliveries?.record(seed,dispatched?'needs_review':'blocked',message);
      else await this.deliveries?.recordPreflight(seed,message);
      return {synced:false,error:message};
    }
  }

  async syncAll(actor: ActorContext): Promise<{
    ok: boolean;
    mode: 'pyicloud_cloudkit';
    pushed: number;
    updated: number;
    pulled_completed: number;
    errors: string[];
  }> {
    if (!this.isConfigured) {
      throw new ValidationError('PyiCloud Reminders bridge is not configured');
    }
    if (!this._writeEnabled) {
      throw new IcloudWriteLockedError('iCloud 提醒事项写入闸门已锁定');
    }

    const allFollowups = await this.store.listFollowups();
    const customerCache = new Map<string, Customer>();
    const search = await this.store.searchCustomers({ limit: 500 });
    for (const c of search.customers) customerCache.set(c.id, c);

    const resolveCustomer = async (customerId: string): Promise<Customer | null> => {
      const hit = customerCache.get(customerId);
      if (hit) return hit;
      try {
        const d = await this.store.getCustomer360(customerId);
        customerCache.set(d.customer.id, d.customer);
        return d.customer;
      } catch (err) {
        if (err instanceof NotFoundError) return null;
        throw err;
      }
    };

    let pushed = 0;
    let updated = 0;
    let pulledCompleted = 0;
    const errors: string[] = [];
    const pushErrors = new Set<string>();

    for (const f of allFollowups) {
      if (f.external_sync_allowed === false) continue;
      if (actor.actorType === 'sync_daemon' && Date.parse(f.updated_at) < this.backgroundStart) continue;
      const shouldPush = f.sync_state === 'pending_push' || (f.status === 'open' && !f.icloud_reminder_id);
      if (!shouldPush) continue;
      const cust = await resolveCustomer(f.customer_id);
      if (!cust) continue;
      const wasLinked = Boolean(f.icloud_reminder_id);
      const res = await this.pushFollowup(f, cust, actor);
      if (res.synced) {
        if (wasLinked) updated += 1;
        else pushed += 1;
        if (f.status === 'open' && res.followup?.status === 'done') pulledCompleted += 1;
      } else if (res.error) {
        pushErrors.add(f.id);
        errors.push(`${f.id}: ${res.error}`);
      }
    }

    const refreshedFollowups = await this.store.listFollowups();
    const byList = new Map<string, Array<{local: Followup; desired: ReminderContent}>>();
    for (const f of refreshedFollowups) {
      if (f.external_sync_allowed === false || !f.icloud_reminder_id || f.status === 'cancelled') continue;
      const customer = await resolveCustomer(f.customer_id);
      if (!customer) continue;
      const {list, desired} = followupReminder(f, customer);
      const entries = byList.get(list) ?? [];
      entries.push({local:f,desired});
      byList.set(list,entries);
    }

    for (const [title, entries] of byList) {
      let reminders: NativeFollowup[];
      try {
        reminders = await this.readFollowupList(title);
      } catch (err) {
        errors.push(`pull(${title}): ${err instanceof Error ? err.message : String(err)}`);
        continue;
      }
      const byId = new Map(reminders.map(reminder => [reminder.id, reminder]));
      if (byId.size !== reminders.length) {
        errors.push(`pull(${title}): 同一提醒编号返回多条原件`);
        continue;
      }
      for (const {local,desired} of entries) {
        const remote = byId.get(local.icloud_reminder_id!);
        const takeCompletion = local.status === 'open' && remote?.completed === true;
        const matches = remote && sameReminder(remote, { ...desired, completed: takeCompletion || desired.completed });
        const historical = actor.actorType === 'sync_daemon' && Date.parse(local.updated_at) < this.backgroundStart;
        if (historical && !takeCompletion) continue;
        try {
          const base = remote && !matches ? await this.baseline(local, remote.id) : undefined;
          const stillPending = !historical && local.sync_state === 'pending_push' && remote && base &&
            contentFields.every(field => field === 'completed' || sameReminderField(field, base, remote) ||
              sameReminderField(field, desired, remote));
          const sync_state = matches ? 'in_sync' : !remote ? 'unlinked' : stillPending ? 'pending_push' : 'conflict';
          if (!matches && !pushErrors.has(local.id)) {
            errors.push(`${local.id}: ${remote ? '原提醒与 CRM 仍有字段差异' : '原提醒已移除或移出关联列表'}`);
          }
          if (!takeCompletion && sync_state === local.sync_state) continue;
          const observed = matches ? remote : takeCompletion && base ? { ...base, completed: true } : undefined;
          await this.store.upsertFollowup(
            {
              id: local.id,
              customer_id: local.customer_id,
              status: takeCompletion ? 'done' : undefined,
              sync_state,
              last_synced_payload: observed,
              expected_version: local.version,
            },
            { actorType: 'sync_daemon', actorId: 'icloud_reminders_sync' }, local.icloud_reminder_id!,
          );
          if (takeCompletion) pulledCompleted += 1;
        } catch (err) {
          errors.push(`${local.id}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }

    return {
      ok: errors.length === 0,
      mode: 'pyicloud_cloudkit',
      pushed,
      updated,
      pulled_completed: pulledCompleted,
      errors,
    };
  }
}
