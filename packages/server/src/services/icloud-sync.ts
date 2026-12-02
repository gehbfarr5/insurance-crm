import {createHash} from 'node:crypto';
import {
  type Customer,
  type Followup,
  type ExternalLink,
  type ResolveConflictInput,
  type UpdateCustomerInput,
  buildIcloudContactPayload,
  computeThreeWayDiff,
  formatV14ContactNote,
  stripNameCategoryPrefix,
  formatMuseReminderPayload,
  normalizePhone,
  isValidIsoDate,
} from '@insurance-crm/shared';
import type { CardDavContactPatch, CardDavContactRecord, CardDavTransport } from './carddav-client.js';
import type { AppleDeliveryJournal } from './apple-deliveries.js';
import { claimAppleWrite, deliverySeed, seedFromLog } from './legacy-apple-delivery.js';
import { cardFields, contactFields, contactFieldValue, contactPhoneSet } from './contact-delivery.js';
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

const CONTACT_SYNC_FIELDS = [...contactFields];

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
  return { ...cardFields(card), note: card.parsed.note ?? '' };
}

function sameContactField(field: string, a: unknown, b: unknown) {
  return JSON.stringify(contactFieldValue(field, a)) === JSON.stringify(contactFieldValue(field, b));
}

function readableBirthday(value: unknown): value is string | null {
  return value === null || (typeof value === 'string' && isValidIsoDate(value));
}

