import type { Pool, PoolClient } from 'pg';
import {ValidationError} from './store.js';
import {
  appleDeliveryCategories, type AppleDelivery, type AppleDeliveryCategory,
  type AppleDeliveryList, type AppleDeliveryStatus, type EventBinding,
} from '@insurance-crm/shared';

export interface DeliverySeed {
  id: string;
  groupId?: string;
  source: AppleDelivery['source'];
  destination: string;
  operation: string;
  actorId: string;
  actorType: string;
  target: string;
  provider?: string;
  reconcileKind?: AppleDelivery['reconcile_kind'];
  before?: Record<string, unknown>;
  after?: Record<string, unknown>;
  observed?: Record<string, unknown>;
}
export interface ContactWork {
  kind?: 'contact';
  retryCount?: number;
  retryAt?: string;
  customerId: string;
  binding: string;
  href: string;
  uid: string | null;
  version: number;
  remoteBefore?: Record<string, unknown>;
}
export interface CampaignEventValues {title:string;body:string;start:string;end:string;status:string}
export interface CampaignPlan {targetId:string;uid:string;etag:string;before:CampaignEventValues;after:CampaignEventValues}
export interface CampaignWork {kind:'campaign';campaignId:string;binding:string;version:number;eventBinding:EventBinding;plan?:CampaignPlan}
export type DeliveryInternal = AppleDelivery & {work?: ContactWork | CampaignWork};
type Filters = {id?: string; group_id?: string; status?: AppleDeliveryStatus; cursor?: string; limit?: number};
function categoryOf(destination: string): AppleDeliveryCategory | undefined {
  switch (destination) {
    case 'contact_fields': case 'contact_note': case 'contacts': return 'contacts';
    case 'icloud_calendar': case 'calendar': return 'calendar';
    case 'apple_note': case 'notes': return 'notes';
    case 'icloud_reminder': case 'reminders': return 'reminders';
  }
}

export function newDelivery(seed: DeliverySeed, status: AppleDeliveryStatus, message: string, work?: ContactWork | CampaignWork): DeliveryInternal {
  const at = new Date().toISOString();
  return {
    id:seed.id, group_id:seed.groupId ?? seed.id, source:seed.source, destination:seed.destination,
    operation:seed.operation, actor_id:seed.actorId, actor_type:seed.actorType, target:seed.target,
    provider:seed.provider, reconcile_kind:seed.reconcileKind, before:seed.before ?? {}, after:seed.after ?? {},
    observed:seed.observed, status, created_at:at, updated_at:at, history:[{at,status,message}], work,
  };
}
const columns='id,group_id,source,destination,operation,actor_id,actor_type,target,provider,reconcile_kind,before,after,observed,status,history,work,created_at,updated_at';
function params(row:DeliveryInternal) {
  return [row.id,row.group_id,row.source,row.destination,row.operation,row.actor_id,row.actor_type,row.target,
    row.provider ?? null,row.reconcile_kind ?? null,JSON.stringify(row.before),JSON.stringify(row.after),
    row.observed ? JSON.stringify(row.observed) : null,row.status,JSON.stringify(row.history),row.work ? JSON.stringify(row.work) : null,row.created_at,row.updated_at];
}
const insert = 'INSERT INTO crm_apple_deliveries ('+columns+') VALUES ('+Array.from({length:18},(_,i)=>'$'+(i+1)).join(',')+')';
function fromDb(row:DeliveryInternal):DeliveryInternal {
  return {...row, created_at:new Date(row.created_at).toISOString(), updated_at:new Date(row.updated_at).toISOString()};
}
function expose(row:DeliveryInternal):AppleDelivery {
  const {work:_work,...visible}=row;
  return structuredClone(visible);
}
function decodeCursor(cursor?:string):{time:string;id:string}|undefined {
  if (!cursor) return;
  try {
    const value=JSON.parse(Buffer.from(cursor,'base64url').toString()) as {time:string;id:string};
    if (value && typeof value.time==='string' && Number.isFinite(Date.parse(value.time)) &&
      /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i.test(value.id)) return value;
  } catch { /* An invalid opaque cursor is reported as a client input error below. */ }
  throw new ValidationError('日志翻页位置无效，请重新打开列表');
}
export class AppleDeliveryJournal {
  private memory=new Map<string,DeliveryInternal>();
  private rules=new Map<AppleDeliveryCategory,boolean>();
  constructor(private readonly pool?:Pool) {}

