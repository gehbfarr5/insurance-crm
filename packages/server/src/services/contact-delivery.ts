import {randomUUID} from 'node:crypto';
import {isValidIsoDate,type UpdateCustomerInput,type ResolveConflictInput,type SyncConflict,buildIcloudContactPayload,normalizePhone,stripNameCategoryPrefix,type Customer,type ExternalLink,type AppleDeliveryStatus} from '@insurance-crm/shared';
import {AppleDeliveryJournal,newDelivery,type DeliveryInternal,type DeliverySeed} from './apple-deliveries.js';
import type {CardDavContactRecord,CardDavContactPatch,CardDavTransport} from './carddav-client.js';
import {ConflictError,ValidationError,type ActorContext,type CrmStore} from './store.js';

export const contactFields=['fullName','phones','birthday','address','company'] as const;
export function contactPhoneSet(values: readonly string[]) {
  return [...new Set(values.map(p => normalizePhone(p) || p))].sort();
}
export function contactFieldValue(field: string, value: unknown): unknown {
  if (field === 'phones' && Array.isArray(value) && value.every(p => typeof p === 'string')) return contactPhoneSet(value);
  if (field === 'fullName' && typeof value === 'string') return stripNameCategoryPrefix(value);
  return value;
}
export function cardFields(card:CardDavContactRecord):Record<string,unknown> {
  const c=card.parsed;
  return {fullName:contactFieldValue('fullName',c.fn),phones:contactPhoneSet(c.rawPhones),birthday:c.birthday,address:c.address,company:c.company};
}
function crmFields(c:Customer):Record<string,unknown> {
  const p=buildIcloudContactPayload(c);
  return {fullName:stripNameCategoryPrefix(p.fullName),phones:contactPhoneSet(p.phones),birthday:p.birthday,address:p.address,company:p.company};
}
const same=(a:unknown,b:unknown)=>JSON.stringify(a)===JSON.stringify(b);

export function readableBirthday(value: unknown): value is string | null {
  return value === null || (typeof value === 'string' && isValidIsoDate(value));
}

export function pullContactFields(customer: Customer, fields: Record<string, unknown>, nativePhones: string[]):
    Pick<UpdateCustomerInput, 'expected_version'|'crm_only'|'name'|'primary_phone'|'phones'|'address'|'company_or_occupation'|'birthday'|'birthday_source'> {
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
  for (const field of ['address','company']) {
    if (field in fields && fields[field] !== null && typeof fields[field] !== 'string') throw new ValidationError('地址或单位需为文本');
  }
  if ('address' in fields) patch.address = fields.address as string | null;
  if ('company' in fields) patch.company_or_occupation = fields.company as string | null;
  return patch;
}

export function contactChange(prior:Customer,current:Customer,link:Pick<ExternalLink,'id'|'external_id'|'secondary_key'|'last_synced_payload'>,actor:ActorContext) {
  const old=crmFields(prior),next=crmFields(current);
  const before:Record<string,unknown>={},after:Record<string,unknown>={};
  for(const field of contactFields) if(!same(old[field],next[field])) {before[field]=old[field];after[field]=next[field];}
  if(!Object.keys(after).length) return;
  const base = link.last_synced_payload ?? {};
  const remoteBefore = Object.fromEntries(Object.keys(after).filter(field => Object.hasOwn(base, field))
    .map(field => [field, contactFieldValue(field, base[field])]));
  return newDelivery({id:randomUUID(),source:'background',operation:'update',destination:'contact_fields',
    actorId:actor.actorId,actorType:actor.actorType,target:current.name,before,after,reconcileKind:'contact_fields'},'queued',
    '已保存 CRM 资料，等待核对关联的 iCloud 原联系人',
    {customerId:current.id,binding:link.id,href:link.external_id,uid:link.secondary_key,version:current.version,remoteBefore});
}

