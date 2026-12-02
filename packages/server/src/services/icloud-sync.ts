import {createHash} from 'node:crypto';
import {
  type Customer,
  type Followup,
  type ResolveConflictInput,
  buildIcloudContactPayload,
  computeThreeWayDiff,
  formatV14ContactNote,
  stripNameCategoryPrefix,
  formatMuseReminderPayload,
  normalizePhone,

} from '@insurance-crm/shared';
import type { CardDavContactPatch, CardDavContactRecord, CardDavTransport } from './carddav-client.js';
import type { AppleDeliveryJournal } from './apple-deliveries.js';
import { claimAppleWrite, deliverySeed, seedFromLog } from './legacy-apple-delivery.js';
import { type ActorContext, ConflictError, type CrmStore } from './store.js';

export class IcloudWriteLockedError extends Error {
  readonly code = 'ICLOUD_WRITE_LOCKED';
  constructor(message = 'iCloud 通讯录写入闸门已锁定（仅允许人工预览，当前禁止向 iCloud 写入）') {
    super(message);
    this.name = 'IcloudWriteLockedError';
  }
}

export interface IcloudSyncOptions {
  contactsWriteEnabled?: boolean;
  remindersWriteEnabled?: boolean;
  cardDav?: CardDavTransport;
}

export interface IcloudMcpTransport {
  readonly isLive: boolean;
  callTool(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>>;
}

export class NoopIcloudMcpTransport implements IcloudMcpTransport {
  readonly isLive = false;
  async callTool(name: string): Promise<Record<string, unknown>> {
    return { noop: true, tool: name };
  }
}

export class HttpIcloudMcpTransport implements IcloudMcpTransport {
  readonly isLive = true;
  constructor(
    private readonly endpoint: string,
    private readonly bearerToken: string,
  ) {}

  async callTool(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const res = await fetch(this.endpoint, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${this.bearerToken}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: Date.now(),
        method: 'tools/call',
        params: { name, arguments: args },
      }),
    });
    if (!res.ok) {
      throw new Error(`iCloud MCP HTTP ${res.status}`);
    }
    const payload = (await res.json()) as {
      result?: { content?: Array<{ text?: string }>; structuredContent?: Record<string, unknown>; isError?: boolean };
      error?: { message?: string };
    };
    if (payload.error) {
      throw new Error(payload.error.message ?? 'iCloud MCP RPC error');
    }
    if (payload.result?.isError) throw new Error('iCloud MCP 工具返回错误');
    if (payload.result?.structuredContent) {
      return payload.result.structuredContent;
    }
    const txt = payload.result?.content?.[0]?.text;
    return txt ? (JSON.parse(txt) as Record<string, unknown>) : {};
  }
}

export interface IcloudPreviewFilter {
  sessionId?: string;
  customerId?: string;
  customerIds?: string[];
  query?: string;
  minPremium?: number;
  onlyWithPhone?: boolean;
  hasManualSummary?: boolean;
  limit?: number;
  offset?: number;
}

export interface IcloudPreviewItem {
  customer_id: string;
  customer_name: string;
  contact_link_status: string;
  write_gate_status: 'locked_preview_only' | 'enabled';
  privacy_fence_mode: 'muse_contact_fields';
  approval_hash: string;
  matched_href: string | null;
  matched_etag: string | null;
  planned_followup_note: string | null;
  sanitized_payload: ReturnType<typeof buildIcloudContactPayload>;
  diff: ReturnType<typeof computeThreeWayDiff>;
  pending_reminders: Array<ReturnType<typeof formatMuseReminderPayload>>;
}

const CONTACT_SYNC_FIELDS = ['fullName', 'phones', 'birthday', 'address', 'company'];

