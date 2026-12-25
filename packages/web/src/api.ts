import type {
  AuditLogEntry,
  Campaign,
  CampaignAttendance,
  CampaignAttendanceInput,
  CampaignListItem,
  CampaignMember,
  CampaignWechatLinkage,
  CreateCampaignInput,
  Customer,
  DeskResponse,
  ExternalLink,
  Followup,
  ImportStagingItem,
  Interaction,
  KjgxWritebackJob,
  Policy,
  SyncConflict,
  UpdateCampaignInput,
  UpdateCampaignLinkageInput,
  WechatAllowedSender,
  WechatGroupMember,
  WechatGroupSession,
  WechatOpportunity,
  WechatOpportunityStatus,
  WechatPromoteInput,
  WechatWatchedGroup,
} from '@insurance-crm/shared';

import { clearTodayCache, discardForbiddenTodayRead, invalidateTodayAfterWrite, todayCacheSession } from './lib/today-cache.js';
export const TOKEN_STORAGE_KEY = 'crm_bearer_token';
export const SESSION_ENDED_EVENT = 'crm:session-ended';

export class ApiUnauthorizedError extends Error {
  constructor(message = '需要访问密钥登录') {
    super(message);
    this.name = 'ApiUnauthorizedError';
  }
}

export class ApiRequestError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly writeState?: 'not_committed',
    public readonly data?: unknown,
  ) {
    super(message);
    this.name = 'ApiRequestError';
  }
}

export function getBearerToken(): string {
  return localStorage.getItem(TOKEN_STORAGE_KEY) ?? '';
}

export function setBearerToken(token: string): void {
  const previous = getBearerToken();
  if (previous && previous !== token.trim()) void clearTodayCache().catch(() => console.warn('此设备无法访问本地缓存'));
  localStorage.setItem(TOKEN_STORAGE_KEY, token.trim());
}

export function clearBearerToken(message?: string): void {
  localStorage.removeItem(TOKEN_STORAGE_KEY);
  void clearTodayCache().catch(() => console.warn('此设备无法访问本地缓存'));
  window.dispatchEvent(new CustomEvent(SESSION_ENDED_EVENT, { detail: message }));
}

export interface DashboardResponse {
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
}

export interface Customer360Response {
  customer: Customer & { id_no?: string | null };
  policies: Policy[];
  interactions: Interaction[];
  interactions_total?: number;
  interactions_truncated?: boolean;
  followups: Followup[];
  call_links?: Array<{interaction_id:string;campaign_id:string;member_id:string;reply:string}>;
  followup_links?: Array<{interaction_id:string;followup_id:string}>;
  campaign_review_links?: Array<{campaign_id:string;member_id:string;interaction_id:string;followup_id:string|null}>;
  interaction_annotations?: Array<{ id: string; interaction_id: string; text: string; created_at: string; recorded_by_actor: string }>;
  external_links: ExternalLink[];
  pending_jobs: KjgxWritebackJob[];
  open_conflicts: SyncConflict[];
}

export interface DeskQueryParams {
  query?: string;
  gender?: string;
  min_age?: number;
  max_age?: number;
  min_premium?: number;
  max_premium?: number;
  address_query?: string;
  call_filter?: string;
  contact_from?: string;
  contact_through?: string;
  view?: string;
  sort_by?: string;
  sort_dir?: string;
  limit?: number;
  offset?: number;
}

export async function req<T>(path: string, init?: RequestInit): Promise<T> {
  const token = getBearerToken();
  const session = todayCacheSession();
  const headers: Record<string, string> = {
    ...(init?.body !== undefined ? { 'content-type': 'application/json' } : {}),
    ...(init?.headers as Record<string, string> | undefined),
  };
  if (token) headers.authorization = `Bearer ${token}`;

  const res = await fetch(path, { ...init, headers });
  if (res.status === 401) {
    const body = await res.json().catch(() => ({}));
    const message = (body as { message?: string }).message ?? '访问密钥无效或未登录';
    if (token && token === getBearerToken() && session === todayCacheSession()) clearBearerToken(message);
    throw new ApiUnauthorizedError(message);
  }
  if (!res.ok) {
    if (res.status === 403 && token && token === getBearerToken()) {
      await discardForbiddenTodayRead(token, session, path, init?.method ?? 'GET')
        .catch(() => console.warn('无法清理此设备受限来源的缓存'));
    }
    const body = await res.json().catch(() => ({}));
    throw new ApiRequestError(
      (body as { message?: string; error?: string }).message ?? `HTTP ${res.status}`,
      res.status,
      body?.write_state === 'not_committed' ? 'not_committed' : undefined,
      body,
    );
  }
  if (token && token === getBearerToken() && init?.method && !['GET', 'HEAD'].includes(init.method.toUpperCase())) {
    await invalidateTodayAfterWrite(token, path, init.method).catch(() => console.warn('设备缓存失效标记未能保存'));
  }
  return res.json() as Promise<T>;
}