export class ContactDeliveryWorker {
  private timer?:ReturnType<typeof setInterval>;
  private active?:Promise<void>;
  constructor(private readonly journal:AppleDeliveryJournal,private readonly store:CrmStore,
    private readonly cardDav:CardDavTransport|undefined,readonly enabled:boolean) {}
  start(seconds:number) {
    if(!this.enabled || !this.cardDav || !Number.isFinite(seconds) || seconds<=0) return;
    this.timer=setInterval(()=>{void this.tick().catch(e=>console.error('[crm-contact-delivery]',e instanceof Error?e.name:'error'));},seconds*1000);
    this.timer.unref();
  }
  async stop() {if(this.timer) clearInterval(this.timer);await this.active;}
  async tick() {
    if(this.active) return this.active;
    this.active=this.processPending().finally(()=>{this.active=undefined;});
    return this.active;
  }
  private async processPending() {
    if(!this.enabled || !this.cardDav) return;
    for(let n=0;n<20;n++) {
      if(!await this.journal.backgroundAllowed('contact_fields')) break;
      const picked=await this.journal.nextContact();
      if(!picked) break;
      await this.apply(picked.row,picked.recover);
    }
  }
  async reconcile(id:string) {
    const row=await this.journal.internal(id);
    if(!row?.work || row.work.kind==='campaign') throw new ValidationError('没有可核对的后台联系人变更');
    if(row.status==='needs_review' || row.status==='blocked') await this.apply(row,true);
    return this.journal.get(id);
  }
  async retry(id:string) {
    const row=await this.journal.internal(id);
    if(!row?.work || row.work.kind==='campaign' || row.status!=='blocked') throw new ValidationError('仅已确定尚未写入的联系人变更可重新排队');
    const seed=this.seed(row);
    await this.journal.record(seed,'queued','顾问要求按原始资料差异和最新版本重新检查');
    return this.journal.get(id);
  }
  private seed(row:DeliveryInternal):DeliverySeed {
    return {id:row.id,groupId:row.group_id,source:'background',actorId:row.actor_id,actorType:row.actor_type,
      destination:row.destination,operation:row.operation,target:row.target,before:row.before,after:row.after,reconcileKind:'contact_fields'};
  }
  private async apply(row:DeliveryInternal,readOnly:boolean) {
    const w=row.work,seed=this.seed(row);
    if(!w || w.kind==='campaign') throw new ValidationError('原联系人任务不存在');
    let dispatched=false,appleAccepted=false,status:AppleDeliveryStatus='blocked',message='';
    try {
      if(!this.cardDav) throw new Error('iCloud 通讯录未连接');
      const {external_links}=await this.store.getCustomer360(w.customerId);
      const bindings=external_links.filter(l=>l.system==='icloud_contact' && l.sync_status==='linked');
      const link=bindings.length===1 ? bindings[0]:undefined;
      if(!link || link.id!==w.binding || link.external_id!==w.href || (w.uid && link.secondary_key!==w.uid)) throw new Error('原联系人关联已变更，须核对');
      let card=await this.cardDav.getCard(w.href);
      if(!card || !card.etag || !card.parsed.uid || card.href!==w.href || card.parsed.isGroup ||
        ((w.uid ?? link.secondary_key) && card.parsed.uid!==(w.uid ?? link.secondary_key))) throw new Error('未能核对原联系人编号和版本');
      const fields=Object.keys(row.after);
      const observed=(c:CardDavContactRecord)=>{
        const values = cardFields(c);
        return Object.fromEntries(fields.map(k=>[k,values[k]]));
      };
      const targets=Object.fromEntries(fields.map(field => [field,contactFieldValue(field,row.after[field])]));
      const current=observed(card);seed.observed=current;
      const changedFields=fields.filter(field => !same(current[field],targets[field]));
      if(changedFields.length) {
        const patch:Record<string,unknown>={};
        const latest=link.last_synced_payload ?? {};
        const queuedBase=w.remoteBefore ?? (link.last_synced_at && link.last_synced_at<=row.created_at ? latest : {});
        const previous=await this.journal.priorVerifiedContactValues(w, changedFields);
        for(const field of changedFields) {
          // A different baseline is safe when an earlier queued change verified it, not
          // merely because a later manual refresh observed another value on the phone.
          const hasBaseline=Object.hasOwn(latest,field);
          const original=Object.hasOwn(queuedBase,field) ? queuedBase[field] : row.before[field];
          const fromQueue=Object.hasOwn(previous,field) && same(current[field],contactFieldValue(field,previous[field]));
          const known= same(current[field],contactFieldValue(field,original)) || fromQueue;
          if(!known || (hasBaseline && !same(current[field],contactFieldValue(field,latest[field])))) {
            throw new Error('iCloud 和 CRM 都已修改同一字段，需要核对双方内容');
          }
          patch[field]=targets[field];
        }
        if(readOnly) throw new Error('已核对当前原件，目标字段尚未写入；可以重新排队');
        if(!this.enabled || !await this.journal.backgroundAllowed('contact_fields')) {
          await this.journal.record(seed,'queued','后台已暂停，保留本次变更');return;
        }
        // Replacing TEL/ADR/ORG replaces that structured property. A user may have
        // extra addresses, labels or organisations on the phone: require review in that case.
        if(('address' in patch && (card.rawVcard.match(/^(?:[^.:\r\n]+\.)?ADR[;:]/gim)??[]).length>1) ||
           ('company' in patch && (card.rawVcard.match(/^(?:[^.:\r\n]+\.)?ORG[;:]/gim)??[]).length>1))
          throw new Error('原联系人有多组地址或单位，需手工核对');
        dispatched=true;
        await this.cardDav.updateCardSurgical(card.href,card.etag,card.rawVcard,patch as CardDavContactPatch,null);
        appleAccepted=true;
        const read=await this.cardDav.getCard(w.href);
        if(!read || !read.etag || read.href!==w.href || read.parsed.uid!==card.parsed.uid) throw new Error('写后未能按原编号读回');
        card=read;
      }
      seed.observed=observed(card);
      if(!fields.every(k=>same(targets[k],seed.observed![k]))) throw new Error('原联系人的字段读回不一致');
      // Update only fields whose remote content was independently verified.
      if(!card.etag || !card.parsed.uid) throw new Error('读回后原联系人缺少编号或版本');
      await this.store.observeIcloudContact({link,etag:card.etag,uid:card.parsed.uid,values:seed.observed});
      status='verified';message='已按原编号核对 iCloud 联系人及本次变更字段';
    } catch(error) {
      const errorText=error instanceof Error ? error.message:'';
      const transient=error instanceof Error && (['AbortError','TimeoutError'].includes(error.name) ||
        /(?:fetch failed|network|ECONNRESET|ETIMEDOUT|HTTP (?:429|50[0234]))/i.test(errorText));
      if(!readOnly && !dispatched && transient &&
        await this.journal.deferContact({...row,work:w},'读取原联系人暂时失败，已延后重试，尚未向 Apple 派发写入')) return;
      status=dispatched && (appleAccepted || !(error instanceof ConflictError)) ? 'needs_review' : 'blocked';
      if(readOnly && row.status==='needs_review' && !seed.observed) status='needs_review';
      message=error instanceof Error ? error.message : '原联系人未能核对';
    }
    await this.journal.record(seed,status,message);
  }
}

