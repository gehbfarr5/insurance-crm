import type { Pool } from 'pg';
import type { RecentWork, SavedScreening, WorkEntry, WorkKind } from '@insurance-crm/shared';
import { ConflictError, NotFoundError, ValidationError, type CrmStore } from './store.js';
import { effectiveContact } from './desk-facts.js';
import { deskSelection, type DeskQuery } from './desk.js';

const dayMs = 86_400_000;
const shanghaiDay = (time: number) => new Date(time + 8 * 3_600_000).toISOString().slice(0, 10);
const iso = (value: string | Date) => new Date(value).toISOString();

interface Snapshot extends SavedScreening {
  actor_id: string;
  filters: DeskQuery;
  selection_key: string;
  customer_ids: string[];
  phone_marks: string[] | null;
}

type SnapshotRow = Omit<Snapshot,'created_at'|'count'> & { created_at: string | Date };
const fromDb = (r: SnapshotRow): Snapshot => ({ ...r, created_at: iso(r.created_at), count: r.customer_ids.length });
const summary = ({id, name, created_at, count}: SavedScreening): SavedScreening => ({id, name, created_at, count});

export type WorkFact = WorkEntry & { contacted?: boolean; screened?: string[]; appointments?: number; completed?: number; native_id?: string };

function buildInteraction(row: { id: string; customer_id: string; channel: string; record_kind?: string | null;
  occurred_at: string | Date; outcome: string; name?: string | null; campaign_id?: string | null }): WorkFact {
  const kind: WorkKind = row.channel === 'phone' ? 'call' : row.channel === 'in_person_visit' ? 'visit' : 'interaction';
  const channel = ({ phone: '电话', in_person_visit: '拜访', wechat: '微信沟通', platform_event: '活动出席记录', policy_review: '保单沟通', other: '沟通' } as Record<string,string>)[row.channel] ?? '沟通';
  const result = ({ connected: '已接通', no_answer: '未接', rejected: '婉拒', invited: '已邀约', attended: '到场', not_attended: '未到场' } as Record<string,string>)[row.outcome];
  return { id: row.id, kind, occurred_at: iso(row.occurred_at), customer_id: row.customer_id, campaign_id: row.campaign_id ?? undefined,
    title: [row.name, row.record_kind === 'member_review' ? '会后判断' : channel, result].filter(Boolean).join(' · '),
    contacted: effectiveContact(row) };
}

export function summarizeWork(facts: WorkFact[], selected: string | undefined, now: Date): RecentWork {
  const time = now.valueOf();
  const today = shanghaiDay(time);
  const days = Array.from({length: 28}, (_, i) => ({date: shanghaiDay(time - (27 - i) * dayMs), count: 0}));
  const byDate = new Map(days.map(d => [d.date, d]));
  const selectedDay = selected ?? today;
  if (!byDate.has(selectedDay)) throw new ValidationError('日期超出最近四周');
  const weekStart = time - 7 * dayMs;
  const contacts = new Set<string>();
  const screened = new Set<string>();
  const week = { calls: 0, contacted: 0, visits: 0, completed: 0, appointments: 0, screenings: 0, screened_customers: 0 };
  const entries: WorkEntry[] = [];
  for (const fact of facts) {
    const stamp = Date.parse(fact.occurred_at);
    if (stamp > time) continue;
    const day = byDate.get(shanghaiDay(stamp));
    if (!day) continue;
    day.count++;
    if (stamp >= weekStart) {
      if (fact.kind === 'call') week.calls++;
      if (fact.contacted && fact.customer_id) contacts.add(fact.customer_id);
      if (fact.kind === 'visit') week.visits++;
      week.completed += fact.completed ?? 0;
      week.appointments += fact.appointments ?? 0;
      if (fact.screened) { week.screenings++; for (const id of fact.screened) screened.add(id); }
    }
    if (day.date === selectedDay) {
      const { screened: _members, contacted: _contacted, appointments: _a, completed: _f, native_id: _native, ...entry } = fact;
      entries.push(entry);
    }
  }
  week.contacted = contacts.size;
  week.screened_customers = screened.size;
  entries.sort((a,b) => b.occurred_at.localeCompare(a.occurred_at) || a.id.localeCompare(b.id));
  return { today, week, days, selected_day: selectedDay, entries };
}