  async record(seed:DeliverySeed,status:AppleDeliveryStatus,message='',client?:PoolClient):Promise<void> {
    const row=newDelivery(seed,status,message);
    const db=client ?? this.pool;
    if(db) {
      const edited="crm_apple_deliveries.status='blocked' AND EXCLUDED.status IN ('queued','running') AND EXCLUDED.reconcile_kind='intake'";
      const refreshed=['source','target','destination','operation','provider','before','after'].map(f=>
        f+'=CASE WHEN '+edited+' THEN EXCLUDED.'+f+' ELSE crm_apple_deliveries.'+f+' END');
      await db.query(insert+` ON CONFLICT(id) DO UPDATE SET
        history=crm_apple_deliveries.history || CASE WHEN ${edited} THEN jsonb_build_array(
          (EXCLUDED.history->0) || jsonb_build_object('previous',jsonb_build_object(
            'destination',crm_apple_deliveries.destination,'operation',crm_apple_deliveries.operation,
            'target',crm_apple_deliveries.target,'before',crm_apple_deliveries.before,'after',crm_apple_deliveries.after)))
          ELSE EXCLUDED.history END,
        observed=CASE WHEN ${edited} THEN EXCLUDED.observed ELSE COALESCE(EXCLUDED.observed,crm_apple_deliveries.observed) END,
        ${refreshed.join(',')},status=EXCLUDED.status,updated_at=EXCLUDED.updated_at
        WHERE crm_apple_deliveries.status <> 'verified'`,params(row));
    } else {
      const prev=this.memory.get(seed.id);
      if(!prev) this.memory.set(seed.id,structuredClone(row));
      else if(prev.status!=='verified') {
        if(prev.status==='blocked' && ['queued','running'].includes(status) && row.reconcile_kind==='intake') {
          const {destination,operation,target,before,after}=prev;
          row.history[0]!.previous={destination,operation,target,before,after};
          Object.assign(prev,{source:row.source,target:row.target,destination:row.destination,operation:row.operation,
            provider:row.provider,before:row.before,after:row.after,observed:row.observed});
        }
        prev.status=status;prev.updated_at=row.updated_at;prev.history.push(...row.history);
        if(row.observed) prev.observed=structuredClone(row.observed);
      }
    }
  }

  // A preflight failure has no execution claim. It cannot overwrite an
  // in-flight or uncertain result from another caller for the same version.
  async recordPreflight(seed:DeliverySeed,message:string) {
    const row=newDelivery(seed,'blocked',message);
    if(this.pool) {
      await this.pool.query(insert+` ON CONFLICT(id) DO UPDATE SET updated_at=EXCLUDED.updated_at,
        history=crm_apple_deliveries.history||EXCLUDED.history WHERE crm_apple_deliveries.status='blocked'`,params(row));
    } else {
      const old=this.memory.get(row.id);
      if(!old) this.memory.set(row.id,structuredClone(row));
      else if(old.status==='blocked') {old.updated_at=row.updated_at;old.history.push(...row.history);}
    }
  }

  async claimLegacy(seed:DeliverySeed) {
    const row=newDelivery(seed,'running','已登记本次派发');
    if(this.pool) return (await this.pool.query(insert+` ON CONFLICT(id) DO UPDATE SET
      status='running',source=EXCLUDED.source,target=EXCLUDED.target,before=EXCLUDED.before,after=EXCLUDED.after,
      observed=NULL,updated_at=EXCLUDED.updated_at,history=crm_apple_deliveries.history||EXCLUDED.history
      WHERE crm_apple_deliveries.status='blocked'`,params(row))).rowCount===1;
    const prev=this.memory.get(row.id);
    if(prev && prev.status!=='blocked') return false;
    if(prev) {
      row.created_at=prev.created_at;row.history=[...prev.history,...row.history];
    }
    this.memory.set(row.id,structuredClone(row));return true;
  }

