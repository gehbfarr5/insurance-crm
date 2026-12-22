import crypto from 'node:crypto';
import {
  type Customer,
  type Followup,
  MUSE_REMINDER_LISTS,
  type MuseReminderCategory,
  V14_CALENDAR_NAMES,
  V14_CLIENT_GROUP_NAME,
  type V14AttendeeStatus,
  type V14BusinessType,
  type WriteGuardChannel,
  appendV14CalendarLog,
  assertSafeLockscreenTitle,
  buildV14CompanionReminders,
  extractGroupAttendeeStatusesFromDescription,
  formatV14BirthdayTitle,
  formatV14ContactNote,
  formatV14GroupEventDescription,
  formatV14GroupEventTitle,
  formatV14OneOnOneDescription,
  formatV14OneOnOneTitle,
  mergeV14ContactNote,
  normalizePhone,
  routeReminderCategory,
  stripGroupEventTitlePrefix,
  stripNameCategoryPrefix,
  upsertV14GroupEventAttendee,
  verifyV14ContactReadback,
} from '@insurance-crm/shared';
import { GoogleWriteGuard, type GoogleReadbackEvidence, type GuardedWrite } from './google-write-guard.js';
import { type GoogleWritePilot, GoogleWritePilotDeniedError } from './google-write-pilot.js';
import { type ActorContext, ConflictError, type CrmStore, NotFoundError, ValidationError } from './store.js';

export { GoogleWriteUnknownError } from './google-write-guard.js';

export class GoogleWriteLockedError extends Error {
  readonly code = 'GOOGLE_WRITE_LOCKED';
  constructor(channel: string) {
    super(`Google ${channel} 写入闸门未开启（当前仅允许只读预览，不修改 Google 远端数据）`);
    this.name = 'GoogleWriteLockedError';
  }
}

export interface GoogleSyncOptions {
  clientId?: string;
  clientSecret?: string;
  refreshToken?: string;
  enabled?: boolean;
  contactsWriteEnabled?: boolean;
  calendarWriteEnabled?: boolean;
  tasksWriteEnabled?: boolean;
  workCalendarName?: string;
  birthdayCalendarName?: string;
  clientGroupName?: string;
  contactLookupWithinGroup?: boolean;
  taskListNames?: Readonly<Record<MuseReminderCategory, string>>;
  writeMode?: 'pilot' | 'production';
  writePilot?: GoogleWritePilot;
  fetchImpl?: typeof fetch;
}

interface CalendarWriteInput {
  mode: 'platform_event' | 'one_on_one' | 'birthday';
  eventId?: string;
  requestId?: string;
  expectedEtag?: string;
  cancelled?: boolean;
  startIso?: string;
  endIso?: string;
  location?: string;
  activityName?: string;
  entryRequirement?: string;
  attendees?: Array<{ name: string; phone?: string | null; status: V14AttendeeStatus }>;
  businessType?: V14BusinessType;
  summaryText?: string;
  customerId?: string;
  customerName?: string;
  customerPhone?: string;
  colleagueName?: string;
  purpose?: string;
  nextSteps?: string[];
  logDate?: string;
  logFact?: string;
  solarBirthdayDate?: string;
  createCompanionReminders?: boolean;
}

interface GooglePerson {
  resourceName: string;
  etag?: string;
  metadata?: { sources?: Array<{ type: string; id: string; etag?: string }> };
  names?: Array<{ displayName?: string; familyName?: string; givenName?: string }>;
  phoneNumbers?: Array<{ value?: string; type?: string }>;
  biographies?: Array<{ value?: string; contentType?: string }>;
  birthdays?: Array<{ date?: { year?: number; month?: number; day?: number } }>;
  addresses?: Array<{ formattedValue?: string; type?: string }>;
  memberships?: Array<{ contactGroupMembership?: { contactGroupResourceName?: string } }>;
}

interface GoogleContactGroup {
  resourceName: string;
  name: string;
  groupType?: string;
  memberCount?: number;
  memberResourceNames?: string[];
}

const GOOGLE_CONTACT_FIELDS = 'names,phoneNumbers,biographies,birthdays,addresses,memberships,metadata';

export interface GoogleCalendarInfo {
  id: string;
  summary: string;
  accessRole?: string;
  timeZone?: string;
  primary?: boolean;
}

export interface GoogleCalendarEvent {
  id: string;
  etag?: string;
  status?: string;
  summary?: string;
  description?: string;
  location?: string;
  start?: { dateTime?: string; date?: string; timeZone?: string };
  end?: { dateTime?: string; date?: string; timeZone?: string };
  htmlLink?: string;
}

export interface GoogleTaskList {
  id: string;
  title: string;
}

interface GoogleTaskItem {
  id: string;
  title?: string;
  notes?: string;
  due?: string | null;
  status?: 'needsAction' | 'completed';
  deleted?: boolean;
  updated?: string;
  etag?: string;
}

function splitChineseName(fullName: string): { familyName: string; givenName: string } {
  const clean = stripNameCategoryPrefix(fullName).trim();
  if (!clean) return { familyName: '', givenName: '' };
  const parts = clean.split(/\s+/);
  if (parts.length >= 2) {
    return { familyName: parts[0]!, givenName: parts.slice(1).join(' ') };
  }
  const chars = Array.from(clean);
  if (chars.length >= 2 && /[\u4e00-\u9fff]/.test(clean)) {
    return { familyName: chars[0]!, givenName: chars.slice(1).join('') };
  }
  return { familyName: clean, givenName: '' };
}

function parseIsoBirthday(raw: string | null | undefined): { year: number; month: number; day: number } | null {
  if (!raw || !/^\d{4}-\d{2}-\d{2}$/.test(raw.trim())) return null;
  const [y, m, d] = raw.trim().split('-').map(Number);
  if (!y || !m || !d) return null;
  return { year: y, month: m, day: d };
}

function sha256Short(text: string): string {
  return crypto.createHash('sha256').update(text).digest('hex').slice(0, 16);
}

const taskDueDate = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

function googleTaskDue(dueAt: string) {
  return `${taskDueDate.format(new Date(dueAt))}T00:00:00.000Z`;
}

function googleTaskMatches(task: GoogleTaskItem, expected: Pick<GoogleTaskItem, 'title' | 'notes' | 'status' | 'due'>) {
  // Google Tasks stores the due date without the time of day.
  return !task.deleted && task.title === expected.title && (task.notes ?? '') === (expected.notes ?? '') &&
    task.status === expected.status && task.due?.slice(0, 10) === expected.due?.slice(0, 10);
}

function calendarTimeMatches(expected: unknown, actual: GoogleCalendarEvent['start']) {
  if (expected === undefined) return true;
  const value = expected as NonNullable<GoogleCalendarEvent['start']>;
  if (value.date !== undefined) return value.date === actual?.date;
  return Boolean(value.dateTime && actual?.dateTime && Date.parse(value.dateTime) === Date.parse(actual.dateTime));
}

