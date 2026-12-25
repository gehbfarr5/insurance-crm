import { and, eq, isNull, or, sql, type SQL } from 'drizzle-orm';
import { businessDay, normalizePhone, type CallStats, type Customer, type Followup } from '@insurance-crm/shared';
import type { DbClient } from '../db/client.js';
import type { IdVault } from '../crypto/id-vault.js';
import { customers } from '../db/schema.js';
import type { DeskReader } from './desk.js';
import { factFor, includeInvitations, type ContactRange, type CustomerFacts } from './desk-facts.js';

/** Aggregate at source. No customer notes or full interaction histories are read. */
export async function postgresFacts(db: Pick<DbClient, 'execute'>, ids: string[], now: Date, range?: ContactRange) {
  const facts = new Map<string, CustomerFacts>();
  if (!ids.length) return facts;
  const members = sql.param(ids);
  // Bound contacts by occurrence time, but count every logged phone attempt.
  const effective = sql`occurred_at <= ${now.toISOString()}::timestamptz
    AND record_kind IS NULL AND channel IN ('phone','wechat','in_person_visit','policy_review')
    AND (outcome IN ('connected','rejected','followed_up') OR (outcome='invited' AND channel <> 'wechat'))`;
  const inRange = range ? sql`bool_or(${effective}
    ${range.start == null ? sql.empty() : sql`AND occurred_at >= ${new Date(range.start).toISOString()}::timestamptz`}
    ${range.endExclusive == null ? sql.empty() : sql`AND occurred_at < ${new Date(range.endExclusive).toISOString()}::timestamptz`})` : sql`false`;
  const { rows: contacts } = await db.execute<{customer_id:string; called:boolean; contact_at:Date|string|null; last_wechat_at:Date|string|null; wechat_count:number; in_range:boolean}>(sql`
    SELECT customer_id,
      bool_or(channel = 'phone' AND occurred_at <= ${now.toISOString()}::timestamptz + interval '2 minutes') AS called,
      max(occurred_at) FILTER (WHERE ${effective}) AS contact_at,
      max(occurred_at) FILTER (WHERE channel = 'wechat' AND record_kind IS NULL AND occurred_at <= ${now.toISOString()}::timestamptz) AS last_wechat_at,
      (count(*) FILTER (WHERE channel = 'wechat' AND record_kind IS NULL AND occurred_at <= ${now.toISOString()}::timestamptz))::int AS wechat_count,
      ${inRange} AS in_range
    FROM interactions WHERE customer_id = ANY(${members}::uuid[])
    GROUP BY customer_id`);
  for (const row of contacts) {
    const f = factFor(facts,row.customer_id);
    f.called = row.called;
    if (row.in_range) f.contactedInRange = true;
    f.lastContactAt = row.contact_at ? new Date(row.contact_at).toISOString() : null;
    f.lastWechatAt = row.last_wechat_at ? new Date(row.last_wechat_at).toISOString() : null;
    f.wechatCount = Number(row.wechat_count ?? 0);
  }
  const { rows: orphan } = await db.execute<{customer_id:string}>(sql`
    SELECT DISTINCT customer_id FROM policies WHERE is_orphan_policy AND customer_id = ANY(${members}::uuid[])`);
  for (const row of orphan) factFor(facts,row.customer_id).orphan = true;
  const { rows: due } = await db.execute<{customer_id:string;action_type:Followup['action_type'];due_at:string|Date;due_date_only:boolean}>(sql`
    SELECT customer_id, action_type, due_at, due_date_only FROM followups
      WHERE status = 'open' AND due_at IS NOT NULL AND customer_id = ANY(${members}::uuid[])`);
  for (const row of due) {
    const at = new Date(row.due_at).toISOString();
    factFor(facts,row.customer_id).open.push({status:'open',action_type:row.action_type,
      due_at:row.due_date_only ? at.slice(0,10) : at});
  }
  return facts;
}

// Narrow candidates without relying on the database locale for JavaScript Unicode case folding.
// The desk applies its exact substring check to survivors, including cross-field and phone matches.
function textCandidate(field: SQL, needle: string) {
  if (needle.includes('\0')) return sql`false`;
  if (/^[\p{Script=Han}\p{P}0-9\s]+$/u.test(needle)) return sql`strpos(${field}, ${needle}) > 0`;
  const anchor = needle.match(/[\p{Script=Han}0-9]+/gu)?.sort((a, b) => b.length - a.length)[0];
  if (anchor) return sql`strpos(${field}, ${anchor}) > 0`;
  return sql`(strpos(lower(${field} COLLATE "C"), ${needle}) > 0 OR octet_length(${field}) <> char_length(${field}))`;
}