export class RecentWorkService {
  private memory = new Map<string,Snapshot>();
  constructor(private readonly store: CrmStore, private readonly pool?: Pool) {}

  async snapshot(id: string, actor: string): Promise<Snapshot> {
    const row = this.pool ? (await this.pool.query<SnapshotRow>('SELECT * FROM crm_saved_screenings WHERE id=$1 AND actor_id=$2',[id,actor])).rows[0] : this.memory.get(id);
    if (!row || row.actor_id !== actor) throw new NotFoundError('未找到保存的名单');
    return fromDb(row);
  }
  async snapshots(actor: string, offset = 0) {
    if (this.pool) {
      const { rows } = await this.pool.query<SavedScreening>('SELECT id,name,created_at,cardinality(customer_ids) AS count FROM crm_saved_screenings WHERE actor_id=$1 ORDER BY created_at DESC,id LIMIT 50 OFFSET $2',[actor,offset]);
      return rows.map(r => ({ ...r, created_at: iso(r.created_at) }));
    }
    return [...this.memory.values()].filter(r => r.actor_id === actor).sort((a,b) => b.created_at.localeCompare(a.created_at) || a.id.localeCompare(b.id)).slice(offset,offset + 50).map(summary);
  }
  async save(input: { id:string; name:string; filters:DeskQuery; selection_key:string }, actor: string) {
    const check = (existing: Snapshot) => {
      const sameFilters = Object.entries(existing.filters).length === Object.entries(input.filters).length &&
        Object.entries(existing.filters).every(([key,value]) => input.filters[key as keyof DeskQuery] === value);
      if (existing.actor_id !== actor || existing.name !== input.name || existing.selection_key !== input.selection_key || !sameFilters)
        throw new ConflictError('名单编号已用于其他筛选结果');
      return summary(existing);
    };
    // A retry after a lost HTTP response must recover the existing list even if customers have since changed.
    if (this.pool) {
      const {rows} = await this.pool.query<SnapshotRow>('SELECT * FROM crm_saved_screenings WHERE id=$1',[input.id]);
      if (rows[0]) return check(fromDb(rows[0]));
    } else if (this.memory.has(input.id)) return check(this.memory.get(input.id)!);
    const {key,ids,phoneMarks,rowRevisions} = await deskSelection(this.store, input.filters);
    const stale = () => new ConflictError('名单、号码或档案已变化，请刷新并重新核对后保存');
    if (key !== input.selection_key) throw stale();
    if (!ids.length) throw new ValidationError('当前没有符合条件的客户');
    if (this.pool) {
      // Close the gap between the repeatable-read selection and insertion. Lock only
      // selected profiles in stable order. Even a legacy edit without a version
      // bump changes xmin. Never persist this short-lived token in a screening.
      const {rows} = await this.pool.query<SnapshotRow>(`
        WITH locked AS (
          SELECT c.id FROM customers c
          JOIN unnest($6::uuid[], $8::text[]) AS preview(id, revision)
            ON c.id=preview.id AND c.xmin::text=preview.revision
          WHERE c.status='active' AND c.deleted_at IS NULL
          ORDER BY c.id FOR SHARE OF c
        )
        INSERT INTO crm_saved_screenings (id,actor_id,name,filters,selection_key,customer_ids,phone_marks)
        SELECT $1,$2,$3,$4,$5,$6,$7 WHERE (SELECT count(*) FROM locked)=cardinality($6::uuid[])
        ON CONFLICT DO NOTHING RETURNING *`,
        [input.id,actor,input.name,input.filters,key,ids,phoneMarks,rowRevisions]);
      if (rows.length) return summary(fromDb(rows[0]));
      const prior = await this.pool.query<SnapshotRow>('SELECT * FROM crm_saved_screenings WHERE id=$1',[input.id]);
      if (prior.rows[0]) return check(fromDb(prior.rows[0]));
      throw stale();
    }
    const previous = this.memory.get(input.id);
    if (previous) return check(previous);
    const item = { ...input, actor_id:actor, customer_ids:ids, phone_marks:phoneMarks, count:ids.length, created_at:new Date().toISOString() };
    this.memory.set(input.id,item);
    return summary(item);
  }
  /** Prior releases stored final native receipts before the detailed delivery journal was introduced. */
  async legacyAppleFacts(from: string): Promise<AppleWork[]> {
    if (!this.pool) return [];
    const {rows} = await this.pool.query<AppleWork>(`
      SELECT r.item_id AS id,r.draft_id AS group_id,r.updated_at AS created_at,item->>'destination' AS destination,
        item->>'operation' AS operation,jsonb_build_object('status',item->>'status') AS after
      FROM crm_intake_receipts r JOIN crm_intake_drafts d ON d.id=r.draft_id
      CROSS JOIN LATERAL jsonb_array_elements(d.data->'preview'->'items') item
      WHERE r.updated_at >= $1 AND r.result->>'status'='verified' AND item->>'id'=r.item_id::text
        AND item->>'destination' IN ('icloud_reminder','icloud_calendar','contact_note','contact_fields','apple_note')
        AND NOT EXISTS (SELECT 1 FROM crm_apple_deliveries a WHERE a.id=r.item_id)`,[from]);
    return rows.map(row=>({...row,created_at:iso(row.created_at),reconcile_kind:'intake',legacy:true}));
  }
  async facts(from: string, actor: string): Promise<WorkFact[]> {
    type LocalInteraction = Parameters<typeof buildInteraction>[0];
    type Completed = {id:string;title:string;customer_id:string;completed_at:string|Date;icloud_reminder_id:string|null};
    type LocalMemo = {id:string;title?:string|null;customer_id?:string|null;created_at:string|Date};
    type LocalCampaign = {id:string;entity_id:string;action:string;created_at:string|Date};
    let interactions: LocalInteraction[], completed: Completed[], memos: LocalMemo[], campaigns: LocalCampaign[], screenings: Pick<SnapshotRow,'id'|'name'|'created_at'|'customer_ids'>[];
    if (this.pool) {
      const [i,f,m,c,s] = await Promise.all([
        this.pool.query<LocalInteraction>(`SELECT i.id,i.channel,i.outcome,i.record_kind,i.occurred_at,i.customer_id,i.campaign_id,c.name
          FROM interactions i JOIN customers c ON c.id=i.customer_id WHERE i.occurred_at >= $1 AND c.deleted_at IS NULL AND c.status='active' AND i.record_kind IS DISTINCT FROM 'customer_memo'`,[from]),
        this.pool.query<Completed>(`SELECT f.id,f.title,f.customer_id,f.completed_at,f.icloud_reminder_id FROM followups f JOIN customers c ON c.id=f.customer_id
          WHERE f.status='done' AND f.completed_at >= $1 AND c.deleted_at IS NULL`,[from]),
        this.pool.query<LocalMemo>(`SELECT m.id,m.title,m.created_at,m.customer_id FROM crm_memos m LEFT JOIN customers c ON c.id=m.customer_id
          WHERE m.created_at >= $1 AND c.deleted_at IS NULL`,[from]),
        this.pool.query<LocalCampaign>(`SELECT id,entity_id,action,created_at FROM audit_logs WHERE created_at >= $1 AND entity_type='campaign'
          AND actor_type IN ('human','agent') AND action IN ('创建平台会','更新平台会')`,[from]),
        this.pool.query<Pick<SnapshotRow,'id'|'name'|'created_at'|'customer_ids'>>('SELECT id,name,created_at,customer_ids FROM crm_saved_screenings WHERE created_at >= $1 AND actor_id=$2',[from,actor]),
      ]);
      interactions=i.rows; completed=f.rows; memos=m.rows; campaigns=c.rows; screenings=s.rows;
    } else {
      const customers = [];
      for (let offset=0;;offset+=500) {
        const page=await this.store.searchCustomers({limit:500,offset});
        customers.push(...page.customers);
        if (!page.truncated) break;
      }
      const names = new Map(customers.map(c => [c.id,c.name]));
      const rows = await this.store.listRecentInteractionsByCustomerIds([...names.keys()],Number.MAX_SAFE_INTEGER);
      interactions=[...rows.values()].flat().filter(i=>i.record_kind!=='customer_memo').map(i=>({...i,name:names.get(i.customer_id)}));
      completed=(await this.store.listFollowups({status:'done'})).flatMap(f=>f.completed_at && names.has(f.customer_id) ? [{...f,completed_at:f.completed_at}] : []);
      memos=await this.store.listMemos({limit:Number.MAX_SAFE_INTEGER});
      campaigns=(await this.store.listAuditLogs(Number.MAX_SAFE_INTEGER)).flatMap(a=>a.entity_id && ['human','agent'].includes(a.actor_type) && a.entity_type==='campaign' && ['创建平台会','更新平台会'].includes(a.action) ? [{...a,entity_id:a.entity_id}] : []);
      screenings=[...this.memory.values()].filter(s=>s.actor_id===actor);
    }
    return [
      ...interactions.map(buildInteraction),
      ...completed.map((f):WorkFact=>({id:f.id,kind:'followup',title:'完成跟进 · '+f.title,occurred_at:iso(f.completed_at),customer_id:f.customer_id,native_id:f.icloud_reminder_id ?? undefined,completed:1})),
      ...memos.map((m):WorkFact=>({id:m.id,kind:'memo',title:m.title || (m.customer_id?'客户备忘':'工作备忘'),occurred_at:iso(m.created_at),customer_id:m.customer_id ?? undefined})),
      ...campaigns.map((c):WorkFact=>({id:c.id,kind:'campaign',title:c.action,occurred_at:iso(c.created_at),campaign_id:c.entity_id})),
      ...screenings.map((s):WorkFact=>({id:s.id,kind:'screening',title:s.name+' · '+s.customer_ids.length+' 位客户',occurred_at:iso(s.created_at),screening_id:s.id,screened:s.customer_ids})),
    ].filter(row=>row.occurred_at>=from);
  }
}