function calendarEventMatches(event: GoogleCalendarEvent, payload: Record<string, unknown>) {
  return event.status !== 'cancelled' && event.summary === payload.summary &&
    (typeof payload.description !== 'string' || event.description === payload.description) &&
    (typeof payload.location !== 'string' || event.location === payload.location) &&
    calendarTimeMatches(payload.start, event.start) && calendarTimeMatches(payload.end, event.end);
}

class GoogleApiError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
  }
}

function isConfirmedRejection(error: unknown): boolean {
  return error instanceof ConflictError ||
    (error instanceof GoogleApiError && [400, 401, 403, 404, 410, 422].includes(error.status));
}

export class GoogleSyncService {
  private readonly clientId: string | null;
  private readonly clientSecret: string | null;
  private readonly refreshToken: string | null;
  private readonly _enabled: boolean;
  private readonly _contactsWriteEnabled: boolean;
  private readonly _calendarWriteEnabled: boolean;
  private readonly _tasksWriteEnabled: boolean;
  private readonly workCalendarName: string;
  private readonly birthdayCalendarName: string;
  private readonly clientGroupName: string;
  private readonly contactLookupWithinGroup: boolean;
  private readonly taskListNames: Readonly<Record<MuseReminderCategory, string>>;
  private readonly writeMode: 'pilot' | 'production';
  private readonly writePilot?: GoogleWritePilot;
  private readonly fetchFn: typeof fetch;

  private cachedAccessToken: string | null = null;
  private cachedAccessTokenExpiresAt = 0;

  constructor(
    private readonly store: CrmStore,
    opts: GoogleSyncOptions = {},
    private readonly writeGuard = new GoogleWriteGuard(),
  ) {
    const clean = (v?: string) => {
      const s = v?.trim() ?? '';
      return s && s !== 'replace-me' ? s : null;
    };
    this.clientId = clean(opts.clientId);
    this.clientSecret = clean(opts.clientSecret);
    this.refreshToken = clean(opts.refreshToken);
    this._enabled = opts.enabled === true;
    this._contactsWriteEnabled = opts.contactsWriteEnabled === true;
    this._calendarWriteEnabled = opts.calendarWriteEnabled === true;
    this._tasksWriteEnabled = opts.tasksWriteEnabled === true;
    this.workCalendarName = opts.workCalendarName?.trim() || V14_CALENDAR_NAMES.work;
    this.birthdayCalendarName = opts.birthdayCalendarName?.trim() || V14_CALENDAR_NAMES.birthday;
    this.clientGroupName = opts.clientGroupName?.trim() || V14_CLIENT_GROUP_NAME;
    this.contactLookupWithinGroup = opts.contactLookupWithinGroup === true;
    this.taskListNames = opts.taskListNames ?? MUSE_REMINDER_LISTS;
    this.writeMode = opts.writeMode === 'production' ? 'production' : 'pilot';
    this.writePilot = opts.writePilot;
    this.fetchFn = opts.fetchImpl ?? fetch;
  }

  get isConfigured(): boolean {
    return Boolean(this.clientId && this.clientSecret && this.refreshToken);
  }

  get enabled(): boolean {
    return this._enabled && this.isConfigured;
  }

  get contactsWriteEnabled(): boolean {
    return this.enabled && this._contactsWriteEnabled;
  }

  get calendarWriteEnabled(): boolean {
    return this.enabled && this._calendarWriteEnabled;
  }

  get tasksWriteEnabled(): boolean {
    return this.enabled && this._tasksWriteEnabled;
  }

  reconcileWriteGuard(
    channel: WriteGuardChannel,
    operationId: string,
    first: GoogleReadbackEvidence,
    second: GoogleReadbackEvidence,
    actor: ActorContext,
  ) {
    const firstObserved = Date.parse(first.observedAt);
    const secondObserved = Date.parse(second.observedAt);
    if (first.receiptId === second.receiptId || !Number.isFinite(firstObserved) ||
        !Number.isFinite(secondObserved) || firstObserved >= secondObserved || secondObserved > Date.now()) {
      throw new ValidationError('需要两次带独立编号、时间递增的读回记录');
    }
    return this.writeGuard.reconcile(channel, operationId, first, second, (verdict) => this.store.appendAudit({
      actor_type: actor.actorType,
      actor_id: actor.actorId,
      entity_type: 'google_write_guard',
      entity_id: null,
      action: 'google_write_reconciled',
      before_state: null,
      after_state: { verdict },
      metadata: { channel, operation_id: operationId, first, second },
    }));
  }