export interface IcloudPreviewItem {
  approval_hash: string;
  customer_id: string;
  customer_name: string;
  contact_link_status: string;
  write_gate_status: 'locked_preview_only' | 'enabled';
  privacy_fence_mode?: 'disabled_full_dossier' | string;
  planned_followup_note: string | null;
  sanitized_payload: {
    fullName: string;
    phones: string[];
    birthday: string | null;
    address: string | null;
    company: string | null;
    groupNames: string[];
    idNo?: string | null;
    policyTotal?: number;
    totalPremium?: number | null;
    kjgxCustomerNo?: string | null;
    kjgxTempValue?: number | null;
    kjgxTempLevel?: string | null;
    manualSummary?: string | null;
  };
  diff: {
    toPushToRemote: Record<string, unknown>;
    toPullToCrm: Record<string, unknown>;
    conflicts: Array<{
      field: string;
      baseValue: unknown;
      crmValue: unknown;
      remoteValue: unknown;
    }>;
    inSync: boolean;
  };
  pending_reminders: Array<{
    listName: string;
    category: string;
    title: string;
    dueDate: string | null;
    priority: 'High' | 'None';
    notes: string;
  }>;
}

export interface KjgxWorkerStatusResponse {
  online: boolean;
  pixel_online?: boolean;
  ota_gate_armed: boolean;
  expected_bundle_hash_prefix: string | null;
  execution_mode?: 'direct_khzx_api';
  session_present?: boolean;
  session_source?: 'server_login' | 'pixel_heartbeat' | null;
  session_updated_at?: string | null;
  emp_name?: string | null;
  emp_no_prefix?: string | null;
  credentials_configured?: boolean;
  configured_emp_prefix?: string | null;
  configured_mobile_masked?: string | null;
  h5_gate?: {
    armed: boolean;
    expected_prefix: string | null;
    last_prefix: string | null;
    matched: boolean | null;
    script_count: number | null;
    checked_at: string | null;
  };
  worker: {
    device_id: string;
    app_version: string;
    bundle_hash_prefix: string;
    bundle_hash_matched: boolean;
    executor_ready: boolean;
    last_seen_at: string;
  } | null;
}

export interface KjgxProbeResponse {
  ok: boolean;
  status: number;
  session_expired: boolean;
  code: string;
  message: string;
  emp_name?: string;
  emp_no_prefix?: string;
  branch_code?: string;
  channel?: string;
}

export interface KjgxCaptchaResponse {
  ok: boolean;
  verify_id: string;
  image_data_url: string;
  verify_required: boolean;
}

export interface KjgxLoginResponse {
  ok: boolean;
  msgcode: string;
  message: string;
  needs_captcha?: boolean;
  needs_sms?: boolean;
  emp_name?: string | null;
  emp_no_prefix?: string | null;
  session_present?: boolean;
}

export interface SyncStatusResponse {
  configured: boolean;
  ok?: boolean;
  error?: string;
  macserver_dependency: boolean;
  shortcut_sync_available: boolean;
  write_enabled?: boolean;
  bridge?: {
    status: string;
    engine: string;
    authenticated: boolean;
    trusted: boolean;
    active_lists_count: number;
    write_enabled: boolean;
    cookie_min_remaining_days: number | null;
    hsa_trust_remaining_days: number | null;
    error?: string;
  };
  active_lists?: Array<{
    list_id: string;
    title: string;
    color?: string | null;
    count: number;
    metadata_count?: number;
    total_count?: number | null;
    completed_count?: number | null;
    count_source?: string;
    count_error?: string;
  }>;
  contacts?: {
    contacts_write_enabled: boolean;
    reminders_write_enabled: boolean;
    carddav_connected: boolean;
    privacy_fence_mode?: string;
    transport_mode: string;
  };
  auto_sync?: {
    enabled: boolean;
    interval_sec: number;
    last_run_at: string | null;
    last_result: {
      pushed: number;
      updated: number;
      pulled_completed: number;
      errors: string[];
    } | null;
  };
}