function pullContactFields(customer: Customer, fields: Record<string, unknown>, nativePhones: string[]): UpdateCustomerInput {
  const patch: UpdateCustomerInput = { expected_version: customer.version, crm_only: true };
  if ('fullName' in fields) {
    if (typeof fields.fullName !== 'string' || !fields.fullName.trim()) throw new ConflictError('原联系人姓名为空，请核对后再同步');
    const name = customer.name.trim();
    const prefix = name.slice(0, name.length - stripNameCategoryPrefix(name).length);
    patch.name = prefix + fields.fullName.trim();
  }
  if ('phones' in fields) {
    const phones = [...new Set(nativePhones.map(phone => normalizePhone(phone) || phone))];
    const currentPrimary = normalizePhone(customer.primary_phone);
    patch.primary_phone = phones.includes(currentPrimary) ? currentPrimary : phones[0] ?? null;
    patch.phones = phones.map(value => {
      const previous = customer.phones.find(phone => (normalizePhone(phone.value) || phone.value) === value);
      return { value, label: previous?.label ?? 'mobile', is_primary: value === patch.primary_phone };
    });
  }
  if ('birthday' in fields) {
    if (!readableBirthday(fields.birthday)) {
      throw new ConflictError('原联系人生日缺少年月日，请核对后再同步');
    }
    patch.birthday = fields.birthday;
    patch.birthday_source = 'icloud';
  }
  if ('address' in fields) patch.address = fields.address as string | null;
  if ('company' in fields) patch.company_or_occupation = fields.company as string | null;
  return patch;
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
      field=>sameContactField(field,entry.after[field],values[field]));
    const groupOk=entry.operation!=='create' || (exact && await dav.isInCustomerGroup?.(native_uid));
    const seed=seedFromLog(entry);
    if (exact && groupOk && card?.etag) {
      const link=(await this.store.listExternalLinks(customer_id)).find(l=>l.system==='icloud_contact');
      if(link && link.external_id!==native_href) throw new ConflictError('客户当前已关联另一原卡');
      if (link) await this.store.observeIcloudContact({link, etag:card.etag, uid:native_uid, values});
      else await this.store.upsertExternalLink({customer_id,system:'icloud_contact',external_id:native_href,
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
    const phoneValues = data.phones.map((phone:unknown)=>{
      const value=typeof phone==='string'?phone:(phone as {value?:string}|null)?.value;
      if (typeof value !== 'string' || !value) throw new ConflictError('MCP 原卡电话格式无法核对');
      return value;
    });
    const fields:Record<string,unknown> = {fullName:stripNameCategoryPrefix(fullName), phones:contactPhoneSet(phoneValues),
      note:data.note ?? '',birthday:data.birthday ?? null,address:data.address ?? null,company:data.company ?? null};
    return {fields,phoneValues,etag:typeof data.etag==='string'?data.etag:null};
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
      if (rec.parsed.isGroup) continue;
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
    return (await this.prepareSync(filter)).map(({item})=>item);
  }

  private async prepareSync(filter: IcloudPreviewFilter) {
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

    const items: Array<{item: IcloudPreviewItem; customer: Customer; link?: ExternalLink}> = [];
    for (const c of targets) {
      const decryptedIdNo = decryptedIdMap.get(c.id) ?? null;
      const {phones,birthday,address,company} = buildIcloudContactPayload(c);
      const sanitized = {fullName: stripNameCategoryPrefix(c.name),phones,birthday,address,company,
        groupNames:['客户'],idNo:decryptedIdNo ?? undefined};
      const link = allLinks.find((l) => l.customer_id === c.id && l.system === 'icloud_contact');
      const base = (link?.last_synced_payload ?? {}) as Record<string, unknown>;

      const remote: Record<string, unknown> = { ...base };
      let cardMatch = this.matchCardRecord(sanitized.phones, link?.external_id, cardLookup);
      if (!cardMatch && link && this.opts.cardDav) cardMatch = await this.opts.cardDav.getCard(link.external_id);
      if (cardMatch && (cardMatch.parsed.isGroup || !cardMatch.parsed.uid ||
        (link?.secondary_key && link.secondary_key !== cardMatch.parsed.uid))) {
        throw new ConflictError('原联系人编号已变化，请核对关联');
      }
      if (!link && cardMatch && stripNameCategoryPrefix(cardMatch.parsed.fn ?? '').trim() !== sanitized.fullName.trim())
        throw new ConflictError('电话匹配的原卡姓名不同，请先核对身份');
      let matchedHref = cardMatch?.href ?? null;
      let matchedEtag = cardMatch?.etag ?? null;
      let nativePhones = cardMatch?.parsed.rawPhones ?? [];
      if (cardMatch) {
        Object.assign(remote,cardValues(cardMatch));
      } else if (!this.opts.cardDav && this.transport.isLive && link?.external_id && filter.sessionId) {
        const native = await this.readMcpCard(link.external_id, filter.sessionId);
        Object.assign(remote, native.fields);
        matchedHref = link.external_id;
        matchedEtag = native.etag;
        nativePhones = native.phoneValues;
      }

      for (const cf of matchedHref ? [] : openConflicts) {
        if (cf.entity_id === c.id && cf.source_system === 'icloud_contact') {
          const mappedField = cf.field_name === 'primary_phone' ? 'phones' : cf.field_name;
          remote[mappedField] = contactFieldValue(mappedField, cf.remote_value);
        }
      }

      const crmComparable: Record<string, unknown> = {
        fullName: sanitized.fullName,
        phones: contactPhoneSet(sanitized.phones),
        birthday: sanitized.birthday,
        address: sanitized.address,
        company: sanitized.company,
      };
      const baseNormalized = Object.fromEntries(Object.entries(base).map(([field,value]) => [field,contactFieldValue(field,value)]));
      const diff = computeThreeWayDiff(baseNormalized, crmComparable, remote, CONTACT_SYNC_FIELDS);
      // A vCard can store a birthday with no year, which the CRM date column cannot represent.
      if ('birthday' in diff.toPullToCrm && !readableBirthday(diff.toPullToCrm.birthday)) {
        diff.conflicts.push({field:'birthday',baseValue:baseNormalized.birthday ?? null,
          crmValue:crmComparable.birthday,remoteValue:diff.toPullToCrm.birthday});
        delete diff.toPullToCrm.birthday;
      }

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
      const pull = matchedHref && Object.keys(diff.toPullToCrm).length ? pullContactFields(c, diff.toPullToCrm, nativePhones) : undefined;
      const plannedNote = contactNote(existingNote ?? '', formatV14ContactNote({name:pull?.name ?? c.name, gender:c.gender,
        birthday:pull?.birthday !== undefined ? pull.birthday : c.birthday,
        phone:pull?.primary_phone !== undefined ? pull.primary_phone : c.primary_phone, idNo:decryptedIdNo,
        homeAddress:pull?.address !== undefined ? pull.address : c.address}));
      items.push({customer:c,link,item:{
        customer_id: c.id,
        customer_name: c.name,
        approval_hash:createHash('sha256').update(JSON.stringify([c.id,c.version,link?.id,matchedHref,matchedEtag,plannedNote,sanitized,diff])).digest('hex'),
        matched_href:matchedHref, matched_etag:matchedEtag,
        contact_link_status: link?.sync_status ?? (cardMatch ? 'matched_by_phone' : 'unlinked'),
        write_gate_status: gateStatus,
        privacy_fence_mode: 'muse_contact_fields',
        planned_followup_note: plannedNote,
        sanitized_payload: sanitized,
        diff,
        pending_reminders: pendingReminders,
      }});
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
    const previews = await this.prepareSync({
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
        previews.some(({item}) => params.approvedPreviews![item.customer_id] !== item.approval_hash))) {
      throw new ConflictError('客户资料或原联系人已变化，请重新预览后确认');
    }
    const createdCustomers: string[] = [];
    const pushedCustomers: string[] = [];
    const pulledCustomers: string[] = [];
    const createdConflicts: string[] = [];
    const unlinkedCustomers: string[] = [];
    const skippedUnmatched: string[] = [];

    for (const {item, customer, link: previewLink} of previews) {
      if (item.diff.conflicts.length > 0) {
        const conflictSeed = deliverySeed(actor,'icloud_contact','update',item.customer_name,
          [item.customer_id, item.matched_etag, item.diff.conflicts],item.diff.toPushToRemote);
        await this.deliveries?.record(conflictSeed,'blocked','双方资料均有变更，须先核对冲突字段');
        const existingOpen = await this.store.listConflicts('open');
        for (const cf of item.diff.conflicts) {
          const alreadyOpen = existingOpen.some(
            (e) => e.entity_id === item.customer_id && e.source_system === 'icloud_contact' && e.field_name === cf.field,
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
              remote_etag: item.matched_etag,
              status: 'open',
            });
            createdConflicts.push(created.id);
          }
        }
        continue;
      }

      let link = previewLink;
      const cardHref = item.matched_href ?? link?.external_id;
      const cardRec = this.opts.cardDav && cardHref ? await this.opts.cardDav.getCard(cardHref) : null;
      const original = !this.opts.cardDav && this.transport.isLive && params.sessionId && link
        ? await this.readMcpCard(link.external_id, params.sessionId) : undefined;
      const etag = cardRec?.etag ?? original?.etag;
      const uid = cardRec?.parsed.uid ?? (original ? link?.secondary_key ?? link?.external_id : undefined);
      if ((item.matched_href || cardRec || original) && (!etag || etag !== item.matched_etag || !uid ||
          (cardRec && (cardRec.href !== item.matched_href || cardRec.parsed.isGroup ||
            (link?.secondary_key && link.secondary_key !== uid))))) {
        const message = '原卡在预览后发生变化，请重新预览';
        const seed = deliverySeed(actor,'icloud_contact','update',item.customer_name,
          [item.customer_id,item.matched_href,item.matched_etag,'changed'],item.diff.toPushToRemote);
        await this.deliveries?.recordPreflight(seed,message);
        throw new ConflictError(message);
      }

      if (this.opts.cardDav && !cardRec && link) {
        await this.store.upsertExternalLink({...link, sync_status:'unlinked'});
        unlinkedCustomers.push(item.customer_id);
        const missing = deliverySeed(actor,'icloud_contact','update',item.customer_name,[item.customer_id,link.external_id,'missing']);
        await this.deliveries?.recordPreflight(missing,'原卡已移除，请核对关联');
        continue;
      }

      const native = cardRec ? cardValues(cardRec) : original?.fields;
      const needsPush = Object.keys(item.diff.toPushToRemote).length > 0 || !link ||
        (!!item.planned_followup_note && native?.note !== item.planned_followup_note);
      const pulling = native && Object.keys(item.diff.toPullToCrm).length > 0;
      let customerVersion = customer.version;
      if (pulling) {
        const patch = pullContactFields(customer, item.diff.toPullToCrm,
          cardRec?.parsed.rawPhones ?? original!.phoneValues);
        const observation = link && etag && uid
          ? {link, etag, uid, values: needsPush ? item.diff.toPullToCrm : native}
          : undefined;
        const updated = await this.store.updateCustomer(customer.id, patch,
          { actorType: 'sync_daemon', actorId: 'icloud_sync', crmOnly: true }, observation);
        customerVersion = updated.version;
        pulledCustomers.push(item.customer_id);
        if (observation) {
          link = { ...observation.link, secondary_key: observation.uid, remote_etag: observation.etag, sync_status: 'linked',
            last_synced_payload: { ...observation.link.last_synced_payload, ...observation.values } };
        }
      }
      if (!needsPush) {
        if (!pulling && link && native && etag && uid && (link.remote_etag !== etag || link.sync_status !== 'linked' ||
          Object.keys(native).some(field => !sameContactField(field, native[field], link.last_synced_payload?.[field])))) {
          await this.store.observeIcloudContact({link, etag, uid, values:native});
        }
        continue;
      }

      if ((await this.store.getCustomer360(customer.id)).customer.version !== customerVersion) {
        throw new ConflictError('客户资料已经变化，请重新预览');
      }
      const syncedPayloadSnapshot: Record<string, unknown> = {
        fullName: item.sanitized_payload.fullName,
        phones: contactPhoneSet(item.sanitized_payload.phones),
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
            if (!sameContactField(field, observed[field], expected[field]))
              throw new Error('原联系人读回不符，请核对 ' + field);
          }
          if (!cardRec) await this.opts.cardDav.addToCustomerGroup!(read.parsed.uid);
          if (link) await this.store.observeIcloudContact({link, etag:read.etag, uid:read.parsed.uid, values:observed});
          else await this.store.upsertExternalLink({customer_id:item.customer_id, system:'icloud_contact',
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

      if (!original || !params.sessionId || !link || !uid) {
        skippedUnmatched.push(item.customer_id);
        continue;
      }
      const patch = {...item.diff.toPushToRemote, note:item.planned_followup_note};
      const expected:Record<string,unknown> = {...original.fields, ...patch};
      const seed = deliverySeed(actor,'icloud_contact','update',item.customer_name,
        [item.customer_id,link.external_id,original.etag,expected],expected,original.fields);
      await claimAppleWrite(this.deliveries,seed);
      try {
        await this.transport.callTool('contacts_update', {session_id:params.sessionId,contact_id:link.external_id,
          expected_etag:original.etag,patch});
        const result = await this.readMcpCard(link.external_id, params.sessionId);
        if (!result.etag || Object.keys(expected).some(k=>!sameContactField(k,expected[k],result.fields[k])))
          throw new Error('MCP 原联系人写后读回不一致');
        await this.store.observeIcloudContact({link, etag:result.etag, uid, values:result.fields});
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
