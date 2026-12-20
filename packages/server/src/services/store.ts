import crypto from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  type AuditLogEntry,
  type AttendanceHistoryItem,
  campaignFactBlock,
  type AnnotationInput, type CallTimeCorrection, CallTimeCorrectionSchema,
  type InteractionAnnotation,
  type CreateMemoInput,
  type Memo,
  type MemberReviewInput,
  type MemberReview,
  type EventBinding,
  type CallIntakePreviewInput,
  type CallResultInput,
  CallResultInputSchema,
  type Campaign,
  type CampaignAttendance,
  CAMPAIGN_STAGES,
  type CampaignAttendanceInput,
  type CampaignListItem,
  type CampaignMember,
  type CreateCampaignInput,
  type CreateCustomerInput,
  type CreateInteractionInput,
  type Customer,
  type ExternalLink,
  type Followup,
  type ImportStagingItem,
  type Interaction,
  type KjgxFieldDiffItem,
  type KjgxReceipt,
  type KjgxWritebackJob,
  type Policy,
  type ResolveConflictInput,
  type SyncConflict,
  type TodayCareMoment,
  type TodayInsights,
  type UpdateCampaignInput,
  type UpdateCustomerInput,
  type UpsertFollowupInput,
  CreateCustomerInputSchema, birthdayIssue, phoneKind, PHONE_FORMAT_HINT, type SharedPhone, stripNameCategoryPrefix,
  aggregateCallStats, phoneRestriction, isFutureCall, conflictsWithPreference,
  CallOccurredAtSchema,
  normalizePhone,
} from '@insurance-crm/shared';
import { and, asc, desc, eq, gte, ilike, inArray, isNotNull, isNull, lt, ne, or, sql } from 'drizzle-orm';
import type { IdVault } from '../crypto/id-vault.js';
import type { DbClient } from '../db/client.js';
import {
  appleDeliveries,
  auditLogs,
  callIntakeReceipts,
  workflowReceipts, callMembers, followupLinks,
  interactionReceipts,
  crmMemos, interactionAnnotations, memberReviews,
  campaignMembers,
  campaigns,
  customers,
  externalLinks,
  followups,
  importStaging,
  interactions,
  kjgxSessions,
  kjgxWritebackJobs,
  policies,
  syncConflicts,
} from '../db/schema.js';
import { campaignSelection, type DeskReader, type DeskQuery } from './desk.js';
import { byProfile, includeInvitations, memberships, memoryFacts, nextAction, selectionKey, windows, type CustomerFacts } from './desk-facts.js';
import { memberInvited, postgresDeskReader, postgresFacts } from './desk-postgres.js';
import { buildDemoSeed } from './seed-demo.js';
import { acceptanceHistory, guardLinkedReply, projectCampaignReply, type ReplyChange } from './campaign-replies.js';
import {newDelivery,type AppleDeliveryJournal} from './apple-deliveries.js';
import {contactChange, contactDecision} from './contact-delivery.js';

import { ConflictError, NotFoundError, ValidationError } from './store-errors.js';
export { ConflictError, NotFoundError, ValidationError } from './store-errors.js';
import {
  checkWorkflowReplay, workflowHash, prepareMember, ensureExisting, assertPhone, InvalidCallChoice, StaleCallChoice,
  type CallConfirmation, type CallLink, type TaskLink, type WorkflowReceipt,
  canTransferTo, dateOnly, verifyDeadline, newMember, scheduleChanged,
} from './call-workflows.js';

export interface SearchCustomersParams {
  query?: string;
  tags?: string[];
  min_premium?: number;
  rapport_tag?: string;
  has_quality_flag?: boolean;
  source_type?: string;
  only_with_phone?: boolean;
  has_manual_summary?: boolean;
  customer_ids?: string[];
  limit?: number;
  offset?: number;
}

export interface FilterCandidatesParams extends DeskQuery {
  tags?: string[];
  campaign_id?: string;
  min_premium?: number;
  max_age?: number;
  gender?: string;
  stage?: string;
  exclude_paused?: boolean;
  limit?: number;
}

export interface Customer360 {
  customer: Customer;
  policies: Policy[];
  interactions: Interaction[];
  interactions_total?: number;
  interactions_truncated?: boolean;
  interaction_annotations: InteractionAnnotation[];
  call_links?: CallLink[];
  followup_links?: TaskLink[];
  campaign_review_links: Array<{ next?: MemberReviewInput['next']; campaign_id: string; member_id: string; interaction_id: string; followup_id: string | null }>;
  followups: Followup[];
  external_links: ExternalLink[];
  pending_jobs: KjgxWritebackJob[];
  open_conflicts: SyncConflict[];
}

export interface ActorContext {
  crmOnly?: boolean;
  actorType: 'human' | 'agent' | 'sync_daemon' | 'kjgx_worker';
  actorId: string;
}

export interface PersistedKjgxSession {
  accesstoken: string;
  empNoAES: string;
  empNo?: string;
  empName?: string;
  devicesn: string;
  source: 'server_login' | 'pixel_heartbeat';
  updated_at: string;
}

type FollowupFilter = { status?: string; customer_id?: string; withCustomer?: boolean };
type FollowupWriteInput = Omit<UpsertFollowupInput, 'title'> & {
  title?: string;
  last_synced_payload?: Followup['last_synced_payload'];
};

// The native identifier is supplied separately by provider readback code.
// Ordinary CRM requests (including MCP, assistant and crm_only) cannot set it.
function protectsReminder(input: FollowupWriteInput, actor: ActorContext) {
  // A CRM-only edit would also permanently disable the existing original.
  return actor.crmOnly || input.action_type !== undefined || input.status !== undefined || input.due_at !== undefined || input.icloud_reminder_id !== undefined
    || input.icloud_list_id !== undefined;
}
const reminderReview = '已关联 iCloud，请在待办中核对原提醒后再完成、恢复或改期';

type ContactObservation = {
  link: ExternalLink;
  etag: string;
  uid: string;
  values: Record<string, unknown>;
};

function observedContactValues({link, etag, uid, values}: ContactObservation) {
  if (link.system !== 'icloud_contact' || (link.secondary_key && link.secondary_key !== uid)) {
    throw new ConflictError('原联系人关联已变化，请重新预览');
  }
  return {
    secondary_key: uid, remote_etag: etag, last_synced_hash: null,
    last_synced_payload: { ...link.last_synced_payload, ...values },
    sync_status: 'linked' as const, last_synced_at: nowIso(),
  };
}

type KjgxDispatch = {
  jobId?: string;
  deviceId: string;
  stage: string;
  blocked?: Omit<KjgxReceipt, 'assigned_device' | 'attempts'>;
};

const dispatchApprovals = ['approved', 'auto_approved'] as const;
const unfinishedKjgx = ['claimed', 'running', 'readback_verifying'] as const;

function dispatchPatch(job: KjgxWritebackJob, request: KjgxDispatch): Partial<KjgxWritebackJob> {
  const common = { assigned_device: request.deviceId, stage: request.stage };
  if (request.blocked) {
    return { ...common, execution_status: 'blocked_ota',
      receipt: { ...request.blocked, assigned_device: request.deviceId, attempts: job.attempts } };
  }
  return { ...common, execution_status: 'claimed', attempts: job.attempts + 1 };
}

function completionPatch(job: KjgxWritebackJob, receipt: KjgxReceipt, actor: ActorContext): Partial<KjgxWritebackJob> | null {
  if (job.assigned_device !== actor.actorId || receipt.assigned_device !== actor.actorId || job.attempts !== receipt.attempts) {
    throw new ConflictError('回执与任务的领取设备或执行次数不符');
  }
  if (job.execution_status === 'succeeded' || job.execution_status === 'failed') {
    if (isDeepStrictEqual(job.receipt, receipt)) return null;
    throw new ConflictError('任务已有不同的完成回执');
  }
  if (!unfinishedKjgx.some((status) => job.execution_status === status)) throw new ConflictError('任务当前不能收取完成回执');
  return {
    execution_status: receipt.readback_matched ? 'succeeded' : 'failed',
    stage: receipt.readback_matched ? 'completed' : 'readback_mismatch_halted',
    receipt,
  };
}

function checkedKjgxCustomerId(receipt: KjgxReceipt): string | undefined {
  if (!receipt.readback_matched || typeof receipt.app_result !== 'object') return;
  const id = receipt.app_result.addcustomerId;
  if (typeof id === 'number' || typeof id === 'string') return String(id).trim() || undefined;
}

function kjgxAudit(job: KjgxWritebackJob, actor: ActorContext, previous?: KjgxWritebackJob): Omit<AuditLogEntry, 'id' | 'created_at'> {
  return {
    actor_type: actor.actorType, actor_id: actor.actorId, entity_type: 'kjgx_writeback_jobs', entity_id: job.id,
    action: `更新回写任务状态: ${job.approval_status}/${job.execution_status}`,
    before_state: previous ? { approval_status: previous.approval_status, execution_status: previous.execution_status } : null,
    after_state: { approval_status: job.approval_status, execution_status: job.execution_status },
    metadata: { assigned_device: job.assigned_device, attempts: job.attempts },
  };
}

export interface CrmStore {
  searchCustomers(params: SearchCustomersParams): Promise<{ customers: Customer[]; total: number; truncated: boolean }>;
  getCustomer360(customerId: string, includeInteractionId?: string, interactionOffset?: number, interactionLimit?: number): Promise<Customer360>;
  findFamilyCardDuplicates(input: CreateCustomerInput): Promise<Customer[]>;
  createCustomer(
    input: CreateCustomerInput,
    actor: ActorContext,
  ): Promise<{ created: true; customer: Customer } | { created: false; duplicates: Customer[] }>;
  updateCustomer(customerId: string, input: UpdateCustomerInput, actor: ActorContext, contact?: ContactObservation): Promise<Customer>;
  deleteCustomer(customerId: string, actor: ActorContext): Promise<{ deleted: true; id: string }>;
  phoneOwners(phone: string): Promise<CallIntakeCustomer[]>;
  previewCallIntake(input: CallIntakePreviewInput, actor?: ActorContext): Promise<CallIntakePreview>;
  confirmCallResult(customerId: string, input: CallResultInput, actor: ActorContext): Promise<CallConfirmation>;
  logInteraction(
    customerId: string,
    input: CreateInteractionInput,
    actor: ActorContext,
  ): Promise<InteractionResult>;
  deleteInteraction(interactionId: string, actor: ActorContext): Promise<{ deleted: true; customer_id: string }>;

  listFollowups(params?: FollowupFilter): Promise<Followup[]>;
  getFollowup(id: string): Promise<Followup>;
  upsertFollowup(input: FollowupWriteInput, actor: ActorContext, verifiedReminderId?: string): Promise<Followup & { replayed?: true }>;

  listMemos(params?: { id?: string; customer_id?: string; limit?: number }): Promise<Memo[]>;
  createMemo(input: CreateMemoInput, actor: ActorContext): Promise<Memo>;
  correctCallTime(id:string, input:CallTimeCorrection, actor:ActorContext):Promise<InteractionAnnotation>;
  appendInteractionAnnotation(interactionId: string, input: AnnotationInput, actor: ActorContext): Promise<InteractionAnnotation>;
  reviewCampaignMember(campaignId: string, customerId: string, input: MemberReviewInput, actor: ActorContext):
    Promise<MemberReview & { member: CampaignMember }>;
  listCampaigns(): Promise<CampaignListItem[]>;
  listCampaignSummaries(): Promise<Array<Pick<Campaign,'id'|'name'|'status'|'event_date'|'event_binding'>>>;
  workspaceStats(): Promise<{total_customers:number; hnw_customers:number; pending_kjgx_jobs:number; open_conflicts:number; pending_staging:number}>;
  createCampaign(input: CreateCampaignInput, actor: ActorContext): Promise<Campaign>;
  updateCampaign(campaignId: string, input: UpdateCampaignInput, actor: ActorContext): Promise<Campaign>;
  getCampaignBinding(campaignId:string):Promise<EventBinding|null>;
  advanceCampaignBinding(campaignId:string,expected:EventBinding,etag:string):Promise<boolean>;
  filterCandidates(params: FilterCandidatesParams): Promise<Array<{ customer: Customer; member?: CampaignMember }>>;
  updateCampaignMember(
    campaignId: string,
    customerId: string,
    patch: CampaignMemberPatch,
    actor: ActorContext,
  ): Promise<CampaignMember>;
  recordCampaignAttendance(
    campaignId: string, customerId: string, input: CampaignAttendanceInput, actor: ActorContext,
  ): Promise<CampaignAttendance>;

  listExternalLinks(customerId?: string): Promise<ExternalLink[]>;
  upsertExternalLink(
    link: Omit<ExternalLink, 'id' | 'created_at' | 'updated_at'>,
  ): Promise<ExternalLink>;
  observeIcloudContact(observation: ContactObservation): Promise<ExternalLink>;

  listKjgxJobs(params?: { customer_id?: string; execution_status?: string; approval_status?: string }): Promise<KjgxWritebackJob[]>;
  getKjgxJob(jobId: string): Promise<KjgxWritebackJob | null>;
  enqueueKjgxJob(
    input: {
      customer_id: string;
      job_type: KjgxWritebackJob['job_type'];
      risk_level?: KjgxWritebackJob['risk_level'];
      idempotency_key: string;
      payload_before?: Record<string, unknown>;
      payload_target: Record<string, unknown>;
      field_diff?: KjgxFieldDiffItem[];
      validation_checks?: Record<string, unknown>;
      auto_approve?: boolean;
    },
    actor: ActorContext,
  ): Promise<KjgxWritebackJob>;
  updateKjgxJob(jobId: string, patch: Partial<KjgxWritebackJob>, actor: ActorContext): Promise<KjgxWritebackJob>;
  claimKjgxJob(dispatch: KjgxDispatch, actor: ActorContext): Promise<KjgxWritebackJob | null>;
  finishKjgxJob(jobId: string, receipt: KjgxReceipt, actor: ActorContext): Promise<KjgxWritebackJob>;

  listConflicts(status?: string): Promise<SyncConflict[]>;
  createConflict(
    conflict: Omit<SyncConflict, 'id' | 'created_at' | 'resolved_by' | 'resolved_at'>,
  ): Promise<SyncConflict>;
  resolveConflict(conflictId: string, input: ResolveConflictInput, actor: ActorContext): Promise<SyncConflict>;

  listStaging(status?: string): Promise<ImportStagingItem[]>;
  stageImportDraft(
    input: {
      batch_id?: string;
      source_kind: ImportStagingItem['source_kind'];
      source_ref?: string | null;
      raw_payload?: Record<string, unknown>;
      normalized_draft: Record<string, unknown>;
      validation_warnings?: string[];
    },
    actor: ActorContext,
  ): Promise<ImportStagingItem>;
  commitStaging(stagingId: string, actor: ActorContext): Promise<{ staging: ImportStagingItem; customer: Customer }>;
  rejectStaging(stagingId: string, actor: ActorContext): Promise<ImportStagingItem>;

  getDecryptedIdMap(customerIds: string[]): Promise<Map<string, string>>;
  withDeskSnapshot<T>(read: (reader: DeskReader) => Promise<T>): Promise<T>;
  listPoliciesByCustomerIds(customerIds: string[]): Promise<Map<string, Policy[]>>;
  listRecentInteractionsByCustomerIds(
    customerIds: string[],
    perCustomer?: number,
    excludeLocalOnly?: boolean,
  ): Promise<Map<string, Interaction[]>>;

  listAuditLogs(limit?: number): Promise<AuditLogEntry[]>;
  appendAudit(entry: Omit<AuditLogEntry, 'id' | 'created_at'>): Promise<AuditLogEntry>;
  saveKjgxSession(input: {
    accesstoken: string;
    empNoAES: string;
    empNo?: string;
    empName?: string;
    devicesn: string;
    source: 'server_login' | 'pixel_heartbeat';
  }): Promise<void>;
  loadKjgxSession(): Promise<PersistedKjgxSession | null>;
  clearKjgxSession(): Promise<void>;
  setCustomerKjgxDbId(customerId: string, kjgxDbCustomerId: string): Promise<void>;
  getDashboard(): Promise<{
    stats: {
      total_customers: number;
      hnw_customers: number;
      pending_kjgx_jobs: number;
      open_conflicts: number;
      pending_staging: number;
    };
    followups: Array<Followup & { customer_name: string }>;
    pending_jobs: KjgxWritebackJob[];
    recent_audit: AuditLogEntry[];
  }>;
  getTodayInsights(): Promise<TodayInsights>;
}

function shanghaiDayKey(date: Date): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
}

function upcomingAnnualOccurrence(
  rawDate: string | null | undefined,
  todayKey: string,
  windowDays = 30,
): { date: string; daysUntil: number } | null {
  if (!rawDate) return null;
  const m = rawDate.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return null;
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const year = Number(m[1]);
  if (year < 1900 || day > new Date(Date.UTC(year, month, 0)).getUTCDate()) return null;
  const [ty, tm, td] = todayKey.split('-').map(Number);
  const todayUtc = Date.UTC(ty, tm - 1, td);
  for (const yr of [ty, ty + 1]) {
    if (yr <= year) continue;
    const safeDay = month === 2 && day === 29 && !((yr % 4 === 0 && yr % 100 !== 0) || yr % 400 === 0) ? 28 : day;
    const occUtc = Date.UTC(yr, month - 1, safeDay);
    const diff = Math.round((occUtc - todayUtc) / 86_400_000);
    if (diff >= 0 && diff <= windowDays) {
      const mm = String(month).padStart(2, '0');
      const dd = String(safeDay).padStart(2, '0');
      return { date: `${yr}-${mm}-${dd}`, daysUntil: diff };
    }
  }
  return null;
}

function computeTodayInsights(
  activeCustomers: Array<{
    id: string;
    version: number;
    primary_phone: string | null;
    name: string;
    birthday: string | null;
    visit_priority: string | null;
    total_premium: number | null;
  }>,
  allPolicies: Array<{
    customer_id: string;
    product_name: string | null;
    effective_date: string | null;
    annual_premium: number | null;
    policy_status: string | null;
    is_orphan_policy: boolean;
  }>,
  facts: Map<string, CustomerFacts>,
  now: Date,
  vault: IdVault,
): TodayInsights {
  const todayKey = shanghaiDayKey(now);
  const w = windows(now);
  const custById = new Map(activeCustomers.map(c => [c.id,c]));
  const careMoments: TodayCareMoment[] = [];
  for (const c of activeCustomers) {
    const b = upcomingAnnualOccurrence(c.birthday, todayKey, 30);
    if (b) {
      careMoments.push({
        kind: 'birthday',
        customer_id: c.id,
        customer_name: c.name,
        date: b.date,
        days_until: b.daysUntil,
        detail: `${Number(b.date.slice(5, 7))} 月 ${Number(b.date.slice(8, 10))} 日生日`,
      });
    }
  }

  const birthdayCount = careMoments.length;
  for (const p of allPolicies) {
    const cust = custById.get(p.customer_id);
    if (!cust) continue;
    if (p.policy_status && /(失效|退保|终止|解约|作废|lapsed|surrendered|cancelled|terminated)/i.test(p.policy_status)) continue;
    const ann = upcomingAnnualOccurrence(p.effective_date, todayKey, 30);
    if (ann) {
      const prem = Number(p.annual_premium ?? 0);
      const premTxt = prem > 0 ? '' : ' · 金额待核实';
      careMoments.push({
        kind: 'policy_anniversary',
        customer_id: cust.id,
        customer_name: cust.name,
        date: ann.date,
        days_until: ann.daysUntil,
        detail: `${p.product_name || '保单'}周年日 ${Number(ann.date.slice(5, 7))}/${Number(ann.date.slice(8, 10))}${premTxt}`,
        annual_premium: prem > 0 ? prem : null,
      });
    }
  }
  careMoments.sort((a, b) => a.days_until - b.days_until || (b.annual_premium ?? 0) - (a.annual_premium ?? 0));

  const ordered = [...activeCustomers].sort(byProfile).map(c => ({
    id:c.id, version:c.version, phoneMark:vault.screeningPhoneMark(c),
    flags:memberships(c,facts.get(c.id),w), called:facts.get(c.id)?.called ?? false,
  }));
  const bucket = (
    key: TodayInsights['funnel'][number]['key'], label: string,
    filters: TodayInsights['funnel'][number]['filters'],
  ) => {
    const selected = ordered.filter(r => filters.view ? r.flags[filters.view] : !r.called);
    return {key, label, filters, count:selected.length, selection_key:selectionKey(selected)};
  };
  const vip = ordered.filter(c => c.flags.vip_dormant);
  return {
    generated_at: now.toISOString(),
    upcoming_anniversaries_30d: careMoments.length - birthdayCount,
    upcoming_birthdays_30d: birthdayCount,
    upcoming_renewals_30d: {count:0, total_annual_premium:0}, // legacy API, no verified payment schedule
    vip_uncontacted_30d: vip.length,
    vip_selection_key:selectionKey(vip),
    care_moments: careMoments,
    funnel: [
      bucket('high_priority','重点跟进',{view:'priority'}),
      bucket('never_called','从未拨号',{call_filter:'never_called'}),
      bucket('contacted_7d','近 7 天已联系',{view:'contacted_7d'}),
      bucket('dormant_30d','满 30 天未回访',{view:'no_contact_30d'}),
      bucket('never_contacted','从未有效联系',{view:'never_contacted'}),
      bucket('orphan_policy','孤儿单客户',{view:'orphan'}),
    ],
  };
}

type CallIntakeCustomer = Pick<Customer, 'id' | 'name'>;
type CallIntakeInteraction = Pick<Interaction, 'id' | 'occurred_at' | 'outcome' | 'campaign_id'>;
type CallIntakeReceipt = typeof callIntakeReceipts.$inferSelect;

export type CallIntakePreview =
  | { status: 'ready'; customer: CallIntakeCustomer }
  | { status: 'already_recorded'; customer: CallIntakeCustomer; interaction: CallIntakeInteraction }
  | { status: 'needs_review'; reason: string; customer?: CallIntakeCustomer; candidates?: CallIntakeInteraction[] };

function callIntakePhone(phone: string) {
  const normalized = normalizePhone(phone);
  if (!normalized) throw new ValidationError('提供的通话号码没有有效数字');
  if (phoneKind(phone) === 'invalid') throw new ValidationError(PHONE_FORMAT_HINT);
  return normalized;
}

function callTimeWindow(input: CallIntakePreviewInput) {
  const interval = input.time_precision === 'second' ? 1_000 : 60_000;
  const start = Math.floor(Date.parse(input.occurred_at) / interval) * interval;
  return { start: new Date(start), end: new Date(start + interval) };
}

function narrowCall({ id, occurred_at, outcome, campaign_id }: Interaction): CallIntakeInteraction {
  return { id, occurred_at, outcome, campaign_id };
}

function previewPhoneMatch(matches: CallIntakeCustomer[]): CallIntakePreview | undefined {
  if (matches.length === 1) return undefined;
  return { status: 'needs_review', reason: matches.length ? 'ambiguous_phone_match' : 'customer_not_found' };
}

function previewCallMatches(
  input: CallIntakePreviewInput, customer: CallIntakeCustomer, calls: Interaction[], sourceMatched = false,
): CallIntakePreview {
  if (calls.length === 1 && (sourceMatched || input.time_precision === 'second')) {
    return { status: 'already_recorded', customer, interaction: narrowCall(calls[0]!) };
  }
  if (calls.length === 0 && !sourceMatched) return { status: 'ready', customer };
  return {
    status: 'needs_review',
    reason: sourceMatched ? 'source_record_mismatch' : 'ambiguous_call_time',
    customer,
    candidates: calls.map(narrowCall),
  };
}

type InteractionResult = { interaction: Interaction; followup?: Followup; kjgx_job?: KjgxWritebackJob; replayed?: true };
type InteractionReceipt = typeof interactionReceipts.$inferSelect;
type DbTransaction = Parameters<Parameters<DbClient['transaction']>[0]>[0];

// Legacy single-campaign calls and CRM 2.0 call links can describe the same call.
// UNION keeps a unique fact per call and member, including after an explicit correction.
async function callStatsByMember(tx: DbTransaction, members: CampaignMember[]) {
  if (!members.length) return [];
  const ids = members.map(m => m.id);
  const { rows } = await tx.execute<{ member_id: string; attempts: number; latest: string }>(sql`
    WITH facts AS (
      SELECT link.member_id, i.id, i.occurred_at
      FROM crm_call_members link JOIN interactions i ON i.id = link.interaction_id
      WHERE i.channel='phone' AND i.occurred_at <= now()+interval '2 minutes' AND link.member_id = ANY(${sql.param(ids)}::uuid[])
      UNION
      SELECT m.id, i.id, i.occurred_at
      FROM campaign_members m JOIN interactions i ON i.campaign_id=m.campaign_id AND i.customer_id=m.customer_id
      WHERE i.channel='phone' AND i.occurred_at <= now()+interval '2 minutes' AND m.id = ANY(${sql.param(ids)}::uuid[])
    )
    SELECT member_id, COUNT(*)::int AS attempts, MAX(occurred_at) AS latest FROM facts GROUP BY member_id`);
  const byId = new Map(rows.map(row => [row.member_id, row]));
  return members.map(member => {
    const stats = byId.get(member.id);
    if (!stats) return member;
    const latest = new Date(stats.latest);
    return { ...member, call_attempts: Math.max(member.call_attempts, stats.attempts),
      last_call_at: member.last_call_at && latest.getTime() < Date.parse(member.last_call_at)
        ? member.last_call_at : latest.toISOString() };
  });
}

type Contact = Pick<Customer, 'id' | 'primary_phone' | 'tags'> & { status: string };
type CallReview = Pick<CreateInteractionInput, 'expected_phone' | 'shared_phone' | 'call_reason'>;
const contactColumns = { id: customers.id, primary_phone: customers.primary_phone, tags: customers.tags, status: customers.status };

function actualCall(at?: string | null) {
  if (at && isFutureCall(at)) throw new InvalidCallChoice('实际通话时间不能晚于当前时间，请核对时间或转为预约');
}

function callReview(customer: Contact, owners: CallIntakeCustomer[], input: CallReview, actor: ActorContext) {
  const number = normalizePhone(customer.primary_phone);
  if (input.expected_phone !== undefined && normalizePhone(input.expected_phone) !== number) {
    throw new StaleCallChoice('客户号码已变化，请重新核对通话对象');
  }
  if ((owners.length > 1 || input.shared_phone) &&
      (!checkShared(input.shared_phone, number, owners, actor) || !owners.some(c => c.id === customer.id))) {
    throw new StaleCallChoice('多人共用号码或归属已变化，请先核对通话对象');
  }
  const restriction = phoneRestriction(customer);
  if (restriction && !input.call_reason?.trim()) {
    throw new InvalidCallChoice(restriction + '，补记真实电话请说明来源');
  }
}

// Import and profile edits acquire the number lock before the customer row.
// Keep the same order for calls, then detect edits between the two reads.
async function lockCallPhone(tx: Pick<DbClient, 'execute' | 'select'>, customerId: string) {
  const [before] = await tx.select({phone:customers.primary_phone}).from(customers).where(eq(customers.id, customerId));
  const number = normalizePhone(before?.phone);
  if (number) await requestLock(tx, 'import-phone:' + number);
  return number;
}

async function storedCallReview(tx: Pick<DbClient, 'select'>, customer: Contact, input: CallReview, actor: ActorContext, number:string) {
  if (number !== normalizePhone(customer.primary_phone)) throw new StaleCallChoice('客户号码已变化，请重新核对通话对象');
  const owners = number ? await tx.select({id:customers.id, name:customers.name}).from(customers)
    .where(and(eq(customers.status, 'active'), isNull(customers.deleted_at), importPhoneMatch(number))) : [];
  callReview(customer, owners, input, actor);
}

// Preserve existing receipt hashes for requests created before contact review.
function reviewedPayload(payload:unknown, input:CallReview) {
  if (input.expected_phone === undefined && !input.shared_phone && !input.call_reason) return payload;
  return [payload, input.expected_phone === undefined ? {} : { phone: normalizePhone(input.expected_phone) },
    input.shared_phone && [input.shared_phone.phone,[...input.shared_phone.owner_ids].sort()],input.call_reason];
}

function callMetadata(input: CallReview) {
  return { ...reviewMetadata(input.shared_phone), ...(input.call_reason ? { call_reason: input.call_reason } : {}) };
}

// A past contact is a fact. A new outbound call is a separate decision.
function planChannel<T extends { title?: string; action_type?: Followup['action_type'] }>(
    customer: Contact, task: T, actor: ActorContext): T {
  if (actor.actorType === 'sync_daemon' || actor.actorType === 'kjgx_worker') return task;
  const reason = phoneRestriction(customer);
  if (!reason) return task;
  if (conflictsWithPreference(task, reason)) throw new InvalidCallChoice(reason + '，请改用合适的跟进方式');
  // Unclassified reminders on a restricted profile are not outbound calls.
  return task.action_type ? task : { ...task, action_type: 'other' };
}

function channelAudit(before: Followup, after: Followup, actor: ActorContext) {
  const fields = (f: Followup) => ({ title:f.title, action_type:f.action_type, due_at:f.due_at });
  return { actor_type:actor.actorType, actor_id:actor.actorId, entity_type:'followup', entity_id:after.id,
    action:'更改待办跟进方式', before_state:fields(before), after_state:fields(after), metadata:{ customer_id:after.customer_id } };
}