// Fill missing base lines without rewriting personal notes or existing historical entries.
function contactNote(existing: string, base: string): string {
  if (!existing) return base;
  const labels = new Set(existing.split(/\r?\n/).map(line => line.match(/^\s*([^：:]+?)[：:]/)?.[1]?.trim()));
  const missing = base.split('\n').filter(line => !labels.has(line.split('：')[0]));
  if (!missing.length) return existing;
  const newline = existing.includes('\r\n') ? '\r\n' : '\n';
  return missing.join(newline) + newline + newline + existing;
}

function cardValues(card:CardDavContactRecord): Record<string,unknown> {
  return {fullName:card.parsed.fn, phones:card.parsed.phones, birthday:card.parsed.birthday,
    address:card.parsed.address, company:card.parsed.company, note:card.parsed.note ?? ''};
}

export class IcloudSyncService {
  private deliveries?: AppleDeliveryJournal;
  setDeliveryJournal(journal:AppleDeliveryJournal) { this.deliveries=journal; }
  constructor(
    private readonly store: CrmStore,
    private readonly transport: IcloudMcpTransport = new NoopIcloudMcpTransport(),
    private readonly opts: IcloudSyncOptions = {},
  ) {}

  async reconcileDelivery(id:string) {
    const journal=this.deliveries, dav=this.opts.cardDav;
    const entry=await journal?.get(id);
    if (!journal || !dav || entry?.reconcile_kind!=='legacy_contact') throw new ConflictError('日志不具备原联系人信息');
    if (entry.status==='verified') return entry;
    const {native_href, native_uid, customer_id}=entry.after;
    if (typeof native_href!=='string' || typeof native_uid!=='string' || typeof customer_id!=='string')
      throw new ConflictError('原卡编号不完整');
    const card=await dav.getCard(native_href);
    const values=card && cardValues(card);
    const exact=card?.parsed.uid===native_uid && values && [...CONTACT_SYNC_FIELDS,'note'].every(
      field=>JSON.stringify(entry.after[field])===JSON.stringify(values[field]));
    const groupOk=entry.operation!=='create' || (exact && await dav.isInCustomerGroup?.(native_uid));
    const seed=seedFromLog(entry);
    if (exact && groupOk && card?.etag) {
      const link=(await this.store.listExternalLinks(customer_id)).find(l=>l.system==='icloud_contact');
      if(link && link.external_id!==native_href) throw new ConflictError('客户当前已关联另一原卡');
      await this.store.upsertExternalLink({customer_id,system:'icloud_contact',external_id:native_href,
        secondary_key:native_uid,remote_etag:card.etag,last_synced_hash:null,last_synced_payload:values,
        sync_status:'linked',last_synced_at:new Date().toISOString()});
      await journal.record({...seed,observed:{...values,etag:card.etag}},'verified','已重新读取同一联系人，逐字段核对一致');
    } else {
      await journal.record({...seed,observed:values ?? {status:'absent'}},'needs_review','原卡、字段或分组尚未核实');
    }
    return journal.get(id);
  }

  get contactsWriteEnabled(): boolean {
    return this.opts.contactsWriteEnabled === true;
  }

  get remindersWriteEnabled(): boolean {
    return this.opts.remindersWriteEnabled === true;
  }

  get status() {
    return {
      contacts_write_enabled: this.contactsWriteEnabled,
      reminders_write_enabled: this.remindersWriteEnabled,
      carddav_connected: Boolean(this.opts.cardDav),
      privacy_fence_mode: 'muse_contact_fields' as const,
      transport_mode: this.opts.cardDav
        ? ('direct_carddav' as const)
        : this.transport.isLive
          ? ('live_mcp' as const)
          : ('dry_snapshot' as const),
    };
  }