type AppleWork = Pick<import('@insurance-crm/shared').AppleDelivery,'id'|'group_id'|'created_at'|'destination'|'operation'|'after'|'reconcile_kind'> & {legacy?:boolean};
export function addConfirmedAppleWork(facts: WorkFact[], deliveries: AppleWork[],
  links: {group_id:string;destination:string;record_id:string}[]) {
  const groups = new Map<string,AppleWork[]>();
  for (const item of deliveries) {
    // Automatic refreshes, mirroring and retry attempts are operational log entries only.
    if (item.reconcile_kind !== 'intake' && item.reconcile_kind !== 'contact_fields') continue;
    const group = groups.get(item.group_id) ?? [];
    group.push(item);
    groups.set(item.group_id,group);
  }
  const localRecords = new Map(facts.map(f => [f.id,f]));
  const nativeCompletions = new Map(facts.filter(f=>f.completed && f.native_id).map(f=>[f.native_id!,f]));
  const byGroup = new Map<string,typeof links>();
  for (const link of links) {
    const group = byGroup.get(link.group_id) ?? [];
    group.push(link);
    byGroup.set(link.group_id,group);
  }
  for (const [id,items] of groups) {
    const references = byGroup.get(id) ?? [];
    const local = references.filter(l => l.destination === 'crm_timeline' || l.destination === 'crm_work_memo');
    const booked = items.filter(i=>i.destination==='icloud_calendar' && i.operation==='create').length;
    const finished = items.filter(i=>i.destination==='icloud_reminder' && i.after.status==='done').length;
    const groupId = items.some(i=>!i.legacy) ? id : undefined;
    const related = new Set<WorkFact>();
    for (const link of local) {
      const fact=localRecords.get(link.record_id);
      if (fact) related.add(fact);
    }
    const completed = new Set<WorkFact>();
    if (finished) for (const link of references.filter(l=>l.destination==='icloud_reminder')) {
      const fact=nativeCompletions.get(link.record_id);
      if (fact) { completed.add(fact); related.add(fact); }
    }
    if (related.size || local.length) {
      for (const fact of related) if (groupId) fact.log_group_id=groupId;
      const primary=[...related][0];
      if (primary) {
        primary.appointments=(primary.appointments ?? 0)+booked;
        primary.completed=(primary.completed ?? 0)+Math.max(0,finished-completed.size);
      }
      continue;
    }
    const kind: WorkKind = items.some(i=>i.destination==='icloud_calendar') ? 'calendar'
      : items.some(i=>i.destination==='apple_note') ? 'memo' : items.some(i=>i.destination==='icloud_reminder') ? 'reminder' : 'contact';
    const label = kind==='calendar' ? (booked?'新建工作日程':'更新工作日程') : kind==='memo' ? '处理 iCloud 备忘' : kind==='reminder' ? (finished?'完成工作提醒':'登记或更新工作提醒') : '更新联系人资料';
    facts.push({id,kind,title:label,occurred_at:items.map(i=>i.created_at).sort()[0],log_group_id:groupId,appointments:booked,completed:finished});
  }
}