function interactionDate(value: string | null | undefined) {
  if (!value) return null;
  const parsed = new Date(value);
  if (!Number.isFinite(parsed.getTime())) throw new ValidationError('沟通或跟进时间无效');
  return parsed.toISOString();
}

function regularInteractionData(customerId: string, input: CreateInteractionInput, actor: ActorContext) {
  const fields = {
    customer_id: customerId,
    campaign_id: input.campaign_id ?? null,
    external_sync_allowed: !(actor.crmOnly || input.crm_only),
    channel: input.channel,
    outcome: input.outcome,
    summary: input.summary.trim(),
    occurred_at: interactionDate(input.occurred_at),
    attitude_note: input.attitude_note ?? null,
    need_signals: input.need_signals ?? [],
    enqueue_kjgx_visit: input.enqueue_kjgx_visit ?? false,
  };
  if (fields.channel === 'phone') actualCall(fields.occurred_at);
  const title = input.followup_title?.trim();
  const followup = title ? {
    customer_id: customerId,
    title,
    due_at: dateOnly(input.followup_due_at) ? input.followup_due_at! : interactionDate(input.followup_due_at),
    priority: 'high' as const,
    status: 'open' as const,
  } : null;
  const key = input.request_id ? {
    request_id: input.request_id.toLowerCase(),
    request_hash: crypto.createHash('sha256').update(JSON.stringify(reviewedPayload([fields, followup],input))).digest('hex'),
  } : null;
  return { fields, followup, key };
}

function visitJob(
  interaction: Interaction,
  customer: Pick<Customer, 'kjgx_customer_no' | 'kjgx_db_customer_id' | 'primary_phone'>,
) {
  return {
    customer_id: interaction.customer_id,
    job_type: 'log_visit' as const,
    idempotency_key: `visit-${interaction.id}`,
    payload_target: {
      customer_no: customer.kjgx_customer_no,
      channel: interaction.channel,
      outcome: interaction.outcome,
      visit_note: interaction.summary,
    },
    field_diff: [{ field: '拜访备注', before: '(追加)', after: interaction.summary.slice(0, 60) }],
    validation_checks: {
      identity_matched: Boolean(customer.kjgx_customer_no || customer.kjgx_db_customer_id),
      phone_valid: Boolean(customer.primary_phone),
    },
  };
}

function interactionAudit(
  interaction: Interaction, customerName: string, actor: ActorContext, input: CallReview,
): Omit<AuditLogEntry, 'id' | 'created_at'> {
  return {
    actor_type: actor.actorType,
    actor_id: actor.actorId,
    entity_type: 'interaction',
    entity_id: interaction.id,
    action: `新增 ${customerName} 沟通记录 (${interaction.channel})`,
    before_state: null,
    after_state: { summary: interaction.summary, outcome: interaction.outcome },
    metadata: { customer_id: interaction.customer_id, ...callMetadata(input) },
  };
}

function checkInteractionHash(receipt: InteractionReceipt, hash: string) {
  if (receipt.request_hash !== hash) throw new ConflictError('同一沟通请求编号已用于不同内容');
}

function replayInteraction(
  receipt: InteractionReceipt, interaction?: Interaction, followup?: Followup, job?: KjgxWritebackJob,
): InteractionResult {
  if (!interaction || (receipt.followup_id && !followup) || (receipt.kjgx_job_id && !job)) {
    throw new ConflictError('原沟通或关联记录已删除，请核对原记录');
  }
  return { interaction, followup, kjgx_job: job, replayed: true };
}

function sourceCallData(customerId: string, input: CreateInteractionInput, crmOnly: boolean) {
  const date = CallOccurredAtSchema.safeParse(input.occurred_at);
  if (input.channel !== 'phone' || !date.success) {
    throw new ValidationError('通话来源编号仅用于带明确时区和发生时间的电话记录');
  }
  if (input.followup_title?.trim() || input.followup_due_at || input.enqueue_kjgx_visit) {
    throw new ValidationError('通话摘要入库只记录沟通。待办和科技个险回写须单独发起');
  }
  const fields = {
    customer_id: customerId,
    campaign_id: input.campaign_id ?? null,
    ...(crmOnly ? { external_sync_allowed: false } : {}),
    channel: 'phone' as const,
    occurred_at: new Date(date.data).toISOString(),
    outcome: input.outcome,
    summary: input.summary.trim(),
    attitude_note: input.attitude_note ?? null,
    need_signals: input.need_signals ?? [],
    enqueue_kjgx_visit: false,
  };
  actualCall(fields.occurred_at);
  if (!fields.summary) throw new ValidationError('通话摘要不能为空');
  return { fields, hash: crypto.createHash('sha256').update(JSON.stringify(reviewedPayload(fields,input))).digest('hex') };
}

function replaySourceCall(receipt: CallIntakeReceipt, hash: string, interaction: Interaction | undefined) {
  if (receipt.request_hash !== hash) throw new ConflictError('同一通话来源编号已用于不同内容');
  if (!interaction) throw new ConflictError('原通话记录已删除，请人工核对');
  return { interaction };
}

function sourceCallAudit(interaction: Interaction, actor: ActorContext, input: CallReview): Omit<AuditLogEntry, 'id' | 'created_at'> {
  return {
    actor_type: actor.actorType,
    actor_id: actor.actorId,
    entity_type: 'interaction',
    entity_id: interaction.id,
    action: '通话摘要入库',
    before_state: null,
    after_state: { outcome: interaction.outcome, occurred_at: interaction.occurred_at },
    metadata: { customer_id: interaction.customer_id, source: 'call_intake', ...callMetadata(input) },
  };
}

function nowIso(): string {
  return new Date().toISOString();
}

type CampaignFields = Pick<Campaign, 'name' | 'source_name' | 'event_date' | 'status' | 'notes' | 'event_binding' | 'cancellation_reason' | 'cancellation_source'>;
type CampaignMemberPatch = Partial<Pick<CampaignMember, 'stage' | 'invite_result' | 'round2_notes' | 'invite_reply' | 'notified_at'>> & {
  expected_updated_at?: string | null;
  expected_campaign_updated_at?: string;
};

function campaignFields(input: CreateCampaignInput | UpdateCampaignInput, current?: Campaign): CampaignFields {
  const fields: CampaignFields = {
    name: input.name ?? current!.name,
    source_name: input.source_name === undefined ? current?.source_name ?? null : input.source_name,
    event_date: input.event_date === undefined ? current?.event_date ?? null
      : input.event_date === null ? null : new Date(input.event_date).toISOString(),
    status: input.status ?? current?.status ?? 'active',
    notes: input.notes === undefined ? current?.notes ?? null : input.notes,
    cancellation_reason: input.cancellation_reason === undefined ? current?.cancellation_reason ?? null : input.cancellation_reason,
    cancellation_source: input.cancellation_source === undefined ? current?.cancellation_source ?? null : input.cancellation_source,
    event_binding: input.event_binding === undefined ? current?.event_binding ?? null : input.event_binding,
  };
  if (fields.status === 'cancelled' && (!fields.cancellation_reason || !fields.cancellation_source)) {
    throw new ValidationError('整场取消需要记录原因和决定来源');
  }
  return fields;
}

function bindingKey(binding?: EventBinding | null) {
  return binding ? JSON.stringify([binding.calendar_id, binding.event_uid, binding.recurrence_id ?? null]) : null;
}

function campaignChange(previous:Campaign,current:Campaign,input:UpdateCampaignInput,actor:ActorContext,enabled:boolean) {
  if(input.sync_destination==='crm_only' || actor.crmOnly || !['human','agent'].includes(actor.actorType)) return;
  const cancel=previous.status!=='cancelled' && current.status==='cancelled';
  const reschedule=current.status!=='cancelled' && !!current.event_date && previous.event_date!==current.event_date;
  if(!cancel && !reschedule) return;
  const explicit=input.sync_destination==='icloud_calendar';
  const binding=previous.event_binding;
  if(!binding || !binding.verified_at || bindingKey(binding)!==bindingKey(current.event_binding)) {
    if(explicit) throw new ValidationError('请先核对并绑定同一 iCloud 工作日程，或选择仅保存 CRM');
    return;
  }
  if(!enabled) {
    if(explicit) throw new ValidationError('后台活动日历同步未开放，可选择仅保存 CRM');
    return;
  }
  const before={event_date:previous.event_date,status:previous.status};
  const after={event_date:current.event_date,status:current.status,...(cancel?{
    cancellation_reason:current.cancellation_reason,cancellation_source:current.cancellation_source}: {})};
  return newDelivery({id:crypto.randomUUID(),source:'background',operation:cancel?'cancel':'update',destination:'icloud_calendar',
    actorId:actor.actorId,actorType:actor.actorType,target:current.name,before,after,reconcileKind:'campaign_binding'},
    'queued','活动变更已保存，等待核对原工作日历场次',{kind:'campaign',campaignId:current.id,binding:bindingKey(binding)!,
      version:Date.parse(current.updated_at),eventBinding:binding});
}

function sameCampaignFields(current: Record<string, unknown> | Campaign, fields: CampaignFields) {
  return current.name === fields.name && current.source_name === fields.source_name &&
    current.event_date === fields.event_date && current.status === fields.status && current.notes === fields.notes &&
    (current.cancellation_reason ?? null) === fields.cancellation_reason &&
    (current.cancellation_source ?? null) === fields.cancellation_source &&
    bindingKey(current.event_binding as EventBinding | null) === bindingKey(fields.event_binding) &&
    ((current.event_binding as EventBinding | null)?.etag ?? null) === (fields.event_binding?.etag ?? null) &&
    ((current.event_binding as EventBinding | null)?.verified_at ?? null) === (fields.event_binding?.verified_at ?? null);
}

function replayCampaignCreation(current: Campaign, fields: CampaignFields, initial?: Record<string, unknown> | null) {
  if (!initial || !sameCampaignFields(initial, fields)) {
    throw new ConflictError('同一创建请求已用于不同活动内容', current);
  }
  return current;
}

function nextWriteTime(previous?: string) {
  return new Date(Math.max(Date.now(), previous ? Date.parse(previous) + 1 : 0)).toISOString();
}

function campaignAudit(current: Campaign, actor: ActorContext, previous?: Campaign) {
  return {
    actor_type: actor.actorType, actor_id: actor.actorId, entity_type: 'campaign', entity_id: current.id,
    action: previous ? '更新平台会' : '创建平台会',
    before_state: previous ? { ...previous } : null,
    after_state: { ...current },
    metadata: previous && previous.event_date !== current.event_date ? {rescheduled_at:current.updated_at} : {},
  };
}

function campaignMemberChanges(member: CampaignMember, patch: CampaignMemberPatch) {
  return {
    stage: patch.stage ?? member.stage,
    invite_reply: patch.invite_reply === undefined ? member.invite_reply : patch.invite_reply,
    notified_at: patch.notified_at === undefined ? member.notified_at : interactionDate(patch.notified_at),
    invite_result: patch.invite_result === undefined ? member.invite_result : patch.invite_result,
    round2_notes: patch.round2_notes === undefined ? member.round2_notes : patch.round2_notes,
  };
}

function checkCampaignVersion(campaign: Campaign, expected?: string) {
  if (expected && Date.parse(expected) !== Date.parse(campaign.updated_at)) {
    throw new ConflictError('场次已变化，请重新核对活动时间');
  }
}

function requireReview(campaign: Campaign) {
  const block = campaignFactBlock(campaign, 'review');
  if (block) throw new ValidationError(block);
}

function shouldWriteCampaignMember(campaign: Campaign, previous: CampaignMember | undefined, patch: CampaignMemberPatch) {
  const { status } = campaign;
  checkCampaignVersion(campaign, patch.expected_campaign_updated_at);
  if (!previous && (status === 'cancelled' || status === 'archived')) {
    throw new ConflictError(status === 'cancelled' ? '平台会已取消，不能再加入新成员' : '平台会已归档，不能再加入新成员');
  }
  if (patch.round2_notes && patch.round2_notes !== previous?.round2_notes) requireReview(campaign);
  if (patch.stage === 'attended' && previous?.stage !== 'attended') throw new ValidationError('请通过专用出席入口登记到场');
  if (previous) {
    const changes = campaignMemberChanges(previous, patch);
    if (changes.stage === previous.stage && changes.invite_result === previous.invite_result &&
        changes.round2_notes === previous.round2_notes && changes.invite_reply === previous.invite_reply &&
        changes.notified_at === previous.notified_at) return false;
  }
  const expected = patch.expected_updated_at;
  if (expected !== undefined && (expected === null ? null : new Date(expected).toISOString()) !== (previous?.updated_at ?? null)) {
    throw new ConflictError('平台会成员已经变化，请重新读取后再保存', previous ?? null);
  }
  return true;
}

function campaignMemberAudit(member: CampaignMember, actor: ActorContext, previous?: CampaignMember, change?: ReplyChange) {
  const reply = change ?? ((member.invite_reply ?? null) !== (previous?.invite_reply ?? null)
    ? {reply_source:{at:nowIso(), interaction_id:null}} : undefined);
  return {
    actor_type: actor.actorType, actor_id: actor.actorId, entity_type: 'campaign_member', entity_id: member.id,
    action: previous ? '更新平台会成员' : '添加平台会成员',
    before_state: previous ? campaignMemberChanges(previous, {}) : null,
    after_state: campaignMemberChanges(member, {}),
    metadata: { campaign_id: member.campaign_id, customer_id: member.customer_id,
      ...(reply ? {...reply, member_version:member.updated_at} : {}) },
  };
}

function acceptanceAudit(previous: CampaignMember, updated: CampaignMember, before: Campaign, after: Campaign,
  actor: ActorContext) {
  const audit = campaignMemberAudit(updated, actor, previous);
  return {...audit, action:'改期保留原答复', metadata:{
    ...audit.metadata, reply_source:{at:after.updated_at, interaction_id:null},
    prior_acceptance:{event_date:before.event_date, quote:previous.invite_result, changed_at:after.updated_at},
  }};
}

function readAttendance(interaction: Interaction): CampaignAttendance | undefined {
  const { id, channel, outcome, occurred_at } = interaction;
  if (channel !== 'platform_event' || (outcome !== 'attended' && outcome !== 'not_attended')) return undefined;
  return { id, outcome, occurred_at };
}

function latestAttendanceMap(orderedInteractions: Interaction[]) {
  const map = new Map<string, CampaignAttendance>();
  for (const row of orderedInteractions) {
    if (!row.campaign_id) continue;
    const key = `${row.campaign_id}/${row.customer_id}`;
    const attendance = readAttendance(row);
    if (attendance && !map.has(key)) map.set(key, attendance);
  }
  return map;
}

function prepareAttendance(
  campaign: Campaign, member: CampaignMember, input: CampaignAttendanceInput, actor: ActorContext, previous?: Interaction,
  previousAudit?: { before_state: Record<string, unknown> | null; metadata: Record<string, unknown> },
) {
  if (previous?.outcome === input.outcome) {
    const previousParent = previousAudit?.metadata.previous_attendance_id ?? null;
    if (input.previous_attendance_id !== previous.id && input.previous_attendance_id !== previousParent) {
      throw new ConflictError('出席记录已变化，请重新读取', readAttendance(previous));
    }
    return { kind: 'replay', attendance: readAttendance(previous)! } as const;
  }
  checkCampaignVersion(campaign, input.expected_campaign_updated_at);
  const now = Date.now();
  const blocked = campaignFactBlock(campaign, input.outcome, now);
  if (blocked) throw new ValidationError(blocked);
  if (input.occurred_at) {
    const occurred = Date.parse(input.occurred_at);
    if (!Number.isFinite(occurred) || occurred > now || campaignFactBlock(campaign, input.outcome, occurred)) {
      throw new ValidationError('请核对出席发生时间，不能早于登记窗口或晚于现在');
    }
  }
  if ((previous?.id ?? null) !== input.previous_attendance_id) {
    throw new ConflictError('到场记录已经变化，请重新读取后再登记', previous ? readAttendance(previous) : null);
  }
  if (previous && !input.correction_reason) throw new ValidationError('更正出席请说明原因');
  const timestamp = nextWriteTime(previous?.created_at);
  const alreadyAdvanced = ['round2_qualified', 'nurture', 'closed'].includes(member.stage);
  const priorStage = previousAudit?.before_state?.stage;
  const restoredStage = CAMPAIGN_STAGES.find(s => s === priorStage && s !== 'attended') ?? 'imported';
  const stage = input.outcome === 'attended' && !alreadyAdvanced ? 'attended'
    : input.outcome === 'not_attended' && member.stage === 'attended' ? restoredStage : member.stage;
  const interaction: Interaction = {
    id: crypto.randomUUID(), external_sync_allowed: false, customer_id: member.customer_id, campaign_id: member.campaign_id,
    channel: 'platform_event', occurred_at: input.occurred_at ? new Date(input.occurred_at).toISOString()
      : new Date(now).toISOString(),
    outcome: input.outcome, summary: input.outcome === 'attended' ? '平台会到场' : '平台会未到场',
    attitude_note: null, need_signals: [], enqueue_kjgx_visit: false,
    recorded_by_actor: actor.actorId, created_at: timestamp,
  };
  const audit = {
    actor_type: actor.actorType, actor_id: actor.actorId, entity_type: 'campaign_member', entity_id: member.id,
    action: '登记平台会到场结果',
    before_state: { stage: member.stage, attendance: previous?.outcome ?? null },
    after_state: { stage, attendance: interaction.outcome },
    metadata: { campaign_id: member.campaign_id, customer_id: member.customer_id, interaction_id: interaction.id,
      previous_attendance_id: previous?.id ?? null, correction_reason: input.correction_reason ?? null },
  };
  return { kind: 'write', interaction, audit, stage } as const;
}

function attendanceHistory(rows: Interaction[], audits: { metadata: Record<string, unknown>; before_state: Record<string, unknown> | null }[]) {
  const byId = new Map(audits.map(a => [a.metadata.interaction_id, a]));
  const result = new Map<string, AttendanceHistoryItem[]>();
  for (const row of rows) {
    const attendance = readAttendance(row);
    if (!attendance || !row.campaign_id) continue;
    const audit = byId.get(row.id);
    const previous = audit?.before_state?.attendance;
    const key = row.campaign_id + '/' + row.customer_id;
    const group = result.get(key) ?? [];
    group.push({ ...attendance, recorded_by_actor: row.recorded_by_actor, created_at: row.created_at,
      previous_attendance_id: typeof audit?.metadata.previous_attendance_id === 'string' ? audit.metadata.previous_attendance_id : null,
      previous_outcome: previous === 'attended' || previous === 'not_attended' ? previous : null,
      correction_reason: typeof audit?.metadata.correction_reason === 'string' ? audit.metadata.correction_reason : null });
    result.set(key, group);
  }
  return result;
}

function reviewHash(campaignId: string, customerId: string, input: MemberReviewInput) {
  return crypto.createHash('sha256').update(JSON.stringify([campaignId, customerId, input.quote ?? null,
    input.judgment ?? null, input.stage ?? null, input.followup_id ?? null,
    ...(input.next ? [input.next] : [])])).digest('hex');
}

async function checkEventBinding(tx: Pick<DbClient, 'execute' | 'select'>, campaignId: string, binding?: EventBinding | null) {
  const key = bindingKey(binding);
  if (!key || !binding) return;
  await requestLock(tx, key);
  const [prior] = await tx.select({ id: campaigns.id }).from(campaigns).where(and(ne(campaigns.id, campaignId),
    sql`${campaigns.event_binding}->>'calendar_id' = ${binding.calendar_id}`,
    sql`${campaigns.event_binding}->>'event_uid' = ${binding.event_uid}`,
    sql`COALESCE(${campaigns.event_binding}->>'recurrence_id', '') = ${binding.recurrence_id ?? ''}`)).limit(1);
  if (prior) throw new ConflictError('该日历事件已关联其他活动');
}