  async get(id:string):Promise<AppleDelivery|undefined> {
    const row=await this.internal(id);
    return row && expose(row);
  }
  async latestVerifiedReminder(crmId:string):Promise<AppleDelivery|undefined> {
    if(this.pool) {
      const row=(await this.pool.query<DeliveryInternal>('SELECT '+columns+
        " FROM crm_apple_deliveries WHERE reconcile_kind='legacy_reminder' AND status='verified' AND after->>'crm_followup_id'=$1 ORDER BY updated_at DESC,id DESC LIMIT 1",[crmId])).rows[0];
      return row && expose(fromDb(row));
    }
    const rows=[...this.memory.values()].filter(e=>e.status==='verified' && e.reconcile_kind==='legacy_reminder' && e.after.crm_followup_id===crmId);
    const row=rows.sort((a,b)=>b.updated_at.localeCompare(a.updated_at))[0];return row && expose(row);
  }

  async priorVerifiedContactValues(work: ContactWork, fields: string[]): Promise<Record<string, unknown>> {
    if (this.pool) {
      const result = await this.pool.query<{key: string; value: unknown}>(`
        SELECT DISTINCT ON (field.key) field.key, field.value
        FROM crm_apple_deliveries j CROSS JOIN LATERAL jsonb_each(j.observed) field
        WHERE j.reconcile_kind = 'contact_fields' AND j.status = 'verified'
          AND j.work->>'binding' = $1 AND (j.work->>'version')::bigint < $2
          AND field.key = ANY($3::text[])
        ORDER BY field.key, (j.work->>'version')::bigint DESC
      `, [work.binding, work.version, fields]);
      return Object.fromEntries(result.rows.map(row => [row.key, row.value]));
    }
    const prior = [...this.memory.values()].filter(row => row.reconcile_kind === 'contact_fields' &&
      row.status === 'verified' && row.work?.binding === work.binding && row.work.version < work.version);
    prior.sort((a, b) => a.work!.version - b.work!.version);
    return Object.assign({}, ...prior.map(row => row.observed));
  }

  async internal(id:string):Promise<DeliveryInternal|undefined> {
    if(!this.pool) return structuredClone(this.memory.get(id));
    const row=(await this.pool.query<DeliveryInternal>('SELECT '+columns+' FROM crm_apple_deliveries WHERE id=$1',[id])).rows[0];
    return row && fromDb(row);
  }

  async list(filters:Filters={}):Promise<AppleDeliveryList> {
    const limit=Math.min(100,Math.max(1,filters.limit ?? 30)),cursor=decodeCursor(filters.cursor);
    let rows:DeliveryInternal[];
    if(this.pool) {
      const where:string[]=[],values:unknown[]=[];
      for(const k of ['id','group_id','status'] as const) if(filters[k]) {
        values.push(filters[k]);where.push(k+'=$'+values.length);
      }
      if(cursor) {
        values.push(cursor.time,cursor.id);where.push('(updated_at,id)<($'+(values.length-1)+',$'+values.length+')');
      }
      values.push(limit+1);
      rows=(await this.pool.query<DeliveryInternal>('SELECT '+columns+' FROM crm_apple_deliveries '+
        (where.length?'WHERE '+where.join(' AND '):'')+' ORDER BY updated_at DESC,id DESC LIMIT $'+values.length,values)).rows.map(fromDb);
    } else {
      rows=[...this.memory.values()].filter(r=>(!filters.id || r.id===filters.id) && (!filters.group_id || r.group_id===filters.group_id) &&
        (!filters.status || r.status===filters.status) && (!cursor || r.updated_at<cursor.time || (r.updated_at===cursor.time && r.id<cursor.id)))
        .sort((a,b)=>b.updated_at.localeCompare(a.updated_at)||b.id.localeCompare(a.id)).slice(0,limit+1);
    }
    const items=rows.slice(0,limit).map(expose),last=items.at(-1);
    return {items,next_cursor:rows.length>limit && last ? Buffer.from(JSON.stringify({time:last.updated_at,id:last.id})).toString('base64url'):null};
  }