// A 1.x stage-only invitation can be superseded by a check-in or review.
// The transition must have evidence on this exact member. A guest checking
// in from screened_in, or an invitation corrected back to it, is insufficient.
export const memberInvited = sql<boolean>`(
  campaign_members.stage='invited' OR campaign_members.invite_reply IS NOT NULL
  OR EXISTS (SELECT 1 FROM crm_call_members l WHERE l.member_id=campaign_members.id)
  OR EXISTS (SELECT 1 FROM interactions i WHERE i.customer_id=campaign_members.customer_id
    AND i.campaign_id=campaign_members.campaign_id AND i.record_kind IS NULL AND i.outcome='invited')
  OR EXISTS (SELECT 1 FROM audit_logs a WHERE a.entity_type='campaign_member' AND a.entity_id=campaign_members.id
    AND (a.metadata ? 'prior_acceptance' OR
      (a.before_state->>'stage'='invited' AND a.after_state->>'stage' IN ('attended','round2_qualified','nurture','closed'))))
)`;

// The shortlist and page projection must agree. Keep this relation separate from
// phone aggregation so that two events linked to one call never multiply the count.
const invitationCustomers = sql`
  SELECT customer_id FROM interactions WHERE record_kind IS NULL AND outcome='invited'
    AND (channel <> 'phone' OR occurred_at <= now() + interval '2 minutes')
  UNION ALL
  SELECT customer_id FROM campaign_members WHERE ${memberInvited}`;

type PhoneStatsRow = Omit<CallStats, 'last_call_at'> & { customer_id: string; last_call_at: string };