async function requestLock(tx: Pick<DbClient, 'execute'>, id: string) {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${id}, 121))`);
}

function memoView(row: typeof crmMemos.$inferSelect, summary: string | null): Memo {
  const body = row.customer_id ? summary : row.body;
  if (body == null) throw new Error('Missing stored memo content');
  return { id: row.id, title: row.title, customer_id: row.customer_id, body,
    created_at: row.created_at.toISOString(), recorded_by_actor: row.recorded_by_actor };
}

function replayMemo(previous: Memo, input: CreateMemoInput): Memo {
  if (previous.customer_id !== (input.customer_id ?? null) || previous.title !== (input.title ?? '') || previous.body !== input.body) {
    throw new ConflictError('同一编号已用于其他备忘');
  }
  return previous;
}

function timeCorrection(input: CallTimeCorrection, previous: Interaction, actor: ActorContext) {
  if (actor.actorType !== 'human') throw new ValidationError('只有顾问可以更正实际通话时间');
  const before = new Date(input.expected_occurred_at).toISOString();
  const after = new Date(input.occurred_at).toISOString();
  actualCall(after);
  if (before===after || !input.reason.trim()) throw new ValidationError('请填写新的实际时间和更正原因');
  const beijing = (iso:string) => new Date(Date.parse(iso)+8*3600000).toISOString().slice(0,19).replace('T',' ');
  const text = '通话时间更正（北京） '+beijing(before)+' → '+beijing(after)+'。原因：'+input.reason;
  const annotation = { id:input.request_id, interaction_id:previous.id, text, recorded_by_actor:actor.actorId };
  const audit = { entity_type:'interaction', entity_id:previous.id, actor_type:actor.actorType, actor_id:actor.actorId,
    action:'更正实际通话时间', before_state:{occurred_at:before}, after_state:{occurred_at:after},
    metadata:{ customer_id:previous.customer_id, annotation_id:input.request_id, reason:input.reason } };
  const assertCurrent = (linked:boolean) => {
    if (Date.parse(previous.occurred_at) !== Date.parse(before)) throw new ConflictError('原通话时间已变化，请重新核对');
    if (linked) throw new ConflictError('原通话已有场次答复，请追加补充，避免改变答复先后顺序');
  };
  return { after, annotation, audit, assertCurrent };
}

function replayAnnotation(previous: InteractionAnnotation, interactionId: string, input: AnnotationInput) {
  if (previous.interaction_id !== interactionId || previous.text !== input.text) throw new ConflictError('同一编号已用于其他通话补充');
  return previous;
}

function reviewAudit(member: CampaignMember, actor: ActorContext, review: MemberReview, priorStage: CampaignMember['stage'],
  nextStage = member.stage) {
  return { actor_id: actor.actorId, actor_type: actor.actorType, entity_id: member.id, entity_type: 'campaign_member',
    action: '记录逐客户会后判断', before_state: { stage: priorStage }, after_state: { stage: nextStage },
    metadata: { campaign_id: member.campaign_id, customer_id: member.customer_id,
      interaction_id: review.interaction_id, followup_id: review.followup_id } };
}

function reviewSummary(input: MemberReviewInput) {
  return input.quote ?? (input.judgment ? '会后顾问判断' : '会后跟进');
}

function timelineEntry(id: string, customerId: string, summary: string, actor: ActorContext,
  campaignId: string | null = null, judgment: string | null = null): Interaction {
  const time = nowIso();
  return { id, record_kind: campaignId ? 'member_review' : 'customer_memo', external_sync_allowed: false, customer_id: customerId, campaign_id: campaignId, channel: 'other', outcome: 'followed_up',
    occurred_at: time, created_at: time, summary, attitude_note: judgment, need_signals: [], enqueue_kjgx_visit: false,
    recorded_by_actor: actor.actorId };
}

function guardGenericAttendance(channel: string, outcome: string) {
  if (channel === 'platform_event' && (outcome === 'attended' || outcome === 'not_attended')) {
    throw new ValidationError('出席记录只能通过活动成员专用入口登记或更正');
  }
}


function stagingView(row: typeof importStaging.$inferSelect): ImportStagingItem {
  return { ...row, source_kind: row.source_kind as ImportStagingItem['source_kind'],
    status: row.status as ImportStagingItem['status'], validation_warnings: row.validation_warnings ?? [],
    reviewed_at: row.reviewed_at?.toISOString() ?? null, created_at: row.created_at.toISOString() };
}

// Keep the original input intact until the syntax is checked. In particular,
// never strip text off an invalid phone and silently attach the remaining digits.
function contactInput<T extends CreateCustomerInput | UpdateCustomerInput>(input: T): T {
  const problem = birthdayIssue(input.birthday);
  if (problem) throw new ValidationError(problem);
  if (phoneKind(input.primary_phone) === 'invalid' ||
      input.phones?.some(({ value }) => !['landline', 'mobile'].includes(phoneKind(value)))) {
    throw new ValidationError(PHONE_FORMAT_HINT);
  }
  return {
    ...input,
    ...(input.primary_phone !== undefined ? { primary_phone: normalizePhone(input.primary_phone) || null } : {}),
    ...(input.birthday === '' ? { birthday: null } : {}),
  };
}

function numbersOf(input: Pick<CreateCustomerInput, 'primary_phone' | 'phones'>) {
  return [...new Set([input.primary_phone, ...(input.phones ?? []).map(p => p.value)].map(normalizePhone).filter(Boolean))];
}

function checkShared(review: SharedPhone | undefined, phone: string, owners: CallIntakeCustomer[], actor: ActorContext) {
  return actor.actorType === 'human' && review?.phone === phone && owners.length > 0 &&
    review.owner_ids.length === owners.length && owners.every(c => review.owner_ids.includes(c.id));
}

function contactConflicts(input: CreateCustomerInput | UpdateCustomerInput, candidates: Customer[],
    actor: ActorContext, current?: Pick<Customer,'id'|'primary_phone'|'phones'>) {
  const old = new Set(current ? numbersOf(current) : []);
  const blocked = new Map<string, Customer>();
  let verified = false;
  for (const phone of numbersOf(input)) {
    if (old.has(phone) && !(input.primary_phone === phone && normalizePhone(current?.primary_phone) !== phone)) continue;
    const owners = candidates.filter(c => c.id !== current?.id && hasImportPhone(c, phone));
    if (checkShared(input.shared_phone, phone, owners, actor)) verified = true;
    else for (const c of owners) blocked.set(c.id, c);
  }
  if (input.shared_phone && !verified) throw new ConflictError('共用号码的归属已变化，请重新核对对象');
  return [...blocked.values()];
}

function reviewMetadata(review?: SharedPhone) {
  return review ? { family_phone_verified: true, phone_last4: review.phone.slice(-4), owner_ids: review.owner_ids } : {};
}

async function phoneCandidates(db: Pick<DbClient, 'select'>, phones: string[], idHmac?: string | null) {
  const conds = phones.map(importPhoneMatch);
  if (idHmac) conds.push(eq(customers.id_no_hmac, idHmac));
  if (!conds.length) return [];
  return db.select().from(customers).where(and(eq(customers.status, 'active'), isNull(customers.deleted_at), or(...conds)));
}

function reviewedMatches(input: CallIntakePreviewInput, matches: CallIntakeCustomer[], actor?: ActorContext) {
  if (!actor || !input.shared_phone) return matches;
  if (!checkShared(input.shared_phone, normalizePhone(input.phone), matches, actor)) return [];
  return matches.filter(c => c.id === input.selected_customer_id);
}

function customerFromDraft(item: ImportStagingItem): CreateCustomerInput {
  const d = item.normalized_draft;
  const input = CreateCustomerInputSchema.parse({
    name: typeof d.name === 'string' ? d.name.trim() : '',
    primary_phone: String(d.primary_phone ?? d.phone ?? '') || null,
    gender: d.gender ?? '未知',
    birthday: d.birthday ?? null,
    birthday_source: d.birthday_source ?? (item.source_kind === 'family_card_ocr' ? 'handwritten_card' : 'manual'),
    address: d.address ?? null, source_type: item.source_kind,
  });
  return contactInput(input);
}

function importPhoneMatch(phone: string) {
  return sql`EXISTS (
        SELECT 1 FROM (
          SELECT regexp_replace(normalize(COALESCE(${customers.primary_phone}, ''), NFKC), '[^0-9]', '', 'g') AS digits
          UNION ALL
          SELECT regexp_replace(normalize(phone_item.value->>'value', NFKC), '[^0-9]', '', 'g')
          FROM jsonb_array_elements(${customers.phones}) AS phone_item(value)
        ) AS candidate
        WHERE (CASE
          WHEN digits ~ '^(00)?86((10|2[0-9])[0-9]{8}|[3-9][0-9]{9,10})$'
            THEN '0' || regexp_replace(digits, '^(00)?86', '')
          WHEN left(digits, 4) = '0086' THEN substring(digits FROM 5)
          WHEN left(digits, 2) = '86' AND length(digits) >= 12 THEN substring(digits FROM 3)
          ELSE digits
        END) = ${phone}
      )`;
}

function hasImportPhone(c: Customer, phone: string) {
  return c.status === 'active' && !c.deleted_at && !!phone &&
    (normalizePhone(c.primary_phone) === phone || c.phones.some(entry => normalizePhone(entry.value) === phone));
}

function customerIdentity(input: CreateCustomerInput, idHmac: string | null) {
  return { name: stripNameCategoryPrefix(input.name), phones: numbersOf(input), idHmac };
}

type CustomerIdentity = ReturnType<typeof customerIdentity>;

function familyCardMatch(identity: CustomerIdentity, c: Pick<Customer, 'name' | 'primary_phone' | 'phones'>,
  idHmac?: string | null) {
  return (!!identity.idHmac && identity.idHmac === idHmac) ||
    (!!identity.name && stripNameCategoryPrefix(c.name) === identity.name) ||
    [c.primary_phone, ...c.phones.map(p => p.value)].some(p => identity.phones.includes(normalizePhone(p)));
}

async function postgresFamilyCardMatches(db: Pick<DbClient, 'select'>, identity: CustomerIdentity) {
  const matches = identity.phones.map(importPhoneMatch);
  if (identity.idHmac) matches.push(eq(customers.id_no_hmac, identity.idHmac));
  // Filter the candidate names below with the exact same prefix and whitespace rules as the in-memory store.
  if (identity.name) matches.push(sql`strpos(${customers.name}, ${identity.name}) > 0`);
  if (!matches.length) return [];
  const rows = await db.select().from(customers)
    .where(and(eq(customers.status, 'active'), isNull(customers.deleted_at), or(...matches)));
  return rows.filter(row => familyCardMatch(identity, row, row.id_no_hmac)).map(mapCustomerRow);
}

async function lockNewCustomer(tx: Pick<DbClient, 'execute'>, identity: CustomerIdentity) {
  // Share the existing staging phone lock. A single order also covers cards with swapped primary/other phones.
  const keys = identity.phones.map(p => 'import-phone:' + p);
  if (identity.name) keys.push('import-name:' + crypto.createHash('sha256').update(identity.name).digest('hex'));
  if (identity.idHmac) keys.push('import-id:' + identity.idHmac);
  for (const key of keys.sort()) await requestLock(tx, key);
}

function sealCustomerId(input: CreateCustomerInput, vault: IdVault) {
  const sealed = input.id_no ? vault.seal(input.id_no) : null;
  if (input.source_type === 'family_card_ocr' && input.id_no != null &&
      (!sealed?.encrypted.length || !sealed.hmac || !sealed.checksumOk)) {
    throw new ValidationError('家庭卡证件校验或加密失败，未建立档案');
  }
  return sealed;
}

function newCustomerAudit(customer: Customer, actor: ActorContext, review?: SharedPhone): Omit<AuditLogEntry, 'id' | 'created_at'> {
  const card = customer.source_type === 'family_card_ocr';
  return {
    actor_type: actor.actorType, actor_id: actor.actorId, entity_type: 'customer', entity_id: customer.id,
    action: card ? '从家庭卡新建客户' : `新建客户 ${customer.name}`,
    before_state: null,
    after_state: card ? { source_type: customer.source_type } : { name: customer.name, primary_phone: customer.primary_phone },
    metadata: reviewMetadata(review),
  };
}

type StagingRequest = Parameters<CrmStore['stageImportDraft']>[0];
function reviewMatch(input: StagingRequest, matches: Pick<Customer,'id'|'name'>[], duplicateName: boolean) {
  const name = String(input.normalized_draft.name ?? '').trim();
  const warnings = new Set(input.validation_warnings ?? []);
  if (duplicateName && !matches.length) warnings.add('已有同名客户，号码不同或缺失。确认是不同客户后再建档。');
  if (matches.length > 1) warnings.add('多人共用号码，暂不能合并，请核对原档。');
  if (matches.length === 1 && name && stripNameCategoryPrefix(matches[0]!.name) !== stripNameCategoryPrefix(name)) {
    warnings.add('号码已存在，但姓名不同。请核对身份，当前不能合并。');
  }
  return {
    matched_customer_id: matches.length === 1 ? matches[0]!.id : null,
    match_reason: matches.length > 1 ? 'ambiguous_phone' : matches.length === 1 ? 'phone_exact'
      : duplicateName ? 'name_review' : 'new_candidate',
    validation_warnings: [...warnings],
  };
}

function repeatDraft(prior: ImportStagingItem, input: StagingRequest) {
  if (!isDeepStrictEqual(prior.normalized_draft, input.normalized_draft)) {
    throw new ConflictError('同批次的此行已暂存不同内容，请核对原记录');
  }
  return prior;
}

function confirmedMatch(item: ImportStagingItem, matches: Customer[]) {
  const matched = matches[0];
  if (item.match_reason === 'ambiguous_phone' || matches.length > 1 || (matched?.id ?? null) !== item.matched_customer_id ||
      (!matched && item.match_reason === 'phone_exact')) {
    throw new ConflictError('电话号码归属或匹配客户已变化，请重新核对导入对象');
  }
  const name = item.normalized_draft.name;
  if (matched && typeof name === 'string' && name.trim() &&
      stripNameCategoryPrefix(name) !== stripNameCategoryPrefix(matched.name)) {
    throw new ConflictError('姓名与匹配号码的客户不一致，请核对身份');
  }
  return matched;
}

function stagingAudit(item: ImportStagingItem, actor: ActorContext, noteId?: string) {
  return { actor_type: actor.actorType, actor_id: actor.actorId, entity_type: 'import_staging', entity_id: item.id,
    action: item.status === 'rejected' ? '拒绝导入草稿' : item.status === 'merged' ? '合并导入草稿' : '确认导入草稿',
    before_state: { status: 'pending_review' },
    after_state: { status: item.status, customer_id: item.matched_customer_id, interaction_id: noteId ?? null },
    metadata: { batch_id: item.batch_id } };
}

function decisionAudit(cf: SyncConflict, chosen: unknown, actor: ActorContext) {
  return { actor_type: actor.actorType, actor_id: actor.actorId, entity_type: 'sync_conflicts', entity_id: cf.id,
    action: '核对联系人冲突 ' + cf.field_name + ' · ' + cf.status,
    before_state: { base: cf.base_value, crm: cf.crm_value, remote: cf.remote_value }, after_state: { chosen },
    metadata: { customer_id: cf.entity_id, remote_etag: cf.remote_etag } };
}

function updatedContactPhones(existing:Pick<Customer,'phones'|'primary_phone'>,input:UpdateCustomerInput,nextPhone:string|null):Customer['phones'] {
  if(input.phones!==undefined) return input.phones;
  if(input.primary_phone===undefined || nextPhone===existing.primary_phone) return existing.phones;
  const samePhone=(value:string, phone:string|null)=>!!phone && (normalizePhone(value)||value)===phone;
  const selected=existing.phones.find(p=>samePhone(p.value,nextPhone));
  const old=existing.phones.find(p=>samePhone(p.value,existing.primary_phone) || p.is_primary);
  const extras=existing.phones.filter(p=>!p.is_primary && !samePhone(p.value,existing.primary_phone) && !samePhone(p.value,nextPhone));
  return nextPhone?[{value:nextPhone,label:selected?.label??(old?.label && !['mobile','landline'].includes(old.label) ? old.label : phoneKind(nextPhone)),is_primary:true},...extras]:extras;
}

function computeDiff(beforeObj: Record<string, unknown>, afterObj: Record<string, unknown>, labels: Record<string, string>): KjgxFieldDiffItem[] {
  const diffs: KjgxFieldDiffItem[] = [];
  for (const [k, label] of Object.entries(labels)) {
    if (k in afterObj && afterObj[k] !== beforeObj[k]) {
      diffs.push({
        field: label,
        before: String(beforeObj[k] ?? '(空)'),
        after: String(afterObj[k] ?? '(空)'),
      });
    }
  }
  return diffs;
}

// ============================================================================
// IN-MEMORY DEMO STORE (Zero external dependencies, runs anywhere)
// ============================================================================
export class InMemoryDemoStore implements CrmStore {
  private customers: Customer[];
  private idVaultMap = new Map<string, { encrypted: Buffer; hmac: string | null }>();
  private callReceipts = new Map<string, CallIntakeReceipt>();
  private results = new Map<string, WorkflowReceipt>();
  private linkedCalls: CallLink[] = [];
  private linkedTasks: TaskLink[] = [];
  private interactionReceipts = new Map<string, InteractionReceipt>();
  private policies: Policy[];
  private campaigns: Campaign[];
  private campaignMembers: CampaignMember[];
  private interactions: Interaction[];
  private memos = new Map<string, Omit<Memo, 'body'> & { body: string | null }>();
  private annotations = new Map<string, InteractionAnnotation>();
  private reviews = new Map<string, { memberId: string; hash: string; review: MemberReview }>();
  private followups: Followup[];
  private externalLinks: ExternalLink[];
  private kjgxJobs: KjgxWritebackJob[];
  private conflicts: SyncConflict[];
  private readonly stagingBusy = new Set<string>();
  private stagingItems: ImportStagingItem[];
  private auditLogs: AuditLogEntry[];
  private persistedKjgxSession: {
    encrypted: Buffer;
    devicesn: string;
    emp_no_prefix: string | null;
    emp_name: string | null;
    source: 'server_login' | 'pixel_heartbeat';
    updated_at: string;
  } | null = null;

  constructor(private readonly vault: IdVault, private readonly contactOutbox?:AppleDeliveryJournal, private readonly campaignOutbox?:AppleDeliveryJournal) {
    const seed = buildDemoSeed();
    this.customers = seed.customers;
    this.policies = seed.policies;
    this.campaigns = seed.campaigns;
    this.campaignMembers = seed.campaignMembers;
    this.interactions = seed.interactions;
    this.followups = seed.followups;
    this.externalLinks = seed.externalLinks;
    this.kjgxJobs = seed.kjgxJobs;
    this.conflicts = seed.conflicts;
    this.stagingItems = seed.stagingItems;
    this.auditLogs = seed.auditLogs;
  }

  private invitedMemberIds() {
    const ids = new Set(this.linkedCalls.map(l => l.member_id));
    const legacy = new Set(this.interactions.filter(i => i.campaign_id && !i.record_kind && i.outcome==='invited')
      .map(i => i.campaign_id+'/'+i.customer_id));
    for (const m of this.campaignMembers) {
      if (m.invite_reply || m.stage==='invited' || legacy.has(m.campaign_id+'/'+m.customer_id)) ids.add(m.id);
    }
    for (const a of this.auditLogs) {
      if (a.entity_type==='campaign_member' && a.entity_id && a.metadata.prior_acceptance) ids.add(a.entity_id);
      if (a.entity_type==='campaign_member' && a.entity_id && a.before_state?.stage==='invited' &&
          ['attended','round2_qualified','nurture','closed'].includes(String(a.after_state?.stage))) ids.add(a.entity_id);
    }
    return ids;
  }

  async withDeskSnapshot<T>(read: (reader: DeskReader) => Promise<T>): Promise<T> {
    const active = new Map(this.customers.filter(c => c.status === 'active' && !c.deleted_at).map(c => [c.id, { ...c }]));
    const sealedIds = new Map(this.idVaultMap);
    const snapshot = this.interactions.map(i => ({...i}));
    const calls = snapshot.filter(i => i.channel === 'phone' && !isFutureCall(i.occurred_at));
    const invitedMembers = this.invitedMemberIds();
    const invited = new Set(snapshot.filter(i => !i.record_kind && i.outcome === 'invited' && (i.channel !== 'phone' || !isFutureCall(i.occurred_at))).map(i => i.customer_id));
    for (const m of this.campaignMembers) {
      if (invitedMembers.has(m.id)) invited.add(m.customer_id);
    }
    const policyFlags = this.policies.map(p => ({customer_id:p.customer_id,is_orphan_policy:p.is_orphan_policy}));
    const tasks = this.followups.map(f => ({customer_id:f.customer_id,action_type:f.action_type,status:f.status,due_at:f.due_at}));
    return read({
      facts:async (_ids,now,range) => memoryFacts(snapshot,policyFlags,tasks,now,range),
      candidates: async () => [...active.values()].map(c=>({...c,rowRevision:String(c.version)})),
      phoneMark: customer => this.vault.screeningPhoneMark(customer),
      activeIds: async ids => ids.filter(id => active.has(id)),
      callStats: async ids => {
        const members = new Set(ids);
        return includeInvitations(aggregateCallStats(calls.filter(i => members.has(i.customer_id))),
          ids.filter(id => invited.has(id)));
      },
      customersById: async ids => {
        const documents = await this.getDecryptedIdMap(ids, sealedIds);
        return new Map(ids.map(id => [id, { ...active.get(id)!, id_no: documents.get(id) ?? null }]));
      },
    });
  }

  async searchCustomers(params: SearchCustomersParams) {
    const limit = Math.min(Math.max(Number.isFinite(params.limit) ? Math.trunc(params.limit!) : 50, 1), 500);
    const offset = Math.max(Number.isFinite(params.offset) ? Math.trunc(params.offset!) : 0, 0);
    let list = this.customers.filter((c) => c.status === 'active' && !c.deleted_at);
    if (params.customer_ids?.length) {
      const idSet = new Set(params.customer_ids);
      list = list.filter((c) => idSet.has(c.id));
    }
    if (params.query?.trim()) {
      const q = params.query.trim().toLowerCase();
      list = list.filter((c) =>
        (['mobile','landline'].includes(phoneKind(q)) && hasImportPhone(c, normalizePhone(q))) ||
        [c.name, c.primary_phone, c.address, c.source_type, c.manual_summary, ...(c.tags ?? [])]
          .filter(Boolean)
          .join(' ')
          .toLowerCase()
          .includes(q),
      );
    }
    if (params.tags?.length) {
      list = list.filter((c) => params.tags!.every((t) => c.tags.includes(t)));
    }
    if (params.min_premium != null) {
      list = list.filter((c) => (c.total_premium ?? 0) >= params.min_premium!);
    }
    if (params.rapport_tag) {
      list = list.filter((c) => c.rapport_tag === params.rapport_tag);
    }
    if (params.has_quality_flag) {
      list = list.filter((c) => c.data_quality_flags.length > 0);
    }
    if (params.source_type) {
      list = list.filter((c) => c.source_type === params.source_type);
    }
    if (params.only_with_phone) {
      list = list.filter((c) => Boolean(c.primary_phone?.trim() || c.phones.some((p) => p.value?.trim())));
    }
    if (params.has_manual_summary) {
      list = list.filter((c) => Boolean(c.manual_summary?.trim()));
    }
    list = [...list].sort((a, b) => (b.total_premium ?? -1) - (a.total_premium ?? -1) ||
      b.updated_at.localeCompare(a.updated_at) || a.id.localeCompare(b.id));
    return {
      customers: list.slice(offset, offset + limit),
      total: list.length,
      truncated: offset + limit < list.length,
    };
  }

  async getCustomer360(customerId: string, includeInteractionId?: string, interactionOffset = 0, interactionLimit = 20): Promise<Customer360> {
    const customer = this.customers.find((c) => c.id === customerId && !c.deleted_at);
    if (!customer) throw new NotFoundError(`Customer ${customerId} not found`);
    const history = this.interactions
      .filter((i) => i.customer_id === customerId)
      .sort((a, b) => b.occurred_at.localeCompare(a.occurred_at));
    const safeOffset = Math.max(0, Math.trunc(interactionOffset));
    const safeLimit = Math.min(Math.max(1, Math.trunc(interactionLimit)), 100);
    const page = history.slice(safeOffset, safeOffset + safeLimit);
    const selected = includeInteractionId && !page.some(i => i.id === includeInteractionId)
      ? history.find(i => i.id === includeInteractionId) : undefined;
    return {
      customer:{...customer,next_action_at:nextAction(this.followups.filter(f => f.customer_id === customerId))},
      call_links: this.linkedCalls.filter(l => this.campaignMembers.some(m => m.id === l.member_id && m.customer_id === customerId)),
      followup_links: this.linkedTasks.filter(l => this.followups.some(f => f.id === l.followup_id && f.customer_id === customerId)),
      campaign_review_links: this.campaignMembers.filter(m => m.customer_id === customerId).flatMap(m =>
        [...this.reviews.values()].filter(r => r.memberId === m.id).map(({review}) => ({
          campaign_id: m.campaign_id, member_id: m.id, interaction_id: review.interaction_id, followup_id: review.followup_id,
          ...(review.next ? { next: review.next } : {}),
        }))),
      interaction_annotations: [...this.annotations.values()].filter(a => this.interactions.some(i => i.id === a.interaction_id && i.customer_id === customerId)),
      policies: this.policies.filter((p) => p.customer_id === customerId),
      interactions: [...page, ...(selected && !page.some(i => i.id === selected.id) ? [selected] : [])],
      interactions_total: history.length,
      interactions_truncated: safeOffset + page.length < history.length,
      followups: this.followups.filter((f) => f.customer_id === customerId),
      external_links: this.externalLinks.filter((l) => l.customer_id === customerId),
      pending_jobs: this.kjgxJobs.filter(
        (j) => j.customer_id === customerId && j.execution_status !== 'succeeded' && j.execution_status !== 'cancelled',
      ),
      open_conflicts: this.conflicts.filter((c) => c.entity_id === customerId && c.status === 'open'),
    };
  }

  private familyCardDuplicates(identity: CustomerIdentity) {
    return this.customers.filter(c => c.status === 'active' && !c.deleted_at &&
      familyCardMatch(identity, c, this.idVaultMap.get(c.id)?.hmac));
  }

  async findFamilyCardDuplicates(input: CreateCustomerInput) {
    return this.familyCardDuplicates(customerIdentity(input, input.id_no ? this.vault.hmac(input.id_no) : null));
  }

  createCustomer(input: CreateCustomerInput, actor: ActorContext) {
    return this.insertCustomer(input, actor, input.source_type === 'family_card_ocr' ? 'family_card' : 'standard');
  }

  private async insertCustomer(input: CreateCustomerInput, actor: ActorContext, match: 'family_card' | 'standard') {
    input = contactInput(input);
    const phoneNorm = input.primary_phone ?? null;
    const sealed = sealCustomerId(input, this.vault);
    // Check and reserve the customer synchronously before the first await.
    const duplicates = match === 'family_card'
      ? this.familyCardDuplicates(customerIdentity(input, sealed?.hmac ?? null))
      : this.customers.filter(c => c.status === 'active' && !c.deleted_at &&
          sealed?.hmac && this.idVaultMap.get(c.id)?.hmac === sealed.hmac);
    if (!duplicates.length && match === 'standard') duplicates.push(...contactConflicts(input, this.customers, actor));
    if (duplicates.length > 0) {
      return { created: false as const, duplicates };
    }

    const ts = nowIso();
    const id = crypto.randomUUID();
    const customer: Customer = {
      id,
      legacy_group_key: null,
      name: input.name.trim(),
      gender: input.gender ?? '未知',
      birthday: input.birthday ?? null,
      birthday_source: input.birthday_source ?? 'unknown',
      age_override: input.age_override ?? null,
      primary_phone: phoneNorm,
      phones: input.phones?.length
        ? input.phones
        : phoneNorm
          ? [{ value: phoneNorm, label: phoneKind(phoneNorm), is_primary: true }]
          : [],
      address: input.address ?? null,
      company_or_occupation: input.company_or_occupation ?? null,
      family_members_count: input.family_members_count ?? null,
      id_no_masked: sealed?.masked ?? null,
      id_no_checksum_ok: sealed?.checksumOk ?? null,
      kjgx_customer_no: null,
      kjgx_db_customer_id: null,
      kjgx_customer_level: null,
      kjgx_temp_level: null,
      kjgx_temp_value: null,
      kjgx_customer_status: null,
      kjgx_work_status: null,
      kjgx_asset_index: null,
      kjgx_kyc_score: null,
      kjgx_service_num: null,
      kjgx_visit_num: null,
      kjgx_offline_visit_num: null,
      kjgx_metrics_synced_at: null,
      policy_total: 0,
      total_premium: null,
      premium_bucket: null,
      premium_status: null,
      premium_source: null,
      insurer_asset_wan: null,
      allocatable_quota_wan: null,
      source_type: input.source_type ?? 'manual',
      rapport_tag: input.rapport_tag ?? 'unassessed',
      visit_priority: input.visit_priority ?? null,
      next_followup_at: null,
      manual_summary: input.manual_summary ?? null,
      tags: input.tags ?? (input.icloud_group ? [input.icloud_group] : []),
      data_quality_flags: [],
      field_provenance: { created_by: actor.actorId },
      status: 'active',
      merged_into_id: null,
      version: 1,
      created_at: ts,
      updated_at: ts,
      deleted_at: null,
    };

    if (sealed) {
      this.idVaultMap.set(id, { encrypted: sealed.encrypted, hmac: sealed.hmac });
    }
    this.customers.unshift(customer);
    await this.appendAudit(newCustomerAudit(customer, actor, input.shared_phone));
    return { created: true as const, customer };
  }

  async updateCustomer(customerId: string, input: UpdateCustomerInput, actor: ActorContext, contact?: ContactObservation): Promise<Customer> {
    const idx = this.customers.findIndex((c) => c.id === customerId && !c.deleted_at);
    if (idx === -1) throw new NotFoundError(`Customer ${customerId} not found`);
    const existing = this.customers[idx]!;
    if (existing.version !== input.expected_version) {
      throw new ConflictError(
        `Version mismatch: expected ${input.expected_version}, actual ${existing.version}`,
        existing,
      );
    }

    input = contactInput(input);
    if (contactConflicts(input, this.customers, actor, existing).length)
      throw new ConflictError('该号码已经在其他档案使用，请核实家庭共用号码后再保存');

    const before: Record<string, unknown> = {
      name: existing.name,
      primary_phone: existing.primary_phone,
      address: existing.address,
      birthday: existing.birthday,
      company_or_occupation: existing.company_or_occupation,
    };

    const nextPhone = input.primary_phone !== undefined ? normalizePhone(input.primary_phone) || null : existing.primary_phone;
    const updated: Customer = {
      ...existing,
      name: input.name ?? existing.name,
      gender: input.gender ?? existing.gender,
      birthday: input.birthday !== undefined ? input.birthday : existing.birthday,
      birthday_source: input.birthday_source ?? existing.birthday_source,
      age_override: input.age_override === undefined ? existing.age_override : input.age_override,
      primary_phone: nextPhone,
      phones: updatedContactPhones(existing,input,nextPhone),
      address: input.address !== undefined ? input.address : existing.address,
      company_or_occupation:
        input.company_or_occupation !== undefined ? input.company_or_occupation : existing.company_or_occupation,
      family_members_count:
        input.family_members_count !== undefined ? input.family_members_count : existing.family_members_count,
      rapport_tag: input.rapport_tag ?? existing.rapport_tag,
      visit_priority: input.visit_priority !== undefined ? input.visit_priority : existing.visit_priority,
      next_followup_at: input.next_followup_at !== undefined ? input.next_followup_at : existing.next_followup_at,
      manual_summary: input.manual_summary !== undefined ? input.manual_summary : existing.manual_summary,
      tags: input.tags ?? existing.tags,
      field_provenance: {
        ...existing.field_provenance,
        last_updated_by: actor.actorId,
        last_updated_at: nowIso(),
      },
      version: existing.version + 1,
      updated_at: nowIso(),
    };
    if (contact) {
      if (contact.link.customer_id !== customerId) throw new ConflictError('原联系人客户编号不一致');
      this.saveContactObservation(contact);
    }
    if(this.contactOutbox && !input.crm_only && !actor.crmOnly && (actor.actorType==='human' || actor.actorType==='agent')) {
      const links=this.externalLinks.filter(l=>l.customer_id===customerId && l.system==='icloud_contact' && l.sync_status==='linked');
      if(links.length===1) {
        const row=contactChange(existing,updated,links[0]!,actor);
        if(row) this.contactOutbox.enqueueMemory(row);
      }
    }
    this.customers[idx] = updated;

    const after: Record<string, unknown> = {
      name: updated.name,
      primary_phone: updated.primary_phone,
      address: updated.address,
      birthday: updated.birthday,
      company_or_occupation: updated.company_or_occupation,
    };

    const diffs = computeDiff(before, after, {
      name: '姓名',
      primary_phone: '手机',
      address: '联系地址',
      birthday: '出生日期',
      company_or_occupation: '职业/单位',
    });

    if (!input.crm_only && !actor.crmOnly && input.enqueue_kjgx_writeback && diffs.length > 0) {
      await this.enqueueKjgxJob(
        {
          customer_id: updated.id,
          job_type: updated.kjgx_customer_no ? 'update_profile' : 'create_customer',
          idempotency_key: `profile-${updated.id}-v${updated.version}`,
          payload_before: before,
          payload_target: after,
          field_diff: diffs,
          validation_checks: {
            phone_valid: Boolean(updated.primary_phone),
            identity_matched: Boolean(updated.kjgx_customer_no || updated.primary_phone),
          },
        },
        actor,
      );
    }

    await this.appendAudit({
      actor_type: actor.actorType,
      actor_id: actor.actorId,
      entity_type: 'customer',
      entity_id: updated.id,
      action: `更新客户 ${updated.name} (v${updated.version})`,
      before_state: before,
      after_state: after,
      metadata: reviewMetadata(input.shared_phone),
    });

    return updated;
  }

  async deleteCustomer(customerId: string, actor: ActorContext): Promise<{ deleted: true; id: string }> {
    const existing = this.customers.find((c) => c.id === customerId && !c.deleted_at);
    if (!existing) throw new NotFoundError(`Customer ${customerId} not found`);
    const pending = this.followups.filter(t => t.customer_id === customerId && t.status === 'open');
    if (pending.length) throw new ConflictError(`该客户仍有 ${pending.length} 项未完成待办，请先核对并处理，当前记录已保留。`);
    const now = nowIso();
    existing.deleted_at = now;
    existing.updated_at = now;
    await this.appendAudit({
      actor_type: actor.actorType,
      actor_id: actor.actorId,
      entity_type: 'customer',
      entity_id: existing.id,
      action: `删除客户 ${existing.name}`,
      before_state: { name: existing.name, primary_phone: existing.primary_phone },
      after_state: { deleted_at: now },
      metadata: {},
    });
    return { deleted: true, id: customerId };
  }

  async phoneOwners(phone: string) {
    const number = callIntakePhone(phone);
    return this.customers.filter(c => hasImportPhone(c, number)).map(({ id, name }) => ({ id, name }));
  }

  async previewCallIntake(input: CallIntakePreviewInput, actor?: ActorContext): Promise<CallIntakePreview> {
    const matches = reviewedMatches(input, await this.phoneOwners(input.phone), actor);
    const phoneReview = previewPhoneMatch(matches);
    if (phoneReview) return phoneReview;
    const { id, name } = matches[0]!;
    const customer = { id, name };
    const { start, end } = callTimeWindow(input);
    const matchesTime = (row: Interaction) => row.customer_id === id && row.channel === 'phone' &&
      Date.parse(row.occurred_at) >= start.getTime() && Date.parse(row.occurred_at) < end.getTime();
    const receipt = input.source_call_id ? this.callReceipts.get(input.source_call_id) : undefined;
    if (receipt) {
      const row = this.interactions.find((interaction) => interaction.id === receipt.interaction_id && matchesTime(interaction));
      return previewCallMatches(input, customer, row ? [row] : [], true);
    }
    const calls = this.interactions.filter(matchesTime).slice(0, 5);
    return previewCallMatches(input, customer, calls);
  }

  private linkTask(interaction_id: string, followup_id: string) {
    if (!this.linkedTasks.some(x => x.interaction_id === interaction_id && x.followup_id === followup_id)) {
      this.linkedTasks.push({ interaction_id, followup_id });
    }
  }

  private callStatsFor(member: CampaignMember) {
    const linked = new Set(this.linkedCalls.filter(l => l.member_id === member.id).map(l => l.interaction_id));
    const calls = this.interactions.filter(i => i.channel === 'phone' && !isFutureCall(i.occurred_at) && i.customer_id === member.customer_id &&
      (i.campaign_id === member.campaign_id || linked.has(i.id)));
    return {
      call_attempts: Math.max(member.call_attempts, calls.length),
      last_call_at: calls.reduce<string | null>((last, i) =>
        !last || Date.parse(last) < Date.parse(i.occurred_at) ? i.occurred_at : last, member.last_call_at),
    };
  }

  async confirmCallResult(customerId: string, raw: CallResultInput, actor: ActorContext): Promise<CallConfirmation> {
    const input = CallResultInputSchema.parse(raw);
    input.request_id = input.request_id.toLowerCase();
    const { request_id, call, next } = input;
    const hash = workflowHash('call', customerId, input);
    const prior = this.results.get(request_id);
    if (prior) {
      checkWorkflowReplay(prior, hash);
      const interaction = assertPhone(this.interactions.find(i => i.id === prior.interaction_id), customerId);
      const members = this.campaignMembers.filter(m => prior.member_ids.includes(m.id));
      const followup = this.followups.find(f => f.id === prior.followup_id);
      if (members.length !== prior.member_ids.length || (prior.followup_id && !followup)) {
        throw new ConflictError('原登记的关联已变化，请核对');
      }
      return { interaction, members: members.map(m => ({ ...m, ...this.callStatsFor(m) })), followup, replayed: true };
    }
    const person = this.customers.find(c => c.id === customerId && !c.deleted_at && c.status === 'active');
    if (!person) throw new NotFoundError('未找到有效客户');
    let interaction: Interaction;
    let receipt: CallIntakeReceipt | undefined;
    if ('interaction_id' in call) {
      interaction = assertPhone(this.interactions.find(i => i.id === call.interaction_id), customerId);
    } else {
      if (this.callReceipts.has(call.source_call_id)) throw new ConflictError('这通电话已经登记，请选择原通话');
      callReview(person, this.customers.filter(c => hasImportPhone(c, normalizePhone(person.primary_phone))), input, actor);
      const source = sourceCallData(customerId, { ...call, channel: 'phone', shared_phone:input.shared_phone,
        call_reason:input.call_reason,expected_phone:input.expected_phone }, true);
      interaction = { ...source.fields, id: crypto.randomUUID(), recorded_by_actor: actor.actorId, created_at: nowIso() };
      receipt = { source_call_id: call.source_call_id, interaction_id: interaction.id, request_hash: source.hash };
    }
    const plans = input.members.map(item => {
      const previous = this.campaignMembers.find(m => m.customer_id === customerId && m.campaign_id === item.campaign_id);
      const event = this.campaigns.find(c => c.id === item.campaign_id);
      const plan = prepareMember(event, previous, interaction, item);
      const source = this.auditLogs.find(a => a.entity_type==='campaign_member' && a.entity_id===plan.id &&
        a.metadata.reply_source !== undefined)?.metadata.reply_source;
      const links = this.linkedCalls.filter(l => l.member_id===plan.id &&
        (source===undefined || l.interaction_id===interaction.id)).map(l => {
        const row = this.interactions.find(i => i.id===l.interaction_id)!;
        return {...l, occurred_at:row.occurred_at, created_at:row.created_at};
      }).sort((a,b) => Date.parse(b.occurred_at)-Date.parse(a.occurred_at) ||
        Date.parse(b.created_at)-Date.parse(a.created_at) || b.interaction_id.localeCompare(a.interaction_id));
      const changed = this.auditLogs.find(a => a.entity_type === 'campaign' && a.entity_id === item.campaign_id &&
        a.metadata.rescheduled_at)?.metadata.rescheduled_at;
      return {previous, item, ...projectCampaignReply(plan, previous, interaction, item.reply, source, links,
        typeof changed === 'string' ? changed : undefined)};
    });
    const followup = !next ? undefined : next.kind === 'existing'
      ? planChannel(person, ensureExisting(this.followups.find(t => t.id === next.id), customerId, next.expected_version), actor)
      : this.newFollowup({ ...planChannel(person, next, actor), customer_id: customerId, interaction_id: interaction.id },
          { ...actor, crmOnly: true }, nowIso());

    // All checks precede the first mutation; no yielding until the receipt exists.
    if (receipt) {
      this.interactions.unshift(interaction);
      this.callReceipts.set(receipt.source_call_id, receipt);
      this.auditLogs.unshift({ ...sourceCallAudit(interaction, actor, input), id: crypto.randomUUID(), created_at: nowIso() });
    }
    for (const { previous, member, item, change } of plans) {
      if (previous) this.campaignMembers[this.campaignMembers.indexOf(previous)] = member;
      else this.campaignMembers.push(member);
      const old = this.linkedCalls.find(x => x.member_id === member.id && x.interaction_id === interaction.id);
      if (old) old.reply = item.reply;
      else this.linkedCalls.push({ member_id: member.id, campaign_id: item.campaign_id, interaction_id: interaction.id, reply: item.reply });
      this.auditLogs.unshift({ ...campaignMemberAudit(member, actor, previous, change), id: crypto.randomUUID(), created_at: nowIso() });
    }
    if (followup) {
      if (next?.kind === 'new') this.followups.unshift(followup);
      this.linkTask(interaction.id, followup.id);
    }
    this.results.set(request_id, { request_id, request_hash: hash, interaction_id: interaction.id,
      member_ids: plans.map(x => x.member.id), followup_id: followup?.id ?? null });
    return { interaction, members: plans.map(({ member }) => ({ ...member, ...this.callStatsFor(member) })), followup };
  }

  private async logSourceCall(customerId: string, input: CreateInteractionInput, sourceId: string, actor: ActorContext) {
    const { fields, hash } = sourceCallData(customerId, input, actor.crmOnly === true || input.crm_only === true);
    const prior = this.callReceipts.get(sourceId);
    if (prior) {
      return replaySourceCall(prior, hash, this.interactions.find((row) => row.id === prior.interaction_id));
    }
    const person = this.customers.find(c => c.id === customerId && c.status === 'active' && !c.deleted_at);
    if (!person) throw new NotFoundError('未找到有效客户');
    callReview(person, this.customers.filter(c => hasImportPhone(c, normalizePhone(person.primary_phone))), input, actor);
    if (fields.campaign_id && !this.campaigns.some((campaign) => campaign.id === fields.campaign_id)) {
      throw new NotFoundError('未找到指定活动');
    }
    const interaction: Interaction = {
      ...fields, id: crypto.randomUUID(), recorded_by_actor: actor.actorId, created_at: nowIso(),
    };
    this.interactions.unshift(interaction);
    this.callReceipts.set(sourceId, { source_call_id: sourceId, request_hash: hash, interaction_id: interaction.id });
    await this.appendAudit(sourceCallAudit(interaction, actor, input));
    return { interaction };
  }

  async logInteraction(customerId: string, input: CreateInteractionInput, actor: ActorContext) {
    guardGenericAttendance(input.channel, input.outcome);
    if ((actor.crmOnly || input.crm_only) && (input.followup_title || input.followup_due_at || input.enqueue_kjgx_visit)) {
      throw new ValidationError('只记 CRM 的沟通不能触发待办或外部写入');
    }
    if (input.source_call_id) return this.logSourceCall(customerId, input, input.source_call_id, actor);
    const customer = this.customers.find((c) => c.id === customerId && !c.deleted_at);
    if (!customer) throw new NotFoundError(`Customer ${customerId} not found`);
    const { fields, followup: plannedFollowup, key } = regularInteractionData(customerId, input, actor);
    if (key) {
      const receipt = this.interactionReceipts.get(key.request_id);
      if (receipt) {
        checkInteractionHash(receipt, key.request_hash);
        return replayInteraction(receipt, this.interactions.find(row => row.id === receipt.interaction_id),
          this.followups.find(row => row.id === receipt.followup_id), this.kjgxJobs.find(row => row.id === receipt.kjgx_job_id));
      }
    }

    if (fields.channel === 'phone')
      callReview(customer, this.customers.filter(c => hasImportPhone(c, normalizePhone(customer.primary_phone))), input, actor);
    const ts = nowIso();
    const interaction: Interaction = { ...fields, occurred_at: fields.occurred_at ?? ts,
      id: crypto.randomUUID(), recorded_by_actor: actor.actorId, created_at: ts };
    const followup = plannedFollowup ? this.newFollowup({ ...planChannel(customer, plannedFollowup, actor), interaction_id: interaction.id }, actor, ts) : undefined;
    const job = interaction.enqueue_kjgx_visit ? this.newKjgxJob(visitJob(interaction, customer), actor, customer.name, ts) : undefined;
    const audit = { ...interactionAudit(interaction, customer.name, actor, input), id: crypto.randomUUID(), created_at: ts };
    this.interactions.unshift(interaction);
    if (followup) this.followups.unshift(followup);
    if (job) this.kjgxJobs.unshift(job);
    this.auditLogs.unshift(audit);
    if (key) {
      this.interactionReceipts.set(key.request_id, { ...key,
        interaction_id: interaction.id, followup_id: followup?.id ?? null, kjgx_job_id: job?.id ?? null });
    }
    return { interaction, followup, kjgx_job: job };
  }

  async deleteInteraction(interactionId: string, actor: ActorContext): Promise<{ deleted: true; customer_id: string }> {
    const idx = this.interactions.findIndex((i) => i.id === interactionId);
    if (idx === -1) throw new NotFoundError(`Interaction ${interactionId} not found`);
    const target = this.interactions[idx]!;
    guardGenericAttendance(target.channel, target.outcome);
    guardLinkedReply(this.linkedCalls.some(l => l.interaction_id===target.id));
    if (this.reviews.has(target.id)) throw new ValidationError('会后判断须在原活动追加更正');
    const [removed] = this.interactions.splice(idx, 1);
    this.memos.delete(target.id);
    this.linkedTasks = this.linkedTasks.filter(l => l.interaction_id !== target.id);
    for (const item of this.annotations.values()) if (item.interaction_id === target.id) this.annotations.delete(item.id);
    for (const f of this.followups) {
      if (f.interaction_id === interactionId) f.interaction_id = null;
    }
    await this.appendAudit({
      actor_type: actor.actorType,
      actor_id: actor.actorId,
      entity_type: 'interaction',
      entity_id: removed!.id,
      action: `删除沟通记录 (${removed!.outcome})`,
      before_state: { customer_id: removed!.customer_id, channel: removed!.channel, outcome: removed!.outcome, summary: removed!.summary },
      after_state: null,
      metadata: {},
    });
    return { deleted: true, customer_id: removed!.customer_id };
  }

  async listFollowups(params?: FollowupFilter): Promise<Followup[]> {
    const rows = this.followups.filter(f => (!params?.status || f.status === params.status) &&
      (!params?.customer_id || f.customer_id === params.customer_id));
    if (!params?.withCustomer) return rows;
    const people = new Map(this.customers.filter(c => !c.deleted_at).map(c => [c.id,c]));
    return rows.map(f => {
      const c = people.get(f.customer_id);
      return {...f, customer_name:c?.name ?? null, customer_phone_last4:c?.primary_phone?.slice(-4) ?? null,
        phone_restriction:c?phoneRestriction(c):'客户已停用'};
    });
  }

  async getFollowup(id: string): Promise<Followup> {
    const followup = this.followups.find((item) => item.id === id);
    if (!followup) throw new NotFoundError(`Followup ${id} not found`);
    return followup;
  }

  async upsertFollowup(input: FollowupWriteInput, actor: ActorContext, verifiedReminderId?: string): Promise<Followup & { replayed?: true }> {
    const customer = this.customers.find((c) => c.id === input.customer_id && c.status === 'active' && !c.deleted_at);
    if (!customer) throw new NotFoundError(`Customer ${input.customer_id} not found`);
    const ts = nowIso();
    if (input.crm_only) actor = { ...actor, crmOnly: true };
    if (input.request_id) input = { ...input, request_id: input.request_id.toLowerCase() };
    verifyDeadline(input.due_at);
    const hash = workflowHash('task', input.customer_id, { ...input, crm_only: !!actor.crmOnly });
    const prior = input.request_id && this.results.get(input.request_id);
    if (prior) {
      checkWorkflowReplay(prior, hash);
      return { ...await this.getFollowup(prior.followup_id!), replayed: true };
    }
    if (input.interaction_id && !this.interactions.some(i => i.id === input.interaction_id && i.customer_id === input.customer_id)) {
      throw new ValidationError('请关联同一客户的沟通记录');
    }
    const finish = (task: Followup) => {
      if (input.interaction_id) this.linkTask(input.interaction_id, task.id);
      if (input.request_id) this.results.set(input.request_id, { request_id: input.request_id, request_hash: hash,
        interaction_id: input.interaction_id ?? null, followup_id: task.id, member_ids: [] });
      return task;
    };
    if (input.id) {
      const idx = this.followups.findIndex((f) => f.id === input.id);
      if (idx === -1) throw new NotFoundError(`Followup ${input.id} not found`);
      const existing = this.followups[idx]!;
      if (existing.customer_id !== input.customer_id) throw new ValidationError('待办不属于当前客户');
      if (input.expected_version != null && existing.version !== input.expected_version) {
        throw new ConflictError(`Followup version mismatch`, existing);
      }
      if (protectsReminder(input, actor) && existing.icloud_reminder_id && existing.icloud_reminder_id !== verifiedReminderId) {
        throw new ConflictError(reminderReview);
      }
      const nextStatus = input.status ?? existing.status;
      const updated: Followup = {
        ...existing,
        external_sync_allowed: actor.crmOnly ? false : existing.external_sync_allowed,
        interaction_id: existing.interaction_id ?? input.interaction_id ?? null,
        title: input.title ?? existing.title,
        action_type: input.action_type ?? existing.action_type,
        due_at: input.due_at !== undefined ? input.due_at : existing.due_at,
        priority: input.priority ?? existing.priority,
        status: nextStatus,
        completed_at: nextStatus === 'done' ? existing.completed_at ?? ts : null,
        notes: input.notes !== undefined ? input.notes : existing.notes,
        icloud_reminder_id:
          input.icloud_reminder_id !== undefined ? input.icloud_reminder_id : existing.icloud_reminder_id,
        icloud_list_id: input.icloud_list_id !== undefined ? input.icloud_list_id : existing.icloud_list_id,
        last_synced_payload:
          input.last_synced_payload !== undefined ? input.last_synced_payload : existing.last_synced_payload,
        sync_state: input.sync_state ?? 'pending_push',
        version: existing.version + 1,
        updated_at: ts,
      };
      if (nextStatus === 'open' && (input.action_type !== undefined || input.title !== undefined || input.due_at !== undefined))
        planChannel(customer, updated, actor);
      if (existing.action_type !== updated.action_type) this.auditLogs.unshift({
        ...channelAudit(existing, updated, actor), id:crypto.randomUUID(), created_at:ts });
      this.followups[idx] = updated;
      return finish(updated);
    }

    if (input.title === undefined) throw new ValidationError('新待办需要标题');
    const created = this.newFollowup({ ...planChannel(customer, input, actor), title: input.title }, actor, ts);
    this.followups.unshift(created);
    return finish(created);
  }

  private newFollowup(input: UpsertFollowupInput, actor: ActorContext, ts: string): Followup {
    return {
      external_sync_allowed: !actor.crmOnly,
      id: crypto.randomUUID(),
      customer_id: input.customer_id,
      interaction_id: input.interaction_id ?? null,
      title: input.title.trim(),
      action_type: input.action_type ?? 'call',
      due_at: input.due_at ?? null,
      priority: input.priority ?? 'medium',
      status: input.status ?? 'open',
      completed_at: input.status === 'done' ? ts : null,
      notes: input.notes ?? null,
      icloud_reminder_id: input.icloud_reminder_id ?? null,
      icloud_list_id: input.icloud_list_id ?? '工作待办 Work',
      icloud_etag: null,
      last_synced_payload: null,
      sync_state: input.sync_state ?? 'pending_push',
      version: 1,
      created_by_actor: actor.actorId,
      created_at: ts,
      updated_at: ts,
    };
  }

  async listCampaignSummaries() {
    return this.campaigns.map(({id,name,status,event_date,event_binding}) => ({id,name,status,event_date,event_binding}));
  }
  async workspaceStats() {
    return (await this.getDashboard()).stats;
  }
  async listCampaigns() {
    const attendance = latestAttendanceMap(this.interactions);
    const history = attendanceHistory(this.interactions, this.auditLogs);
    const acceptances = acceptanceHistory(this.auditLogs);
    const invitedMembers = this.invitedMemberIds();
    return this.campaigns.map((camp) => ({
      ...camp,
      members: this.campaignMembers
        .filter((m) => m.campaign_id === camp.id)
        .map((m) => ({
          ...m, ...this.callStatsFor(m), ever_invited:invitedMembers.has(m.id),
          prior_acceptances:acceptances.history.get(m.id), reply_interaction_id:acceptances.current.get(m.id),
          customer_phone_last4: this.customers.find(c => c.id === m.customer_id)?.primary_phone?.slice(-4) ?? null,
          customer_name: this.customers.find((c) => c.id === m.customer_id)?.name ?? '-',
          attendance: attendance.get(`${camp.id}/${m.customer_id}`),
          attendance_history: history.get(`${camp.id}/${m.customer_id}`) ?? [],
          reviews: [...this.reviews.values()].filter(r => r.memberId === m.id).map(r => r.review).reverse(),
        })),
    }));
  }

  private readMemo(row: Omit<Memo, 'body'> & { body: string | null }): Memo {
    const body = row.customer_id ? this.interactions.find(i => i.id === row.id)?.summary : row.body;
    if (body == null) throw new Error('Missing stored memo content');
    return { ...row, body };
  }

  async listMemos(params: { id?: string; customer_id?: string; limit?: number } = {}): Promise<Memo[]> {
    return [...this.memos.values()].filter(m => (!params.id || m.id === params.id) && (!params.customer_id || m.customer_id === params.customer_id) &&
      (!m.customer_id || this.customers.some(c => c.id === m.customer_id && !c.deleted_at)))
      .sort((a, b) => b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id))
      .slice(0, params.limit ?? 100).map(row => this.readMemo(row));
  }

  async createMemo(input: CreateMemoInput, actor: ActorContext): Promise<Memo> {
    const customerId = input.customer_id ?? null;
    if (customerId && !this.customers.some(c => c.id === customerId && !c.deleted_at)) throw new NotFoundError('未找到有效客户');
    const previous = this.memos.get(input.request_id);
    if (previous) return replayMemo(this.readMemo(previous), input);
    if (this.auditLogs.some(a => a.entity_type === 'interaction' && a.entity_id === input.request_id && a.action.startsWith('删除沟通记录'))) {
      throw new ConflictError('该记录已删除，请核对后再操作');
    }
    if (this.interactions.some(i => i.id === input.request_id)) throw new ConflictError('记录编号已使用');
    const memo = { id: input.request_id, customer_id: customerId, title: input.title ?? '', body: input.body,
      recorded_by_actor: actor.actorId, created_at: nowIso() };
    if (customerId) this.interactions.unshift(timelineEntry(memo.id, customerId, input.body, actor));
    this.memos.set(memo.id, { ...memo, body: customerId ? null : memo.body });
    return memo;
  }

  async correctCallTime(id: string, raw: CallTimeCorrection, actor: ActorContext) {
    const input = CallTimeCorrectionSchema.parse(raw);
    const original = assertPhone(this.interactions.find(i=>i.id===id), input.customer_id);
    if (!this.customers.some(c => c.id===input.customer_id && !c.deleted_at)) throw new NotFoundError('未找到原客户');
    const { after, annotation, audit, assertCurrent } = timeCorrection(input, original, actor);
    const prior = this.annotations.get(input.request_id);
    if (prior) return replayAnnotation(prior, id, { request_id:input.request_id, text:annotation.text });
    assertCurrent(this.linkedCalls.some(l => l.interaction_id===id));
    const item = { ...annotation, created_at:nowIso() };
    this.interactions[this.interactions.indexOf(original)] = { ...original, occurred_at:after };
    // Legacy members may carry the timestamp of the original phone record.
    // Preserve unrelated historical counts and let callStatsFor include newer calls.
    if (original.campaign_id) {
      const index = this.campaignMembers.findIndex(m=>m.campaign_id===original.campaign_id && m.customer_id===original.customer_id);
      const member = this.campaignMembers[index];
      if (member?.last_call_at && Date.parse(member.last_call_at)===Date.parse(original.occurred_at))
        this.campaignMembers[index] = {...member,last_call_at:after,updated_at:nextWriteTime(member.updated_at)};
    }
    this.annotations.set(item.id,item);
    this.auditLogs.unshift({ ...audit, id:crypto.randomUUID(), created_at:item.created_at });
    return item;
  }

  async appendInteractionAnnotation(interactionId: string, input: AnnotationInput, actor: ActorContext) {
    const interaction = this.interactions.find(i => i.id === interactionId);
    if (!interaction || !this.customers.some(c => c.id === interaction.customer_id && !c.deleted_at)) throw new NotFoundError('未找到原通话');
    if (input.customer_id && input.customer_id !== interaction.customer_id) throw new ConflictError('原通话不属于当前客户');
    if (interaction.channel !== 'phone') throw new ValidationError('只能为原通话追加详情');
    const previous = this.annotations.get(input.request_id);
    if (previous) return replayAnnotation(previous, interactionId, input);
    const item = { id: input.request_id, interaction_id: interactionId, text: input.text,
      recorded_by_actor: actor.actorId, created_at: nowIso() };
    this.annotations.set(item.id, item);
    return item;
  }

  async reviewCampaignMember(campaignId: string, customerId: string, input: MemberReviewInput, actor: ActorContext) {
    const index = this.campaignMembers.findIndex(m => m.campaign_id === campaignId && m.customer_id === customerId);
    const member = this.campaignMembers[index];
    if (!member || !this.customers.some(c => c.id === customerId && !c.deleted_at)) throw new NotFoundError('请先将有效客户加入该活动');
    const hash = reviewHash(campaignId, customerId, input);
    const prior = this.reviews.get(input.request_id);
    if (prior) {
      if (prior.hash !== hash) throw new ConflictError('同一编号已用于其他会后判断');
      return { ...prior.review, member };
    }
    if (new Date(input.expected_updated_at).toISOString() !== member.updated_at) throw new ConflictError('成员已变化，请重新核对', member);
    const campaign = this.campaigns.find(c => c.id === campaignId);
    if (!campaign) throw new NotFoundError('未找到活动');
    requireReview(campaign);
    if (this.interactions.some(i => i.id === input.request_id)) throw new ConflictError('记录编号已使用');
    const { next } = input;
    const chosen = next?.kind === 'existing' ? next.id : input.followup_id;
    const person = this.customers.find(c => c.id === customerId)!;
    if (chosen) {
      const existing = ensureExisting(this.followups.find(f => f.id === chosen), customerId,
        next?.kind === 'existing' ? next.expected_version : undefined);
      if (next?.kind === 'existing') planChannel(person, existing, actor);
    }
    let incoming: CampaignMember | undefined;
    if (next?.kind === 'campaign') {
      canTransferTo(campaign, this.campaigns.find(c => c.id === next.campaign_id), next.expected_event_date);
      if (!this.campaignMembers.some(m => m.customer_id === customerId && m.campaign_id === next.campaign_id)) {
        incoming = newMember(next.campaign_id, customerId);
      }
    }
    const followup = next?.kind === 'new' ? this.newFollowup({ ...planChannel(person, next, actor), customer_id: customerId,
      interaction_id: input.request_id }, { ...actor, crmOnly: true }, nowIso()) : undefined;
    const entry = timelineEntry(input.request_id, customerId, reviewSummary(input), actor, campaignId, input.judgment ?? null);
    const updated = { ...member, stage: input.stage ?? member.stage, updated_at: nextWriteTime(member.updated_at) };
    const review = { interaction_id: entry.id, followup_id: followup?.id ?? chosen ?? null,
      quote: input.quote ?? null, judgment: input.judgment ?? null, created_at: entry.created_at,
      ...(next ? { next } : {}) };
    if (followup) this.followups.unshift(followup);
    if (review.followup_id) this.linkTask(entry.id, review.followup_id);
    if (incoming) {
      this.campaignMembers.push(incoming);
      this.auditLogs.unshift({ ...campaignMemberAudit(incoming, actor), id: crypto.randomUUID(), created_at: nowIso() });
    }
    this.interactions.unshift(entry);
    this.reviews.set(entry.id, { memberId: member.id, hash, review });
    this.campaignMembers[index] = updated;
    await this.appendAudit(reviewAudit(updated, actor, review, member.stage));
    return { ...review, member: updated };
  }

  private checkEventBinding(id: string, binding?: EventBinding | null) {
    if (binding && this.campaigns.some(c => c.id !== id && bindingKey(c.event_binding) === bindingKey(binding))) {
      throw new ConflictError('该日历事件已关联其他活动');
    }
  }

  async createCampaign(input: CreateCampaignInput, actor: ActorContext): Promise<Campaign> {
    const fields = campaignFields(input);
    this.checkEventBinding(input.request_id, fields.event_binding);
    const previous = this.campaigns.find((campaign) => campaign.id === input.request_id);
    if (previous) {
      const initial = this.auditLogs.find((entry) => entry.entity_type === 'campaign' &&
        entry.entity_id === previous.id && entry.action === '创建平台会');
      return replayCampaignCreation(previous, fields, initial?.after_state);
    }
    const timestamp = nowIso();
    const campaign = { ...fields, id: input.request_id, created_at: timestamp, updated_at: timestamp };
    this.campaigns.push(campaign);
    await this.appendAudit(campaignAudit(campaign, actor));
    return campaign;
  }

  async updateCampaign(campaignId: string, input: UpdateCampaignInput, actor: ActorContext): Promise<Campaign> {
    const index = this.campaigns.findIndex((campaign) => campaign.id === campaignId);
    const previous = this.campaigns[index];
    if (!previous) throw new NotFoundError('未找到指定平台会');
    const fields = campaignFields(input, previous);
    this.checkEventBinding(campaignId, fields.event_binding);
    if (sameCampaignFields(previous, fields)) return previous;
    if (new Date(input.expected_updated_at).toISOString() !== previous.updated_at) {
      throw new ConflictError('平台会已被更新，请重新读取后再保存', previous);
    }
    const campaign = { ...previous, ...fields, updated_at: nextWriteTime(previous.updated_at) };
    const job=campaignChange(previous,campaign,input,actor,Boolean(this.campaignOutbox));
    if(job) this.campaignOutbox!.enqueueMemory(job);
    if (scheduleChanged(previous, campaign)) {
      this.campaignMembers = this.campaignMembers.map(m => {
        if (m.campaign_id !== campaignId) return m;
        const next = { ...m, notified_at: null, updated_at: nextWriteTime(m.updated_at) };
        if (previous.event_date === campaign.event_date || m.invite_reply !== 'accepted') return next;
        const reset = { ...next, invite_reply:null, invite_result:null };
        this.auditLogs.unshift({ ...acceptanceAudit(m, reset, previous, campaign, actor),
          id: crypto.randomUUID(), created_at:nowIso() });
        return reset;
      });
    }
    this.campaigns[index] = campaign;
    await this.appendAudit(campaignAudit(campaign, actor, previous));
    return campaign;
  }

  async getCampaignBinding(campaignId:string) {
    return structuredClone(this.campaigns.find(c=>c.id===campaignId)?.event_binding??null);
  }

  async advanceCampaignBinding(campaignId:string,expected:EventBinding,etag:string) {
    const current=this.campaigns.find(c=>c.id===campaignId);
    if(!current?.event_binding || bindingKey(current.event_binding)!==bindingKey(expected) || current.event_binding.etag!==expected.etag) return false;
    current.event_binding={...current.event_binding,etag,verified_at:nowIso()};
    return true;
  }

  async filterCandidates(params: FilterCandidatesParams) {
    const profiles = new Map(this.customers.map(c => [c.id,{...c}]));
    const invitedMembers = this.invitedMemberIds();
    const members = this.campaignMembers.map(m => ({...m,ever_invited:invitedMembers.has(m.id)}));
    return this.withDeskSnapshot(async reader => {
      const { page, selected } = await campaignSelection(reader,params,members);
      return page.map(id => ({customer:profiles.get(id)!, member:selected.get(id)}));
    });
  }

  async updateCampaignMember(
    campaignId: string,
    customerId: string,
    patch: CampaignMemberPatch,
    actor: ActorContext,
  ): Promise<CampaignMember> {
    const campaign = this.campaigns.find(c => c.id === campaignId);
    if (!campaign) throw new NotFoundError('未找到指定平台会');
    if (!this.customers.some((customer) => customer.id === customerId && !customer.deleted_at)) {
      throw new NotFoundError('未找到有效的客户档案');
    }
    const ts = nowIso();
    const idx = this.campaignMembers.findIndex(
      (m) => m.campaign_id === campaignId && m.customer_id === customerId,
    );
    const existing = this.campaignMembers[idx];
    if (!shouldWriteCampaignMember(campaign, existing, patch)) return existing!;
    if (!existing) {
      const created: CampaignMember = {
        id: crypto.randomUUID(),
        campaign_id: campaignId,
        customer_id: customerId,
        stage: patch.stage ?? 'imported',
        call_attempts: 0,
        last_call_at: null,
        invite_result: patch.invite_result ?? null,
        invite_reply: patch.invite_reply ?? null, notified_at: interactionDate(patch.notified_at),
        round2_notes: patch.round2_notes ?? null,
        created_at: ts,
        updated_at: ts,
      };
      this.campaignMembers.push(created);
      await this.appendAudit(campaignMemberAudit(created, actor));
      return created;
    }
    const updated: CampaignMember = {
      ...existing,
      ...campaignMemberChanges(existing, patch),
      updated_at: nextWriteTime(existing.updated_at),
    };
    this.campaignMembers[idx] = updated;
    await this.appendAudit(campaignMemberAudit(updated, actor, existing));
    return updated;
  }

  async recordCampaignAttendance(
    campaignId: string, customerId: string, input: CampaignAttendanceInput, actor: ActorContext,
  ): Promise<CampaignAttendance> {
    const index = this.campaignMembers.findIndex((row) => row.campaign_id === campaignId && row.customer_id === customerId);
    const member = this.campaignMembers[index];
    if (!member || !this.customers.some((customer) => customer.id === customerId && !customer.deleted_at)) {
      throw new NotFoundError('请先将有效客户加入该平台会名单');
    }
    const previous = this.interactions.find((row) => row.campaign_id === campaignId &&
      row.customer_id === customerId && readAttendance(row));
    const previousAudit = previous && this.auditLogs.find(a => a.entity_id === member.id &&
      a.action === '登记平台会到场结果' && a.metadata.interaction_id === previous.id);
    const campaign = this.campaigns.find(c => c.id === campaignId);
    if (!campaign) throw new NotFoundError('未找到指定平台会');
    const planned = prepareAttendance(campaign, member, input, actor, previous, previousAudit);
    if (planned.kind === 'replay') return planned.attendance;
    this.interactions.unshift(planned.interaction);
    this.campaignMembers[index] = { ...member, stage: planned.stage, updated_at: nextWriteTime(member.updated_at) };
    await this.appendAudit(planned.audit);
    return readAttendance(planned.interaction)!;
  }

  async listExternalLinks(customerId?: string): Promise<ExternalLink[]> {
    return customerId ? this.externalLinks.filter((l) => l.customer_id === customerId) : [...this.externalLinks];
  }

  async upsertExternalLink(link: Omit<ExternalLink, 'id' | 'created_at' | 'updated_at'>): Promise<ExternalLink> {
    const ts = nowIso();
    const idx = this.externalLinks.findIndex(
      (l) => l.system === link.system && l.external_id === link.external_id,
    );
    if (idx !== -1) {
      const updated: ExternalLink = { ...this.externalLinks[idx]!, ...link, updated_at: ts };
      this.externalLinks[idx] = updated;
      return updated;
    }
    const created: ExternalLink = { ...link, id: crypto.randomUUID(), created_at: ts, updated_at: ts };
    this.externalLinks.push(created);
    return created;
  }

  async observeIcloudContact(observation: ContactObservation): Promise<ExternalLink> {
    return this.saveContactObservation(observation);
  }

  private saveContactObservation(observation: ContactObservation): ExternalLink {
    const {link} = observation;
    const index = this.externalLinks.findIndex(item => item.id === link.id);
    const current = this.externalLinks[index];
    if (!current || current.customer_id !== link.customer_id || current.external_id !== link.external_id ||
        current.secondary_key !== link.secondary_key || current.sync_status !== link.sync_status ||
        current.remote_etag !== link.remote_etag || !isDeepStrictEqual(current.last_synced_payload, link.last_synced_payload)) {
      throw new ConflictError('原联系人关联或已核对内容已变化，请重新预览');
    }
    const updated = { ...current, ...observedContactValues(observation), updated_at: nowIso() };
    this.externalLinks[index] = updated;
    return updated;
  }

  async listKjgxJobs(params?: { customer_id?: string; execution_status?: string; approval_status?: string }) {
    return this.kjgxJobs.filter((j) => {
      if (params?.customer_id && j.customer_id !== params.customer_id) return false;
      if (params?.execution_status && j.execution_status !== params.execution_status) return false;
      if (params?.approval_status && j.approval_status !== params.approval_status) return false;
      return true;
    });
  }

  async getKjgxJob(jobId: string): Promise<KjgxWritebackJob | null> {
    return this.kjgxJobs.find((j) => j.id === jobId) ?? null;
  }

  async enqueueKjgxJob(
    input: {
      customer_id: string;
      job_type: KjgxWritebackJob['job_type'];
      risk_level?: KjgxWritebackJob['risk_level'];
      idempotency_key: string;
      payload_before?: Record<string, unknown>;
      payload_target: Record<string, unknown>;
      field_diff?: KjgxFieldDiffItem[];
      validation_checks?: Record<string, unknown>;
      auto_approve?: boolean;
    },
    actor: ActorContext,
  ): Promise<KjgxWritebackJob> {
    const existing = this.kjgxJobs.find((j) => j.idempotency_key === input.idempotency_key);
    if (existing) return existing;

    const customer = this.customers.find((c) => c.id === input.customer_id);
    if (!customer) throw new NotFoundError(`Customer ${input.customer_id} not found`);

    const job = this.newKjgxJob(input, actor, customer.name, nowIso());
    this.kjgxJobs.unshift(job);
    return job;
  }

  private newKjgxJob(input: Parameters<CrmStore['enqueueKjgxJob']>[0], actor: ActorContext, customerName: string, ts: string): KjgxWritebackJob {
    return {
      id: crypto.randomUUID(),
      batch_id: `batch-${ts.slice(0, 10)}`,
      customer_id: input.customer_id,
      customer_name: customerName,
      job_type: input.job_type,
      risk_level: input.risk_level ?? 'L2_profile_write',
      idempotency_key: input.idempotency_key,
      payload_before: input.payload_before ?? {},
      payload_target: input.payload_target,
      field_diff: input.field_diff ?? [],
      validation_checks: input.validation_checks ?? {},
      approval_status: input.auto_approve ? 'auto_approved' : 'pending_review',
      approved_by: input.auto_approve ? actor.actorId : null,
      approved_at: input.auto_approve ? ts : null,
      execution_status: 'queued',
      assigned_device: null,
      attempts: 0,
      max_attempts: 1,
      stage: input.auto_approve ? 'queued_for_worker' : 'awaiting_approval',
      receipt: null,
      created_by_actor: actor.actorId,
      created_at: ts,
      updated_at: ts,
    };
  }

  async updateKjgxJob(jobId: string, patch: Partial<KjgxWritebackJob>, actor: ActorContext): Promise<KjgxWritebackJob> {
    const idx = this.kjgxJobs.findIndex((j) => j.id === jobId);
    if (idx === -1) throw new NotFoundError(`KJGX job ${jobId} not found`);
    if (!['queued', 'blocked_ota'].includes(this.kjgxJobs[idx]!.execution_status)) throw new ConflictError('任务已开始执行或结束');
    return this.writeKjgxJob(idx, patch, actor);
  }

  private async writeKjgxJob(idx: number, patch: Partial<KjgxWritebackJob>, actor: ActorContext): Promise<KjgxWritebackJob> {
    const existing = this.kjgxJobs[idx]!;
    const updated: KjgxWritebackJob = { ...existing, ...patch, updated_at: nowIso() };
    this.kjgxJobs[idx] = updated;
    await this.appendAudit(kjgxAudit(updated, actor, existing));
    return updated;
  }

  async claimKjgxJob(request: KjgxDispatch, actor: ActorContext): Promise<KjgxWritebackJob | null> {
    const candidate = this.kjgxJobs.filter((job) =>
      (!request.jobId || request.jobId === job.id) && job.execution_status === 'queued' &&
      dispatchApprovals.some((approval) => approval === job.approval_status) && job.attempts < job.max_attempts,
    ).sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id))[0];
    if (!candidate) return null;
    return this.writeKjgxJob(this.kjgxJobs.indexOf(candidate), dispatchPatch(candidate, request), actor);
  }

  async finishKjgxJob(jobId: string, receipt: KjgxReceipt, actor: ActorContext): Promise<KjgxWritebackJob> {
    const idx = this.kjgxJobs.findIndex((job) => job.id === jobId);
    if (idx === -1) throw new NotFoundError(`KJGX job ${jobId} not found`);
    const job = this.kjgxJobs[idx]!;
    const patch = completionPatch(job, receipt, actor);
    if (!patch) return job;
    const updated = this.writeKjgxJob(idx, patch, actor);
    const customerId = checkedKjgxCustomerId(receipt);
    if (customerId) await this.setCustomerKjgxDbId(job.customer_id, customerId);
    return updated;
  }

  async listConflicts(status?: string): Promise<SyncConflict[]> {
    return status ? this.conflicts.filter((c) => c.status === status) : [...this.conflicts];
  }

  async createConflict(
    conflict: Omit<SyncConflict, 'id' | 'created_at' | 'resolved_by' | 'resolved_at'>,
  ): Promise<SyncConflict> {
    const created: SyncConflict = {
      ...conflict,
      id: crypto.randomUUID(),
      resolved_by: null,
      resolved_at: null,
      created_at: nowIso(),
    };
    this.conflicts.unshift(created);
    return created;
  }

  async resolveConflict(conflictId: string, input: ResolveConflictInput, actor: ActorContext): Promise<SyncConflict> {
    const cf = this.conflicts.find(c => c.id === conflictId);
    if (!cf) throw new NotFoundError('找不到此冲突');
    const customer = this.customers.find(c => c.id === cf.entity_id);
    if (!customer) throw new NotFoundError('没有可核对的客户');
    const links = this.externalLinks.filter(l => l.customer_id === customer.id && l.system === cf.source_system);
    const other = this.conflicts.some(c => c.id !== cf.id && c.entity_id === cf.entity_id &&
      c.source_system === cf.source_system && c.status === 'open');
    const { resolved, patch, chosen, binding } = contactDecision(cf, customer, input, links, other);
    const now = nowIso();
    if (Object.keys(patch).length) Object.assign(customer, patch, { version: customer.version + 1, updated_at: now });
    if (links[0] && binding) Object.assign(links[0], binding, { updated_at: now });
    const result = { ...cf, status: resolved, resolved_by: actor.actorId, resolved_at: now };
    this.conflicts[this.conflicts.indexOf(cf)] = result;
    await this.appendAudit(decisionAudit(result, chosen, actor));
    return result;
  }

  async listStaging(status?: string): Promise<ImportStagingItem[]> {
    return status ? this.stagingItems.filter((s) => s.status === status) : [...this.stagingItems];
  }

  async stageImportDraft(
    input: {
      batch_id?: string;
      source_kind: ImportStagingItem['source_kind'];
      source_ref?: string | null;
      raw_payload?: Record<string, unknown>;
      normalized_draft: Record<string, unknown>;
      validation_warnings?: string[];
    },
    actor: ActorContext,
  ): Promise<ImportStagingItem> {
    const draftPhone = normalizePhone(String(input.normalized_draft.primary_phone ?? input.normalized_draft.phone ?? ''));
    if (input.batch_id && input.source_ref?.startsWith('crm2:row:')) {
      const prior = this.stagingItems.find(row => row.batch_id === input.batch_id &&
        row.source_ref === input.source_ref && row.created_by_actor === actor.actorId && row.source_kind === input.source_kind);
      if (prior) return repeatDraft(prior,input);
    }
    const matches = this.customers.filter(c => hasImportPhone(c,draftPhone));
    const duplicateName = this.customers.some(c => c.status === 'active' && !c.deleted_at &&
      stripNameCategoryPrefix(c.name) === stripNameCategoryPrefix(String(input.normalized_draft.name ?? '')));

    const item: ImportStagingItem = {
      id: crypto.randomUUID(),
      batch_id: input.batch_id ?? `batch-${nowIso().slice(0, 10)}`,
      source_kind: input.source_kind,
      source_ref: input.source_ref ?? null,
      raw_payload: input.raw_payload ?? {},
      normalized_draft: input.normalized_draft,
      ...reviewMatch(input,matches,duplicateName),
      status: 'pending_review',
      reviewed_by: null,
      reviewed_at: null,
      created_by_actor: actor.actorId,
      created_at: nowIso(),
    };
    this.stagingItems.unshift(item);
    await this.appendAudit({
      actor_type: actor.actorType,
      actor_id: actor.actorId,
      entity_type: 'import_staging',
      entity_id: item.id,
      action: `暂存导入草稿 (${input.source_kind})`,
      before_state: null,
      after_state: { match_reason: item.match_reason },
      metadata: {},
    });
    return item;
  }

  async commitStaging(stagingId: string, actor: ActorContext) {
    const item = this.stagingItems.find(s => s.id === stagingId);
    if (!item) throw new NotFoundError('找不到导入草稿');
    if (this.stagingBusy.has(stagingId)) throw new ConflictError('导入处理中，请核对原记录');
    if (item.status !== 'pending_review') {
      const prior = this.customers.find(c => c.id === item.matched_customer_id && !c.deleted_at && c.status === 'active');
      if (prior && (item.status === 'committed' || item.status === 'merged')) return { staging: item, customer: prior };
      throw new ConflictError('草稿已审结，请核对原记录');
    }
    this.stagingBusy.add(stagingId);
    try {
      const draft = item.normalized_draft;
      const phone = customerFromDraft(item).primary_phone ?? '';
      const matched = confirmedMatch(item, this.customers.filter(c => hasImportPhone(c, phone)));
      let customer = matched;
      if (!customer) {
        // Legacy staged cards have already passed the separate reviewMatch/confirmedMatch flow.
        const result = await this.insertCustomer(customerFromDraft(item), actor, 'standard');
        if (!result.created) throw new ConflictError('客户已存在，请重新核对匹配对象');
        customer = result.customer;
      }
      const note = typeof draft.note === 'string' && draft.note.trim()
        ? timelineEntry(crypto.randomUUID(), customer.id, draft.note.trim(), actor) : undefined;
      if (note) this.interactions.unshift(note);
      item.status = matched ? 'merged' : 'committed';
      item.matched_customer_id = customer.id;
      item.reviewed_by = actor.actorId;
      item.reviewed_at = nowIso();
      await this.appendAudit(stagingAudit(item, actor, note?.id));
      return { staging: item, customer };
    } finally {
      this.stagingBusy.delete(stagingId);
    }
  }

  async rejectStaging(stagingId: string, actor: ActorContext): Promise<ImportStagingItem> {
    const item = this.stagingItems.find(s => s.id === stagingId);
    if (!item) throw new NotFoundError('找不到导入草稿');
    if (this.stagingBusy.has(stagingId) || item.status !== 'pending_review') throw new ConflictError('草稿已审结或处理中');
    item.status = 'rejected';
    item.reviewed_by = actor.actorId;
    item.reviewed_at = nowIso();
    await this.appendAudit(stagingAudit(item, actor));
    return item;
  }

  async getDecryptedIdMap(customerIds: string[], sealedIds = this.idVaultMap): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    for (const id of customerIds) {
      const rec = sealedIds.get(id);
      if (!rec?.encrypted) continue;
      try {
        out.set(id, this.vault.decrypt(rec.encrypted));
      } catch {
        // Fallback cleanly to id_no_masked
      }
    }
    return out;
  }

  async listPoliciesByCustomerIds(customerIds: string[]): Promise<Map<string, Policy[]>> {
    const out = new Map<string, Policy[]>();
    if (customerIds.length === 0) return out;
    const idSet = new Set(customerIds);
    for (const p of this.policies) {
      if (!idSet.has(p.customer_id)) continue;
      const arr = out.get(p.customer_id);
      if (arr) arr.push(p);
      else out.set(p.customer_id, [p]);
    }
    return out;
  }

  async listRecentInteractionsByCustomerIds(
    customerIds: string[],
    perCustomer = 3,
    excludeLocalOnly = false,
  ): Promise<Map<string, Interaction[]>> {
    const out = new Map<string, Interaction[]>();
    if (customerIds.length === 0 || perCustomer <= 0) return out;
    const idSet = new Set(customerIds);
    const matching = this.interactions
      .filter((i) => idSet.has(i.customer_id) && (!excludeLocalOnly || i.external_sync_allowed !== false))
      .sort((a, b) => b.occurred_at.localeCompare(a.occurred_at));
    for (const it of matching) {
      const arr = out.get(it.customer_id);
      if (!arr) {
        out.set(it.customer_id, [it]);
      } else if (arr.length < perCustomer) {
        arr.push(it);
      }
    }
    return out;
  }

  async listAuditLogs(limit = 30): Promise<AuditLogEntry[]> {
    return this.auditLogs.slice(0, limit);
  }

  async appendAudit(entry: Omit<AuditLogEntry, 'id' | 'created_at'>): Promise<AuditLogEntry> {
    const created: AuditLogEntry = {
      ...entry,
      id: crypto.randomUUID(),
      created_at: nowIso(),
    };
    this.auditLogs.unshift(created);
    return created;
  }

  async saveKjgxSession(input: {
    accesstoken: string;
    empNoAES: string;
    empNo?: string;
    empName?: string;
    devicesn: string;
    source: 'server_login' | 'pixel_heartbeat';
  }): Promise<void> {
    const payload = JSON.stringify({
      accesstoken: input.accesstoken,
      empNoAES: input.empNoAES,
      ...(input.empNo ? { empNo: input.empNo } : {}),
    });
    this.persistedKjgxSession = {
      encrypted: this.vault.encryptSecret(payload),
      devicesn: input.devicesn,
      emp_no_prefix: input.empNo ? input.empNo.slice(0, 4) : null,
      emp_name: input.empName ?? null,
      source: input.source,
      updated_at: nowIso(),
    };
  }

  async loadKjgxSession(): Promise<PersistedKjgxSession | null> {
    if (!this.persistedKjgxSession) return null;
    try {
      const parsed = JSON.parse(this.vault.decryptSecret(this.persistedKjgxSession.encrypted)) as {
        accesstoken: string;
        empNoAES: string;
        empNo?: string;
      };
      return {
        accesstoken: parsed.accesstoken,
        empNoAES: parsed.empNoAES,
        empNo: parsed.empNo,
        empName: this.persistedKjgxSession.emp_name ?? undefined,
        devicesn: this.persistedKjgxSession.devicesn,
        source: this.persistedKjgxSession.source,
        updated_at: this.persistedKjgxSession.updated_at,
      };
    } catch {
      return null;
    }
  }

  async clearKjgxSession(): Promise<void> {
    this.persistedKjgxSession = null;
  }

  async setCustomerKjgxDbId(customerId: string, kjgxDbCustomerId: string): Promise<void> {
    const idx = this.customers.findIndex((c) => c.id === customerId && !c.deleted_at);
    if (idx === -1) return;
    const prev = this.customers[idx]!;
    if (prev.kjgx_db_customer_id === kjgxDbCustomerId) return;
    this.customers[idx] = {
      ...prev,
      kjgx_db_customer_id: kjgxDbCustomerId,
      version: prev.version + 1,
      updated_at: nowIso(),
    };
  }

  async getDashboard() {
    const active = this.customers.filter((c) => c.status === 'active' && !c.deleted_at);
    const pendingJobs = this.kjgxJobs.filter((j) => j.approval_status === 'pending_review');
    const openConflicts = this.conflicts.filter((c) => c.status === 'open');
    const pendingStaging = this.stagingItems.filter((s) => s.status === 'pending_review');
    const followupsWithCust = this.followups.map((f) => ({
      ...f,
      customer_name: this.customers.find((c) => c.id === f.customer_id)?.name ?? '-',
    }));
    return {
      stats: {
        total_customers: active.length,
        hnw_customers: active.filter((c) => (c.total_premium ?? 0) >= 100000).length,
        pending_kjgx_jobs: pendingJobs.length,
        open_conflicts: openConflicts.length,
        pending_staging: pendingStaging.length,
      },
      followups: followupsWithCust,
      pending_jobs: this.kjgxJobs.slice(0, 5),
      recent_audit: this.auditLogs.slice(0, 10),
    };
  }

  async getTodayInsights(): Promise<TodayInsights> {
    const active = this.customers.filter(c => c.status === 'active' && !c.deleted_at);
    const now = new Date();
    return computeTodayInsights(active,this.policies,memoryFacts(this.interactions,this.policies,this.followups,now),now,this.vault);
  }
}

// ============================================================================
// POSTGRESQL 16 PRODUCTION STORE (Drizzle ORM)
// ============================================================================
function toNum(v: string | number | null | undefined): number | null {
  if (v === null || v === undefined) return null;
  const n = Number(v);
  return Number.isNaN(n) ? null : n;
}

function mapCustomerRow(r: typeof customers.$inferSelect): Customer {
  return {
    id: r.id,
    legacy_group_key: r.legacy_group_key,
    name: r.name,
    gender: (r.gender as Customer['gender']) ?? '未知',
    birthday: r.birthday,
    birthday_source: (r.birthday_source as Customer['birthday_source']) ?? 'unknown',
    age_override: r.age_override,
    primary_phone: r.primary_phone,
    phones: r.phones ?? [],
    address: r.address,
    company_or_occupation: r.company_or_occupation,
    family_members_count: r.family_members_count,
    id_no_masked: r.id_no_masked,
    id_no_checksum_ok: r.id_no_checksum_ok,
    kjgx_customer_no: r.kjgx_customer_no,
    kjgx_db_customer_id: r.kjgx_db_customer_id,
    kjgx_customer_level: r.kjgx_customer_level,
    kjgx_temp_level: r.kjgx_temp_level,
    kjgx_temp_value: toNum(r.kjgx_temp_value),
    kjgx_customer_status: r.kjgx_customer_status,
    kjgx_work_status: r.kjgx_work_status,
    kjgx_asset_index: toNum(r.kjgx_asset_index),
    kjgx_kyc_score: toNum(r.kjgx_kyc_score),
    kjgx_service_num: r.kjgx_service_num,
    kjgx_visit_num: r.kjgx_visit_num,
    kjgx_offline_visit_num: r.kjgx_offline_visit_num,
    kjgx_metrics_synced_at: r.kjgx_metrics_synced_at?.toISOString() ?? null,
    policy_total: r.policy_total,
    total_premium: toNum(r.total_premium),
    premium_bucket: r.premium_bucket,
    premium_status: r.premium_status,
    premium_source: r.premium_source,
    insurer_asset_wan: toNum(r.insurer_asset_wan),
    allocatable_quota_wan: toNum(r.allocatable_quota_wan),
    source_type: r.source_type,
    rapport_tag: (r.rapport_tag as Customer['rapport_tag']) ?? 'unassessed',
    visit_priority: (r.visit_priority as Customer['visit_priority']) ?? null,
    next_followup_at: r.next_followup_at?.toISOString() ?? null,
    manual_summary: r.manual_summary,
    tags: r.tags ?? [],
    data_quality_flags: r.data_quality_flags ?? [],
    field_provenance: r.field_provenance ?? {},
    status: (r.status as Customer['status']) ?? 'active',
    merged_into_id: r.merged_into_id,
    version: r.version,
    created_at: r.created_at.toISOString(),
    updated_at: r.updated_at.toISOString(),
    deleted_at: r.deleted_at?.toISOString() ?? null,
  };
}

function mapFollowupRow(r: typeof followups.$inferSelect): Followup {
  return {
    external_sync_allowed: r.external_sync_allowed,
    id: r.id,
    customer_id: r.customer_id,
    interaction_id: r.interaction_id,
    title: r.title,
    action_type: (r.action_type as Followup['action_type']) ?? 'call',
    due_at: r.due_date_only ? r.due_at?.toISOString().slice(0, 10) ?? null : r.due_at?.toISOString() ?? null,
    priority: (r.priority as Followup['priority']) ?? 'medium',
    status: (r.status as Followup['status']) ?? 'open',
    completed_at: r.completed_at?.toISOString() ?? null,
    notes: r.notes,
    icloud_reminder_id: r.icloud_reminder_id,
    icloud_list_id: r.icloud_list_id,
    icloud_etag: r.icloud_etag,
    last_synced_payload: r.last_synced_payload ?? null,
    sync_state: (r.sync_state as Followup['sync_state']) ?? 'pending_push',
    version: r.version,
    created_by_actor: r.created_by_actor,
    created_at: r.created_at.toISOString(),
    updated_at: r.updated_at.toISOString(),
  };
}

function mapPolicyRow(p: typeof policies.$inferSelect): Policy {
  return {
    id: p.id,
    customer_id: p.customer_id,
    policy_no: p.policy_no,
    insurer: p.insurer,
    product_name: p.product_name,
    holder_role: (p.holder_role as Policy['holder_role']) ?? '投保人',
    effective_date: p.effective_date,
    annual_premium: toNum(p.annual_premium),
    payment_term: p.payment_term,
    policy_status: p.policy_status,
    is_orphan_policy: p.is_orphan_policy,
    coverage_gap_note: p.coverage_gap_note,
    source: p.source,
    version: p.version,
    created_at: p.created_at.toISOString(),
    updated_at: p.updated_at.toISOString(),
  };
}

function mapInteractionRow(i: typeof interactions.$inferSelect): Interaction {
  return {
    id: i.id, external_sync_allowed: i.external_sync_allowed, record_kind: i.record_kind as Interaction['record_kind'],
    customer_id: i.customer_id,
    campaign_id: i.campaign_id,
    channel: i.channel as Interaction['channel'],
    occurred_at: i.occurred_at.toISOString(),
    outcome: i.outcome as Interaction['outcome'],
    summary: i.summary,
    attitude_note: i.attitude_note,
    need_signals: i.need_signals ?? [],
    enqueue_kjgx_visit: i.enqueue_kjgx_visit,
    recorded_by_actor: i.recorded_by_actor,
    created_at: i.created_at.toISOString(),
  };
}

function mapCampaignRow(row: typeof campaigns.$inferSelect): Campaign {
  return {
    ...row, event_date: row.event_date?.toISOString() ?? null, status: row.status as Campaign['status'],
    created_at: row.created_at.toISOString(), updated_at: row.updated_at.toISOString(),
  };
}

function mapCampaignMemberRow(row: typeof campaignMembers.$inferSelect): CampaignMember {
  return {
    ...row, notified_at: row.notified_at ? new Date(row.notified_at).toISOString() : null,
    stage: row.stage as CampaignMember['stage'], last_call_at: row.last_call_at?.toISOString() ?? null,
    created_at: row.created_at.toISOString(), updated_at: row.updated_at.toISOString(),
  };
}

function mapJobRow(r: typeof kjgxWritebackJobs.$inferSelect, customerName?: string): KjgxWritebackJob {
  return {
    id: r.id,
    batch_id: r.batch_id,
    customer_id: r.customer_id,
    customer_name: customerName,
    job_type: r.job_type as KjgxWritebackJob['job_type'],
    risk_level: r.risk_level as KjgxWritebackJob['risk_level'],
    idempotency_key: r.idempotency_key,
    payload_before: r.payload_before ?? {},
    payload_target: r.payload_target,
    field_diff: r.field_diff ?? [],
    validation_checks: r.validation_checks ?? {},
    approval_status: r.approval_status as KjgxWritebackJob['approval_status'],
    approved_by: r.approved_by,
    approved_at: r.approved_at?.toISOString() ?? null,
    execution_status: r.execution_status as KjgxWritebackJob['execution_status'],
    assigned_device: r.assigned_device,
    attempts: r.attempts,
    max_attempts: r.max_attempts,
    stage: r.stage,
    receipt: (r.receipt as KjgxWritebackJob['receipt']) ?? null,
    created_by_actor: r.created_by_actor,
    created_at: r.created_at.toISOString(),
    updated_at: r.updated_at.toISOString(),
  };
}

export class PostgresStore implements CrmStore {
  private kjgxSessionsTableReady = false;

  constructor(
    private readonly db: DbClient,
    private readonly vault: IdVault,
    private readonly enqueueContactChanges=false,
    private readonly enqueueCampaignChanges=false,
  ) {}

  private async ensureKjgxSessionsTable(): Promise<void> {
    if (this.kjgxSessionsTableReady) return;
    await this.db.execute(sql`
      CREATE TABLE IF NOT EXISTS kjgx_sessions (
        id text PRIMARY KEY,
        session_encrypted bytea NOT NULL,
        devicesn text NOT NULL,
        emp_no_prefix text,
        emp_name text,
        source text NOT NULL DEFAULT 'server_login',
        updated_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    this.kjgxSessionsTableReady = true;
  }

  withDeskSnapshot<T>(read: (reader: DeskReader) => Promise<T>): Promise<T> {
    return this.db.transaction(tx =>
      read(postgresDeskReader(tx, row => ({ ...mapCustomerRow(row), id_no: this.decryptId(row.id_no_encrypted) }), this.vault)),
      { isolationLevel: 'repeatable read', accessMode: 'read only' });
  }

  async searchCustomers(params: SearchCustomersParams) {
    const limit = Math.min(Math.max(Number.isFinite(params.limit) ? Math.trunc(params.limit!) : 50, 1), 500);
    const offset = Math.max(Number.isFinite(params.offset) ? Math.trunc(params.offset!) : 0, 0);
    const conds = [eq(customers.status, 'active'), isNull(customers.deleted_at)];
    if (params.customer_ids?.length) {
      conds.push(inArray(customers.id, params.customer_ids));
    }
    if (params.query?.trim()) {
      const q = `%${params.query.trim()}%`;
      conds.push(
        or(
          ilike(customers.name, q),
          ilike(customers.primary_phone, q),
          ['mobile','landline'].includes(phoneKind(params.query)) ? importPhoneMatch(normalizePhone(params.query)) : undefined,
          ilike(customers.address, q),
          ilike(customers.source_type, q),
          ilike(customers.manual_summary, q),
          sql`${customers.tags}::text ILIKE ${q}`,
        )!,
      );
    }
    if (params.min_premium != null) {
      conds.push(gte(customers.total_premium, String(params.min_premium)));
    }
    if (params.tags?.length) conds.push(sql`${customers.tags} @> ${sql.param(params.tags)}::text[]`);
    if (params.rapport_tag) conds.push(eq(customers.rapport_tag, params.rapport_tag));
    if (params.source_type) conds.push(eq(customers.source_type, params.source_type));
    if (params.has_quality_flag) {
      conds.push(sql`cardinality(${customers.data_quality_flags}) > 0`);
    }
    if (params.only_with_phone) {
      conds.push(sql`(
        NULLIF(btrim(COALESCE(${customers.primary_phone}, '')), '') IS NOT NULL
        OR EXISTS (
          SELECT 1 FROM jsonb_array_elements(${customers.phones}) AS phone_item(value)
          WHERE NULLIF(btrim(phone_item.value->>'value'), '') IS NOT NULL
        )
      `);
    }
    if (params.has_manual_summary) {
      conds.push(sql`NULLIF(btrim(COALESCE(${customers.manual_summary}, '')), '') IS NOT NULL`);
    }
    const whereClause = and(...conds);
    const [countRows, rows] = await Promise.all([
      this.db.select({ count: sql<number>`count(*)::int` }).from(customers).where(whereClause),
      this.db
        .select()
        .from(customers)
        .where(whereClause)
        .orderBy(sql`${customers.total_premium} DESC NULLS LAST, ${customers.updated_at} DESC, ${customers.id} ASC`)
        .limit(limit)
        .offset(offset),
    ]);

    const total = countRows[0]?.count ?? rows.length;
    return {
      customers: rows.map(mapCustomerRow),
      total,
      truncated: offset + rows.length < total,
    };
  }

  async getCustomer360(customerId: string, includeInteractionId?: string, interactionOffset = 0, interactionLimit = 20): Promise<Customer360> {
    const [row] = await this.db
      .select()
      .from(customers)
      .where(and(eq(customers.id, customerId), isNull(customers.deleted_at)));
    if (!row) throw new NotFoundError(`Customer ${customerId} not found`);

    const safeOffset = Math.max(0, Math.trunc(interactionOffset));
    const safeLimit = Math.min(Math.max(1, Math.trunc(interactionLimit)), 100);
    const [pols, ints, fus, links, jobs, cfs, annotations, reviewLinks, callLinks, taskLinks, interactionCount] = await Promise.all([
      this.db.select().from(policies).where(eq(policies.customer_id, customerId)),
      this.db
        .select()
        .from(interactions)
        .where(eq(interactions.customer_id, customerId))
        .orderBy(desc(interactions.occurred_at))
        .limit(safeLimit)
        .offset(safeOffset),
      this.db.select().from(followups).where(eq(followups.customer_id, customerId)),
      this.db.select().from(externalLinks).where(eq(externalLinks.customer_id, customerId)),
      this.db
        .select()
        .from(kjgxWritebackJobs)
        .where(and(eq(kjgxWritebackJobs.customer_id, customerId), ne(kjgxWritebackJobs.execution_status, 'cancelled'))),
      this.db
        .select()
        .from(syncConflicts)
        .where(and(eq(syncConflicts.entity_id, customerId), eq(syncConflicts.status, 'open'))),
      this.db.select({ a: interactionAnnotations }).from(interactionAnnotations)
        .innerJoin(interactions, eq(interactions.id, interactionAnnotations.interaction_id))
        .where(eq(interactions.customer_id, customerId)).orderBy(interactionAnnotations.created_at),
      this.db.select({ campaign_id: campaignMembers.campaign_id, member_id: memberReviews.member_id,
        next: memberReviews.next_action, interaction_id: memberReviews.interaction_id, followup_id: memberReviews.followup_id }).from(memberReviews)
        .innerJoin(campaignMembers, eq(campaignMembers.id, memberReviews.member_id))
        .where(eq(campaignMembers.customer_id, customerId)).orderBy(desc(memberReviews.created_at)),
      this.db.select({ interaction_id: callMembers.interaction_id, campaign_id: campaignMembers.campaign_id,
        member_id: callMembers.member_id, reply: callMembers.reply }).from(callMembers)
        .innerJoin(campaignMembers, eq(campaignMembers.id, callMembers.member_id))
        .where(eq(campaignMembers.customer_id, customerId)),
      this.db.select({ interaction_id: followupLinks.interaction_id, followup_id: followupLinks.followup_id })
        .from(followupLinks).innerJoin(followups, eq(followups.id, followupLinks.followup_id))
        .where(eq(followups.customer_id, customerId)),
      this.db.select({ count: sql<number>`count(*)::int` }).from(interactions).where(eq(interactions.customer_id, customerId)),
    ]);

    if (includeInteractionId && !ints.some(i => i.id === includeInteractionId)) {
      const [older] = await this.db.select().from(interactions).where(and(
        eq(interactions.customer_id, customerId), eq(interactions.id, includeInteractionId)));
      if (older) ints.push(older);
    }
    const totalInteractions = interactionCount[0]?.count ?? ints.length;
    return {
      customer: {...mapCustomerRow(row),next_action_at:nextAction(fus.map(mapFollowupRow))},
      interaction_annotations: annotations.map(({ a }) => ({ ...a, created_at: a.created_at.toISOString() })),
      campaign_review_links: reviewLinks.map(({ next, ...link }) => next ? { ...link, next } : link),
      call_links: callLinks,
      followup_links: taskLinks,
      policies: pols.map(mapPolicyRow),
      interactions: ints.map(mapInteractionRow),
      interactions_total: totalInteractions,
      interactions_truncated: safeOffset + safeLimit < totalInteractions,
      followups: fus.map(mapFollowupRow),
      external_links: links.map((l) => ({
        id: l.id,
        customer_id: l.customer_id,
        system: l.system as ExternalLink['system'],
        external_id: l.external_id,
        secondary_key: l.secondary_key,
        remote_etag: l.remote_etag,
        last_synced_hash: l.last_synced_hash,
        last_synced_payload: l.last_synced_payload ?? null,
        sync_status: l.sync_status as ExternalLink['sync_status'],
        last_synced_at: l.last_synced_at?.toISOString() ?? null,
        created_at: l.created_at.toISOString(),
        updated_at: l.updated_at.toISOString(),
      })),
      pending_jobs: jobs.map((j) => mapJobRow(j, row.name)),
      open_conflicts: cfs.map((c) => ({
        id: c.id,
        entity_type: c.entity_type as SyncConflict['entity_type'],
        entity_id: c.entity_id,
        customer_name: row.name,
        source_system: c.source_system as SyncConflict['source_system'],
        field_name: c.field_name,
        base_value: c.base_value,
        crm_value: c.crm_value,
        remote_value: c.remote_value,
        remote_etag: c.remote_etag,
        status: c.status as SyncConflict['status'],
        resolved_by: c.resolved_by,
        resolved_at: c.resolved_at?.toISOString() ?? null,
        created_at: c.created_at.toISOString(),
      })),
    };
  }

  async findFamilyCardDuplicates(input: CreateCustomerInput) {
    return postgresFamilyCardMatches(this.db, customerIdentity(input, input.id_no ? this.vault.hmac(input.id_no) : null));
  }

  async createCustomer(input: CreateCustomerInput, actor: ActorContext) {
    input = contactInput(input);
    const phoneNorm = input.primary_phone ?? null;
    const sealed = sealCustomerId(input, this.vault);
    const identity = customerIdentity(input, sealed?.hmac ?? null);
    return this.db.transaction(async tx => {
      await lockNewCustomer(tx, identity);
      if (input.source_type === 'family_card_ocr') {
        const duplicates = await postgresFamilyCardMatches(tx, identity);
        if (duplicates.length) return { created: false as const, duplicates };
      } else {
        const rows = await phoneCandidates(tx, identity.phones, identity.idHmac);
        const duplicates = rows.filter(row => identity.idHmac && row.id_no_hmac === identity.idHmac).map(mapCustomerRow);
        if (!duplicates.length) duplicates.push(...contactConflicts(input, rows.map(mapCustomerRow), actor));
        if (duplicates.length) return { created: false as const, duplicates };
      }

      const [inserted] = await tx
        .insert(customers)
        .values({
          name: input.name.trim(),
          gender: input.gender ?? '未知',
          birthday: input.birthday ?? null,
          birthday_source: input.birthday_source ?? 'unknown',
          age_override: input.age_override ?? null,
          primary_phone: phoneNorm,
          phones: input.phones?.length
            ? input.phones
            : phoneNorm
              ? [{ value: phoneNorm, label: phoneKind(phoneNorm), is_primary: true }]
              : [],
          address: input.address ?? null,
          company_or_occupation: input.company_or_occupation ?? null,
          family_members_count: input.family_members_count ?? null,
          id_no_encrypted: sealed?.encrypted ?? null,
          id_no_masked: sealed?.masked ?? null,
          id_no_hmac: sealed?.hmac ?? null,
          id_no_checksum_ok: sealed?.checksumOk ?? null,
          source_type: input.source_type ?? 'manual',
          rapport_tag: input.rapport_tag ?? 'unassessed',
          visit_priority: input.visit_priority ?? null,
          manual_summary: input.manual_summary ?? null,
          tags: input.tags ?? (input.icloud_group ? [input.icloud_group] : []),
          field_provenance: { created_by: actor.actorId },
        })
        .returning();

      const mapped = mapCustomerRow(inserted!);
      await tx.insert(auditLogs).values(newCustomerAudit(mapped, actor, input.shared_phone));
      return { created: true as const, customer: mapped };
    });
  }

  async updateCustomer(customerId: string, input: UpdateCustomerInput, actor: ActorContext, contact?: ContactObservation): Promise<Customer> {
    input = contactInput(input);
    return this.db.transaction(async (tx) => {
      const numbers = numbersOf(input);
      await lockNewCustomer(tx, { phones: numbers, idHmac: null, name: '' });
      const [existing] = await tx
        .select()
        .from(customers)
        .where(and(eq(customers.id, customerId), isNull(customers.deleted_at))).for('update');
      if (!existing) throw new NotFoundError(`Customer ${customerId} not found`);

      if (existing.version !== input.expected_version) throw new ConflictError('档案已更新，请重新核对', mapCustomerRow(existing));
      const others = await phoneCandidates(tx, numbers);
      if (contactConflicts(input, others.map(mapCustomerRow), actor, existing).length)
        throw new ConflictError('该号码已经在其他档案使用，请核实家庭共用号码后再保存');
      const nextPhone = input.primary_phone !== undefined ? normalizePhone(input.primary_phone) || null : existing.primary_phone;
      const [updatedRow] = await tx
        .update(customers)
        .set({
          name: input.name ?? existing.name,
          gender: input.gender ?? existing.gender,
          birthday: input.birthday !== undefined ? input.birthday : existing.birthday,
          birthday_source: input.birthday_source ?? existing.birthday_source,
          age_override: input.age_override === undefined ? existing.age_override : input.age_override,
          primary_phone: nextPhone,
          phones: updatedContactPhones(existing,input,nextPhone),
          address: input.address !== undefined ? input.address : existing.address,
          company_or_occupation:
            input.company_or_occupation !== undefined ? input.company_or_occupation : existing.company_or_occupation,
          family_members_count:
            input.family_members_count !== undefined ? input.family_members_count : existing.family_members_count,
          rapport_tag: input.rapport_tag ?? existing.rapport_tag,
          visit_priority: input.visit_priority !== undefined ? input.visit_priority : existing.visit_priority,
          next_followup_at:
            input.next_followup_at !== undefined
              ? input.next_followup_at
                ? new Date(input.next_followup_at)
                : null
              : existing.next_followup_at,
          manual_summary: input.manual_summary !== undefined ? input.manual_summary : existing.manual_summary,
          tags: input.tags ?? existing.tags,
          field_provenance: { ...existing.field_provenance, last_updated_by: actor.actorId, last_updated_at: nowIso() },
          version: sql`${customers.version} + 1`,
        })
        .where(and(eq(customers.id, customerId), eq(customers.version, input.expected_version)))
        .returning();

      if (!updatedRow) {
        throw new ConflictError(`Version mismatch on customer ${customerId}`, mapCustomerRow(existing));
      }

      const updated = mapCustomerRow(updatedRow);
      if (contact) {
        if (contact.link.customer_id !== customerId) throw new ConflictError('原联系人客户编号不一致');
        await this.observeIcloudContact(contact, tx);
      }
      if(this.enqueueContactChanges && !input.crm_only && !actor.crmOnly && (actor.actorType==='human' || actor.actorType==='agent')) {
        const links=await tx.select().from(externalLinks).where(and(eq(externalLinks.customer_id,customerId),
          eq(externalLinks.system,'icloud_contact'),eq(externalLinks.sync_status,'linked'))).limit(2).for('share');
        if(links.length===1) {
          const row=contactChange(mapCustomerRow(existing),updated,links[0]!,actor);
          if(row) await tx.insert(appleDeliveries).values(row);
        }
      }
      const before: Record<string, unknown> = {
        name: existing.name,
        primary_phone: existing.primary_phone,
        address: existing.address,
        birthday: existing.birthday,
        company_or_occupation: existing.company_or_occupation,
      };

      const after: Record<string, unknown> = {
        name: updated.name,
        primary_phone: updated.primary_phone,
        address: updated.address,
        birthday: updated.birthday,
        company_or_occupation: updated.company_or_occupation,
      };

      const diffs = computeDiff(before, after, {
        name: '姓名',
        primary_phone: '手机',
        address: '联系地址',
        birthday: '出生日期',
        company_or_occupation: '职业/单位',
      });

      if (!input.crm_only && !actor.crmOnly && input.enqueue_kjgx_writeback && diffs.length > 0) {
        await this.enqueueKjgxJob(
          {
            customer_id: updated.id,
            job_type: updated.kjgx_customer_no ? 'update_profile' : 'create_customer',
            idempotency_key: `profile-${updated.id}-v${updated.version}`,
            payload_before: before,
            payload_target: after,
            field_diff: diffs,
            validation_checks: { phone_valid: Boolean(updated.primary_phone) },
          },
          actor,
          tx,
        );
      }

      await tx.insert(auditLogs).values({
        actor_type: actor.actorType,
        actor_id: actor.actorId,
        entity_type: 'customer',
        entity_id: updated.id,
        action: `更新客户 ${updated.name} (v${updated.version})`,
        before_state: before,
        after_state: after,
        metadata: reviewMetadata(input.shared_phone),
      });
      return updated;
    });
  }

  async deleteCustomer(customerId: string, actor: ActorContext): Promise<{ deleted: true; id: string }> {
    return this.db.transaction(async tx => {
      const [customer] = await tx.select({name:customers.name,primary_phone:customers.primary_phone})
        .from(customers).where(and(eq(customers.id,customerId),isNull(customers.deleted_at))).for('update');
      if (!customer) throw new NotFoundError(`Customer ${customerId} not found`);
      const pending = await tx.select({id:followups.id}).from(followups)
        .where(and(eq(followups.customer_id,customerId),eq(followups.status,'open')));
      if (pending.length) throw new ConflictError(`该客户仍有 ${pending.length} 项未完成待办，请先核对并处理，当前记录已保留。`);
      const now = new Date();
      await tx.update(customers).set({deleted_at:now,updated_at:now}).where(eq(customers.id, customerId));
      await tx.insert(auditLogs).values({
        actor_type:actor.actorType,actor_id:actor.actorId,entity_type:'customer',entity_id:customerId,
        action:`删除客户 ${customer.name}`,before_state:customer,after_state:{deleted_at:now.toISOString()},metadata:{},
      });
      return {deleted:true as const,id:customerId};
    });
  }

  async phoneOwners(phone: string) {
    const number = callIntakePhone(phone);
    return this.db.select({ id: customers.id, name: customers.name }).from(customers).where(and(
      eq(customers.status, 'active'), isNull(customers.deleted_at), importPhoneMatch(number)));
  }

  async previewCallIntake(input: CallIntakePreviewInput, actor?: ActorContext): Promise<CallIntakePreview> {
    const matches = reviewedMatches(input, await this.phoneOwners(input.phone), actor);
    const phoneReview = previewPhoneMatch(matches);
    if (phoneReview) return phoneReview;
    const customer = matches[0]!;
    const { start, end } = callTimeWindow(input);
    const sameCallWindow = and(eq(interactions.customer_id, customer.id), eq(interactions.channel, 'phone'),
      gte(interactions.occurred_at, start), lt(interactions.occurred_at, end));
    const [receipt] = input.source_call_id ? await this.db.select().from(callIntakeReceipts)
      .where(eq(callIntakeReceipts.source_call_id, input.source_call_id)) : [];
    const rows = await this.db.select().from(interactions)
      .where(receipt ? and(sameCallWindow, eq(interactions.id, receipt.interaction_id)) : sameCallWindow)
      .orderBy(desc(interactions.occurred_at)).limit(5);
    return previewCallMatches(input, customer, rows.map(mapInteractionRow), Boolean(receipt));
  }

  async confirmCallResult(customerId: string, raw: CallResultInput, actor: ActorContext): Promise<CallConfirmation> {
    const input = CallResultInputSchema.parse(raw);
    input.request_id = input.request_id.toLowerCase();
    const { request_id, call, next } = input;
    const hash = workflowHash('call', customerId, input);
    return this.db.transaction(async tx => {
      await requestLock(tx, request_id);
      const [prior] = await tx.select().from(workflowReceipts).where(eq(workflowReceipts.request_id, request_id));
      if (prior) {
        checkWorkflowReplay(prior, hash);
        const [original] = await tx.select().from(interactions).where(eq(interactions.id, prior.interaction_id!));
        const interaction = assertPhone(original && mapInteractionRow(original), customerId);
        const members = prior.member_ids.length ? await tx.select().from(campaignMembers)
          .where(inArray(campaignMembers.id, prior.member_ids)) : [];
        const [followup] = prior.followup_id ? await tx.select().from(followups).where(eq(followups.id, prior.followup_id)) : [];
        if (members.length !== prior.member_ids.length || (prior.followup_id && !followup)) {
          throw new ConflictError('原登记的关联已变化，请核对');
        }
        return { interaction, members: await callStatsByMember(tx, members.map(mapCampaignMemberRow)),
          followup: followup && mapFollowupRow(followup), replayed: true };
      }

      const callPhone = 'interaction_id' in call ? '' : await lockCallPhone(tx, customerId);
      // Acquire campaign locks in a stable order, including when an attendee is new.
      const ids = input.members.map(m => m.campaign_id);
      const events = ids.length ? await tx.select().from(campaigns).where(inArray(campaigns.id, ids))
        .orderBy(campaigns.id).for('update') : [];
      const moves = ids.length ? await tx.select({id:auditLogs.entity_id,
        changed:sql<string>`max(${auditLogs.metadata}->>'rescheduled_at')`})
        .from(auditLogs).where(and(eq(auditLogs.entity_type, 'campaign'), inArray(auditLogs.entity_id, ids),
          sql`${auditLogs.metadata} ? 'rescheduled_at'`)).groupBy(auditLogs.entity_id) : [];
      const [person] = await tx.select(contactColumns).from(customers)
        .where(and(eq(customers.id, customerId), eq(customers.status, 'active'), isNull(customers.deleted_at))).for('share');
      if (!person) throw new NotFoundError('未找到有效客户');
      let interaction: Interaction;
      if ('interaction_id' in call) {
        const [row] = await tx.select().from(interactions).where(eq(interactions.id, call.interaction_id)).for('update');
        interaction = assertPhone(row && mapInteractionRow(row), customerId);
      } else {
        await storedCallReview(tx, person, input, actor, callPhone);
        const source = sourceCallData(customerId, { ...call, channel: 'phone', shared_phone:input.shared_phone,
        call_reason:input.call_reason,expected_phone:input.expected_phone }, true);
        const [saved] = await tx.insert(callIntakeReceipts).values({
          source_call_id: call.source_call_id, request_hash: source.hash, interaction_id: crypto.randomUUID(),
        }).onConflictDoNothing().returning();
        if (!saved) throw new ConflictError('这通电话已经登记，请选择原通话');
        const [row] = await tx.insert(interactions).values({ ...source.fields, id: saved.interaction_id,
          occurred_at: new Date(source.fields.occurred_at), recorded_by_actor: actor.actorId }).returning();
        interaction = mapInteractionRow(row!);
        await tx.insert(auditLogs).values(sourceCallAudit(interaction, actor, input));
      }

      const updated: CampaignMember[] = [];
      for (const item of input.members) {
        const [existing] = await tx.select().from(campaignMembers)
          .where(and(eq(campaignMembers.campaign_id, item.campaign_id), eq(campaignMembers.customer_id, customerId))).for('update');
        const previous = existing && mapCampaignMemberRow(existing);
        const event = events.find(e => e.id === item.campaign_id);
        const plan = prepareMember(event && mapCampaignRow(event), previous, interaction, item);
        // Read provenance only after acquiring the member lock. Use the member
        // version, not transaction start time, when queued writers commit.
        const [audit] = previous ? await tx.select({metadata:auditLogs.metadata}).from(auditLogs)
          .where(and(eq(auditLogs.entity_type,'campaign_member'),eq(auditLogs.entity_id,previous.id),
            sql`${auditLogs.metadata} ? 'reply_source'`))
          .orderBy(sql`${auditLogs.metadata}->>'member_version' DESC`).limit(1) : [];
        const links = previous ? await tx.select({interaction_id:callMembers.interaction_id,reply:callMembers.reply,
          occurred_at:interactions.occurred_at}).from(callMembers)
          .innerJoin(interactions,eq(interactions.id,callMembers.interaction_id))
          .where(and(eq(callMembers.member_id,previous.id),audit ? eq(callMembers.interaction_id,interaction.id) : undefined))
          .orderBy(desc(interactions.occurred_at),desc(interactions.created_at),desc(interactions.id)) : [];
        const {member: projected, change} = projectCampaignReply(plan,previous,interaction,item.reply,
          audit?.metadata.reply_source, links.map(l => ({...l,occurred_at:l.occurred_at.toISOString()})),
          moves.find(m => m.id === item.campaign_id)?.changed);
        const values = { stage:projected.stage, invite_reply:projected.invite_reply, updated_at:new Date(plan.updated_at) };
        const [row] = previous
          ? await tx.update(campaignMembers).set(values).where(eq(campaignMembers.id, previous.id)).returning()
          : await tx.insert(campaignMembers).values({ ...values, id: plan.id, customer_id: customerId, campaign_id: item.campaign_id }).returning();
        const member = mapCampaignMemberRow(row!);
        await tx.insert(callMembers).values({ interaction_id: interaction.id, member_id: member.id, reply: item.reply })
          .onConflictDoUpdate({ target: [callMembers.interaction_id, callMembers.member_id], set: { reply: item.reply } });
        await tx.insert(auditLogs).values(campaignMemberAudit(member, actor, previous, change));
        updated.push(member);
      }
      let followup: Followup | undefined;
      if (next?.kind === 'existing') {
        const [row] = await tx.select().from(followups).where(eq(followups.id, next.id)).for('share');
        followup = planChannel(person, ensureExisting(row && mapFollowupRow(row), customerId, next.expected_version), actor);
      } else if (next?.kind === 'new') {
        followup = await this.createFollowup({ ...planChannel(person, next, actor), customer_id: customerId, interaction_id: interaction.id },
          { ...actor, crmOnly: true }, tx);
      }
      if (followup) await tx.insert(followupLinks).values({ interaction_id: interaction.id, followup_id: followup.id })
        .onConflictDoNothing();
      await tx.insert(workflowReceipts).values({ request_id, request_hash: hash, interaction_id: interaction.id,
        member_ids: updated.map(m => m.id), followup_id: followup?.id ?? null });
      return { interaction, members: await callStatsByMember(tx, updated), followup };
    });
  }

  private async logSourceCall(customerId: string, input: CreateInteractionInput, sourceId: string, actor: ActorContext) {
    const { fields, hash } = sourceCallData(customerId, input, actor.crmOnly === true || input.crm_only === true);
    return this.db.transaction(async (tx) => {
      const callPhone = await lockCallPhone(tx, customerId);
      const [receipt] = await tx.insert(callIntakeReceipts).values({
        source_call_id: sourceId, request_hash: hash, interaction_id: crypto.randomUUID(),
      }).onConflictDoNothing({ target: callIntakeReceipts.source_call_id }).returning();
      if (!receipt) {
        const [prior] = await tx.select().from(callIntakeReceipts).where(eq(callIntakeReceipts.source_call_id, sourceId));
        if (!prior) throw new Error('通话入库回执写入冲突后未能读回');
        const [row] = await tx.select().from(interactions).where(eq(interactions.id, prior.interaction_id));
        return replaySourceCall(prior, hash, row ? mapInteractionRow(row) : undefined);
      }

      const [customer] = await tx.select(contactColumns).from(customers)
        .where(and(eq(customers.id, customerId), eq(customers.status, 'active'), isNull(customers.deleted_at))).for('share');
      if (!customer) throw new NotFoundError(`Customer ${customerId} not found`);
      await storedCallReview(tx, customer, input, actor, callPhone);
      if (fields.campaign_id) {
        const [campaign] = await tx.select({ id: campaigns.id }).from(campaigns).where(eq(campaigns.id, fields.campaign_id));
        if (!campaign) throw new NotFoundError('未找到指定活动');
      }
      const [row] = await tx.insert(interactions).values({
        ...fields, id: receipt.interaction_id, occurred_at: new Date(fields.occurred_at), recorded_by_actor: actor.actorId,
      }).returning();
      const interaction = mapInteractionRow(row!);
      await tx.insert(auditLogs).values(sourceCallAudit(interaction, actor, input));
      return { interaction };
    });
  }

  async logInteraction(customerId: string, input: CreateInteractionInput, actor: ActorContext) {
    guardGenericAttendance(input.channel, input.outcome);
    if ((actor.crmOnly || input.crm_only) && (input.followup_title || input.followup_due_at || input.enqueue_kjgx_visit)) {
      throw new ValidationError('只记 CRM 的沟通不能触发待办或外部写入');
    }
    if (input.source_call_id) return this.logSourceCall(customerId, input, input.source_call_id, actor);
    const { fields, followup: plannedFollowup, key } = regularInteractionData(customerId, input, actor);
    return this.db.transaction(async tx => {
      if (key) await requestLock(tx, key.request_id);
      const callPhone = fields.channel === 'phone' ? await lockCallPhone(tx, customerId) : '';
      const [customer] = await tx.select({ name: customers.name, ...contactColumns,
        kjgx_customer_no: customers.kjgx_customer_no, kjgx_db_customer_id: customers.kjgx_db_customer_id }).from(customers)
        .where(and(eq(customers.id, customerId), eq(customers.status, 'active'), isNull(customers.deleted_at))).for('share');
      if (!customer) throw new NotFoundError(`Customer ${customerId} not found`);
      if (key) {
        const [receipt] = await tx.select().from(interactionReceipts).where(eq(interactionReceipts.request_id, key.request_id));
        if (receipt) {
          checkInteractionHash(receipt, key.request_hash);
          const [row] = await tx.select().from(interactions).where(eq(interactions.id, receipt.interaction_id));
          const [followup] = receipt.followup_id ? await tx.select().from(followups).where(eq(followups.id, receipt.followup_id)) : [];
          const [job] = receipt.kjgx_job_id ? await tx.select().from(kjgxWritebackJobs).where(eq(kjgxWritebackJobs.id, receipt.kjgx_job_id)) : [];
          return replayInteraction(receipt, row && mapInteractionRow(row), followup && mapFollowupRow(followup), job && mapJobRow(job));
        }
      }
      if (fields.channel === 'phone') await storedCallReview(tx, customer, input, actor, callPhone);
      const [row] = await tx.insert(interactions).values({ ...fields, recorded_by_actor: actor.actorId,
        occurred_at: fields.occurred_at ? new Date(fields.occurred_at) : new Date() }).returning();
      const interaction = mapInteractionRow(row!);
      const followup = plannedFollowup ? await this.createFollowup({ ...planChannel(customer, plannedFollowup, actor), interaction_id: interaction.id }, actor, tx) : undefined;
      const job = interaction.enqueue_kjgx_visit ? await this.enqueueKjgxJob(visitJob(interaction, customer), actor, tx) : undefined;
      await tx.insert(auditLogs).values(interactionAudit(interaction, customer.name, actor, input));
      if (key) {
        await tx.insert(interactionReceipts).values({ ...key,
          interaction_id: interaction.id, followup_id: followup?.id, kjgx_job_id: job?.id });
      }
      return { interaction, followup, kjgx_job: job };
    });
  }

  async deleteInteraction(interactionId: string, actor: ActorContext): Promise<{ deleted: true; customer_id: string }> {
    return this.db.transaction(async tx => {
      const [removed] = await tx.select().from(interactions).where(eq(interactions.id, interactionId)).for('update');
      if (!removed) throw new NotFoundError(`Interaction ${interactionId} not found`);
      guardGenericAttendance(removed.channel, removed.outcome);
      const [link] = await tx.select({id:callMembers.member_id}).from(callMembers)
        .where(eq(callMembers.interaction_id,interactionId)).limit(1);
      guardLinkedReply(!!link);
      const [review] = await tx.select({ id: memberReviews.interaction_id }).from(memberReviews)
        .where(eq(memberReviews.interaction_id, interactionId));
      if (review) throw new ValidationError('会后判断须在原活动追加更正');
      await tx.delete(interactions).where(eq(interactions.id, interactionId));
      await tx.insert(auditLogs).values({
        actor_type: actor.actorType, actor_id: actor.actorId, entity_type: 'interaction', entity_id: removed.id,
        action: `删除沟通记录 (${removed.outcome})`,
        before_state: { customer_id: removed.customer_id, campaign_id: removed.campaign_id, channel: removed.channel,
          outcome: removed.outcome, summary: removed.summary }, after_state: null, metadata: {},
      });
      return { deleted: true as const, customer_id: removed.customer_id };
    });
  }

  async listFollowups(params?: FollowupFilter): Promise<Followup[]> {
    const conds = [];
    if (params?.status) conds.push(eq(followups.status, params.status));
    if (params?.customer_id) conds.push(eq(followups.customer_id, params.customer_id));
    if (params?.withCustomer) {
      const rows = await this.db.select({task:followups, contact:contactColumns, customer_name:customers.name,
        customer_phone_last4:sql<string|null>`right(${customers.primary_phone},4)`}).from(followups)
        .leftJoin(customers,and(eq(customers.id,followups.customer_id),isNull(customers.deleted_at)))
        .where(and(...conds));
      return rows.map(({task,contact,...identity}) => ({...mapFollowupRow(task),...identity,
        phone_restriction:contact?phoneRestriction(contact):'客户已停用'}));
    }
    const rows = conds.length
      ? await this.db.select().from(followups).where(and(...conds))
      : await this.db.select().from(followups);
    return rows.map(mapFollowupRow);
  }

  async getFollowup(id: string): Promise<Followup> {
    const [row] = await this.db.select().from(followups).where(eq(followups.id, id));
    if (!row) throw new NotFoundError(`Followup ${id} not found`);
    return mapFollowupRow(row);
  }

  async upsertFollowup(input: FollowupWriteInput, actor: ActorContext, verifiedReminderId?: string): Promise<Followup & { replayed?: true }> {
    if (input.crm_only) actor = { ...actor, crmOnly: true };
    if (input.request_id) input = { ...input, request_id: input.request_id.toLowerCase() };
    verifyDeadline(input.due_at);
    const hash = workflowHash('task', input.customer_id, { ...input, crm_only: !!actor.crmOnly });
    return this.db.transaction(async tx => {
      if (input.request_id) {
        await requestLock(tx, input.request_id);
        const [prior] = await tx.select().from(workflowReceipts).where(eq(workflowReceipts.request_id, input.request_id));
        if (prior) {
          checkWorkflowReplay(prior, hash);
          const [row] = await tx.select().from(followups).where(eq(followups.id, prior.followup_id!));
          if (!row) throw new ConflictError('原待办已删除，请重新核对');
          return { ...mapFollowupRow(row), replayed: true as const };
        }
      }
      const [person] = await tx.select(contactColumns).from(customers)
        .where(and(eq(customers.id, input.customer_id), eq(customers.status, 'active'), isNull(customers.deleted_at))).for('share');
      if (!person) throw new NotFoundError('未找到有效客户');
      if (input.interaction_id) {
        const [source] = await tx.select({ id: interactions.id }).from(interactions)
          .where(and(eq(interactions.id, input.interaction_id), eq(interactions.customer_id, input.customer_id))).for('share');
        if (!source) throw new ValidationError('请关联同一客户的沟通记录');
      }
      let task: Followup;
      if (input.id) {
        const [before] = input.action_type !== undefined
          ? await tx.select().from(followups).where(and(eq(followups.id, input.id),eq(followups.customer_id,input.customer_id))).for('update') : [];
        const conds = [eq(followups.id, input.id), eq(followups.customer_id, input.customer_id)];
        if (input.expected_version != null) conds.push(eq(followups.version, input.expected_version));
        if (protectsReminder(input, actor)) {
          // Check the link inside UPDATE so a concurrent iCloud binding cannot
          // invalidate an earlier unlinked read, even for an unversioned client.
          conds.push(verifiedReminderId
            ? or(isNull(followups.icloud_reminder_id),eq(followups.icloud_reminder_id,verifiedReminderId))!
            : isNull(followups.icloud_reminder_id));
        }
        const completedAt = input.status === 'done'
          ? sql`COALESCE(${followups.completed_at}, now())`
          : input.status === undefined ? undefined : null;
        const [updated] = await tx.update(followups).set({
          ...(actor.crmOnly ? { external_sync_allowed: false } : {}),
          // Keep the initial provenance, adding subsequent references to the link table.
          interaction_id: input.interaction_id ? sql`COALESCE(${followups.interaction_id}, ${input.interaction_id}::uuid)` : undefined,
          title: input.title,
          action_type: input.action_type,
          due_at: input.due_at ? new Date(input.due_at) : input.due_at === undefined ? undefined : null,
          due_date_only: input.due_at === undefined ? undefined : dateOnly(input.due_at),
          priority: input.priority,
          status: input.status,
          completed_at: completedAt,
          notes: input.notes,
          icloud_reminder_id: input.icloud_reminder_id,
          icloud_list_id: input.icloud_list_id,
          last_synced_payload: input.last_synced_payload,
          sync_state: input.sync_state ?? 'pending_push',
          version: sql`${followups.version} + 1`,
        }).where(and(...conds)).returning();
        if (!updated) {
          const [current] = await tx.select().from(followups).where(eq(followups.id, input.id));
          if (!current) throw new NotFoundError('未找到原待办');
          if (current.customer_id !== input.customer_id) throw new ValidationError('待办不属于当前客户');
          if (protectsReminder(input, actor) && current.icloud_reminder_id && current.icloud_reminder_id !== verifiedReminderId) {
            throw new ConflictError(reminderReview);
          }
          throw new ConflictError('Followup version mismatch', mapFollowupRow(current));
        }
        task = mapFollowupRow(updated);
        if (task.status === 'open' && (input.action_type !== undefined || input.title !== undefined || input.due_at !== undefined))
          planChannel(person, task, actor);
        if (before && before.action_type !== task.action_type)
          await tx.insert(auditLogs).values(channelAudit(mapFollowupRow(before), task, actor));
      } else {
        if (input.title === undefined) throw new ValidationError('新待办需要标题');
        task = await this.createFollowup({ ...planChannel(person, input, actor), title: input.title }, actor, tx);
      }
      if (input.interaction_id) await tx.insert(followupLinks).values({
        interaction_id: input.interaction_id, followup_id: task.id,
      }).onConflictDoNothing();
      if (input.request_id) await tx.insert(workflowReceipts).values({ request_id: input.request_id, request_hash: hash,
        interaction_id: input.interaction_id ?? null, followup_id: task.id });
      return task;
    });
  }

  private async createFollowup(input: UpsertFollowupInput, actor: ActorContext, db: Pick<DbClient, 'insert'>): Promise<Followup> {
    const [created] = await db
      .insert(followups)
      .values({
        external_sync_allowed: !actor.crmOnly,
        customer_id: input.customer_id,
        interaction_id: input.interaction_id ?? null,
        title: input.title.trim(),
        action_type: input.action_type ?? 'call',
        due_at: input.due_at ? new Date(input.due_at) : null,
        due_date_only: dateOnly(input.due_at),
        priority: input.priority ?? 'medium',
        status: input.status ?? 'open',
        completed_at: input.status === 'done' ? new Date() : null,
        notes: input.notes ?? null,
        icloud_reminder_id: input.icloud_reminder_id ?? null,
        icloud_list_id: input.icloud_list_id ?? '工作待办 Work',
        sync_state: input.sync_state ?? 'pending_push',
        created_by_actor: actor.actorId,
      })
      .returning();
    return mapFollowupRow(created!);
  }

  async listMemos(params: { id?: string; customer_id?: string; limit?: number } = {}): Promise<Memo[]> {
    const rows = await this.db.select({ memo: crmMemos, summary: interactions.summary }).from(crmMemos)
      .leftJoin(interactions, eq(interactions.id, crmMemos.interaction_id))
      .leftJoin(customers, eq(customers.id, crmMemos.customer_id))
      .where(and(isNull(customers.deleted_at), params.id ? eq(crmMemos.id, params.id) : undefined,
        params.customer_id ? eq(crmMemos.customer_id, params.customer_id) : undefined))
      .orderBy(desc(crmMemos.created_at), desc(crmMemos.id)).limit(params.limit ?? 100);
    return rows.map(({ memo, summary }) => memoView(memo, summary));
  }

  async createMemo(input: CreateMemoInput, actor: ActorContext): Promise<Memo> {
    return this.db.transaction(async tx => {
      await requestLock(tx, input.request_id);
      const customerId = input.customer_id ?? null;
      if (customerId) {
        const [customer] = await tx.select({ id: customers.id }).from(customers)
          .where(and(eq(customers.id, customerId), isNull(customers.deleted_at))).for('share');
        if (!customer) throw new NotFoundError('未找到有效客户');
      }
      const [prior] = await tx.select({ memo: crmMemos, summary: interactions.summary }).from(crmMemos)
        .leftJoin(interactions, eq(interactions.id, crmMemos.interaction_id)).where(eq(crmMemos.id, input.request_id));
      if (prior) return replayMemo(memoView(prior.memo, prior.summary), input);
      const [deleted] = await tx.select({ id: auditLogs.id }).from(auditLogs)
        .where(and(eq(auditLogs.entity_type, 'interaction'), eq(auditLogs.entity_id, input.request_id),
          ilike(auditLogs.action, '删除沟通记录%'))).limit(1);
      if (deleted) throw new ConflictError('该记录已删除，请核对后再操作');
      if (customerId) {
        const [row] = await tx.insert(interactions).values({ id: input.request_id, customer_id: customerId,
          channel: 'other', outcome: 'followed_up', record_kind: 'customer_memo', external_sync_allowed: false, summary: input.body, recorded_by_actor: actor.actorId })
          .onConflictDoNothing({ target: interactions.id }).returning({ id: interactions.id });
        if (!row) throw new ConflictError('记录编号已使用');
      }
      const [memo] = await tx.insert(crmMemos).values({ id: input.request_id, customer_id: customerId,
        interaction_id: customerId ? input.request_id : null, title: input.title ?? '',
        body: customerId ? null : input.body, recorded_by_actor: actor.actorId }).returning();
      return memoView(memo!, input.body);
    });
  }

  async correctCallTime(id: string, raw: CallTimeCorrection, actor: ActorContext) {
    const input = CallTimeCorrectionSchema.parse(raw);
    return this.db.transaction(async tx => {
      await requestLock(tx,input.request_id);
      const [target] = await tx.select({ row:interactions }).from(interactions)
        .innerJoin(customers,eq(interactions.customer_id,customers.id))
        .where(and(eq(interactions.id,id),isNull(customers.deleted_at))).for('update');
      const original = assertPhone(target && mapInteractionRow(target.row), input.customer_id);
      const { after, annotation, audit, assertCurrent } = timeCorrection(input,original,actor);
      const [prior] = await tx.select().from(interactionAnnotations).where(eq(interactionAnnotations.id,input.request_id));
      if(prior) return replayAnnotation({ ...prior, created_at:prior.created_at.toISOString() }, id,
        { request_id:input.request_id, text:annotation.text });
      const [link] = await tx.select({id:callMembers.member_id}).from(callMembers).where(eq(callMembers.interaction_id,id)).limit(1);
      assertCurrent(!!link);
      const [item] = await tx.insert(interactionAnnotations).values(annotation).returning();
      await tx.update(interactions).set({ occurred_at:new Date(after) }).where(eq(interactions.id,id));
      if (original.campaign_id) {
        await tx.update(campaignMembers).set({last_call_at:new Date(after),
          updated_at:sql`greatest(now(), ${campaignMembers.updated_at} + interval '1 millisecond')`}).where(and(
          eq(campaignMembers.campaign_id,original.campaign_id),eq(campaignMembers.customer_id,original.customer_id),
          eq(campaignMembers.last_call_at,new Date(original.occurred_at))));
      }
      await tx.insert(auditLogs).values(audit);
      return { ...item!, created_at:item!.created_at.toISOString() };
    });
  }

  async appendInteractionAnnotation(interactionId: string, input: AnnotationInput, actor: ActorContext) {
    return this.db.transaction(async tx => {
      await requestLock(tx, input.request_id);
      const [target] = await tx.select({ channel: interactions.channel, customer_id: interactions.customer_id }).from(interactions)
        .innerJoin(customers, eq(interactions.customer_id, customers.id))
        .where(and(eq(interactions.id, interactionId), isNull(customers.deleted_at))).for('share');
      if (!target) throw new NotFoundError('未找到原通话');
      if (input.customer_id && input.customer_id !== target.customer_id) throw new ConflictError('原通话不属于当前客户');
      if (target.channel !== 'phone') throw new ValidationError('只能为原通话追加详情');
      const [prior] = await tx.select().from(interactionAnnotations).where(eq(interactionAnnotations.id, input.request_id));
      if (prior) return replayAnnotation({ ...prior, created_at: prior.created_at.toISOString() }, interactionId, input);
      const [row] = await tx.insert(interactionAnnotations).values({ id: input.request_id, interaction_id: interactionId,
        text: input.text, recorded_by_actor: actor.actorId }).returning();
      return { ...row!, created_at: row!.created_at.toISOString() };
    });
  }

  async reviewCampaignMember(campaignId: string, customerId: string, input: MemberReviewInput, actor: ActorContext) {
    return this.db.transaction(async tx => {
      await requestLock(tx, input.request_id);
      const { next } = input;
      const eventIds = next?.kind === 'campaign' ? [campaignId, next.campaign_id] : [campaignId];
      const events = await tx.select().from(campaigns).where(inArray(campaigns.id, eventIds))
        .orderBy(campaigns.id).for('update');
      const source = events.find(e => e.id === campaignId);
      if (!source) throw new NotFoundError('未找到活动');
      const [memberRow] = await tx.select({ member: campaignMembers, person:contactColumns }).from(campaignMembers)
        .innerJoin(customers, eq(customers.id, campaignMembers.customer_id)).where(and(eq(campaignMembers.campaign_id, campaignId),
          eq(campaignMembers.customer_id, customerId), isNull(customers.deleted_at))).for('update');
      if (!memberRow) throw new NotFoundError('请先将有效客户加入该活动');
      const member = mapCampaignMemberRow(memberRow.member);
      const hash = reviewHash(campaignId, customerId, input);
      const [prior] = await tx.select().from(memberReviews).where(eq(memberReviews.interaction_id, input.request_id));
      if (prior && prior.request_hash !== hash) throw new ConflictError('同一编号已用于其他会后判断');
      const chosen = next?.kind === 'existing' ? next.id : input.followup_id;
      const review = { interaction_id: input.request_id, followup_id: chosen ?? null,
        quote: input.quote ?? null, judgment: input.judgment ?? null, ...(next ? { next } : {}) };
      if (prior) return { ...review, followup_id: prior.followup_id, created_at: prior.created_at.toISOString(), member };
      if (new Date(input.expected_updated_at).toISOString() !== member.updated_at) throw new ConflictError('成员已变化，请重新核对', member);
      const campaign = mapCampaignRow(source);
      requireReview(campaign);
      if (chosen) {
        const [row] = await tx.select().from(followups).where(eq(followups.id, chosen)).for('share');
        const existing = ensureExisting(row && mapFollowupRow(row), customerId, next?.kind === 'existing' ? next.expected_version : undefined);
        if (next?.kind === 'existing') planChannel(memberRow.person, existing, actor);
      }
      if (next?.kind === 'campaign') {
        const target = events.find(e => e.id === next.campaign_id);
        canTransferTo(campaign, target && mapCampaignRow(target), next.expected_event_date);
        const [incoming] = await tx.insert(campaignMembers).values({
          campaign_id: next.campaign_id, customer_id: customerId, stage: 'screened_in',
        }).onConflictDoNothing({ target: [campaignMembers.campaign_id, campaignMembers.customer_id] }).returning();
        if (incoming) await tx.insert(auditLogs).values(campaignMemberAudit(mapCampaignMemberRow(incoming), actor));
      }
      const [entry] = await tx.insert(interactions).values({ id: input.request_id, customer_id: customerId, campaign_id: campaignId,
        channel: 'other', outcome: 'followed_up', record_kind: 'member_review', external_sync_allowed: false, summary: reviewSummary(input), attitude_note: input.judgment ?? null,
        recorded_by_actor: actor.actorId }).onConflictDoNothing({ target: interactions.id }).returning({ id: interactions.id });
      if (!entry) throw new ConflictError('记录编号已使用');
      if (next?.kind === 'new') {
        const task = await this.createFollowup({ ...planChannel(memberRow.person, next, actor), customer_id: customerId, interaction_id: entry.id },
          { ...actor, crmOnly: true }, tx);
        review.followup_id = task.id;
      }
      if (review.followup_id) await tx.insert(followupLinks).values({ interaction_id: entry.id, followup_id: review.followup_id });
      const [link] = await tx.insert(memberReviews).values({ interaction_id: entry.id, member_id: member.id,
        has_quote: !!input.quote, request_hash: hash, followup_id: review.followup_id, next_action: next }).returning();
      const [updated] = await tx.update(campaignMembers).set({ stage: input.stage ?? member.stage,
        updated_at: new Date(nextWriteTime(member.updated_at)) }).where(eq(campaignMembers.id, member.id)).returning();
      const result = { ...review, created_at: link!.created_at.toISOString() };
      await tx.insert(auditLogs).values(reviewAudit(member, actor, result, member.stage, input.stage));
      return { ...result, member: mapCampaignMemberRow(updated!) };
    });
  }

  async listCampaignSummaries() {
    const rows = await this.db.select().from(campaigns).orderBy(desc(campaigns.event_date));
    return rows.map(mapCampaignRow).map(({id,name,status,event_date,event_binding}) => ({id,name,status,event_date,event_binding}));
  }
  async workspaceStats() {
    // Keep the startup read independent of contact bodies, writeback payloads and audit history.
    const [row] = await this.db.select({
      total_customers: sql<number>`count(*)::int`,
      hnw_customers: sql<number>`(count(*) filter (where ${customers.total_premium} >= 100000))::int`,
      pending_kjgx_jobs: sql<number>`(select count(*)::int from ${kjgxWritebackJobs} where ${kjgxWritebackJobs.approval_status} = 'pending_review')`,
      open_conflicts: sql<number>`(select count(*)::int from ${syncConflicts} where ${syncConflicts.status} = 'open')`,
      pending_staging: sql<number>`(select count(*)::int from ${importStaging} where ${importStaging.status} = 'pending_review')`
    }).from(customers).where(and(eq(customers.status, 'active'), isNull(customers.deleted_at)));
    return row!;
  }
  async listCampaigns(): Promise<CampaignListItem[]> {
    return this.db.transaction(async (tx) => {
      const campaignRows = await tx.select().from(campaigns);
      const memberRows = await tx.select({
        row: campaignMembers, ever_invited:memberInvited, customer_name: customers.name,
        customer_phone_last4: sql<string | null>`right(${customers.primary_phone}, 4)`,
      }).from(campaignMembers).innerJoin(customers, eq(customers.id, campaignMembers.customer_id));
      const counts = await callStatsByMember(tx, memberRows.map(({ row }) => mapCampaignMemberRow(row)));
      const projected = new Map(counts.map(m => [m.id, m]));
      const attendanceRows = await tx.select().from(interactions).where(and(
        isNotNull(interactions.campaign_id), eq(interactions.channel, 'platform_event'),
        inArray(interactions.outcome, ['attended', 'not_attended']),
      )).orderBy(desc(interactions.created_at), desc(interactions.id));
      const attendance = latestAttendanceMap(attendanceRows.map(mapInteractionRow));
      const logs = await tx.select({ entity_id:auditLogs.entity_id, metadata: auditLogs.metadata, before_state: auditLogs.before_state }).from(auditLogs)
        .where(and(eq(auditLogs.entity_type, 'campaign_member'),
          or(eq(auditLogs.action,'登记平台会到场结果'),sql`${auditLogs.metadata} ? 'reply_source'`)));
      const acceptances = acceptanceHistory(logs);
      const history = attendanceHistory(attendanceRows.map(mapInteractionRow), logs);
      const reviews = await tx.select({ link: memberReviews, summary: interactions.summary, judgment: interactions.attitude_note })
        .from(memberReviews).innerJoin(interactions, eq(interactions.id, memberReviews.interaction_id))
        .orderBy(desc(memberReviews.created_at), desc(memberReviews.interaction_id));
      return campaignRows.map((campaign) => ({
        ...mapCampaignRow(campaign),
        members: memberRows.filter(({ row }) => row.campaign_id === campaign.id).map(({ row, ever_invited, customer_name, customer_phone_last4 }) => ({
          ...projected.get(row.id)!, ever_invited, customer_name, customer_phone_last4, attendance: attendance.get(`${row.campaign_id}/${row.customer_id}`),
          attendance_history: history.get(`${row.campaign_id}/${row.customer_id}`) ?? [],
          prior_acceptances:acceptances.history.get(row.id), reply_interaction_id:acceptances.current.get(row.id),
          reviews: reviews.filter(r => r.link.member_id === row.id).map(({ link, summary, judgment }) => ({
            interaction_id: link.interaction_id, followup_id: link.followup_id,
            ...(link.next_action ? { next: link.next_action } : {}),
            quote: link.has_quote ? summary : null, judgment, created_at: link.created_at.toISOString(),
          })),
        })),
      }));
    }, { isolationLevel: 'repeatable read', accessMode: 'read only' });
  }

  async createCampaign(input: CreateCampaignInput, actor: ActorContext): Promise<Campaign> {
    const fields = campaignFields(input);
    return this.db.transaction(async (tx) => {
      await checkEventBinding(tx, input.request_id, fields.event_binding);
      const [row] = await tx.insert(campaigns).values({
        ...fields, id: input.request_id, event_date: fields.event_date ? new Date(fields.event_date) : null,
      }).onConflictDoNothing({ target: campaigns.id }).returning();
      if (!row) {
        const [existing] = await tx.select().from(campaigns).where(eq(campaigns.id, input.request_id));
        if (!existing) throw new ConflictError('平台会创建状态已变化，请重新读取');
        const [initial] = await tx.select({ fields: auditLogs.after_state }).from(auditLogs).where(and(
          eq(auditLogs.entity_type, 'campaign'), eq(auditLogs.entity_id, existing.id), eq(auditLogs.action, '创建平台会'),
        )).limit(1);
        return replayCampaignCreation(mapCampaignRow(existing), fields, initial?.fields);
      }
      const created = mapCampaignRow(row);
      await tx.insert(auditLogs).values(campaignAudit(created, actor));
      return created;
    });
  }

  async updateCampaign(campaignId: string, input: UpdateCampaignInput, actor: ActorContext): Promise<Campaign> {
    return this.db.transaction(async (tx) => {
      const [row] = await tx.select().from(campaigns).where(eq(campaigns.id, campaignId)).for('update');
      if (!row) throw new NotFoundError('未找到指定平台会');
      const previous = mapCampaignRow(row);
      const fields = campaignFields(input, previous);
      if (sameCampaignFields(previous, fields)) return previous;
      if (new Date(input.expected_updated_at).toISOString() !== previous.updated_at) {
        throw new ConflictError('平台会已被更新，请重新读取后再保存', previous);
      }
      await checkEventBinding(tx, campaignId, fields.event_binding);
      const [updated] = await tx.update(campaigns).set({
        ...fields, event_date: fields.event_date ? new Date(fields.event_date) : null,
        updated_at: new Date(nextWriteTime(previous.updated_at)),
      }).where(eq(campaigns.id, campaignId)).returning();
      const campaign = mapCampaignRow(updated!);
      if (scheduleChanged(previous, campaign)) {
        // The campaign lock also serializes roster edits and call replies.
        const scope = eq(campaignMembers.campaign_id, campaignId);
        const accepted = previous.event_date !== campaign.event_date
          ? await tx.select().from(campaignMembers).where(and(scope,eq(campaignMembers.invite_reply, 'accepted'))).for('update')
          : [];
        const versions = await tx.update(campaignMembers).set({ notified_at: null,
          ...(accepted.length ? {
            invite_reply:sql`case when invite_reply = 'accepted' then null else invite_reply end`,
            invite_result:sql`case when invite_reply = 'accepted' then null else invite_result end`,
          } : {}),
          updated_at: sql`greatest(now(), ${campaignMembers.updated_at} + interval '1 millisecond')`
        }).where(scope).returning({id:campaignMembers.id, updated_at:campaignMembers.updated_at});
        const times = new Map(versions.map(v => [v.id,v.updated_at.toISOString()]));
        // Limit parameter counts on large rosters, keeping all batches in this transaction.
        for (let i=0; i<accepted.length; i+=500) {
          await tx.insert(auditLogs).values(accepted.slice(i,i+500).map(row => {
            const member = mapCampaignMemberRow(row);
            return acceptanceAudit(member, {...member, invite_reply:null, invite_result:null,
              notified_at:null, updated_at:times.get(member.id)!}, previous, campaign, actor);
          }));
        }
      }
      const job=campaignChange(previous,campaign,input,actor,this.enqueueCampaignChanges);
      if(job) await tx.insert(appleDeliveries).values(job);
      await tx.insert(auditLogs).values(campaignAudit(campaign, actor, previous));
      return campaign;
    });
  }

  async getCampaignBinding(campaignId:string) {
    const [row]=await this.db.select({binding:campaigns.event_binding}).from(campaigns).where(eq(campaigns.id,campaignId));
    return row?.binding??null;
  }

  async advanceCampaignBinding(campaignId:string,expected:EventBinding,etag:string) {
    return this.db.transaction(async tx=>{
      const [row]=await tx.select({binding:campaigns.event_binding}).from(campaigns).where(eq(campaigns.id,campaignId)).for('update');
      if(!row?.binding || bindingKey(row.binding)!==bindingKey(expected) || row.binding.etag!==expected.etag) return false;
      await tx.update(campaigns).set({event_binding:{...row.binding,etag,verified_at:nowIso()}}).where(eq(campaigns.id,campaignId));
      return true;
    });
  }

  async filterCandidates(params: FilterCandidatesParams) {
    return this.db.transaction(async tx => {
      const query = tx.select({row:campaignMembers,ever_invited:memberInvited}).from(campaignMembers);
      const members = params.campaign_id
        ? await query.where(eq(campaignMembers.campaign_id,params.campaign_id)) : await query;
      const reader = postgresDeskReader(tx, row => ({...mapCustomerRow(row),id_no:null}), this.vault);
      const {page,selected} = await campaignSelection(reader,params,
        members.map(({row,ever_invited})=>({...mapCampaignMemberRow(row),ever_invited})));
      if (!page.length) return [];
      const rows = await tx.select().from(customers).where(inArray(customers.id,page));
      const profiles = new Map(rows.map(row => [row.id,mapCustomerRow(row)]));
      return page.map(id => ({customer:profiles.get(id)!, member:selected.get(id)}));
    }, {isolationLevel:'repeatable read',accessMode:'read only'});
  }

  async updateCampaignMember(
    campaignId: string, customerId: string, patch: CampaignMemberPatch, actor: ActorContext,
  ): Promise<CampaignMember> {
    return this.db.transaction(async (tx) => {
      const [campaign] = await tx.select().from(campaigns)
        .where(eq(campaigns.id, campaignId)).for('update');
      if (!campaign) throw new NotFoundError('未找到指定平台会');
      const [customer] = await tx.select({ id: customers.id }).from(customers)
        .where(and(eq(customers.id, customerId), isNull(customers.deleted_at)));
      if (!customer) throw new NotFoundError('未找到有效的客户档案');
      const [existing] = await tx.select().from(campaignMembers)
        .where(and(eq(campaignMembers.campaign_id, campaignId), eq(campaignMembers.customer_id, customerId)));
      const previous = existing ? mapCampaignMemberRow(existing) : undefined;
      if (!shouldWriteCampaignMember(mapCampaignRow(campaign), previous, patch)) return previous!;
      const [row] = previous
        ? await tx.update(campaignMembers).set({
            ...campaignMemberChanges(previous, patch), updated_at: new Date(nextWriteTime(previous.updated_at)),
          }).where(eq(campaignMembers.id, previous.id)).returning()
        : await tx.insert(campaignMembers).values({
            campaign_id: campaignId, customer_id: customerId, stage: patch.stage ?? 'imported',
            invite_result: patch.invite_result, round2_notes: patch.round2_notes,
            invite_reply: patch.invite_reply ?? null, notified_at: interactionDate(patch.notified_at),
          }).returning();
      const member = mapCampaignMemberRow(row!);
      await tx.insert(auditLogs).values(campaignMemberAudit(member, actor, previous));
      return member;
    });
  }

  async recordCampaignAttendance(
    campaignId: string, customerId: string, input: CampaignAttendanceInput, actor: ActorContext,
  ): Promise<CampaignAttendance> {
    return this.db.transaction(async (tx) => {
      const [campaign] = await tx.select().from(campaigns)
        .where(eq(campaigns.id, campaignId)).for('update');
      if (!campaign) throw new NotFoundError('未找到指定平台会');
      const [memberRow] = await tx.select({ row: campaignMembers }).from(campaignMembers)
        .innerJoin(customers, eq(customers.id, campaignMembers.customer_id)).where(and(
          eq(campaignMembers.campaign_id, campaignId), eq(campaignMembers.customer_id, customerId),
          isNull(customers.deleted_at),
        ));
      if (!memberRow) throw new NotFoundError('请先将有效客户加入该平台会名单');
      const [previous] = await tx.select().from(interactions).where(and(
        eq(interactions.campaign_id, campaignId), eq(interactions.customer_id, customerId),
        eq(interactions.channel, 'platform_event'), inArray(interactions.outcome, ['attended', 'not_attended']),
      )).orderBy(desc(interactions.created_at), desc(interactions.id)).limit(1);
      const member = mapCampaignMemberRow(memberRow.row);
      const [previousAudit] = previous ? await tx.select({ before_state: auditLogs.before_state, metadata: auditLogs.metadata })
        .from(auditLogs).where(and(eq(auditLogs.entity_id, member.id), eq(auditLogs.action, '登记平台会到场结果'),
          sql`${auditLogs.metadata}->>'interaction_id' = ${previous.id}`)).limit(1) : [];
      const planned = prepareAttendance(mapCampaignRow(campaign), member, input, actor, previous ? mapInteractionRow(previous) : undefined, previousAudit);
      if (planned.kind === 'replay') return planned.attendance;
      const { interaction } = planned;
      await tx.insert(interactions).values({
        ...interaction, occurred_at: new Date(interaction.occurred_at), created_at: new Date(interaction.created_at),
      });
      await tx.update(campaignMembers).set({
        stage: planned.stage, updated_at: new Date(nextWriteTime(member.updated_at)),
      }).where(eq(campaignMembers.id, member.id));
      await tx.insert(auditLogs).values(planned.audit);
      return readAttendance(interaction)!;
    });
  }

  async listExternalLinks(customerId?: string): Promise<ExternalLink[]> {
    const rows = customerId
      ? await this.db.select().from(externalLinks).where(eq(externalLinks.customer_id, customerId))
      : await this.db.select().from(externalLinks);
    return rows.map((l) => ({
      id: l.id,
      customer_id: l.customer_id,
      system: l.system as ExternalLink['system'],
      external_id: l.external_id,
      secondary_key: l.secondary_key,
      remote_etag: l.remote_etag,
      last_synced_hash: l.last_synced_hash,
      last_synced_payload: l.last_synced_payload ?? null,
      sync_status: l.sync_status as ExternalLink['sync_status'],
      last_synced_at: l.last_synced_at?.toISOString() ?? null,
      created_at: l.created_at.toISOString(),
      updated_at: l.updated_at.toISOString(),
    }));
  }

  async upsertExternalLink(link: Omit<ExternalLink, 'id' | 'created_at' | 'updated_at'>): Promise<ExternalLink> {
    const [row] = await this.db
      .insert(externalLinks)
      .values({
        customer_id: link.customer_id,
        system: link.system,
        external_id: link.external_id,
        secondary_key: link.secondary_key,
        remote_etag: link.remote_etag,
        last_synced_hash: link.last_synced_hash,
        last_synced_payload: link.last_synced_payload,
        sync_status: link.sync_status,
        last_synced_at: link.last_synced_at ? new Date(link.last_synced_at) : null,
      })
      .onConflictDoUpdate({
        target: [externalLinks.system, externalLinks.external_id],
        set: {
          remote_etag: link.remote_etag,
          last_synced_hash: link.last_synced_hash,
          last_synced_payload: link.last_synced_payload,
          sync_status: link.sync_status,
          last_synced_at: link.last_synced_at ? new Date(link.last_synced_at) : null,
        },
      })
      .returning();

    return {
      id: row!.id,
      customer_id: row!.customer_id,
      system: row!.system as ExternalLink['system'],
      external_id: row!.external_id,
      secondary_key: row!.secondary_key,
      remote_etag: row!.remote_etag,
      last_synced_hash: row!.last_synced_hash,
      last_synced_payload: row!.last_synced_payload ?? null,
      sync_status: row!.sync_status as ExternalLink['sync_status'],
      last_synced_at: row!.last_synced_at?.toISOString() ?? null,
      created_at: row!.created_at.toISOString(),
      updated_at: row!.updated_at.toISOString(),
    };
  }

  async observeIcloudContact(observation: ContactObservation, db: Pick<DbClient, 'update'> = this.db): Promise<ExternalLink> {
    const {link} = observation;
    const values = observedContactValues(observation);
    const [row] = await db.update(externalLinks).set({ ...values, last_synced_at: new Date(values.last_synced_at) })
      .where(and(eq(externalLinks.id, link.id), eq(externalLinks.customer_id, link.customer_id),
        eq(externalLinks.system, 'icloud_contact'), eq(externalLinks.external_id, link.external_id),
        eq(externalLinks.sync_status, link.sync_status),
        sql`${externalLinks.secondary_key} IS NOT DISTINCT FROM ${link.secondary_key}`,
        sql`${externalLinks.remote_etag} IS NOT DISTINCT FROM ${link.remote_etag}`,
        sql`${externalLinks.last_synced_payload} IS NOT DISTINCT FROM ${link.last_synced_payload && JSON.stringify(link.last_synced_payload)}::jsonb`,
      )).returning();
    if (!row) throw new ConflictError('原联系人关联或已核对内容已变化，请重新预览');
    return { ...link, ...values, updated_at: row.updated_at.toISOString() };
  }

  private async loadCustomerNameMap(ids: string[]): Promise<Map<string, string>> {
    const uniq = Array.from(new Set(ids.filter(Boolean)));
    if (uniq.length === 0) return new Map();
    const rows = await this.db
      .select({ id: customers.id, name: customers.name })
      .from(customers)
      .where(inArray(customers.id, uniq));
    return new Map(rows.map((r) => [r.id, r.name]));
  }

  async listKjgxJobs(params?: { customer_id?: string; execution_status?: string; approval_status?: string }) {
    const conds = [];
    if (params?.customer_id) conds.push(eq(kjgxWritebackJobs.customer_id, params.customer_id));
    if (params?.execution_status) conds.push(eq(kjgxWritebackJobs.execution_status, params.execution_status));
    if (params?.approval_status) conds.push(eq(kjgxWritebackJobs.approval_status, params.approval_status));
    const rows = conds.length
      ? await this.db.select().from(kjgxWritebackJobs).where(and(...conds)).orderBy(desc(kjgxWritebackJobs.created_at))
      : await this.db.select().from(kjgxWritebackJobs).orderBy(desc(kjgxWritebackJobs.created_at));
    const nameMap = await this.loadCustomerNameMap(rows.map((r) => r.customer_id));
    return rows.map((r) => mapJobRow(r, nameMap.get(r.customer_id)));
  }

  async getKjgxJob(jobId: string): Promise<KjgxWritebackJob | null> {
    const [row] = await this.db.select().from(kjgxWritebackJobs).where(eq(kjgxWritebackJobs.id, jobId));
    return row ? mapJobRow(row) : null;
  }

  async enqueueKjgxJob(
    input: {
      customer_id: string;
      job_type: KjgxWritebackJob['job_type'];
      risk_level?: KjgxWritebackJob['risk_level'];
      idempotency_key: string;
      payload_before?: Record<string, unknown>;
      payload_target: Record<string, unknown>;
      field_diff?: KjgxFieldDiffItem[];
      validation_checks?: Record<string, unknown>;
      auto_approve?: boolean;
    },
    actor: ActorContext,
    db: Pick<DbClient, 'insert' | 'select'> = this.db,
  ): Promise<KjgxWritebackJob> {
    const [row] = await db
      .insert(kjgxWritebackJobs)
      .values({
        batch_id: `batch-${nowIso().slice(0, 10)}`,
        customer_id: input.customer_id,
        job_type: input.job_type,
        risk_level: input.risk_level ?? 'L2_profile_write',
        idempotency_key: input.idempotency_key,
        payload_before: input.payload_before ?? {},
        payload_target: input.payload_target,
        field_diff: input.field_diff ?? [],
        validation_checks: input.validation_checks ?? {},
        approval_status: input.auto_approve ? 'auto_approved' : 'pending_review',
        approved_by: input.auto_approve ? actor.actorId : null,
        approved_at: input.auto_approve ? new Date() : null,
        execution_status: 'queued',
        max_attempts: 1,
        stage: input.auto_approve ? 'queued_for_worker' : 'awaiting_approval',
        created_by_actor: actor.actorId,
      })
      .onConflictDoNothing({ target: kjgxWritebackJobs.idempotency_key })
      .returning();
    if (row) return mapJobRow(row);
    const [existing] = await db.select().from(kjgxWritebackJobs)
      .where(eq(kjgxWritebackJobs.idempotency_key, input.idempotency_key));
    if (!existing) throw new Error('回写任务幂等键冲突后未能读回');
    return mapJobRow(existing);
  }

  async updateKjgxJob(jobId: string, patch: Partial<KjgxWritebackJob>, actor: ActorContext): Promise<KjgxWritebackJob> {
    return this.db.transaction(async tx => {
      const [row] = await tx.select().from(kjgxWritebackJobs).where(eq(kjgxWritebackJobs.id, jobId)).for('update');
      if (!row) throw new NotFoundError(`KJGX job ${jobId} not found`);
      if (!['queued', 'blocked_ota'].includes(row.execution_status)) throw new ConflictError('任务已开始执行或结束');
      return this.writeKjgxJob(row, patch, actor, tx);
    });
  }

  async claimKjgxJob(request: KjgxDispatch, actor: ActorContext): Promise<KjgxWritebackJob | null> {
    return this.db.transaction(async tx => {
      const [row] = await tx.select().from(kjgxWritebackJobs).where(and(
        request.jobId ? eq(kjgxWritebackJobs.id, request.jobId) : undefined,
        eq(kjgxWritebackJobs.execution_status, 'queued'),
        inArray(kjgxWritebackJobs.approval_status, [...dispatchApprovals]),
        lt(kjgxWritebackJobs.attempts, kjgxWritebackJobs.max_attempts),
      )).orderBy(asc(kjgxWritebackJobs.created_at), asc(kjgxWritebackJobs.id))
        .limit(1).for('update', request.jobId ? undefined : { skipLocked: true });
      if (!row) return null;
      return this.writeKjgxJob(row, dispatchPatch(mapJobRow(row), request), actor, tx);
    });
  }

  async finishKjgxJob(jobId: string, receipt: KjgxReceipt, actor: ActorContext): Promise<KjgxWritebackJob> {
    return this.db.transaction(async tx => {
      const [row] = await tx.select().from(kjgxWritebackJobs).where(eq(kjgxWritebackJobs.id, jobId)).for('update');
      if (!row) throw new NotFoundError(`KJGX job ${jobId} not found`);
      const job = mapJobRow(row);
      const patch = completionPatch(job, receipt, actor);
      if (!patch) return job;
      const customerId = checkedKjgxCustomerId(receipt);
      if (customerId) await this.setCustomerKjgxDbId(job.customer_id, customerId, tx);
      return this.writeKjgxJob(row, patch, actor, tx);
    });
  }

  private async writeKjgxJob(previous: typeof kjgxWritebackJobs.$inferSelect, patch: Partial<KjgxWritebackJob>, actor: ActorContext,
    tx: Pick<DbClient, 'update' | 'insert'>): Promise<KjgxWritebackJob> {
    const [row] = await tx
      .update(kjgxWritebackJobs)
      .set({
        approval_status: patch.approval_status,
        approved_by: patch.approved_by,
        approved_at: patch.approved_at ? new Date(patch.approved_at) : undefined,
        execution_status: patch.execution_status,
        assigned_device: patch.assigned_device,
        attempts: patch.attempts,
        stage: patch.stage,
        receipt: patch.receipt as Record<string, unknown> | null | undefined,
      })
      .where(eq(kjgxWritebackJobs.id, previous.id))
      .returning();
    if (!row) throw new NotFoundError(`KJGX job ${previous.id} not found`);
    const updated = mapJobRow(row);
    await tx.insert(auditLogs).values(kjgxAudit(updated, actor, mapJobRow(previous)));
    return updated;
  }

  async listConflicts(status?: string): Promise<SyncConflict[]> {
    const rows = status
      ? await this.db.select().from(syncConflicts).where(eq(syncConflicts.status, status))
      : await this.db.select().from(syncConflicts);
    const nameMap = await this.loadCustomerNameMap(
      rows.filter((c) => c.entity_type === 'customer').map((c) => c.entity_id),
    );
    return rows.map((c) => ({
      id: c.id,
      entity_type: c.entity_type as SyncConflict['entity_type'],
      entity_id: c.entity_id,
      customer_name: c.entity_type === 'customer' ? nameMap.get(c.entity_id) : undefined,
      source_system: c.source_system as SyncConflict['source_system'],
      field_name: c.field_name,
      base_value: c.base_value,
      crm_value: c.crm_value,
      remote_value: c.remote_value,
      remote_etag: c.remote_etag,
      status: c.status as SyncConflict['status'],
      resolved_by: c.resolved_by,
      resolved_at: c.resolved_at?.toISOString() ?? null,
      created_at: c.created_at.toISOString(),
    }));
  }

  async createConflict(
    conflict: Omit<SyncConflict, 'id' | 'created_at' | 'resolved_by' | 'resolved_at'>,
  ): Promise<SyncConflict> {
    const [row] = await this.db
      .insert(syncConflicts)
      .values({
        entity_type: conflict.entity_type,
        entity_id: conflict.entity_id,
        source_system: conflict.source_system,
        field_name: conflict.field_name,
        base_value: conflict.base_value ?? null,
        crm_value: conflict.crm_value ?? null,
        remote_value: conflict.remote_value ?? null,
        remote_etag: conflict.remote_etag ?? null,
        status: conflict.status,
      })
      .returning();
    return {
      id: row!.id,
      entity_type: row!.entity_type as SyncConflict['entity_type'],
      entity_id: row!.entity_id,
      source_system: row!.source_system as SyncConflict['source_system'],
      field_name: row!.field_name,
      base_value: row!.base_value,
      crm_value: row!.crm_value,
      remote_value: row!.remote_value,
      remote_etag: row!.remote_etag,
      status: row!.status as SyncConflict['status'],
      resolved_by: row!.resolved_by,
      resolved_at: row!.resolved_at?.toISOString() ?? null,
      created_at: row!.created_at.toISOString(),
    };
  }

  async resolveConflict(conflictId: string, input: ResolveConflictInput, actor: ActorContext): Promise<SyncConflict> {
    return this.db.transaction(async tx => {
      const [row] = await tx.select().from(syncConflicts).where(eq(syncConflicts.id, conflictId)).for('update');
      if (!row) throw new NotFoundError('找不到此冲突');
      if (row.status !== 'open') throw new ConflictError('冲突已处理，请刷新列表');
      const cf: SyncConflict = { ...row, status: 'open', entity_type: row.entity_type as SyncConflict['entity_type'],
        source_system: row.source_system as SyncConflict['source_system'], created_at: row.created_at.toISOString(), resolved_at: null };
      const [customer] = await tx.select().from(customers).where(eq(customers.id, cf.entity_id)).for('update');
      if (!customer) throw new NotFoundError('没有可核对的客户');
      const links = await tx.select().from(externalLinks).where(and(eq(externalLinks.customer_id, cf.entity_id),
        eq(externalLinks.system, cf.source_system))).for('update');
      const others = await tx.select({id: syncConflicts.id}).from(syncConflicts).where(and(
        eq(syncConflicts.entity_id, cf.entity_id), eq(syncConflicts.source_system, cf.source_system),
        eq(syncConflicts.status, 'open'), ne(syncConflicts.id, cf.id))).limit(1);
      const { resolved, patch, chosen, binding } = contactDecision(cf, mapCustomerRow(customer), input,
        links.map(l => ({...l, sync_status: l.sync_status as ExternalLink['sync_status']})), others.length > 0);
      const ts = new Date();
      if (Object.keys(patch).length) {
        await tx.update(customers).set({ ...patch, version: customer.version + 1, updated_at: ts }).where(eq(customers.id, customer.id));
      }
      if (binding && links[0]) await tx.update(externalLinks).set({ ...binding, updated_at: ts }).where(eq(externalLinks.id, links[0].id));
      await tx.update(syncConflicts).set({ status: resolved, resolved_by: actor.actorId, resolved_at: ts }).where(eq(syncConflicts.id, cf.id));
      const result = { ...cf, status: resolved, resolved_by: actor.actorId, resolved_at: ts.toISOString() };
      await tx.insert(auditLogs).values(decisionAudit(result, chosen, actor));
      return result;
    });
  }

  async listStaging(status?: string): Promise<ImportStagingItem[]> {
    const rows = status
      ? await this.db.select().from(importStaging).where(eq(importStaging.status, status))
      : await this.db.select().from(importStaging);
    return rows.map((s) => ({
      id: s.id,
      batch_id: s.batch_id,
      source_kind: s.source_kind as ImportStagingItem['source_kind'],
      source_ref: s.source_ref,
      raw_payload: s.raw_payload,
      normalized_draft: s.normalized_draft,
      matched_customer_id: s.matched_customer_id,
      match_reason: s.match_reason,
      validation_warnings: s.validation_warnings ?? [],
      status: s.status as ImportStagingItem['status'],
      reviewed_by: s.reviewed_by,
      reviewed_at: s.reviewed_at?.toISOString() ?? null,
      created_by_actor: s.created_by_actor,
      created_at: s.created_at.toISOString(),
    }));
  }

  async stageImportDraft(
    input: {
      batch_id?: string;
      source_kind: ImportStagingItem['source_kind'];
      source_ref?: string | null;
      raw_payload?: Record<string, unknown>;
      normalized_draft: Record<string, unknown>;
      validation_warnings?: string[];
    },
    actor: ActorContext,
  ): Promise<ImportStagingItem> {
    const phone = normalizePhone(String(input.normalized_draft.primary_phone ?? input.normalized_draft.phone ?? ''));
    return this.db.transaction(async tx => {
      if (input.batch_id && input.source_ref?.startsWith('crm2:row:')) {
        await requestLock(tx, JSON.stringify(['stage',actor.actorId,input.source_kind,input.batch_id,input.source_ref]));
        const [prior] = await tx.select().from(importStaging).where(and(eq(importStaging.created_by_actor,actor.actorId),
          eq(importStaging.source_kind,input.source_kind),eq(importStaging.batch_id,input.batch_id),
          eq(importStaging.source_ref,input.source_ref))).limit(1);
        if (prior) return repeatDraft(stagingView(prior),input);
      }
      const matches = phone ? await tx.select({id:customers.id,name:customers.name}).from(customers)
        .where(and(eq(customers.status,'active'),isNull(customers.deleted_at),importPhoneMatch(phone))).limit(2) : [];
      const name = String(input.normalized_draft.name ?? '').trim();
      const similar = !matches.length && name ? await tx.select({id:customers.id}).from(customers).where(and(
        eq(customers.status,'active'),isNull(customers.deleted_at),eq(customers.name,name))).limit(1) : [];
      const [row] = await tx.insert(importStaging).values({
        batch_id: input.batch_id ?? 'batch-' + nowIso().slice(0, 10), source_kind: input.source_kind,
        source_ref: input.source_ref ?? null, raw_payload: input.raw_payload ?? {},
        normalized_draft: input.normalized_draft, created_by_actor: actor.actorId,
        ...reviewMatch(input,matches,similar.length > 0),
      }).returning();
      const item = stagingView(row!);
      await tx.insert(auditLogs).values({
        actor_type: actor.actorType, actor_id: actor.actorId, entity_type: 'import_staging', entity_id: item.id,
        action: '暂存导入草稿', after_state: { match_reason: item.match_reason }, metadata: { batch_id: item.batch_id },
      });
      return item;
    });
  }

  async commitStaging(stagingId: string, actor: ActorContext) {
    return this.db.transaction(async tx => {
      const [row] = await tx.select().from(importStaging).where(eq(importStaging.id, stagingId)).for('update');
      if (!row) throw new NotFoundError('找不到导入草稿');
      if (row.status !== 'pending_review') {
        if (row.matched_customer_id && (row.status === 'merged' || row.status === 'committed')) {
          const [prior] = await tx.select().from(customers).where(and(eq(customers.id, row.matched_customer_id),
            eq(customers.status, 'active'), isNull(customers.deleted_at)));
          if (prior) return { staging: stagingView(row), customer: mapCustomerRow(prior) };
        }
        throw new ConflictError('草稿已审结，请核对原记录');
      }
      const item = stagingView(row);
      const draft = item.normalized_draft;
      const phone = customerFromDraft(item).primary_phone ?? '';
      if (phone) await requestLock(tx, 'import-phone:' + phone);
      const matches = phone ? await tx.select().from(customers).where(and(
        importPhoneMatch(phone), eq(customers.status, 'active'),
        isNull(customers.deleted_at))).limit(2).for('update') : [];
      const matched = confirmedMatch(item, matches.map(mapCustomerRow));
      let customer = matched;
      if (!customer) {
        const input = customerFromDraft(item);
        const [inserted] = await tx.insert(customers).values({
          name: input.name, gender: input.gender, birthday: input.birthday, birthday_source: input.birthday_source,
          primary_phone: input.primary_phone, address: input.address, source_type: input.source_type,
          phones: phone ? [{value:phone,label:phoneKind(phone),is_primary:true}] : [],
          field_provenance: { created_by: actor.actorId, import_staging_id: item.id },
        }).returning();
        customer = mapCustomerRow(inserted!);
        await tx.insert(auditLogs).values({actor_type: actor.actorType, actor_id: actor.actorId,
          entity_type: 'customer', entity_id: customer.id, action: '从导入草稿新建客户',
          after_state: { source_type: customer.source_type }, metadata: { staging_id: item.id }});
      }
      const note = typeof draft.note === 'string' && draft.note.trim()
        ? timelineEntry(crypto.randomUUID(), customer.id, draft.note.trim(), actor) : undefined;
      if (note) await tx.insert(interactions).values({ ...note, occurred_at: new Date(note.occurred_at), created_at: new Date(note.created_at) });
      const [updated] = await tx.update(importStaging).set({ status: matched ? 'merged' : 'committed',
        matched_customer_id: customer.id, reviewed_by: actor.actorId, reviewed_at: new Date() })
        .where(eq(importStaging.id, stagingId)).returning();
      const staging = stagingView(updated!);
      await tx.insert(auditLogs).values(stagingAudit(staging, actor, note?.id));
      return { staging, customer };
    });
  }

  async rejectStaging(stagingId: string, actor: ActorContext): Promise<ImportStagingItem> {
    return this.db.transaction(async tx => {
      const [row] = await tx.select().from(importStaging).where(eq(importStaging.id, stagingId)).for('update');
      if (!row) throw new NotFoundError('找不到导入草稿');
      if (row.status !== 'pending_review') throw new ConflictError('草稿已审结，请核对原记录');
      const [updated] = await tx.update(importStaging).set({ status: 'rejected', reviewed_by: actor.actorId, reviewed_at: new Date() })
        .where(eq(importStaging.id, stagingId)).returning();
      const staging = stagingView(updated!);
      await tx.insert(auditLogs).values(stagingAudit(staging, actor));
      return staging;
    });
  }

  private decryptId(encrypted: Buffer | null): string | null {
    if (!encrypted) return null;
    try {
      return this.vault.decrypt(Buffer.from(encrypted));
    } catch {
      // Legacy customer records can have been sealed with a different vault key.
      return null;
    }
  }

  async getDecryptedIdMap(customerIds: string[]): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    const uniq = Array.from(new Set(customerIds.filter(Boolean)));
    if (uniq.length === 0) return out;
    const rows = await this.db
      .select({ id: customers.id, id_no_encrypted: customers.id_no_encrypted })
      .from(customers)
      .where(inArray(customers.id, uniq));
    for (const row of rows) {
      const idNo = this.decryptId(row.id_no_encrypted);
      if (idNo !== null) out.set(row.id, idNo);
    }
    return out;
  }

  async listPoliciesByCustomerIds(customerIds: string[]): Promise<Map<string, Policy[]>> {
    const out = new Map<string, Policy[]>();
    const uniq = Array.from(new Set(customerIds.filter(Boolean)));
    if (uniq.length === 0) return out;
    const rows = await this.db.select().from(policies).where(inArray(policies.customer_id, uniq));
    for (const r of rows) {
      const mapped = mapPolicyRow(r);
      const arr = out.get(mapped.customer_id);
      if (arr) arr.push(mapped);
      else out.set(mapped.customer_id, [mapped]);
    }
    return out;
  }

  async listRecentInteractionsByCustomerIds(
    customerIds: string[],
    perCustomer = 3,
    excludeLocalOnly = false,
  ): Promise<Map<string, Interaction[]>> {
    const out = new Map<string, Interaction[]>();
    const uniq = Array.from(new Set(customerIds.filter(Boolean)));
    if (uniq.length === 0 || perCustomer <= 0) return out;
    const rows = await this.db
      .select()
      .from(interactions)
      .where(and(inArray(interactions.customer_id, uniq), excludeLocalOnly ? eq(interactions.external_sync_allowed, true) : undefined))
      .orderBy(desc(interactions.occurred_at));
    for (const r of rows) {
      const mapped = mapInteractionRow(r);
      const arr = out.get(mapped.customer_id);
      if (!arr) {
        out.set(mapped.customer_id, [mapped]);
      } else if (arr.length < perCustomer) {
        arr.push(mapped);
      }
    }
    return out;
  }

  async listAuditLogs(limit = 30): Promise<AuditLogEntry[]> {
    const rows = await this.db.select().from(auditLogs).orderBy(desc(auditLogs.created_at)).limit(limit);
    return rows.map((a) => ({
      id: a.id,
      actor_type: a.actor_type as AuditLogEntry['actor_type'],
      actor_id: a.actor_id,
      entity_type: a.entity_type,
      entity_id: a.entity_id,
      action: a.action,
      before_state: a.before_state,
      after_state: a.after_state,
      metadata: a.metadata ?? {},
      created_at: a.created_at.toISOString(),
    }));
  }

  async appendAudit(entry: Omit<AuditLogEntry, 'id' | 'created_at'>): Promise<AuditLogEntry> {
    const [row] = await this.db
      .insert(auditLogs)
      .values({
        actor_type: entry.actor_type,
        actor_id: entry.actor_id,
        entity_type: entry.entity_type,
        entity_id: entry.entity_id ?? null,
        action: entry.action,
        before_state: entry.before_state ?? null,
        after_state: entry.after_state ?? null,
        metadata: entry.metadata ?? {},
      })
      .returning();
    return {
      id: row!.id,
      actor_type: row!.actor_type as AuditLogEntry['actor_type'],
      actor_id: row!.actor_id,
      entity_type: row!.entity_type,
      entity_id: row!.entity_id,
      action: row!.action,
      before_state: row!.before_state,
      after_state: row!.after_state,
      metadata: row!.metadata ?? {},
      created_at: row!.created_at.toISOString(),
    };
  }

  async saveKjgxSession(input: {
    accesstoken: string;
    empNoAES: string;
    empNo?: string;
    empName?: string;
    devicesn: string;
    source: 'server_login' | 'pixel_heartbeat';
  }): Promise<void> {
    await this.ensureKjgxSessionsTable();
    const payload = JSON.stringify({
      accesstoken: input.accesstoken,
      empNoAES: input.empNoAES,
      ...(input.empNo ? { empNo: input.empNo } : {}),
    });
    const encrypted = this.vault.encryptSecret(payload);
    const prefix = input.empNo ? input.empNo.slice(0, 4) : null;
    const empName = input.empName ?? null;
    await this.db
      .insert(kjgxSessions)
      .values({
        id: 'default',
        session_encrypted: encrypted,
        devicesn: input.devicesn,
        emp_no_prefix: prefix,
        emp_name: empName,
        source: input.source,
        updated_at: new Date(),
      })
      .onConflictDoUpdate({
        target: kjgxSessions.id,
        set: {
          session_encrypted: encrypted,
          devicesn: input.devicesn,
          emp_no_prefix: prefix ?? sql`${kjgxSessions.emp_no_prefix}`,
          emp_name: empName ?? sql`${kjgxSessions.emp_name}`,
          source: input.source,
          updated_at: new Date(),
        },
      });
  }

  async loadKjgxSession(): Promise<PersistedKjgxSession | null> {
    await this.ensureKjgxSessionsTable();
    const [row] = await this.db.select().from(kjgxSessions).where(eq(kjgxSessions.id, 'default'));
    if (!row) return null;
    try {
      const parsed = JSON.parse(this.vault.decryptSecret(row.session_encrypted)) as {
        accesstoken: string;
        empNoAES: string;
        empNo?: string;
      };
      return {
        accesstoken: parsed.accesstoken,
        empNoAES: parsed.empNoAES,
        empNo: parsed.empNo,
        empName: row.emp_name ?? undefined,
        devicesn: row.devicesn,
        source: row.source === 'pixel_heartbeat' ? 'pixel_heartbeat' : 'server_login',
        updated_at: row.updated_at.toISOString(),
      };
    } catch {
      return null;
    }
  }

  async clearKjgxSession(): Promise<void> {
    await this.ensureKjgxSessionsTable();
    await this.db.delete(kjgxSessions).where(eq(kjgxSessions.id, 'default'));
  }

  async setCustomerKjgxDbId(customerId: string, kjgxDbCustomerId: string, db: Pick<DbClient, 'update'> = this.db): Promise<void> {
    await db
      .update(customers)
      .set({
        kjgx_db_customer_id: kjgxDbCustomerId,
        version: sql`${customers.version} + 1`,
      })
      .where(and(eq(customers.id, customerId), isNull(customers.deleted_at),
        sql`${customers.kjgx_db_customer_id} IS DISTINCT FROM ${kjgxDbCustomerId}`));
  }

  async getDashboard() {
    const [allCust, allFu, allJobs, openCfs, pendingStg, recentAudit] = await Promise.all([
      this.db.select().from(customers).where(and(eq(customers.status, 'active'), isNull(customers.deleted_at))),
      this.listFollowups(),
      this.listKjgxJobs(),
      this.listConflicts('open'),
      this.listStaging('pending_review'),
      this.listAuditLogs(10),
    ]);
    const nameMap = new Map(allCust.map((c) => [c.id, c.name]));
    return {
      stats: {
        total_customers: allCust.length,
        hnw_customers: allCust.filter((c) => Number(c.total_premium ?? 0) >= 100000).length,
        pending_kjgx_jobs: allJobs.filter((j) => j.approval_status === 'pending_review').length,
        open_conflicts: openCfs.length,
        pending_staging: pendingStg.length,
      },
      followups: allFu.map((f) => ({ ...f, customer_name: nameMap.get(f.customer_id) ?? '-' })),
      pending_jobs: allJobs.slice(0, 5),
      recent_audit: recentAudit,
    };
  }

  async getTodayInsights(): Promise<TodayInsights> {
    return this.db.transaction(async tx => {
      const now = new Date();
      const active = await tx.select({
        id:customers.id,name:customers.name,birthday:customers.birthday,
        primary_phone:customers.primary_phone,version:customers.version,
        visit_priority:customers.visit_priority,total_premium:customers.total_premium,
      }).from(customers).where(and(eq(customers.status,'active'),isNull(customers.deleted_at)));
      const allPolicies = await tx.select({
        customer_id:policies.customer_id,product_name:policies.product_name,effective_date:policies.effective_date,
        annual_premium:policies.annual_premium,policy_status:policies.policy_status,is_orphan_policy:policies.is_orphan_policy,
      }).from(policies).where(isNotNull(policies.effective_date));
      const facts = await postgresFacts(tx,active.map(c => c.id),now);
      return computeTodayInsights(active.map(c => ({...c,total_premium:toNum(c.total_premium)})),
        allPolicies.map(p => ({...p,annual_premium:toNum(p.annual_premium)})),facts,now,this.vault);
    }, {isolationLevel:'repeatable read',accessMode:'read only'});
  }
}