  private async readMcpCard(id:string, sessionId:string) {
    const data = await this.transport.callTool('contacts_read', {session_id:sessionId,contact_id:id});
    if (data.contact_id !== id) throw new ConflictError('MCP 未返回同一原联系人');
    const fullName = (data.name as {full?:string}|undefined)?.full;
    if (!fullName || !Array.isArray(data.phones)) throw new ConflictError('MCP 原卡缺少核对姓名与电话所需字段');
    const fields:Record<string,unknown> = {fullName, phones:data.phones.map((phone:unknown)=>{
      const value=typeof phone==='string'?phone:(phone as {value?:string}|null)?.value;
      if (!value) throw new ConflictError('MCP 原卡电话格式无法核对');
      return normalizePhone(value) || value;
    }),note:data.note ?? '',birthday:data.birthday ?? null,address:data.address ?? null,company:data.company ?? null};
    return {fields,etag:typeof data.etag==='string'?data.etag:null};
  }

  private async loadCardDavLookup(): Promise<{
    byHref: Map<string, CardDavContactRecord>;
    byPhone: Map<string, CardDavContactRecord | null>;
  } | null> {
    if (!this.opts.cardDav) return null;
    const cards = await this.opts.cardDav.listContacts();
    const byHref = new Map<string, CardDavContactRecord>();
    const byPhone = new Map<string, CardDavContactRecord | null>();
    for (const rec of cards) {
      byHref.set(rec.href, rec);
      for (const p of rec.parsed.phones) {
        if (p) byPhone.set(p, byPhone.has(p) && byPhone.get(p)?.href !== rec.href ? null : rec);
      }
    }
    return { byHref, byPhone };
  }

  private matchCardRecord(
    customerPhones: string[],
    linkedExternalId: string | undefined,
    lookup: { byHref: Map<string, CardDavContactRecord>; byPhone: Map<string, CardDavContactRecord | null> } | null,
  ): CardDavContactRecord | null {
    if (!lookup) return null;
    if (linkedExternalId) {
      const hit = lookup.byHref.get(linkedExternalId);
      return hit ?? null;
    }
    const matches = new Map<string,CardDavContactRecord>();
    for (const rawPhone of customerPhones) {
      const norm = normalizePhone(rawPhone);
      if (norm) {
        const hit = lookup.byPhone.get(norm);
        if (hit === null) throw new ConflictError('同一电话对应多位联系人，请核对原卡');
        if (hit) matches.set(hit.href,hit);
      }
    }
    if (matches.size > 1) throw new ConflictError('不同电话号码匹配了不同的原卡，请核对');
    return [...matches.values()][0] ?? null;
  }