  async attentionCounts():Promise<{blocked:number;needs_review:number}> {
    const counts={blocked:0,needs_review:0};
    if (this.pool) {
      const {rows}=await this.pool.query<{status:keyof typeof counts;total:number}>(
        "SELECT status,count(*)::integer AS total FROM crm_apple_deliveries WHERE status IN ('blocked','needs_review') GROUP BY status");
      for (const row of rows) counts[row.status]=row.total;
    } else {
      for (const row of this.memory.values()) if (row.status==='blocked' || row.status==='needs_review') counts[row.status]++;
    }
    return counts;
  }

  async activitySince(from:string) {
    type Activity=Pick<AppleDelivery,'id'|'group_id'|'destination'|'operation'|'created_at'|'updated_at'|'source'|'after'|'reconcile_kind'>;
    if(this.pool) {
      const res=await this.pool.query<Activity>(`SELECT id,group_id,destination,operation,created_at,updated_at,source,reconcile_kind,
        jsonb_strip_nulls(jsonb_build_object('status',after->'status')) AS after
        FROM crm_apple_deliveries WHERE status='verified' AND updated_at >= $1`,[from]);
      return res.rows.map(row=>({...row,created_at:new Date(row.created_at).toISOString(),updated_at:new Date(row.updated_at).toISOString()}));
    }
    return [...this.memory.values()].filter(x=>x.status==='verified' && x.updated_at>=from)
      .map(({id,group_id,destination,operation,created_at,updated_at,source,after,reconcile_kind}):Activity=>
        ({id,group_id,destination,operation,created_at,updated_at,source,after:{status:after.status},reconcile_kind}));
  }

  async markInterruptedIntakes() {
    if(!this.pool) return;
    const event=JSON.stringify([{at:new Date().toISOString(),status:'needs_review',message:'写入未完成读回，请按原草稿和原编号核对'}]);
    await this.pool.query(`UPDATE crm_apple_deliveries d SET status='needs_review',updated_at=now(),history=d.history||$1::jsonb
      WHERE d.status='running' AND d.reconcile_kind='intake' AND d.updated_at<now()-interval '5 minutes'
      AND EXISTS (SELECT 1 FROM crm_intake_receipts r WHERE r.draft_id=d.group_id AND r.item_id=d.id AND r.result->>'status'='needs_review')`,[event]);
  }

  async getRules() {
    const rules=Object.fromEntries(appleDeliveryCategories.map(c=>[c,true])) as Record<AppleDeliveryCategory,boolean>;
    if(this.pool) {
      for(const row of (await this.pool.query<{category:AppleDeliveryCategory;enabled:boolean}>('SELECT category,enabled FROM crm_apple_delivery_rules')).rows) rules[row.category]=row.enabled;
    } else for(const [k,v] of this.rules) rules[k]=v;
    return rules;
  }
  async backgroundAllowed(destination:string) {
    const key=categoryOf(destination);
    return !key || (await this.getRules())[key];
  }
  async setRule(category:AppleDeliveryCategory,enabled:boolean,actor:string) {
    if(this.pool) await this.pool.query(`INSERT INTO crm_apple_delivery_rules(category,enabled,updated_by) VALUES($1,$2,$3)
      ON CONFLICT(category) DO UPDATE SET enabled=EXCLUDED.enabled,updated_by=EXCLUDED.updated_by,updated_at=now()`,[category,enabled,actor]);
    else this.rules.set(category,enabled);
    return this.getRules();
  }

  enqueueMemory(row:DeliveryInternal) {this.memory.set(row.id,structuredClone(row));}
  async deferContact(row:DeliveryInternal & {work:ContactWork},message:string) {
    const count=(row.work.retryCount??0)+1;
    if(count>5) return false;
    const now=new Date();
    const retryAt=new Date(now.valueOf()+15_000*2**(count-1)).toISOString();
    const event={at:now.toISOString(),status:'queued' as const,message};
    if(this.pool) {
      await this.pool.query(`UPDATE crm_apple_deliveries SET status='queued',updated_at=now(),
        history=history||$2::jsonb,work=work||$3::jsonb WHERE id=$1 AND status='running'`,
        [row.id,JSON.stringify([event]),JSON.stringify({retryCount:count,retryAt})]);
    } else {
      const memory=this.memory.get(row.id);
      if(memory?.work && memory.work.kind!=='campaign' && memory.status==='running') {
        Object.assign(memory.work,{retryCount:count,retryAt});memory.history.push(event);memory.status='queued';memory.updated_at=event.at;
      }
    }
    return true;
  }