// Deciding a field conflict acknowledges the observed remote value. A local
// choice must remain a difference until a separately approved remote write.
export function contactDecision(
  cf: SyncConflict, customer: Customer, input: ResolveConflictInput,
  links: Array<Pick<ExternalLink, 'id'|'last_synced_payload'|'remote_etag'|'sync_status'>>,
  hasOtherOpen: boolean,
) {
  if (cf.status !== 'open') throw new ConflictError('冲突已处理，请刷新列表');
  if (cf.entity_type !== 'customer' || cf.source_system !== 'icloud_contact' ||
      customer.id !== cf.entity_id || customer.deleted_at || customer.status !== 'active') {
    throw new ValidationError('目标不是有效的 iCloud 客户联系人，请先核对原件');
  }
  const field = cf.field_name === 'name' ? 'fullName' : cf.field_name === 'primary_phone' ? 'phones'
    : cf.field_name === 'company_or_occupation' ? 'company' : cf.field_name;
  if (!contactFields.some(key => key === field)) throw new ValidationError('该冲突需要核对原件，不能直接确认');
  const normalize = (value: unknown) => {
    if (field === 'phones') {
      const raw = cf.field_name === 'primary_phone' && !Array.isArray(value) ? (value == null ? [] : [value]) : value;
      if (!Array.isArray(raw) || raw.some(v => typeof v !== 'string' || !normalizePhone(v))) {
        throw new ValidationError('请核对电话号码后再处理');
      }
      return contactPhoneSet(raw);
    }
    if (value !== null && typeof value !== 'string') throw new ValidationError('该字段需要文本或明确的空值');
    return contactFieldValue(field, value);
  };
  const local = crmFields(customer);
  const current = local[field];
  if (!same(current, normalize(cf.crm_value))) throw new ConflictError('客户资料已有变化，请重新核对');
  if (links.length > 1 || links[0]?.sync_status === 'unlinked') throw new ConflictError('原卡关联有歧义，请重新核对');
  const link = links[0];
  if (link?.last_synced_payload && Object.hasOwn(link.last_synced_payload, field)) {
    const base = contactFieldValue(field, link.last_synced_payload[field]);
    if (!same(base, normalize(cf.base_value)) &&
        !(cf.remote_etag && cf.remote_etag === link.remote_etag && same(base, normalize(cf.remote_value)))) {
      throw new ConflictError('原卡比对基准已变化，请重新核对');
    }
  }
  const remote = normalize(cf.remote_value);
  const chosen = input.resolution === 'keep_crm' ? current : input.resolution === 'take_remote' ? remote : normalize(input.custom_value);
  const {expected_version: _, crm_only: __, ...patch} = pullContactFields(customer,
    input.resolution === 'keep_crm' ? {} : { [field]: chosen }, Array.isArray(chosen) ? chosen : []);
  const resolved: SyncConflict['status'] = input.resolution === 'keep_crm' ? 'resolved_keep_crm'
    : input.resolution === 'take_remote' ? 'resolved_take_remote' : 'resolved_custom';
  // The last open field can be taken from iCloud after a prior local
  // decision. Do not drop the outstanding local change in that case.
  const differsElsewhere = contactFields.some(key => key !== field &&
    Object.hasOwn(link?.last_synced_payload ?? {}, key) &&
    !same(local[key], contactFieldValue(key, link?.last_synced_payload?.[key])));
  const state: ExternalLink['sync_status'] = hasOtherOpen ? 'conflict' : !same(chosen,remote) || !cf.remote_etag ||
    differsElsewhere || link?.sync_status === 'pending_push' ? 'pending_push' : 'linked';
  const binding = link ? {
    last_synced_payload: { ...link.last_synced_payload, [field]: remote }, last_synced_hash: null,
    remote_etag: cf.remote_etag ?? link.remote_etag, sync_status: state,
  } : undefined;
  return { resolved, patch, chosen, binding };
}