  async previewSync(
    filterOrCustomerId?: string | IcloudPreviewFilter,
    legacyLimit = 20,
  ): Promise<IcloudPreviewItem[]> {
    const filter: IcloudPreviewFilter =
      typeof filterOrCustomerId === 'string'
        ? { customerId: filterOrCustomerId, limit: legacyLimit }
        : filterOrCustomerId ?? { limit: legacyLimit };

    const safeLimit = Math.min(Math.max(Number.isFinite(filter.limit) ? Math.trunc(filter.limit!) : 20, 1), 50);
    const safeOffset = Math.max(Number.isFinite(filter.offset) ? Math.trunc(filter.offset!) : 0, 0);
    const targets: Customer[] = [];
    if (filter.customerId) {
      const detail = await this.store.getCustomer360(filter.customerId);
      targets.push(detail.customer);
    } else {
      const search = await this.store.searchCustomers({
        customer_ids: filter.customerIds,
        query: filter.query,
        min_premium: filter.minPremium,
        only_with_phone: filter.onlyWithPhone,
        has_manual_summary: filter.hasManualSummary,
        limit: safeLimit,
        offset: safeOffset,
      });
      targets.push(...search.customers);
    }

    const scopedCustomerId = filter.customerId;
    const targetIds = targets.map((c) => c.id);
    const [
      allLinks,
      allFollowups,
      openConflicts,
      cardLookup,
      decryptedIdMap,
    ] = await Promise.all([
      this.store.listExternalLinks(scopedCustomerId),
      this.store.listFollowups({ status: 'open', customer_id: scopedCustomerId }),
      this.store.listConflicts('open'),
      this.loadCardDavLookup(),
      this.store.getDecryptedIdMap(targetIds),
    ]);

    const gateStatus: IcloudPreviewItem['write_gate_status'] = this.contactsWriteEnabled
      ? 'enabled'
      : 'locked_preview_only';

    const items: IcloudPreviewItem[] = [];
    for (const c of targets) {
      const decryptedIdNo = decryptedIdMap.get(c.id) ?? null;
      const {phones,birthday,address,company} = buildIcloudContactPayload(c);
      const sanitized = {fullName: stripNameCategoryPrefix(c.name),phones,birthday,address,company,
        groupNames:['客户'],idNo:decryptedIdNo ?? undefined};
      const link = allLinks.find((l) => l.customer_id === c.id && l.system === 'icloud_contact');
      const base = (link?.last_synced_payload ?? {}) as Record<string, unknown>;

      const remote: Record<string, unknown> = { ...base };
      const cardMatch = this.matchCardRecord(sanitized.phones, link?.external_id, cardLookup);
      if (!link && cardMatch && stripNameCategoryPrefix(cardMatch.parsed.fn ?? '').trim() !== sanitized.fullName.trim())
        throw new ConflictError('电话匹配的原卡姓名不同，请先核对身份');
      let matchedHref = cardMatch?.href ?? null;
      let matchedEtag = cardMatch?.etag ?? null;
      if (cardMatch) {
        Object.assign(remote,cardValues(cardMatch));
      } else if (!this.opts.cardDav && this.transport.isLive && link?.external_id && filter.sessionId) {
        const native = await this.readMcpCard(link.external_id, filter.sessionId);
        Object.assign(remote, native.fields);
        matchedHref = link.external_id;
        matchedEtag = native.etag;
      }

      for (const cf of openConflicts) {
        if (cf.entity_id === c.id && cf.source_system === 'icloud_contact') {
          const mappedField = cf.field_name === 'primary_phone' ? 'phones' : cf.field_name;
          remote[mappedField] = cf.remote_value;
        }
      }

      const normalizedCrmPhones = sanitized.phones.map((p) => normalizePhone(p) || p);
      const crmComparable: Record<string, unknown> = {
        fullName: sanitized.fullName,
        phones: normalizedCrmPhones,
        birthday: sanitized.birthday,
        address: sanitized.address,
        company: sanitized.company,
      };
      const baseNormalized: Record<string, unknown> = {
        ...base,
        phones: Array.isArray(base.phones)
          ? (base.phones as string[]).map((p) => normalizePhone(p) || p)
          : base.phones,
      };
      const diff = computeThreeWayDiff(baseNormalized, crmComparable, remote, CONTACT_SYNC_FIELDS);

      const custFollowups = allFollowups.filter((f: Followup) => f.customer_id === c.id && f.external_sync_allowed !== false);
      const pendingReminders = custFollowups.map((f) =>
        formatMuseReminderPayload(f, c.name, c.legacy_group_key),
      );

      const existingNote =
        typeof remote.note === 'string'
          ? remote.note
          : typeof base.note === 'string'
            ? base.note
            : null;
      const plannedNote = contactNote(existingNote ?? '', formatV14ContactNote({name:c.name,
        gender:c.gender, birthday:c.birthday, phone:c.primary_phone, idNo:decryptedIdNo, homeAddress:c.address}));
      items.push({
        customer_id: c.id,
        customer_name: c.name,
        approval_hash:createHash('sha256').update(JSON.stringify([c.id,c.version,matchedHref,matchedEtag,plannedNote,sanitized,diff])).digest('hex'),
        matched_href:matchedHref, matched_etag:matchedEtag,
        contact_link_status: link?.sync_status ?? (cardMatch ? 'matched_by_phone' : 'unlinked'),
        write_gate_status: gateStatus,
        privacy_fence_mode: 'muse_contact_fields',
        planned_followup_note: plannedNote,
        sanitized_payload: sanitized,
        diff,
        pending_reminders: pendingReminders,
      });
    }
    return items;
  }