export function postgresDeskReader(
  db: Pick<DbClient, 'select' | 'execute'>,
  mapCustomer: (row: typeof customers.$inferSelect) => Customer & {id_no: string | null},
  vault: IdVault,
): DeskReader {
  const active = and(eq(customers.status, 'active'), isNull(customers.deleted_at));
  return {
    facts: (ids,now,range) => postgresFacts(db,ids,now,range),
    phoneMark: customer => vault.screeningPhoneMark(customer),
    async candidates(q, now, includePhone) {
      const where = [active];
      const text = q.query?.trim().toLowerCase();
      const addr = q.address_query?.trim().toLowerCase();
      if (text) {
        const haystack = sql`concat_ws(' ', nullif(${customers.name},''), nullif(${customers.primary_phone},''),
          nullif(${customers.address},''), nullif(${customers.manual_summary},''))`;
        const digits = normalizePhone(text);
        where.push(or(textCandidate(haystack, text),
          digits.length >= 4 ? sql`strpos(regexp_replace(${customers.primary_phone}, '[^0-9]', '', 'g'), ${digits}) > 0` : undefined));
      }
      if (addr) where.push(textCandidate(sql`${customers.address}`, addr));
      if (q.gender === '男' || q.gender === '女') where.push(eq(customers.gender, q.gender));
      if (q.min_premium != null) where.push(sql`coalesce(${customers.total_premium}, 0) >= ${q.min_premium}`);
      if (q.max_premium != null) where.push(sql`coalesce(${customers.total_premium}, 0) <= ${q.max_premium}`);

      if (q.min_age != null || q.max_age != null) {
        const today = businessDay(now);
        const years = sql`extract(year from age(${today}::date, ${customers.birthday}::timestamp))`;
        const age = sql`coalesce(CASE
          WHEN ${customers.birthday} BETWEEN date '1900-01-01' AND ${today}::date AND ${years} <= 120 THEN ${years} END, ${customers.age_override})`;
        if (q.min_age != null) where.push(sql`${age} >= ${q.min_age}`);
        if (q.max_age != null) where.push(sql`${age} <= ${q.max_age}`);
      }
      const phone = sql`SELECT 1 FROM interactions i WHERE i.customer_id = ${customers.id} AND i.channel = 'phone' AND i.occurred_at <= ${now.toISOString()}::timestamptz + interval '2 minutes'`;
      switch (q.call_filter) {
        case 'never_called': where.push(sql`NOT EXISTS (${phone})`); break;
        case 'invited': where.push(sql`${customers.id} IN (${invitationCustomers})`); break;
        case 'exclude_rejected': where.push(sql`NOT EXISTS (${phone} AND i.outcome = 'rejected')`); break;
        case 'exclude_7d': {
          const cutoff = new Date(now.getTime() - 7 * 86_400_000).toISOString();
          where.push(sql`NOT EXISTS (${phone} AND i.occurred_at >= ${cutoff}::timestamptz)`);
          break;
        }
        case 'no_answer_2plus': where.push(sql`EXISTS (${phone} AND i.outcome = 'no_answer')`); break;
        case 'wechat_only': where.push(sql`'仅微信' = ANY(${customers.tags})`); break;
      }

      const rows = await db.select({
        id: customers.id, version: customers.version, rowRevision:sql<string>`xmin::text`,
        name: customers.name, gender: customers.gender, birthday: customers.birthday,
        tags: customers.tags, rapport_tag: customers.rapport_tag,
        age_override: customers.age_override, total_premium: customers.total_premium,
        next_followup_at: customers.next_followup_at, visit_priority: customers.visit_priority,
        primary_phone: text || includePhone ? customers.primary_phone : sql<null>`null`,
        address: text || addr ? customers.address : sql<null>`null`,
        manual_summary: text ? customers.manual_summary : sql<null>`null`,
      }).from(customers).where(and(...where));
      return rows.map(c => ({
        ...c, rapport_tag:c.rapport_tag as Customer['rapport_tag'], gender: c.gender as Customer['gender'], visit_priority: c.visit_priority as Customer['visit_priority'],
        total_premium: c.total_premium === null ? null : Number(c.total_premium),
        next_followup_at: c.next_followup_at?.toISOString() ?? null,
      }));
    },
    async activeIds(ids) {
      if (!ids.length) return [];
      const rows = await db.select({id: customers.id}).from(customers)
        .where(and(active, sql`${customers.id} = ANY(${sql.param(ids)}::uuid[])`));
      return rows.map(row => row.id);
    },
    async callStats(ids) {
      const stats = new Map<string, CallStats>();
      if (!ids.length) return stats;
      const { rows } = await db.execute<PhoneStatsRow>(sql`
        WITH ranked AS (
          SELECT customer_id, occurred_at, outcome, summary, id,
            row_number() OVER (PARTITION BY customer_id ORDER BY occurred_at DESC, id DESC) AS rn,
            count(*) OVER (PARTITION BY customer_id) AS call_count,
            bool_or(outcome = 'rejected') OVER (PARTITION BY customer_id) AS ever_rejected,
            bool_or(outcome = 'invited') OVER (PARTITION BY customer_id) AS ever_invited
          FROM interactions
          WHERE channel = 'phone'
            AND occurred_at <= ${new Date().toISOString()}::timestamptz + interval '2 minutes'
            AND customer_id = ANY(${sql.param(ids)}::uuid[])
        ),
        breaks AS (
          SELECT customer_id, min(rn) AS first_non_miss_rn
          FROM ranked
          WHERE outcome <> 'no_answer'
          GROUP BY customer_id
        )
        SELECT r.customer_id,
          r.occurred_at AS last_call_at,
          r.outcome AS last_call_outcome,
          r.summary AS last_call_summary,
          r.call_count::int AS call_count,
          r.ever_rejected,
          r.ever_invited,
          coalesce(b.first_non_miss_rn - 1, r.call_count)::int AS consecutive_no_answer
        FROM ranked r
        LEFT JOIN breaks b ON b.customer_id = r.customer_id
        WHERE r.rn = 1`);
      for (const {customer_id, ...row} of rows) {
        stats.set(customer_id, { ...row, last_call_at: new Date(row.last_call_at).toISOString() });
      }
      const {rows: invited} = await db.execute<{customer_id:string}>(sql`
        SELECT DISTINCT customer_id FROM (${invitationCustomers}) evidence
        WHERE customer_id=ANY(${sql.param(ids)}::uuid[])`);
      return includeInvitations(stats, invited.map(row => row.customer_id));
    },
    async customersById(ids) {
      if (!ids.length) return new Map();
      const rows = await db.select().from(customers).where(sql`${customers.id} = ANY(${sql.param(ids)}::uuid[])`);
      return new Map(rows.map(row => [row.id, mapCustomer(row)]));
    },
  };
}