export function isStructuredSyncStatus(value: unknown): value is SyncStatusResponse {
  return Boolean(value && typeof value === 'object' && typeof (value as { configured?: unknown }).configured === 'boolean');
}

export const api = {
  getDashboard: () => req<DashboardResponse>('api/v1/dashboard'),
  searchCustomers: (params?: {
    query?: string;
    min_premium?: number;
    has_quality_flag?: boolean;
    limit?: number;
  }) => {
    const sp = new URLSearchParams();
    if (params?.query) sp.set('query', params.query);
    if (params?.min_premium != null) sp.set('min_premium', String(params.min_premium));
    if (params?.has_quality_flag) sp.set('has_quality_flag', 'true');
    sp.set('limit', String(params?.limit ?? 100));
    const q = sp.toString();
    return req<{ customers: Customer[]; total: number; truncated: boolean }>(`api/v1/customers${q ? `?${q}` : ''}`);
  },
  getCustomer360: (id: string, includeInteractionId?:string, signal?:AbortSignal, interactionOffset?:number, interactionLimit?:number) => {
    const sp = new URLSearchParams();
    if (includeInteractionId) sp.set('include_interaction_id', includeInteractionId);
    if (interactionOffset !== undefined) sp.set('interaction_offset', String(interactionOffset));
    if (interactionLimit !== undefined) sp.set('interaction_limit', String(interactionLimit));
    const query = sp.toString();
    return req<Customer360Response>(`api/v1/customers/${id}${query ? `?${query}` : ''}`, {signal});
  },
  getDeskCustomers: (p: DeskQueryParams) => {
    const sp = new URLSearchParams();
    for (const [k, v] of Object.entries(p)) {
      if (v !== undefined && v !== '') sp.set(k, String(v));
    }
    return req<DeskResponse>(`api/v1/desk/customers?${sp.toString()}`);
  },
  logCall: (id: string, outcome: 'no_answer' | 'rejected' | 'invited', summary: string, keepalive = false) =>
    req(`api/v1/customers/${id}/interactions`, {
      method: 'POST',
      body: JSON.stringify({ channel: 'phone', outcome, summary }),
      keepalive,
    }),
  deleteInteraction: (id: string) =>
    req<{ deleted: true; customer_id: string }>(`api/v1/interactions/${id}`, {
      method: 'DELETE',
    }),
  updateCustomer: (
    id: string,
    body: {
      expected_version: number;
      tags?:string[];
      primary_phone?: string | null;
      shared_phone?: import('@insurance-crm/shared').SharedPhone;
      birthday_source?: Customer['birthday_source'];
      address?: string | null;
      birthday?: string | null;
      rapport_tag?: Customer['rapport_tag'];
      crm_only?: boolean;
      enqueue_kjgx_writeback?: boolean;
    },
  ) => req<Customer>(`api/v1/customers/${id}`, { method: 'PATCH', body: JSON.stringify(body) }),
  deleteCustomer: (id: string) =>
    req<{ deleted: true; id: string }>(`api/v1/customers/${id}`, {
      method: 'DELETE',
    }),
  logInteraction: (
    id: string,
    body: {
      channel: Interaction['channel'];
      outcome: Interaction['outcome'];
      summary: string;
      followup_title?: string;
      enqueue_kjgx_visit?: boolean;
      occurred_at?: string;
      source_call_id?: string;
      request_id?: string;
      crm_only?: boolean;
      campaign_id?: string | null;
    },
  ) => req<{ interaction: Interaction }>(`api/v1/customers/${id}/interactions`, { method: 'POST', body: JSON.stringify(body) }),
  annotateCall: (id: string, request_id: string, text: string, customer_id?:string) =>
    req<{ id: string; interaction_id: string; text: string }>(`api/v1/interactions/${id}/annotations`, { method: 'POST', body: JSON.stringify({ request_id, text, customer_id }) }),
  reviewMember: (id: string, customerId: string, body: {request_id: string; expected_updated_at: string; quote?: string; judgment?: string; followup_id?: string; stage?:'round2_qualified'|'nurture'|'closed'}) =>
    req<{ interaction_id: string; followup_id: string | null; member: CampaignMember }>(`api/v1/campaigns/${id}/members/${customerId}/reviews`, { method: 'POST', body: JSON.stringify(body) }),
  getCampaigns: () => req<CampaignListItem[]>('api/v1/campaigns'),
  createCampaign: (body: CreateCampaignInput) =>
    req<Campaign>('api/v1/campaigns', { method: 'POST', body: JSON.stringify(body) }),
  updateCampaign: (id: string, body: UpdateCampaignInput) =>
    req<Campaign>(`api/v1/campaigns/${id}`, { method: 'PATCH', body: JSON.stringify(body) }),
  saveCampaignMember: (
    id: string,
    body: {
      customer_id: string;
      expected_updated_at: string | null;
      expected_campaign_updated_at?: string;
      invite_reply?: CampaignMember['invite_reply'];
      notified_at?: string | null;
      stage?: CampaignMember['stage'];
      invite_result?: string | null;
    },
  ) => req<CampaignMember>(`api/v1/campaigns/${id}/members`, { method: 'POST', body: JSON.stringify(body) }),
  saveCampaignAttendance: (id: string, customerId: string, body: CampaignAttendanceInput) =>
    req<CampaignAttendance>(`api/v1/campaigns/${id}/members/${customerId}/attendance`, {
      method: 'PUT',
      body: JSON.stringify(body),
    }),
  getKjgxJobs: () => req<KjgxWritebackJob[]>('api/v1/kjgx/jobs'),
  getKjgxWorkerStatus: () => req<KjgxWorkerStatusResponse>('api/v1/kjgx/worker/status'),
  probeKjgxWorker: () => req<KjgxProbeResponse>('api/v1/kjgx/worker/probe', { method: 'POST', body: '{}' }),
  checkKjgxH5Gate: () =>
    req<{ ok: boolean; armed: boolean; hash: string; prefix: string; matched: boolean; script_count: number; checked_at: string }>(
      'api/v1/kjgx/worker/h5-check',
      { method: 'POST', body: '{}' },
    ),
  getKjgxCaptcha: (empNo?: string) =>
    req<KjgxCaptchaResponse>('api/v1/kjgx/auth/captcha', {
      method: 'POST',
      body: JSON.stringify(empNo ? { empNo } : {}),
    }),
  sendKjgxSms: (empNo?: string) =>
    req<{ ok: boolean; code: string; message: string }>('api/v1/kjgx/auth/sms', {
      method: 'POST',
      body: JSON.stringify(empNo ? { empNo } : {}),
    }),
  loginKjgx: async (body: {
    empNo?: string;
    password?: string;
    verifyId?: string;
    verifyCode?: string;
    mobilePhone?: string;
    smsCode?: string;
  }): Promise<KjgxLoginResponse> => {
    const token = getBearerToken();
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (token) headers.authorization = `Bearer ${token}`;
    const res = await fetch('api/v1/kjgx/auth/login', {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    });
    if (res.status === 401) {
      throw new ApiUnauthorizedError('需要访问密钥登录');
    }
    const data = (await res.json()) as Partial<KjgxLoginResponse> & { error?: string };
    if (!res.ok) {
      return {
        ok: false,
        msgcode: data.msgcode ?? String(res.status),
        message: data.message ?? data.error ?? '登录失败',
        needs_captcha: data.needs_captcha,
        needs_sms: data.needs_sms,
      };
    }
    return data as KjgxLoginResponse;
  },
  logoutKjgx: () => req<{ ok: boolean; session_present: boolean }>('api/v1/kjgx/auth/logout', { method: 'POST', body: '{}' }),
  approveKjgxJob: (id: string) => req<KjgxWritebackJob>(`api/v1/kjgx/jobs/${id}/approve`, { method: 'POST', body: '{}' }),
  rejectKjgxJob: (id: string) => req<KjgxWritebackJob>(`api/v1/kjgx/jobs/${id}/reject`, { method: 'POST', body: '{}' }),
  executeKjgxJob: (id: string, dryRun = false) =>
    req<{ ok: boolean; dry_run: boolean; job: KjgxWritebackJob; receipt?: Record<string, unknown> }>(
      `api/v1/kjgx/jobs/${id}/execute`,
      { method: 'POST', body: JSON.stringify({ dryRun }) },
    ),
  getConflicts: () => req<SyncConflict[]>('api/v1/sync/conflicts'),
  resolveConflict: (id: string, resolution: 'keep_crm' | 'take_remote') =>
    req<SyncConflict>(`api/v1/sync/conflicts/${id}/resolve`, {
      method: 'POST',
      body: JSON.stringify({ resolution }),
    }),
  previewIcloudSync: (params?: {
    customer_id?: string;
    query?: string;
    min_premium?: number;
    only_with_phone?: boolean;
    has_manual_summary?: boolean;
    limit?: number;
    offset?: number;
  }) => {
    const sp = new URLSearchParams();
    if (params?.customer_id) sp.set('customer_id', params.customer_id);
    if (params?.query) sp.set('query', params.query);
    if (params?.min_premium != null) sp.set('min_premium', String(params.min_premium));
    if (params?.only_with_phone) sp.set('only_with_phone', 'true');
    if (params?.has_manual_summary) sp.set('has_manual_summary', 'true');
    sp.set('limit', String(params?.limit ?? 10));
    if (params?.offset) sp.set('offset', String(params.offset));
    return req<IcloudPreviewItem[]>(`api/v1/sync/icloud/preview?${sp.toString()}`);
  },
  applyIcloudSync: (body: {
    approved_previews?: Record<string,string>;
    customer_id?: string;
    customer_ids?: string[];
    create_missing?: boolean;
    limit?: number;
    include_reminders?: boolean;
  }) =>
    req<{
      mode: string;
      created_customers?: string[];
      pushed_customers: string[];
      pulled_customers: string[];
      created_conflicts: string[];
      skipped_unmatched?: string[];
      reminders_sync?: {
        ok: boolean;
        mode: string;
        pushed: number;
        updated: number;
        pulled_completed: number;
        errors: string[];
      };
    }>('api/v1/sync/icloud/apply', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  getSyncStatus: async (signal?: AbortSignal): Promise<SyncStatusResponse> => {
    try {
      return await req<SyncStatusResponse>('api/v1/sync/reminders/status', { signal });
    } catch (err) {
      // Preserve independent Contacts and auto_sync diagnostics when only the Reminders bridge returns 502.
      if (err instanceof ApiRequestError && err.status === 502 && isStructuredSyncStatus(err.data)) {
        return err.data;
      }
      throw err;
    }
  },
  syncRemindersNow: () =>
    req<{
      ok: boolean;
      mode: string;
      pushed: number;
      updated: number;
      pulled_completed: number;
      errors: string[];
    }>('api/v1/sync/reminders/sync', {
      method: 'POST',
      body: '{}',
    }),
  previewGoogleContacts: (params?: { customer_id?: string; query?: string; limit?: number }) => {
    const sp = new URLSearchParams();
    if (params?.customer_id) sp.set('customer_id', params.customer_id);
    if (params?.query) sp.set('query', params.query);
    if (params?.limit) sp.set('limit', String(params.limit));
    const qs = sp.toString();
    return req<
      Array<{
        customer_id: string;
        customer_name: string;
        phone: string | null;
        has_id_no: boolean;
        target_group: string;
        match_status: 'linked' | 'phone_unique' | 'phone_ambiguous' | 'new' | 'offline_preview';
        matched_resource_name: string | null;
        write_gate_status: 'enabled' | 'locked_preview_only';
        planned_v14_note: string;
      }>
    >(`api/v1/google/contacts/preview${qs ? `?${qs}` : ''}`);
  },
  syncGoogleContact: (body: { customer_id: string; create_missing?: boolean }) =>
    req<{
      action: 'created' | 'updated';
      customer_id: string;
      resource_name: string;
      group: string;
      readback_verified: boolean;
      readback_mismatches: string[];
    }>('api/v1/google/contacts/sync', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  listGoogleCalendarEvents: (params?: {
    calendar?: 'work' | 'birthday';
    time_min?: string;
    time_max?: string;
    limit?: number;
  }) => {
    const sp = new URLSearchParams();
    if (params?.calendar) sp.set('calendar', params.calendar);
    if (params?.time_min) sp.set('time_min', params.time_min);
    if (params?.time_max) sp.set('time_max', params.time_max);
    if (params?.limit) sp.set('limit', String(params.limit));
    const qs = sp.toString();
    return req<{
      calendar_id: string;
      calendar_name: string;
      events: Array<{
        id: string;
        summary?: string;
        location?: string;
        start?: { dateTime?: string; date?: string };
        end?: { dateTime?: string; date?: string };
      }>;
    }>(`api/v1/google/calendar/events${qs ? `?${qs}` : ''}`);
  },
  syncGoogleTasks: (body?: { followup_id?: string }) =>
    req<{
      pushed: number;
      recovered: number;
      updated: number;
      pulled_completed: number;
      skipped_user_deleted: number;
      errors: string[];
    }>('api/v1/google/tasks/sync', {
      method: 'POST',
      body: JSON.stringify(body ?? {}),
    }),
  getCallRecordingStatus: () =>
    req<{
      asr_enabled: boolean;
      asr_engine: string | null;
      asr_error: string | null;
      providers: Array<{ id: string; label: string }>;
      default_provider: string | null;
      google_contacts_enabled: boolean;
      google_tasks_enabled: boolean;
    }>('api/v1/call-recording/status'),
  analyzeCallRecording: (body: {
    filename?: string;
    file_last_modified_ms?: number;
    audio_base64?: string;
    transcript?: string;
    customer_id?: string;
    occurred_at?: string;
    provider?: string;
  }) =>
    req<{
      source_call_id: string;
      transcript: string;
      duration_sec: number | null;
      asr_engine: string | null;
      provider_used: string;
      parsed_meta: {
        filename: string;
        phone: string | null;
        contact_name: string | null;
        occurred_at: string;
        time_source: 'filename' | 'file_mtime' | 'now';
      };
      matched_customer: { id: string; name: string; primary_phone: string | null } | null;
      candidate_customers: Array<{ id: string; name: string; primary_phone: string | null }>;
      active_campaigns: Array<{ id: string; name: string; event_date: string | null; updated_at: string }>;
      draft: {
        outcome: 'connected' | 'invited' | 'rejected' | 'no_answer';
        summary: string;
        policy_clues: string[];
        objections_or_facts: string[];
        campaign_replies: Array<{
          campaign_id: string;
          campaign_name?: string;
          reply: 'invited' | 'accepted' | 'tentative' | 'declined' | 'withdrawn';
          reason?: string;
        }>;
        suggested_followup: {
          title: string;
          action_type: 'call' | 'invite' | 'visit' | 'policy_review' | 'birthday' | 'other';
          due_at?: string | null;
        } | null;
        questions: string[];
      };
    }>('api/v1/call-recording/analyze', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  commitCallRecording: (body: {
    request_id: string;
    customer_id: string;
    source_call_id: string;
    occurred_at: string;
    outcome: 'connected' | 'invited' | 'rejected' | 'no_answer';
    summary: string;
    policy_clues: string[];
    objections_or_facts: string[];
    members: Array<{
      campaign_id: string;
      expected_updated_at: string | null;
      reply: 'invited' | 'accepted' | 'tentative' | 'declined' | 'withdrawn';
    }>;
    next?: {
      kind: 'new';
      title: string;
      action_type: 'call' | 'invite' | 'visit' | 'policy_review' | 'birthday' | 'other';
      due_at?: string | null;
    } | null;
    sync_google_contact: boolean;
    sync_google_task: boolean;
  }) =>
    req<{
      crm_saved: boolean;
      replayed: boolean;
      interaction_id: string;
      followup_id: string | null;
      google_contact: { ok: boolean; action?: string; readback_verified?: boolean; error?: string } | null;
      google_task: { ok: boolean; pushed?: number; error?: string } | null;
    }>('api/v1/call-recording/commit', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  getStaging: () => req<ImportStagingItem[]>('api/v1/staging'),
  commitStaging: (id: string) => req(`api/v1/staging/${id}/commit`, { method: 'POST', body: '{}' }),
  rejectStaging: (id: string) => req(`api/v1/staging/${id}/reject`, { method: 'POST', body: '{}' }),

  getWechatStatus: () =>
    req<{
      configured: boolean;
      doctor: { ok: boolean; checks: Array<{ name: string; ok: boolean; detail?: string }>; error?: string };
      watched_group_count: number;
      pending_opportunity_count: number;
      providers: Array<{ id: string; label: string }>;
      default_provider: string | null;
      google_calendar_enabled: boolean;
      last_auto_scan_at?: string | null;
      last_auto_scan_error?: string | null;
    }>('api/v1/wechat/status'),
  getWechatGroups: () => req<{ groups: WechatGroupSession[]; error?: string }>('api/v1/wechat/groups'),
  getWechatGroupMembers: (chatUsername: string) =>
    req<{ members: WechatGroupMember[]; error?: string }>(
      `api/v1/wechat/groups/${encodeURIComponent(chatUsername)}/members`,
    ),
  setWechatWatchedGroup: (
    chatUsername: string,
    body: { chat_name: string; enabled: boolean; allowed_senders?: WechatAllowedSender[] },
  ) =>
    req<WechatWatchedGroup>(`api/v1/wechat/groups/${encodeURIComponent(chatUsername)}`, {
      method: 'PUT',
      body: JSON.stringify(body),
    }),
  getWechatOpportunities: (status?: WechatOpportunityStatus) =>
    req<{ opportunities: WechatOpportunity[] }>(
      status ? `api/v1/wechat/opportunities?status=${encodeURIComponent(status)}` : 'api/v1/wechat/opportunities',
    ),
  scanWechatGroups: (body: {
    chat_username?: string;
    lookback_hours?: number;
    provider?: string;
    force_full_lookback?: boolean;
  } = {}) =>
    req<{
      scanned_groups: Array<{
        chat_username: string;
        chat_name: string;
        messages_in_window: number;
        new_count: number;
        skipped_duplicates: number;
      }>;
      new_opportunities: number;
      skipped_duplicates: number;
      warnings: string[];
      opportunities: WechatOpportunity[];
    }>('api/v1/wechat/scan', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  promoteWechatOpportunity: (id: string, body: WechatPromoteInput) =>
    req<{
      opportunity: WechatOpportunity;
      campaign_id: string;
      campaign_name: string;
      members_added: number;
      replayed: boolean;
      calendar_sync_status: string | null;
      calendar_warning: string | null;
    }>(`api/v1/wechat/opportunities/${encodeURIComponent(id)}/promote`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  dismissWechatOpportunity: (id: string) =>
    req<WechatOpportunity>(`api/v1/wechat/opportunities/${encodeURIComponent(id)}/dismiss`, {
      method: 'POST',
      body: '{}',
    }),
  restoreWechatOpportunity: (id: string) =>
    req<WechatOpportunity>(`api/v1/wechat/opportunities/${encodeURIComponent(id)}/restore`, {
      method: 'POST',
      body: '{}',
    }),
  getCampaignWechatLinkage: (campaignId: string) =>
    req<{ linkage: CampaignWechatLinkage | null }>(
      `api/v1/wechat/campaigns/${encodeURIComponent(campaignId)}/linkage`,
    ),
  updateCampaignWechatLinkage: (campaignId: string, body: UpdateCampaignLinkageInput) =>
    req<{ linkage: CampaignWechatLinkage }>(
      `api/v1/wechat/campaigns/${encodeURIComponent(campaignId)}/linkage`,
      {
        method: 'PUT',
        body: JSON.stringify(body),
      },
    ),
  syncCampaignWechatCalendar: (campaignId: string, body: { request_id: string; location?: string | null }) =>
    req<{ linkage: CampaignWechatLinkage; calendar_event_id: string | null; attendee_count: number }>(
      `api/v1/wechat/campaigns/${encodeURIComponent(campaignId)}/sync-calendar`,
      {
        method: 'POST',
        body: JSON.stringify(body),
      },
    ),
};