  async applySync(
    params: {
      customerId?: string;
      customerIds?: string[];
      query?: string;
      minPremium?: number;
      onlyWithPhone?: boolean;
      hasManualSummary?: boolean;
      createMissing?: boolean;
      limit?: number;
      offset?: number;
      resolutions?: Array<{ conflict_id: string } & ResolveConflictInput>;
      sessionId?: string;
      approvedPreviews?: Record<string,string>;
    },
    actor: ActorContext,
  ) {
    if (!this.contactsWriteEnabled) {
      throw new IcloudWriteLockedError();
    }

    const resolved: string[] = [];
    for (const res of params.resolutions ?? []) {
      await this.store.resolveConflict(
        res.conflict_id,
        { resolution: res.resolution, custom_value: res.custom_value },
        actor,
      );
      resolved.push(res.conflict_id);
    }

    const requestedLimit = params.limit ?? (params.customerIds?.length ? params.customerIds.length : 10);
    const clampLimit = Math.min(Math.max(Number.isFinite(requestedLimit) ? Math.trunc(requestedLimit) : 10, 1), 50);
    const previews = await this.previewSync({
      sessionId: params.sessionId,
      customerId: params.customerId,
      customerIds: params.customerIds,
      query: params.query,
      minPremium: params.minPremium,
      onlyWithPhone: params.onlyWithPhone,
      hasManualSummary: params.hasManualSummary,
      limit: clampLimit,
      offset: params.offset,
    });
    if (params.approvedPreviews && (previews.length !== Object.keys(params.approvedPreviews).length ||
        previews.some(p => params.approvedPreviews![p.customer_id] !== p.approval_hash))) {
      throw new ConflictError('客户资料或原联系人已变化，请重新预览后确认');
    }
    const cardLookup = await this.loadCardDavLookup();

    const createdCustomers: string[] = [];
    const pushedCustomers: string[] = [];
    const pulledCustomers: string[] = [];
    const createdConflicts: string[] = [];
    const unlinkedCustomers: string[] = [];
    const skippedUnmatched: string[] = [];

    for (const item of previews) {
      if (item.diff.conflicts.length > 0) {
        const conflictSeed = deliverySeed(actor,'icloud_contact','update',item.customer_name,
          [item.customer_id, item.matched_etag, item.diff.conflicts],item.diff.toPushToRemote);
        await this.deliveries?.record(conflictSeed,'blocked','双方资料均有变更，须先核对冲突字段');
        const existingOpen = await this.store.listConflicts('open');
        for (const cf of item.diff.conflicts) {
          const alreadyOpen = existingOpen.some(
            (e) => e.entity_id === item.customer_id && e.field_name === cf.field,
          );
          if (!alreadyOpen) {
            const created = await this.store.createConflict({
              entity_type: 'customer',
              entity_id: item.customer_id,
              customer_name: item.customer_name,
              source_system: 'icloud_contact',
              field_name: cf.field,
              base_value: cf.baseValue,
              crm_value: cf.crmValue,
              remote_value: cf.remoteValue,
              remote_etag: null,
              status: 'open',
            });
            createdConflicts.push(created.id);
          }
        }
        continue;
      }

      if (Object.keys(item.diff.toPullToCrm).length > 0) {
        const detail = await this.store.getCustomer360(item.customer_id);
        await this.store.updateCustomer(
          item.customer_id,
          {
            expected_version: detail.customer.version,
            address:
              'address' in item.diff.toPullToCrm
                ? (item.diff.toPullToCrm.address as string | null)
                : undefined,
            birthday:
              'birthday' in item.diff.toPullToCrm
                ? (item.diff.toPullToCrm.birthday as string | null)
                : undefined,
            company_or_occupation:
              'company' in item.diff.toPullToCrm
                ? (item.diff.toPullToCrm.company as string | null)
                : undefined,
          },
          { actorType: 'sync_daemon', actorId: 'icloud_sync', crmOnly: true },
        );
        pulledCustomers.push(item.customer_id);
      }

      const links = await this.store.listExternalLinks(item.customer_id);
      const link = links.find((l) => l.system === 'icloud_contact');
      let cardRec: CardDavContactRecord | null = null;
      if (this.opts.cardDav) {
        cardRec = this.matchCardRecord(item.sanitized_payload.phones, link?.external_id, cardLookup);
        if (!cardRec && link?.external_id) {
          cardRec = await this.opts.cardDav.getCard(link.external_id);
        }
      }

      const baseNote = typeof link?.last_synced_payload?.note === 'string' ? link.last_synced_payload.note : null;
      const remoteNote = cardRec ? (cardRec.parsed.note ?? '') : null;
      const needsNoteUpdate = Boolean(
        item.planned_followup_note &&
          ((cardRec ? remoteNote : baseNote) !== item.planned_followup_note),
      );
      const needsPush = Object.keys(item.diff.toPushToRemote).length > 0 || !link || needsNoteUpdate;

        if (this.opts.cardDav && !cardRec && link) {
          await this.store.upsertExternalLink({...link, sync_status:'unlinked'});
          unlinkedCustomers.push(item.customer_id);
          const missing = deliverySeed(actor,'icloud_contact','update',item.customer_name,[item.customer_id,link.external_id,'missing']);
          await this.deliveries?.recordPreflight(missing,'原卡已移除，请核对关联');
          continue;
        }
      if (!needsPush) continue;

      const normalizedPhones = item.sanitized_payload.phones.map((p) => normalizePhone(p) || p);
      const syncedPayloadSnapshot: Record<string, unknown> = {
        fullName: item.sanitized_payload.fullName,
        phones: normalizedPhones,
        birthday: item.sanitized_payload.birthday,
        address: item.sanitized_payload.address,
        company: item.sanitized_payload.company,
        note: item.planned_followup_note,
      };

      if (this.opts.cardDav) {
        if (!cardRec && !params.customerId && !params.createMissing) {
          skippedUnmatched.push(item.customer_id);
          continue;
        }
        const patch:CardDavContactPatch = {...item.diff.toPushToRemote};
        const expected = cardRec ? {...cardValues(cardRec), ...patch, note:item.planned_followup_note} : syncedPayloadSnapshot;
        const seed = deliverySeed(actor,'icloud_contact',cardRec?'update':'create',item.customer_name,
          [item.customer_id, item.matched_etag, expected],expected,cardRec ? cardValues(cardRec) : undefined);
        seed.reconcileKind='legacy_contact';
        seed.after={...expected,customer_id:item.customer_id,native_uid:cardRec?.parsed.uid ?? item.customer_id,
          native_href:cardRec?.href ?? new URL(item.customer_id+'.vcf',await this.opts.cardDav.discoverAddressBook()).href};
        if (cardRec && (!cardRec.etag || cardRec.etag !== item.matched_etag || cardRec.href !== item.matched_href)) {
          await this.deliveries?.recordPreflight(seed,'原卡在预览后发生变化');
          throw new ConflictError('原卡在预览后发生变化');
        }
        if (!cardRec && !this.opts.cardDav.addToCustomerGroup) throw new Error('此通讯录通道无法核对「客户」分组');
        await claimAppleWrite(this.deliveries,seed);
        let appleAccepted = false;
        try {
          const written = cardRec
            ? await this.opts.cardDav.updateCardSurgical(cardRec.href, cardRec.etag, cardRec.rawVcard, patch,item.planned_followup_note)
            : await this.opts.cardDav.createCard(item.sanitized_payload,item.planned_followup_note,item.customer_id);
          appleAccepted = true;
          const read = await this.opts.cardDav.getCard(written.href);
          if (!read?.etag || !read.parsed.uid || read.parsed.uid !== (cardRec ? cardRec.parsed.uid : ('uid' in written ? written.uid : undefined)))
            throw new Error('未能按原联系人编号及版本核对写入');
          const observed = cardValues(read);
          for (const field of [...CONTACT_SYNC_FIELDS,'note']) {
            if (JSON.stringify(observed[field]) !== JSON.stringify(expected[field]))
              throw new Error('原联系人读回不符，请核对 ' + field);
          }
          if (!cardRec) await this.opts.cardDav.addToCustomerGroup!(read.parsed.uid);
          await this.store.upsertExternalLink({customer_id:item.customer_id, system:'icloud_contact',
            external_id:read.href,secondary_key:read.parsed.uid,remote_etag:read.etag,last_synced_hash:null,
            last_synced_payload:observed,sync_status:'linked',last_synced_at:new Date().toISOString()});
          await this.deliveries?.record({...seed,observed:{...observed,etag:read.etag, ...(cardRec ? {} : {group:'客户'})}},
            'verified','已按原编号核对姓名、电话、备注及写入字段');
          if (!cardRec) createdCustomers.push(item.customer_id);
          pushedCustomers.push(item.customer_id);
        } catch (err) {
          const conflict = !appleAccepted && err instanceof ConflictError;
          await this.deliveries?.record(seed,conflict ? 'blocked' : 'needs_review',
            conflict ? '原卡版本冲突，已停止写入' : '写入或读回未确认，请按原卡核对');
          if (!conflict) throw err;
          const row = await this.store.createConflict({entity_type:'customer',entity_id:item.customer_id,
            customer_name:item.customer_name,source_system:'icloud_contact',field_name:'carddav_etag',
            base_value:link?.remote_etag ?? null,crm_value:item.planned_followup_note,remote_value:cardRec?.etag ?? null,
            remote_etag:cardRec?.etag ?? null,status:'open'});
          createdConflicts.push(row.id);
        }
        continue;
      }

      if (!this.transport.isLive || !params.sessionId || !link) {
        skippedUnmatched.push(item.customer_id);
        continue;
      }
      const original = await this.readMcpCard(link.external_id, params.sessionId);
      if (!original.etag || original.etag !== item.matched_etag || item.matched_href !== link.external_id)
        throw new ConflictError('MCP 原卡版本不一致，请重新预览');
      const patch = {...item.diff.toPushToRemote, note:item.planned_followup_note};
      const expected:Record<string,unknown> = {...original.fields, ...patch};
      const seed = deliverySeed(actor,'icloud_contact','update',item.customer_name,
        [item.customer_id,link.external_id,original.etag,expected],expected,original.fields);
      await claimAppleWrite(this.deliveries,seed);
      try {
        await this.transport.callTool('contacts_update', {session_id:params.sessionId,contact_id:link.external_id,
          expected_etag:original.etag,patch});
        const result = await this.readMcpCard(link.external_id, params.sessionId);
        if (!result.etag || Object.keys(expected).some(k=>JSON.stringify(expected[k])!==JSON.stringify(result.fields[k])))
          throw new Error('MCP 原联系人写后读回不一致');
        await this.store.upsertExternalLink({...link,last_synced_payload:result.fields,remote_etag:result.etag,
          sync_status:'linked',last_synced_at:new Date().toISOString()});
        await this.deliveries?.record({...seed,observed:result.fields},'verified','已从 MCP 重读原联系人');
      } catch (err) {
        await this.deliveries?.record(seed,'needs_review','MCP 写入结果待核对原联系人');
        throw err;
      }
      pushedCustomers.push(item.customer_id);
    }

    return {
      resolved_conflicts: resolved,
      created_customers: createdCustomers,
      pushed_customers: pushedCustomers,
      pulled_customers: pulledCustomers,
      created_conflicts: createdConflicts,
      unlinked_customers: unlinkedCustomers,
      skipped_unmatched: skippedUnmatched,
      mode: this.opts.cardDav
        ? 'live_carddav'
        : this.transport.isLive
          ? 'live_mcp'
          : 'dry_snapshot',
    };
  }
}