  async prepareCampaign(id:string,plan:CampaignPlan):Promise<CampaignPlan> {
    const details=(value:CampaignEventValues)=>JSON.stringify(value);
    if(this.pool) {
      const result=await this.pool.query<{plan:CampaignPlan}>(`UPDATE crm_apple_deliveries SET
          work=jsonb_set(work,'{plan}',$2::jsonb),
          before=before||$3::jsonb,after=after||$4::jsonb
        WHERE id=$1 AND status='running' AND work->>'kind'='campaign' AND NOT work ? 'plan'
        RETURNING work->'plan' AS plan`,[id,JSON.stringify(plan),details(plan.before),details(plan.after)]);
      if(result.rows[0]) return result.rows[0].plan;
    } else {
      const row=this.memory.get(id);
      if(row?.work?.kind==='campaign' && row.status==='running' && !row.work.plan) {
        row.work.plan=structuredClone(plan);Object.assign(row.before,plan.before);Object.assign(row.after,plan.after);
      }
    }
    const row=await this.internal(id);
    if(row?.work?.kind!=='campaign' || !row.work.plan) throw new ValidationError('未找到活动原日历的执行计划');
    return row.work.plan;
  }

  async nextContact() {
    return this.nextBound('contact') as Promise<{row:DeliveryInternal & {work:ContactWork};recover:boolean}|undefined>;
  }
  async nextCampaign() {
    return this.nextBound('campaign') as Promise<{row:DeliveryInternal & {work:CampaignWork};recover:boolean}|undefined>;
  }
  private async nextBound(kind:'contact'|'campaign'):Promise<{row:DeliveryInternal;recover:boolean}|undefined> {
    const expired=new Date(Date.now()-120_000).toISOString();
    const event={at:new Date().toISOString(),status:'running',message:kind==='campaign'?'后台取得此项，核对活动原日程':'后台取得此项，按原联系人读回核对'};
    if(this.pool) {
      const result=await this.pool.query<DeliveryInternal & {recover:boolean}>(`WITH candidate AS (
        SELECT j.id,j.status='running' AS recover FROM crm_apple_deliveries j
        WHERE j.work IS NOT NULL AND COALESCE(j.work->>'kind','contact')=$3 AND ((j.status='queued' AND (j.work->>'retryAt' IS NULL OR (j.work->>'retryAt')::timestamptz<=now())) OR (j.status='running' AND j.updated_at<$1))
        AND NOT EXISTS (SELECT 1 FROM crm_apple_deliveries older WHERE older.work->>'binding'=j.work->>'binding'
          AND (older.work->>'version')::bigint < (j.work->>'version')::bigint AND older.status<>'verified')
        ORDER BY j.created_at,j.id FOR UPDATE OF j SKIP LOCKED LIMIT 1)
        UPDATE crm_apple_deliveries SET status='running',updated_at=now(),history=history||$2::jsonb FROM candidate
        WHERE crm_apple_deliveries.id=candidate.id RETURNING crm_apple_deliveries.*,candidate.recover`,[expired,JSON.stringify([event]),kind]);
      if(result.rows[0]) return {row:fromDb(result.rows[0]),recover:result.rows[0].recover};
    } else {
      const all=[...this.memory.values()].filter(x=>x.work && (x.work.kind??'contact')===kind);
      const row=all.find(x=>((x.status==='queued' && (x.work?.kind==='campaign' || !x.work?.retryAt || Date.parse(x.work.retryAt)<=Date.now())) || x.status==='running' && x.updated_at<expired) &&
        !all.some(o=>o.work!.binding===x.work!.binding && o.work!.version<x.work!.version && o.status!=='verified'));
      if(row) {
        const recover=row.status==='running';
        row.status='running';row.updated_at=event.at;row.history.push({...event,status:'running'});
        return {row:structuredClone(row),recover};
      }
    }
  }
}