  private async getAccessToken(): Promise<string> {
    if (!this.isConfigured) {
      throw new ValidationError('Google OAuth 凭据未配置（需要 GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET / GOOGLE_REFRESH_TOKEN）');
    }
    if (this.cachedAccessToken && Date.now() < this.cachedAccessTokenExpiresAt) {
      return this.cachedAccessToken;
    }
    const body = new URLSearchParams({
      client_id: this.clientId!,
      client_secret: this.clientSecret!,
      refresh_token: this.refreshToken!,
      grant_type: 'refresh_token',
    });
    const res = await this.fetchFn('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
      signal: AbortSignal.timeout(12_000),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`Google OAuth token refresh failed (HTTP ${res.status}): ${text.slice(0, 200)}`);
    }
    const payload = (await res.json()) as { access_token?: string; expires_in?: number };
    if (!payload.access_token) {
      throw new Error('Google OAuth token response missing access_token');
    }
    this.cachedAccessToken = payload.access_token;
    const ttlSec = Math.max(60, (payload.expires_in ?? 3600) - 60);
    this.cachedAccessTokenExpiresAt = Date.now() + ttlSec * 1000;
    return this.cachedAccessToken;
  }

  private async googleJson<T>(
    url: string,
    init: RequestInit = {},
    timeoutMs = 15_000,
  ): Promise<{ status: number; data: T }> {
    const token = await this.getAccessToken();
    const res = await this.fetchFn(url, {
      ...init,
      headers: {
        authorization: `Bearer ${token}`,
        ...(init.body ? { 'content-type': 'application/json' } : {}),
        ...(init.headers as Record<string, string> | undefined),
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status === 412 || res.status === 409) {
      const txt = await res.text().catch(() => '');
      throw new ConflictError(`Google 远端 ETag 冲突（HTTP ${res.status}），已拒绝强行覆盖：${txt.slice(0, 160)}`);
    }
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      if (res.status === 400 && url.includes(':updateContact?') && /"(?:failedPrecondition|FAILED_PRECONDITION)"/.test(txt)) {
        throw new ConflictError('Google 联系人来源 ETag 已变化，请重新读回后核对');
      }
      throw new GoogleApiError(res.status, `Google API HTTP ${res.status} (${url.split('?')[0]}): ${txt.slice(0, 200)}`);
    }
    if (res.status === 204) {
      return { status: 204, data: {} as T };
    }
    const data = (await res.json()) as T;
    return { status: res.status, data };
  }

  // ==================== Status ====================

  async getStatus() {
    const base = {
      configured: this.isConfigured,
      enabled: this.enabled,
      write_mode: this.writePilot ? 'pilot' as const : this.writeMode,
      write_gates: {
        contacts: this.contactsWriteEnabled,
        calendar: this.calendarWriteEnabled,
        tasks: this.tasksWriteEnabled,
      },
      write_guard: await this.writeGuard.getSnapshot(),
      expected_targets: {
        client_contact_group: this.clientGroupName,
        work_calendar: this.workCalendarName,
        birthday_calendar: this.birthdayCalendarName,
        task_lists: Object.values(this.taskListNames),
      },
    };
    if (!this.isConfigured) {
      return { ...base, live_check: null };
    }

    try {
      const [groups, calendars, taskLists] = await Promise.all([
        this.listContactGroups(),
        this.listCalendars(),
        this.listTaskLists(),
      ]);
      const clientGroup = groups.find((g) => g.name === this.clientGroupName) ?? null;
      const workCal = calendars.find((c) => c.summary === this.workCalendarName) ?? null;
      const birthdayCal = calendars.find((c) => c.summary === this.birthdayCalendarName) ?? null;
      const matchedLists = Object.values(this.taskListNames).map((name) => {
        const hit = taskLists.find((l) => l.title === name);
        return { name, found: Boolean(hit), id: hit?.id ?? null };
      });
      return {
        ...base,
        live_check: {
          ok: true,
          client_group: clientGroup ? { resourceName: clientGroup.resourceName, name: clientGroup.name } : null,
          work_calendar: workCal ? { id: workCal.id, summary: workCal.summary } : null,
          birthday_calendar: birthdayCal ? { id: birthdayCal.id, summary: birthdayCal.summary } : null,
          task_lists: matchedLists,
        },
      };
    } catch (err) {
      return {
        ...base,
        live_check: {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        },
      };
    }
  }

  // ==================== Contacts (People API v1) ====================

  async listContactGroups(): Promise<GoogleContactGroup[]> {
    const { data } = await this.googleJson<{ contactGroups?: GoogleContactGroup[] }>(
      'https://people.googleapis.com/v1/contactGroups?pageSize=200',
    );
    return data.contactGroups ?? [];
  }

  private async listAllGoogleContacts(): Promise<GooglePerson[]> {
    const out: GooglePerson[] = [];
    let pageToken: string | undefined;
    for (let page = 0; page < 20; page++) {
      const qs = new URLSearchParams({ personFields: GOOGLE_CONTACT_FIELDS, pageSize: '1000' });
      if (pageToken) qs.set('pageToken', pageToken);
      const { data } = await this.googleJson<{ connections?: GooglePerson[]; nextPageToken?: string }>(
        `https://people.googleapis.com/v1/people/me/connections?${qs.toString()}`,
      );
      out.push(...(data.connections ?? []));
      if (!data.nextPageToken) break;
      pageToken = data.nextPageToken;
    }
    return out;
  }

  private async listGoogleContactGroupMembers(group: GoogleContactGroup): Promise<GooglePerson[]> {
    const { data } = await this.googleJson<GoogleContactGroup>(
      `https://people.googleapis.com/v1/${group.resourceName}?maxMembers=1000`,
    );
    const members = new Set(data.memberResourceNames ?? []);
    if (data.resourceName !== group.resourceName || (data.memberCount ?? 0) !== members.size) {
      throw new Error('Google 联系人标签成员读回不完整');
    }
    const contacts: GooglePerson[] = [];
    for (const resourceName of members) {
      const { data: person } = await this.googleJson<GooglePerson>(
        `https://people.googleapis.com/v1/${resourceName}?personFields=${GOOGLE_CONTACT_FIELDS}`,
      );
      contacts.push(person);
    }
    return contacts;
  }

  private async buildV14CustomerNoteBundle(customer: Customer) {
    const [idMap, interactionsMap] = await Promise.all([
      this.store.getDecryptedIdMap([customer.id]),
      this.store.listRecentInteractionsByCustomerIds([customer.id], 20, true),
    ]);
    const decryptedIdNo = idMap.get(customer.id) ?? null;
    const interactions = interactionsMap.get(customer.id) ?? [];
    const timeline = [...interactions]
      .reverse()
      .map((it) => ({
        date: it.occurred_at.slice(0, 10),
        text: it.summary,
      }));
    const baseInfo = {
      name: customer.name,
      gender: customer.gender,
      birthday: customer.birthday,
      phone: customer.primary_phone ?? customer.phones[0]?.value ?? null,
      idNo: decryptedIdNo,
      homeAddress: customer.address,
      workAddress: null,
    };
    const plannedNote = formatV14ContactNote(baseInfo, timeline);
    return { baseInfo, timeline, plannedNote, decryptedIdNo };
  }

  async previewContactsSync(filter: { customerId?: string; query?: string; limit?: number } = {}) {
    let customers: Customer[] = [];
    if (filter.customerId) {
      const detail = await this.store.getCustomer360(filter.customerId);
      customers = [detail.customer];
    } else {
      const res = await this.store.searchCustomers({
        query: filter.query,
        limit: Math.min(filter.limit ?? 20, 50),
      });
      customers = res.customers;
    }

    let remoteContacts: GooglePerson[] | null = null;
    if (this.isConfigured) {
      if (this.contactLookupWithinGroup) {
        const group = (await this.listContactGroups()).find((entry) => entry.name === this.clientGroupName);
        if (!group) throw new ValidationError(`Google 通讯录未找到原生标签组「${this.clientGroupName}」`);
        remoteContacts = await this.listGoogleContactGroupMembers(group);
      } else {
        remoteContacts = await this.listAllGoogleContacts().catch(() => null);
      }
    }
    const links = await this.store.listExternalLinks();
    const linkByCustomer = new Map(
      links.filter((l) => l.system === 'google_contact').map((l) => [l.customer_id, l]),
    );

    const items = [];
    for (const c of customers) {
      const bundle = await this.buildV14CustomerNoteBundle(c);
      const normPhones = [c.primary_phone, ...c.phones.map((p) => p.value)]
        .map((p) => normalizePhone(p ?? ''))
        .filter(Boolean);
      const link = linkByCustomer.get(c.id);

      let matchStatus: 'linked' | 'phone_unique' | 'phone_ambiguous' | 'new' | 'offline_preview' = 'offline_preview';
      let matchedResourceName: string | null = link?.external_id ?? null;
      let mergedNote = bundle.plannedNote;

      if (remoteContacts) {
        const byLink = link ? remoteContacts.find((p) => p.resourceName === link.external_id) : undefined;
        if (byLink) {
          matchStatus = 'linked';
          matchedResourceName = byLink.resourceName;
          const existingNote = byLink.biographies?.[0]?.value ?? '';
          mergedNote = mergeV14ContactNote(existingNote, bundle.baseInfo, bundle.timeline).note;
        } else {
          const phoneHits = remoteContacts.filter((p) =>
            (p.phoneNumbers ?? []).some((pn) => {
              const np = normalizePhone(pn.value ?? '');
              return np && normPhones.includes(np);
            }),
          );
          if (phoneHits.length === 1) {
            matchStatus = 'phone_unique';
            matchedResourceName = phoneHits[0]!.resourceName;
            const existingNote = phoneHits[0]!.biographies?.[0]?.value ?? '';
            mergedNote = mergeV14ContactNote(existingNote, bundle.baseInfo, bundle.timeline).note;
          } else if (phoneHits.length > 1) {
            matchStatus = 'phone_ambiguous';
          } else {
            matchStatus = 'new';
          }
        }
      }

      items.push({
        customer_id: c.id,
        customer_name: stripNameCategoryPrefix(c.name),
        phone: bundle.baseInfo.phone,
        has_id_no: Boolean(bundle.decryptedIdNo),
        target_group: this.clientGroupName,
        match_status: matchStatus,
        matched_resource_name: matchedResourceName,
        write_gate_status: this.contactsWriteEnabled ? 'enabled' : 'locked_preview_only',
        planned_v14_note: mergedNote,
      });
    }

    return items;
  }

  async syncContactToGoogle(
    customerId: string,
    actor: ActorContext,
    opts: { createMissing?: boolean } = {},
  ) {
    if (!this.contactsWriteEnabled) {
      throw new GoogleWriteLockedError('Contacts');
    }
    if (this.writePilot &&
        (actor.actorId !== this.writePilot.actorId || this.writePilot.contacts?.customerId !== customerId)) {
      throw new GoogleWritePilotDeniedError();
    }
    return this.writeGuard.run('contacts', isConfirmedRejection, (write) =>
      this.writeContact(customerId, actor, opts, write));
  }

  private async writeContact(
    customerId: string,
    actor: ActorContext,
    opts: { createMissing?: boolean },
    write: GuardedWrite,
  ) {
    const detail = await this.store.getCustomer360(customerId);
    const c = detail.customer;
    const normPhones = [c.primary_phone, ...c.phones.map((p) => p.value)]
      .map((p) => normalizePhone(p ?? ''))
      .filter(Boolean);

    const [groups, links] = await Promise.all([
      this.listContactGroups(),
      this.store.listExternalLinks(customerId),
    ]);

    const clientGroup = groups.find((g) => g.name === this.clientGroupName);
    if (!clientGroup) {
      throw new ValidationError(
        `Google 通讯录未找到原生标签组「${this.clientGroupName}」（按 v1.4 §1.3 规范，未确认前不自动新建分组）`,
      );
    }

    const existingLink = links.find((l) => l.system === 'google_contact');
    const pilot = this.writePilot?.contacts;
    let remoteContacts: GooglePerson[];
    if (pilot) {
      if (clientGroup.resourceName !== pilot.groupResourceName ||
          (existingLink && existingLink.external_id !== pilot.contactResourceName)) {
        throw new GoogleWritePilotDeniedError();
      }
      const { data: person } = await this.googleJson<GooglePerson>(
        `https://people.googleapis.com/v1/${pilot.contactResourceName}?personFields=${GOOGLE_CONTACT_FIELDS}`,
      );
      if (person.resourceName !== pilot.contactResourceName) throw new GoogleWritePilotDeniedError();
      remoteContacts = [person];
    } else {
      remoteContacts = this.contactLookupWithinGroup
        ? await this.listGoogleContactGroupMembers(clientGroup)
        : await this.listAllGoogleContacts();
    }

    let targetPerson: GooglePerson | undefined = existingLink
      ? remoteContacts.find((p) => p.resourceName === existingLink.external_id)
      : undefined;

    if (!targetPerson && normPhones.length > 0) {
      const phoneHits = remoteContacts.filter((p) =>
        (p.phoneNumbers ?? []).some((pn) => {
          const np = normalizePhone(pn.value ?? '');
          return np && normPhones.includes(np);
        }),
      );
      if (phoneHits.length > 1) {
        throw new ConflictError(
          `按电话在 Google 通讯录命中 ${phoneHits.length} 条记录，按 v1.4 §1.2 规则停止盲写，请人工核对`,
        );
      }
      if (phoneHits.length === 1) {
        const hit = phoneHits[0]!;
        const hitName = (hit.names?.[0]?.displayName ?? '').trim();
        const crmName = stripNameCategoryPrefix(c.name);
        if (hitName && hitName !== crmName) {
          throw new ConflictError(
            `电话命中的 Google 联系人姓名为「${hitName}」，与 CRM「${crmName}」不一致，按 v1.4 规则停止盲写`,
          );
        }
        targetPerson = hit;
      }
    }

    if (!targetPerson && pilot) throw new GoogleWritePilotDeniedError();
    if (!targetPerson && opts.createMissing === false) {
      throw new NotFoundError(`Google 通讯录未找到客户「${c.name}」，且 createMissing=false`);
    }

    const cleanName = stripNameCategoryPrefix(c.name);
    const { familyName, givenName } = splitChineseName(cleanName);
    const uniquePhones = Array.from(
      new Set([c.primary_phone, ...c.phones.map((p) => p.value)].filter((x): x is string => Boolean(x?.trim()))),
    );
    const birthdayObj = parseIsoBirthday(c.birthday);
    const bundle = await this.buildV14CustomerNoteBundle(c);
    const existingNote = targetPerson?.biographies?.[0]?.value ?? '';
    const merged = mergeV14ContactNote(existingNote, bundle.baseInfo, bundle.timeline);

    const existingMemberships = (targetPerson?.memberships ?? [])
      .map((m) => m.contactGroupMembership?.contactGroupResourceName)
      .filter((x): x is string => Boolean(x));
    const membershipSet = new Set<string>([...existingMemberships, clientGroup.resourceName]);

    const personBody: Record<string, unknown> = {
      names: [{ familyName, givenName }],
      phoneNumbers: uniquePhones.map((value) => ({ value, type: 'mobile' })),
      biographies: [{ value: merged.note, contentType: 'TEXT_PLAIN' }],
      memberships: Array.from(membershipSet).map((contactGroupResourceName) => ({
        contactGroupMembership: { contactGroupResourceName },
      })),
    };
    if (birthdayObj) {
      personBody.birthdays = [{ date: birthdayObj }];
    }
    if (c.address?.trim()) {
      personBody.addresses = [{ formattedValue: c.address.trim(), type: 'home' }];
    }

    const contactSource = targetPerson?.metadata?.sources?.find((source) => source.type === 'CONTACT');
    if (targetPerson && (!contactSource?.id || !contactSource.etag)) {
      throw new ConflictError('未读到可更新的 Google 联系人来源 ETag');
    }
    const operation = targetPerson ? 'update' : 'create';
    return write(`google_contact_${operation}:${customerId}`, async (dispatch) => {
      let written: GooglePerson;
      if (targetPerson) {
        const { resourceName, etag } = targetPerson;
        const updateFields = [
          'names',
          'phoneNumbers',
          'biographies',
          'memberships',
          ...(birthdayObj ? ['birthdays'] : []),
          ...(c.address?.trim() ? ['addresses'] : []),
        ].join(',');
        const res = await dispatch(() => this.googleJson<GooglePerson>(
          `https://people.googleapis.com/v1/${resourceName}:updateContact?updatePersonFields=${updateFields}&personFields=${GOOGLE_CONTACT_FIELDS}`,
          {
            method: 'PATCH',
            body: JSON.stringify({ ...personBody, etag, metadata: { sources: [contactSource] } }),
          },
        ));
        written = res.data;
      } else {
        const res = await dispatch(() => this.googleJson<GooglePerson>(
          `https://people.googleapis.com/v1/people:createContact?personFields=${GOOGLE_CONTACT_FIELDS}`,
          {
            method: 'POST',
            body: JSON.stringify(personBody),
          },
        ));
        written = res.data;
      }
      const action = targetPerson ? 'updated' : 'created';
      // Mandatory v1.4 §1.5 three-field readback check (Name + Phone + Note)
      if (!written.resourceName) throw new Error('Google 联系人回执缺少资源编号');
      const { data: readback } = await this.googleJson<GooglePerson>(
        `https://people.googleapis.com/v1/${written.resourceName}?personFields=names,phoneNumbers,biographies,memberships,metadata`,
      );
      const readName =
        readback.names?.[0]?.displayName ??
        `${readback.names?.[0]?.familyName ?? ''}${readback.names?.[0]?.givenName ?? ''}`.trim();
      const readPhones = (readback.phoneNumbers ?? []).map((p) => p.value ?? '').filter(Boolean);
      const readNote = readback.biographies?.[0]?.value ?? '';
      const verification = verifyV14ContactReadback(
        { name: cleanName, phone: uniquePhones[0] ?? null, note: merged.note },
        { name: readName, phones: readPhones, note: readNote },
      );
      const inGroup = readback.memberships?.some(
        (member) => member.contactGroupMembership?.contactGroupResourceName === clientGroup.resourceName,
      );
      if (written.resourceName !== readback.resourceName || !verification.ok || !inGroup) {
        throw new Error('Google 联系人写后读回不一致');
      }

      await this.store.upsertExternalLink({
        customer_id: c.id,
        system: 'google_contact',
        external_id: written.resourceName,
        secondary_key: clientGroup.resourceName,
        remote_etag: readback.etag ?? written.etag ?? null,
        last_synced_hash: sha256Short(merged.note),
        last_synced_payload: {
          name: cleanName,
          phones: uniquePhones,
          group: this.clientGroupName,
          note_hash: sha256Short(merged.note),
        },
        sync_status: 'linked',
        last_synced_at: new Date().toISOString(),
      });

      await this.store.appendAudit({
        actor_type: actor.actorType,
        actor_id: actor.actorId,
        entity_type: 'customer',
        entity_id: c.id,
        action: `google_contact_${action}`,
        before_state: existingNote ? { note_hash: sha256Short(existingNote) } : null,
        after_state: {
          resource_name: written.resourceName,
          readback_ok: verification.ok,
          mismatches: verification.mismatches,
        },
        metadata: { group: this.clientGroupName },
      });

      return {
        action,
        customer_id: c.id,
        resource_name: written.resourceName,
        etag: readback.etag ?? written.etag ?? null,
        group: this.clientGroupName,
        readback_verified: verification.ok,
        readback_mismatches: verification.mismatches,
        note: merged.note,
      };
    });
  }

  // ==================== Calendar (Calendar API v3) ====================

  async listCalendars(): Promise<GoogleCalendarInfo[]> {
    const { data } = await this.googleJson<{ items?: GoogleCalendarInfo[] }>(
      'https://www.googleapis.com/calendar/v3/users/me/calendarList',
    );
    return data.items ?? [];
  }

  private async resolveCalendarByName(calendarName: string): Promise<GoogleCalendarInfo> {
    const calendars = await this.listCalendars();
    const hit = calendars.find((c) => c.summary === calendarName);
    if (!hit) {
      throw new NotFoundError(
        `Google 日历未找到目标日历「${calendarName}」（按 v1.4 §2.1 禁止回退猜测默认日历）`,
      );
    }
    return hit;
  }

  async listCalendarEvents(opts: {
    calendarTarget?: 'work' | 'birthday';
    calendarId?: string;
    timeMin?: string;
    timeMax?: string;
    query?: string;
    maxResults?: number;
  }) {
    const targetName = opts.calendarTarget === 'birthday' ? this.birthdayCalendarName : this.workCalendarName;
    const cal = opts.calendarId
      ? { id: opts.calendarId, summary: targetName }
      : await this.resolveCalendarByName(targetName);

    const qs = new URLSearchParams({
      singleEvents: 'true',
      orderBy: 'startTime',
      maxResults: String(Math.min(opts.maxResults ?? 50, 250)),
    });
    if (opts.timeMin) qs.set('timeMin', opts.timeMin);
    if (opts.timeMax) qs.set('timeMax', opts.timeMax);
    if (opts.query?.trim()) qs.set('q', opts.query.trim());

    const { data } = await this.googleJson<{ items?: GoogleCalendarEvent[] }>(
      `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(cal.id)}/events?${qs.toString()}`,
    );
    return {
      calendar_id: cal.id,
      calendar_name: cal.summary,
      events: data.items ?? [],
    };
  }

  async upsertCalendarEvent(
    input: CalendarWriteInput,
    actor: ActorContext,
  ) {
    if (!this.calendarWriteEnabled) {
      throw new GoogleWriteLockedError('Calendar');
    }
    if (this.writePilot) {
      const pilot = this.writePilot.calendar;
      const requestedId = typeof input.requestId === 'string' ? input.requestId.toLowerCase() : undefined;
      const matchesEvent = pilot && ('eventId' in pilot
        ? input.eventId === pilot.eventId && input.requestId === undefined
        : requestedId === pilot.requestId && input.eventId === undefined);
      if (actor.actorId !== this.writePilot.actorId || input.customerId !== pilot?.customerId || !matchesEvent) {
        throw new GoogleWritePilotDeniedError();
      }
    }
    return this.writeGuard.run('calendar', isConfirmedRejection, (write) =>
      this.writeCalendarEvent(input, actor, write));
  }

  private async writeCalendarEvent(input: CalendarWriteInput, actor: ActorContext, write: GuardedWrite) {
    if (input.requestId !== undefined &&
        (input.eventId || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(input.requestId))) {
      throw new ValidationError('requestId 仅用于新建日历事件，须为 UUID');
    }
    // Google event IDs allow lowercase base32hex characters, including UUID hex digits.
    const createId = input.requestId?.toLowerCase().replaceAll('-', '');
    const isBirthday = input.mode === 'birthday';
    const cal = await this.resolveCalendarByName(isBirthday ? this.birthdayCalendarName : this.workCalendarName);
    if (this.writePilot?.calendar && cal.id !== this.writePilot.calendar.calendarId) {
      throw new GoogleWritePilotDeniedError();
    }

    let title: string;
    let bodyPayload: Record<string, unknown>;

    let existingEvent: GoogleCalendarEvent | null = null;
    if (input.eventId) {
      if (!input.expectedEtag) {
        throw new ValidationError('修改已有日历事件必须提供 expectedEtag（v1.4 §2.1 防覆盖要求）');
      }
      const res = await this.googleJson<GoogleCalendarEvent>(
        `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(cal.id)}/events/${encodeURIComponent(input.eventId)}`,
      );
      existingEvent = res.data;
    }

    if (isBirthday) {
      if (!input.customerName || !input.solarBirthdayDate || !/^\d{4}-\d{2}-\d{2}$/.test(input.solarBirthdayDate)) {
        throw new ValidationError('生日日程需要 customerName 与公历日期 solarBirthdayDate (YYYY-MM-DD)');
      }
      title = formatV14BirthdayTitle(input.customerName);
      const nextDay = new Date(Date.parse(`${input.solarBirthdayDate}T00:00:00Z`) + 86_400_000)
        .toISOString()
        .slice(0, 10);
      bodyPayload = {
        summary: title,
        start: { date: input.solarBirthdayDate },
        end: { date: nextDay },
      };
    } else {
      if (!existingEvent && (!input.startIso || !input.endIso)) {
        throw new ValidationError('新建业务日程必须提供带时区偏移的 startIso 与 endIso（如 2026-12-05T14:00:00+08:00）');
      }
      if (input.startIso && !/[+-]\d{2}:\d{2}|Z$/.test(input.startIso)) {
        throw new ValidationError('startIso 必须显式包含时区偏移（例如 +08:00）');
      }
      if (input.endIso && !/[+-]\d{2}:\d{2}|Z$/.test(input.endIso)) {
        throw new ValidationError('endIso 必须显式包含时区偏移（例如 +08:00）');
      }

      if (input.mode === 'platform_event') {
        const actName = input.activityName?.trim() || stripGroupEventTitlePrefix(existingEvent?.summary) || '';

        let description = existingEvent?.description ?? '';
        if (!existingEvent) {
          description = formatV14GroupEventDescription({
            activityName: actName,
            entryRequirement: input.entryRequirement,
            attendees: input.attendees,
            logs:
              input.logDate && input.logFact && input.customerName
                ? [{ date: input.logDate, customerName: input.customerName, fact: input.logFact }]
                : [],
          });
        } else {
          for (const att of input.attendees ?? []) {
            description = upsertV14GroupEventAttendee(description, att).description;
          }
          if (input.logDate && input.logFact && input.customerName) {
            description = appendV14CalendarLog(description, {
              date: input.logDate,
              customerName: input.customerName,
              fact: input.logFact,
              isMultiClient: true,
            }).description;
          }
        }

        // v1.5 / v1.6.1: description is the source of truth; title mirrors attendee status sequence (empty session omits status emoji).
        const derivedStatuses = extractGroupAttendeeStatusesFromDescription(description);
        title = formatV14GroupEventTitle(actName, Boolean(input.cancelled), derivedStatuses);

        bodyPayload = {
          summary: title,
          description,
          ...(input.location ? { location: input.location } : {}),
          ...(input.startIso ? { start: { dateTime: input.startIso, timeZone: 'Asia/Shanghai' } } : {}),
          ...(input.endIso ? { end: { dateTime: input.endIso, timeZone: 'Asia/Shanghai' } } : {}),
        };
      } else {
        if (!input.customerName) {
          throw new ValidationError('一对一拜访日程需要 customerName');
        }
        title = formatV14OneOnOneTitle({
          businessType: input.businessType ?? 'first_visit',
          summary: input.summaryText ?? input.purpose ?? '客户拜访',
          customerName: input.customerName,
          colleagueName: input.colleagueName,
          cancelled: Boolean(input.cancelled),
        });

        let description = existingEvent?.description ?? '';
        if (!existingEvent) {
          description = formatV14OneOnOneDescription({
            purpose: input.purpose ?? input.summaryText ?? '客户沟通',
            location: input.location,
            customerName: input.customerName,
            customerPhone: input.customerPhone,
            contactLinkedNote: 'Google 通讯录已关联',
            colleagues: input.colleagueName ? [{ name: input.colleagueName }] : [],
            logs: input.logDate && input.logFact ? [{ date: input.logDate, fact: input.logFact }] : [],
            nextSteps: input.nextSteps,
          });
        } else if (input.logDate && input.logFact) {
          description = appendV14CalendarLog(description, {
            date: input.logDate,
            fact: input.logFact,
            isMultiClient: false,
          }).description;
        }

        bodyPayload = {
          summary: title,
          description,
          ...(input.location ? { location: input.location } : {}),
          ...(input.startIso ? { start: { dateTime: input.startIso, timeZone: 'Asia/Shanghai' } } : {}),
          ...(input.endIso ? { end: { dateTime: input.endIso, timeZone: 'Asia/Shanghai' } } : {}),
        };
      }
    }

    assertSafeLockscreenTitle(title);

    const eventsUrl = `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(cal.id)}/events`;
    if (createId) {
      let prior: GoogleCalendarEvent | undefined;
      try {
        ({ data: prior } = await this.googleJson<GoogleCalendarEvent>(`${eventsUrl}/${createId}`));
      } catch (error) {
        if (!(error instanceof GoogleApiError && error.status === 404)) throw error;
      }
      if (prior) {
        if (prior.id !== createId || !calendarEventMatches(prior, bodyPayload)) {
          throw new ConflictError('此 requestId 已关联不同的日历事件内容');
        }
        return {
          calendar_id: cal.id, calendar_name: cal.summary, event: prior,
          readback_verified: true, companion_followups: [], reused: true,
        };
      }
    }
    const operation = input.eventId ? `google_calendar_update:${input.eventId}`
      : createId ? `google_calendar_create:${createId}` : 'google_calendar_create';
    return write(operation, async (dispatch) => {
      let saved: GoogleCalendarEvent;
      if (input.eventId) {
        const eventId = input.eventId;
        const res = await dispatch(() => this.googleJson<GoogleCalendarEvent>(
          `${eventsUrl}/${encodeURIComponent(eventId)}`,
          {
            method: 'PATCH',
            headers: { 'If-Match': input.expectedEtag! },
            body: JSON.stringify(bodyPayload),
          },
        ));
        saved = res.data;
      } else {
        const res = await dispatch(() => this.googleJson<GoogleCalendarEvent>(
          eventsUrl,
          {
            method: 'POST',
            body: JSON.stringify({ ...bodyPayload, ...(createId && { id: createId }) }),
          },
        ));
        saved = res.data;
      }
      // Mandatory readback verification
      if (!saved.id || (createId && saved.id !== createId)) throw new Error('Google 日历回执的事件编号不一致');
      const { data: readback } = await this.googleJson<GoogleCalendarEvent>(
        `${eventsUrl}/${encodeURIComponent(saved.id)}`,
      );
      if (readback.id !== saved.id || !calendarEventMatches(readback, bodyPayload)) {
        throw new Error('Google 日历写后读回不一致');
      }

      const createdFollowups: Followup[] = [];
      if (
        input.createCompanionReminders &&
        !isBirthday &&
        input.customerId &&
        input.customerName &&
        (input.startIso || readback.start?.dateTime)
      ) {
        const startRef = input.startIso ?? readback.start!.dateTime!;
        const specs = buildV14CompanionReminders(input.customerName, startRef);
        for (const spec of specs) {
          const fu = await this.store.upsertFollowup(
            {
              customer_id: input.customerId,
              title: spec.title,
              action_type: 'visit',
              due_at: spec.due_at,
              priority: spec.priority,
              notes: `来源: 日历伴生提醒 | 日历事件: ${readback.summary ?? title} (${readback.id})`,
            },
            actor,
          );
          createdFollowups.push(fu);
        }
      }

      await this.store.appendAudit({
        actor_type: actor.actorType,
        actor_id: actor.actorId,
        entity_type: 'calendar_event',
        entity_id: input.customerId ?? null,
        action: input.eventId ? 'google_calendar_updated' : 'google_calendar_created',
        before_state: existingEvent ? { etag: existingEvent.etag, summary: existingEvent.summary } : null,
        after_state: {
          calendar_id: cal.id,
          event_id: readback.id,
          etag: readback.etag,
          summary: readback.summary,
          companion_followups: createdFollowups.length,
        },
        metadata: { mode: input.mode },
      });

      return {
        calendar_id: cal.id,
        calendar_name: cal.summary,
        event: readback,
        readback_verified: true,
        reused: false,
        companion_followups: createdFollowups,
      };
    });
  }

  // ==================== Tasks (Google Tasks API v1) ====================

  async listTaskLists(): Promise<GoogleTaskList[]> {
    const lists: GoogleTaskList[] = [];
    const query = new URLSearchParams({ maxResults: '100' });
    const visited = new Set<string>();
    while (true) {
      const { data } = await this.googleJson<{ items?: GoogleTaskList[]; nextPageToken?: string }>(
        'https://tasks.googleapis.com/tasks/v1/users/@me/lists?' + query,
      );
      lists.push(...(data.items ?? []));
      if (!data.nextPageToken) return lists;
      if (visited.has(data.nextPageToken)) throw new Error('Google Tasks 列表返回了重复的分页令牌');
      visited.add(data.nextPageToken);
      query.set('pageToken', data.nextPageToken);
    }
  }

  private async verifyGoogleTask(
    listId: string,
    task: GoogleTaskItem,
    expected: Pick<GoogleTaskItem, 'title' | 'notes' | 'status' | 'due'>,
  ): Promise<GoogleTaskItem> {
    if (!task.id) throw new Error('Google Tasks 写入回执缺少任务 ID');
    const { data } = await this.googleJson<GoogleTaskItem>(
      `https://tasks.googleapis.com/tasks/v1/lists/${encodeURIComponent(listId)}/tasks/${encodeURIComponent(task.id)}`,
    );
    if (data.id !== task.id || !googleTaskMatches(data, expected)) {
      throw new Error('Google Tasks 写后读回不一致');
    }
    return data;
  }

  async syncFollowupsToGoogleTasks(actor: ActorContext, followupId?: string) {
    if (!this.tasksWriteEnabled) {
      throw new GoogleWriteLockedError('Tasks');
    }
    if (this.writePilot &&
        (actor.actorId !== this.writePilot.actorId || !followupId || this.writePilot.tasks?.followupId !== followupId)) {
      throw new GoogleWritePilotDeniedError();
    }
    return this.writeGuard.run('tasks', isConfirmedRejection, (write) => this.writeGoogleTasks(actor, write, followupId));
  }

  private async writeGoogleTasks(actor: ActorContext, write: GuardedWrite, followupId?: string) {
    const [taskLists, allFollowups, allLinks] = await Promise.all([
      this.listTaskLists(),
      this.store.listFollowups(),
      this.store.listExternalLinks(),
    ]);
    const followups = allFollowups.filter(f => f.external_sync_allowed !== false && (!followupId || f.id === followupId));
    if (followupId && followups.length === 0) throw new NotFoundError('未找到指定的 CRM 待办');

    const listByTitle = new Map(taskLists.map((l) => [l.title, l]));
    const pilot = this.writePilot?.tasks;
    if (pilot) {
      const followup = followups[0]!;
      const category = routeReminderCategory(followup.title, undefined, true);
      const targets = taskLists.filter((list) => list.title === this.taskListNames[category]);
      if (targets.length !== 1 || targets[0]?.id !== pilot.listId) throw new GoogleWritePilotDeniedError();
    }
    const workList = listByTitle.get(this.taskListNames.work);
    if (!workList) {
      throw new ValidationError(
        `Google Tasks 缺少目标列表「${this.taskListNames.work}」（按 v1.4 §4.2 规则，未确认前绝不自动新建列表）`,
      );
    }

    // Load remote tasks per matched v1.0 list (including completed & deleted to honor never-recreate!)
    const remoteByListId = new Map<string, Map<string, GoogleTaskItem>>();
    for (const listName of Object.values(this.taskListNames)) {
      if (taskLists.filter(list => list.title === listName).length > 1) {
        throw new ValidationError('Google Tasks 存在同名列表，请先核对原列表');
      }
      const tl = listByTitle.get(listName);
      if (!tl) continue;
      const items = new Map<string, GoogleTaskItem>();
      const query = new URLSearchParams({ showCompleted: 'true', showHidden: 'true', showDeleted: 'true', maxResults: '100' });
      const visited = new Set<string>();
      while (true) {
        const { data } = await this.googleJson<{ items?: GoogleTaskItem[]; nextPageToken?: string }>(
          `https://tasks.googleapis.com/tasks/v1/lists/${encodeURIComponent(tl.id)}/tasks?${query}`,
        );
        for (const task of data.items ?? []) items.set(task.id, task);
        if (!data.nextPageToken) break;
        if (visited.has(data.nextPageToken)) throw new Error('Google Tasks 返回了重复的分页令牌');
        visited.add(data.nextPageToken);
        query.set('pageToken', data.nextPageToken);
      }
      remoteByListId.set(tl.id, items);
    }

    // Track followup->google_task mapping inside external_links (system='google_task', secondary_key=followup.id)
    const linkByFollowupId = new Map(
      allLinks
        .filter((l) => l.system === 'google_task' && l.secondary_key)
        .map((l) => [l.secondary_key!, l]),
    );

    const customerCache = new Map<string, Customer>();
    let pushed = 0;
    let recovered = 0;
    let updated = 0;
    let pulledCompleted = 0;
    let skippedUserDeleted = 0;
    const errors: string[] = [];

    for (const fu of followups) {
      let cust = customerCache.get(fu.customer_id);
      if (!cust) {
        try {
          const d = await this.store.getCustomer360(fu.customer_id);
          cust = d.customer;
          customerCache.set(cust.id, cust);
        } catch {
          continue;
        }
      }

      const category = routeReminderCategory(fu.title, undefined, true);
      const targetList = listByTitle.get(this.taskListNames[category]) ?? workList;
      const remoteTasks = remoteByListId.get(targetList.id) ?? new Map<string, GoogleTaskItem>();
      const existingLink = linkByFollowupId.get(fu.id);

      const cleanTitle = fu.title.includes(stripNameCategoryPrefix(cust.name))
        ? fu.title.trim()
        : `${stripNameCategoryPrefix(cust.name)} ${fu.title.trim()}`;
      try {
        assertSafeLockscreenTitle(cleanTitle);
      } catch (err) {
        errors.push(`跳过不安全标题 (${fu.id}): ${err instanceof Error ? err.message : String(err)}`);
        continue;
      }

      const marker = `FollowupID: ${fu.id}`;
      const taskNotes = [
        `来源: CRM Google 双线同步 (${targetList.title})`,
        `客户: ${stripNameCategoryPrefix(cust.name)}`,
        marker,
        ...(fu.notes?.trim() ? [`备注: ${fu.notes.trim()}`] : []),
      ].join('\n');
      const expected = {
        title: cleanTitle,
        notes: taskNotes,
        status: fu.status === 'done' ? 'completed' : 'needsAction',
        due: fu.due_at ? googleTaskDue(fu.due_at) : null,
      } as const;
      const taskHash = (status: GoogleTaskItem['status']) =>
        sha256Short(`${cleanTitle}|${taskNotes}|${fu.due_at ?? ''}|${status}`);
      const saveTaskLink = (task: GoogleTaskItem) => this.store.upsertExternalLink({
        customer_id: fu.customer_id,
        system: 'google_task',
        external_id: task.id,
        secondary_key: fu.id,
        remote_etag: task.etag ?? null,
        last_synced_hash: taskHash(task.status),
        last_synced_payload: { list_id: targetList.id, title: cleanTitle, status: task.status },
        sync_status: 'linked',
        last_synced_at: new Date().toISOString(),
      });

      // Existing linked task: pull completion or honor user deletion!
      if (existingLink) {
        const linkedListId = existingLink.last_synced_payload?.list_id;
        if ((pilot || typeof linkedListId === 'string') && linkedListId !== targetList.id) {
          errors.push(`Google Tasks 列表已变更，请先核对原任务位置 (${fu.id})`);
          continue;
        }
        if (existingLink.sync_status === 'unlinked') {
          skippedUserDeleted++;
          continue;
        }
        const remote = remoteTasks.get(existingLink.external_id);
        // A missing entry is not a deletion. A move can also return a tombstone in the
        // old list and a live entry with a different ID in its new list.
        if (!remote || remote.deleted === true) {
          const moved = [...remoteByListId.values()].some(tasks => [...tasks.values()].some(task =>
            !task.deleted && (task.id === existingLink.external_id || task.notes?.split(/\r?\n/).includes(marker))));
          if (moved || !remote) {
            errors.push(moved
              ? `Google Tasks 任务位置已变化，请核对原件 (${fu.id})`
              : `Google Tasks 未在原列表读到任务，保留 CRM 待办和其他端原件 (${fu.id})`);
            continue;
          }
          // An explicit tombstone retires this Google binding only. It does not
          // authorize cancellation of a commitment or deletion of an Apple reminder.
          await this.store.upsertExternalLink({
            customer_id: fu.customer_id,
            system: 'google_task',
            external_id: existingLink.external_id,
            secondary_key: fu.id,
            remote_etag: remote?.etag ?? existingLink.remote_etag,
            last_synced_hash: existingLink.last_synced_hash,
            last_synced_payload: { ...(existingLink.last_synced_payload ?? {}), user_deleted: true },
            sync_status: 'unlinked',
            last_synced_at: new Date().toISOString(),
          });
          skippedUserDeleted++;
          continue;
        }

        if (remote.status === 'completed' && fu.status === 'open') {
          await this.store.upsertFollowup(
            {
              id: fu.id,
              customer_id: fu.customer_id,
              title: fu.title,
              status: 'done',
              expected_version: fu.version,
            },
            actor,
          );
          pulledCompleted++;
          continue;
        }

        if (existingLink.last_synced_hash !== taskHash(expected.status)) {
          if (googleTaskMatches(remote, expected)) {
            await saveTaskLink(remote);
            continue;
          }
          const etag = remote.etag;
          if (!etag || (existingLink.remote_etag && existingLink.remote_etag !== etag)) {
            errors.push(`Google Tasks 版本已变更或缺少 ETag，请先核对远端任务 (${fu.id})`);
            continue;
          }
          try {
            await write(`google_task_update:${fu.id}`, async (dispatch) => {
              const { data: patched } = await dispatch(() => this.googleJson<GoogleTaskItem>(
                `https://tasks.googleapis.com/tasks/v1/lists/${encodeURIComponent(targetList.id)}/tasks/${encodeURIComponent(existingLink.external_id)}`,
                {
                  method: 'PATCH',
                  headers: { 'if-match': etag },
                  body: JSON.stringify({ id: existingLink.external_id, ...expected }),
                },
              ));
              const verified = await this.verifyGoogleTask(targetList.id, patched, expected);
              await saveTaskLink(verified);
            });
            updated++;
          } catch (err) {
            if (!isConfirmedRejection(err)) throw err;
            errors.push(`${fu.id}: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
        continue;
      }

      // New open followup -> push to Google Tasks
      if (fu.status !== 'open') continue;
      const markerMatches = [...remoteByListId].flatMap(([listId, tasks]) =>
        [...tasks.values()]
          .filter((task) => task.notes?.split(/\r?\n/).includes(marker))
          .map((task) => ({ listId, task })),
      );
      if (markerMatches.length) {
        const match = markerMatches[0]!;
        const remote = match.task;
        if (markerMatches.length !== 1 || match.listId !== targetList.id ||
            (remote.status !== 'needsAction' && remote.status !== 'completed') ||
            !googleTaskMatches(remote, { ...expected, status: remote.status })) {
          errors.push(`Google Tasks 已有待办标记，但任务位置或内容不一致 (${fu.id})`);
          continue;
        }
        recovered++;
        if (remote.status === 'completed') {
          await this.store.upsertFollowup({
            id: fu.id,
            customer_id: fu.customer_id,
            title: fu.title,
            status: 'done',
            expected_version: fu.version,
          }, actor);
          pulledCompleted++;
        }
        await saveTaskLink(remote);
        continue;
      }
      try {
        await write(`google_task_create:${fu.id}`, async (dispatch) => {
          const { data: created } = await dispatch(() => this.googleJson<GoogleTaskItem>(
            `https://tasks.googleapis.com/tasks/v1/lists/${encodeURIComponent(targetList.id)}/tasks`,
            {
              method: 'POST',
              body: JSON.stringify(expected),
            },
          ));
          const verified = await this.verifyGoogleTask(targetList.id, created, expected);
          await saveTaskLink(verified);
        });
        pushed++;
      } catch (err) {
        if (!isConfirmedRejection(err)) throw err;
        errors.push(`${fu.id}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    return {
      pushed,
      recovered,
      updated,
      pulled_completed: pulledCompleted,
      skipped_user_deleted: skippedUserDeleted,
      errors,
    };
  }
}
