import type {PoolClient} from 'pg';
import {cardFields} from './contact-delivery.js';
import type {AppleDeliveryJournal,DeliverySeed} from './apple-deliveries.js';
import { randomUUID } from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {assertSafeLockscreenTitle, isValidIsoDate, normalizePhone, type IntakeContactFields, type IntakeItem, type IntakePreviewInput, type IntakePreview,
  type CalendarEntry, type WorkReminder, type IntakeReceipt, type TodayResult, type TodaySource } from '@insurance-crm/shared';
import type { CardDavTransport, CardDavContactRecord } from './carddav-client.js';
import { AppleNotesUnavailable, type AppleNotesProvider } from './apple-notes.js';
import { z } from 'zod';
import {createdEventMatches, type WorkCalendar} from './work-calendar.js';
import { matchesWorkReminder, workReminderRecordId, type RemindersSyncService } from './reminders-sync.js';
import {appendContactFacts, checkWorkReminder} from './intake-writing-rules.js';
import { IntakeJournal, type StoredIntake } from './intake-journal.js';
import type { IntakeModel } from './intake-model.js';
import { ConflictError, ValidationError, type CrmStore, type ActorContext } from './store.js';

export interface PlannerOptions {
  store: CrmStore; journal: IntakeJournal; reminders: RemindersSyncService; calendar?: WorkCalendar;
  notes?: AppleNotesProvider; deliveries?:AppleDeliveryJournal;
  cardDav?: CardDavTransport; contactsWrite: boolean; calendarWrite: boolean; calendarCreate?: boolean;
  model?: (provider?: IntakePreviewInput['provider'])=>IntakeModel | undefined;
}
const workList='工作待办 Work';
export class IntakeModelUnavailable extends Error {}
function errorText(error: unknown) {
  if (error instanceof ValidationError || error instanceof ConflictError) return error.message;
  return '连接或原对象读回未通过，请核对该项';
}
function assertRule(value: unknown, message:string): asserts value {
  if (!value) throw new ValidationError(message);
}
const present = (s?: string) => !!s?.trim();
const sourceOf=(item:IntakeItem,input:IntakePreviewInput)=>input.source_call_id || 'crm-intake:'+item.id;
const phoneInput=(item:IntakeItem,input:IntakePreviewInput)=>({phone:input.phone!,occurred_at:input.occurred_at!,
  time_precision:input.time_precision,source_call_id:sourceOf(item,input)});

type Observed=Record<string,unknown>;
function calendarReadback(event:CalendarEntry):Observed {
  return {id:event.id,uid:event.uid,etag:event.etag,title:event.title,body:event.description,start:event.start,end:event.end,status:event.status};
}
function reminderReadback(row:WorkReminder):Observed {
  return {id:row.id,list_id:row.list_id,title:row.title,body:row.notes,due_at:row.due_at,status:row.completed?'done':'open',all_day:row.all_day};
}
function linkedMessage(item:IntakeItem, observed:Observed) {
  if (!item.linked_followup || (item.status===undefined && item.due_at===undefined)) return;
  const field=item.status===undefined?'计划时间':item.due_at===undefined?'完成状态':'完成状态和计划时间';
  const warning=observed.linked_state==='in_sync'?'':'。其他字段仍需核对，请查看原提醒和 CRM 记录。';
  return '已核实原提醒和关联 CRM 待办的'+field+warning;
}
function contactReadback(card:CardDavContactRecord,fields:Observed):Observed {
  return {id:card.href,uid:card.parsed.uid,etag:card.etag,...fields};
}

export class PlannerIntake {
  private readonly lastSuccess=new Map<string,string>();
  private pendingTodayReminders?: Promise<TodayResult['reminders']>;
  constructor(private readonly o: PlannerOptions) {}
  private async source<T>(key:string, read:()=>Promise<T[]>):Promise<TodaySource<T>> {
    try {
      const items=await read(), at=new Date().toISOString();
      this.lastSuccess.delete(key);
      this.lastSuccess.set(key,at);
      if (this.lastSuccess.size>128) this.lastSuccess.delete(this.lastSuccess.keys().next().value!);
      return {status:'ready',items,last_success_at:at};
    } catch {
      return {status:'unavailable',items:[],last_success_at:this.lastSuccess.get(key)??null,
        message:key==='reminders'?'iCloud 工作待办未读取成功':'当前范围的 iCloud 工作日历未读取成功，空档未知'};
    }
  }
  private todayReminders() {
    // The bridge serializes Apple access. All date ranges display the same work list.
    this.pendingTodayReminders ??= this.source('reminders',()=>this.o.reminders.listWork(30_000))
      .finally(()=>{this.pendingTodayReminders=undefined;});
    return this.pendingTodayReminders;
  }
  readCalendar(from: string, to: string): Promise<TodayResult['calendar']> {
    const span=Date.parse(to)-Date.parse(from);
    assertRule(span>0 && span<=63*86400000,'日历范围须大于零且不超过 63 天');
    return this.source('calendar/'+from+'/'+to, async () => {
      assertRule(this.o.calendar,'iCloud 工作日历未连接');
      return (await this.o.calendar.list(from,to)).map(e=>({...e,editable:e.editable && this.o.calendarWrite}));
    });
  }
  async today(from:string,to:string):Promise<TodayResult> {
    const [calendar,reminders]=await Promise.all([
      this.readCalendar(from,to),
      this.todayReminders(),
    ]);
    return {calendar,reminders};
  }
  private async contact(customerId:string) {
    assertRule(this.o.cardDav,'原联系人读取通道未连接');
    const {customer}=await this.o.store.getCustomer360(customerId);
    const phone=normalizePhone(customer.primary_phone);
    assertRule(phone,'客户缺少已核实的电话号码');
    const cards=(await this.o.cardDav.listContacts()).filter(c=>!c.parsed.isGroup && c.parsed.phones.some(p=>normalizePhone(p)===phone));
    assertRule(cards.length===1 && cards[0].parsed.fn===customer.name,'电话、姓名未能唯一匹配原联系人');
    assertRule(cards[0].etag,'联系人版本不可用');
    return cards[0];
  }
  private async linkedCard(customerId:string) {
    assertRule(this.o.cardDav,'iCloud 通讯录未连接');
    const links=(await this.o.store.listExternalLinks(customerId)).filter(l=>l.system==='icloud_contact' && l.sync_status==='linked');
    assertRule(links.length===1 && links[0].secondary_key,'请先在客户详情通过「写入通讯录」核对并关联原卡');
    const card=await this.o.cardDav.getCard(links[0].external_id);
    assertRule(card?.href===links[0].external_id && card.parsed.uid===links[0].secondary_key && !card.parsed.isGroup && card.etag,
      '联系人关联编号或版本无法核对');
    return card;
  }
  private requestedCardFields(card:CardDavContactRecord,fields:IntakeContactFields) {
    const current=cardFields(card) as Record<keyof IntakeContactFields,string|string[]|null>;
    return Object.fromEntries((Object.keys(fields) as (keyof IntakeContactFields)[]).map(k=>[k,current[k]]));
  }
  private cardMatches(card:CardDavContactRecord,fields:IntakeContactFields) {
    const actual=this.requestedCardFields(card,fields);
    return (Object.keys(fields) as (keyof IntakeContactFields)[]).every(k=>
      k==='phones'?JSON.stringify(actual[k])===JSON.stringify([...fields.phones!].sort()):actual[k]===fields[k]);
  }
  private async validateContactFields(item:IntakeItem) {
    const fields=item.contact_fields;
    assertRule(item.operation==='update' && item.customer_id && fields && Object.keys(fields).length,'请选择客户并填写需要修改的通讯录字段');
    assertRule(this.o.contactsWrite,'联系人资料写入未开启');
    assertRule(!fields.birthday || isValidIsoDate(fields.birthday),'请填写真实生日 YYYY-MM-DD');
    assertRule(!item.body && !item.title,'联系人详细字段请逐项填写；交流记录可选择联系人备注');
    const card=await this.linkedCard(item.customer_id);
    assertRule((!item.target_id || item.target_id===card.href) && (!item.etag || item.etag===card.etag),'联系人版本或原编号已改变');
    if(fields.phones) {
      const phones=fields.phones.map(v=>normalizePhone(v));
      assertRule(phones.every(Boolean) && new Set(phones).size===phones.length,'请核对本次电话号码');
      fields.phones=phones;
    }
    // The existing surgical vCard writer replaces the selected field; avoid discarding additional labels/addresses.
    if (fields.address) assertRule((card.rawVcard.match(/^(?:[^.:\r\n]+\.)?ADR[;:]/gim)??[]).length<=1,'原卡包含多个地址，请在通讯录按地址标签核对');
    if (fields.company) assertRule((card.rawVcard.match(/^(?:[^.:\r\n]+\.)?ORG[;:]/gim)??[]).length<=1,'原卡包含多个单位，请在通讯录核对');
    item.contact_uid=card.parsed.uid!;
    item.target_id=card.href;item.etag=card.etag!;
    item.before_contact_fields=this.requestedCardFields(card,fields);
    item.target_label='iCloud · '+(card.parsed.fn??'原联系人');
  }
  async listAppleNotes() {
    if (!this.o.notes?.list) throw new AppleNotesUnavailable('首尔 iCloud 备忘录列表尚未连接');
    return this.o.notes.list();
  }

  async readAppleNote(id: string) {
    if (!this.o.notes) throw new AppleNotesUnavailable('当前 CRM 未连接原生 Apple 备忘录');
    return this.o.notes.get(id);
  }

  private async validateAppleNote(item: IntakeItem) {
    const notes = this.o.notes;
    assertRule(notes, '当前 CRM 未连接原生 Apple 备忘录，保留本项草稿');
    if (item.operation === 'create') {
      assertRule(!item.target_id && !item.etag, '新备忘不能指向已有编号或版本');
      assertRule(present(item.title), '请填写新备忘的标题');
      assertRule(typeof item.body === 'string', '请填写新备忘的最终正文');
      const {folder,scope} = await notes.probe();
      item.note_scope=scope;
      item.target_label = folder + ' · 新建 · ' + item.title;
      return;
    }
    assertRule(item.target_id && z.string().uuid().safeParse(item.target_id).success, '请指定原工作备忘的 CRM 编号');
    const original = await notes.get(item.target_id);
    assertRule(original.status === 'present', '原工作备忘已不存在');
    assertRule(!item.etag || item.etag === original.etag, '原工作备忘已修改，请重新载入');
    item.etag = original.etag;
    item.before = {title:original.title, body:original.body};
    if (item.operation === 'delete') {
      assertRule((item.title === undefined || item.title === original.title) &&
        (item.body === undefined || item.body === original.body), '删除应核对原备忘的标题和正文');
      item.title = original.title;
      item.body = original.body;
    } else {
      item.title = item.title ?? original.title;
      item.body = item.body ?? original.body;
      assertRule(present(item.title), '请填写工作备忘标题');
    }
    item.target_label = original.folder + (item.operation === 'delete' ? ' · 删除 · ' : ' · 更新 · ') + original.title;
  }

  private async validate(item:IntakeItem, input:IntakePreviewInput) {
    assertRule(item.operation !== 'delete' || item.destination === 'apple_note', '仅受管 Apple 工作备忘支持按原编号删除');
    if (item.customer_id) {
      const {customer}=await this.o.store.getCustomer360(item.customer_id);
      item.target_label=customer.name;
    }
    if (item.campaign_id) assertRule((await this.o.store.listCampaigns()).some(c=>c.id===item.campaign_id),'未找到原活动');
    if (item.destination==='crm_timeline' || item.destination==='crm_work_memo') {
      assertRule(item.operation==='create','该项只支持新增一条记录');
      assertRule(present(item.body),'请填写最终正文');
      if (item.destination==='crm_work_memo') {
        assertRule(!item.customer_id && !item.outcome,'工作备忘请使用无客户目的地；客户沟通应选择原客户时间轴');
        item.target_label='今日 · 工作备忘';
      } else {
        assertRule(item.customer_id,'请选择原客户');
        if (item.outcome || input.source_call_id || input.occurred_at || input.phone) {
          assertRule(item.outcome && input.phone && input.occurred_at,'电话记录须有真实号码、实际开始时间和顾问确认的结果');
          const pre=await this.o.store.previewCallIntake(phoneInput(item,input));
          assertRule(pre.status!=='needs_review' && pre.customer.id===item.customer_id,'通话或客户需要人工核对');
          if (pre.status==='already_recorded') {
            item.target_id=pre.interaction.id;
            const original=(await this.o.store.getCustomer360(item.customer_id)).interactions.find(i=>i.id===pre.interaction.id);
            assertRule(original && original.summary===item.body && original.outcome===item.outcome &&
              (original.campaign_id??null)===(item.campaign_id??null),'同次电话已存在。请到原通话补充，勿另记一通');
            item.message='同一通话及其内容已存在，将沿用原记录';
          }
        } else assertRule(!item.campaign_id && !item.target_id,'请通过原活动或原沟通记录入口更新');
      }
      return;
    }
    if (item.destination==='contact_fields') return this.validateContactFields(item);
    assertRule(!item.contact_fields,'联系人详细字段须选择联系人资料目的地');
    if (item.destination==='apple_note') return this.validateAppleNote(item);
    if (item.destination==='icloud_reminder') {
      assertRule(this.o.reminders.isConfigured,'iCloud 工作待办未连接');
      assertRule(item.status!=='cancelled','请选择完成或改期；本入口不删除提醒');
      const rows=await this.o.reminders.listWork();
      const matches=item.target_id ? rows.filter(r=>r.id===item.target_id) : rows.filter(r=>r.title===item.title && !r.completed);
      assertRule(matches.length<2,'有多条同名提醒，请选择原事项');
      if (matches.length) {
        const match=matches[0];
        if (match.followup_id) {
          assertRule(match.editable && match.followup_version,'关联的原提醒暂时只读，请核对');
          item.linked_followup={id:match.followup_id,version:match.followup_version};
        }
        item.operation='update';item.target_id=match.id;
        item.before={title:match.title,body:match.notes,due_at:match.due_at,status:match.completed?'done':'open'};
        item.title=item.title??match.title; item.body=item.body??match.notes;
      } else {
        assertRule(!item.target_id && item.operation==='create','未找到原工作提醒');
        assertRule(item.status!=='done','不能新建一条已完成提醒');
      }
      await checkWorkReminder(item,matches[0]?.customer_id??null,this.o.store);
      item.target_label=workList+' · '+item.title;
      assertRule(this.o.reminders.writeEnabled,'iCloud 工作待办写入尚未开启');
      return;
    }
    if (item.destination==='icloud_calendar') {
      assertRule(this.o.calendar,'iCloud 工作日历未连接');
      if (item.operation==='create') {
        assertRule(this.o.calendarCreate && this.o.calendarWrite && this.o.calendar.createTarget && this.o.calendar.create,'新建工作日历事件尚未开启');
        assertRule(present(item.title) && item.start && item.end && Date.parse(item.end)>Date.parse(item.start),'新建日程须有明确的标题和起止时刻');
        try {assertSafeLockscreenTitle(item.title!);} catch(e) {throw new ValidationError((e as Error).message);}
        assertRule(!item.status && !item.etag,'请新建一个独立的已约时段');
        const target=await this.o.calendar.createTarget(item.id);
        assertRule(!item.target_id || item.target_id===target,'新日程不能指向其他事件');
        const matches=await this.o.calendar.list(item.start,item.end);
        assertRule(!matches.some(e=>e.title===item.title && Date.parse(e.start)===Date.parse(item.start!) && e.status!=='cancelled'),
          '已有同名同时间日程，请选择原事件');
        item.target_id=target;
        item.body=item.body??'';
        item.target_label='工作 · 新建 · '+item.title;
        return;
      }
      assertRule(item.operation==='update' && item.target_id,'请选择原工作日历事件');
      const event=await this.o.calendar.get(item.target_id);
      assertRule(event.editable && event.etag,'此日程暂不能按原版本更新');
      assertRule(!item.etag || event.etag===item.etag,'日程版本已变，请载入原事件复核');
      assertRule(Boolean(item.start)===Boolean(item.end) && (!item.start || Date.parse(item.end!)>Date.parse(item.start)),'改期须同时指定正确的起止时间');
      assertRule(!item.status || item.status==='cancelled','日程仅支持取消原场次或改期');
      item.calendar_uid=event.uid;item.etag=event.etag;item.target_label='工作 · '+event.title;
      item.before={title:event.title,body:event.description,start:event.start,end:event.end,status:event.status};
      item.title=item.title??event.title;item.body=item.body??event.description;
      if (item.status==='cancelled') {
        assertRule(event.status!=='cancelled','原活动已经取消，请核对原场次');
        const cancelledTitle='❌ '+event.title.replace(/^(?:(?:✅|📨|❌)\s*)+/u,'');
        assertRule(item.title===event.title || item.title===cancelledTitle,'取消须沿用原活动名称');
        assertRule(!item.start || (Date.parse(item.start)===Date.parse(event.start) && Date.parse(item.end!)===Date.parse(event.end)),
          '取消原场次时须保留原起止时间');
        item.title=cancelledTitle;
        const firstParagraph=item.body.split(/\r?\n\s*\r?\n/)[0]?.trim();
        assertRule(firstParagraph && firstParagraph!==event.description.split(/\r?\n\s*\r?\n/)[0]?.trim() &&
          (!event.description || item.body.endsWith(event.description)),'取消须在原描述前补充原因和决定来源，并完整保留原描述历史');
      } else {
        assertRule(item.title===event.title,'请保留原活动标题');
        // A short note can be entered on its own. Store the entire final description in the reviewed draft.
        if (event.description && item.body!==event.description) {
          const original=event.description;
          const includesOriginal=item.body.startsWith(original) &&
            (original.endsWith('\n') || /^\r?\n/.test(item.body.slice(original.length)));
          if (!includesOriginal) {
            const fragment=item.body.trim();
            const alreadyAppended=original===fragment || original.endsWith('\n'+fragment);
            item.body=!fragment || alreadyAppended ? original : original+(original.endsWith('\n')?'':'\n')+fragment;
          }
        }
        assertRule(item.body.length<=16000,'日程备注过长，请分段核对原事件');
        const moved=item.start && (Date.parse(item.start)!==Date.parse(event.start) || Date.parse(item.end!)!==Date.parse(event.end));
        assertRule(moved || item.body!==event.description,'请填写新的起止时间或补充原日程备注');
      }
      assertRule(this.o.calendarWrite,'原工作日历写入未开启');
      return;
    }
    assertRule(item.destination==='contact_note' && item.customer_id && item.operation==='update','请选择原客户并预览原联系人备注');
    const card=await this.contact(item.customer_id);
    assertRule(!item.target_id || item.target_id===card.href,'原联系人地址已变化');
    assertRule(!item.etag || item.etag===card.etag,'联系人备注版本已变');
    item.target_id=card.href;item.etag=card.etag!;item.contact_uid=card.parsed.uid??undefined;
    const original=card.parsed.note??'';
    item.before={body:original};
    item.body=appendContactFacts(original,item.body);
    assertRule(this.o.contactsWrite,'联系人备注写入尚未开启');
  }
  // A routed draft has already been organized and validated on the server.
  // Keep this argument separate from the client-editable request body.
  async preview(input:IntakePreviewInput, actor:ActorContext,
    organized?:Awaited<ReturnType<IntakeModel['organize']>>):Promise<IntakePreview> {
    const prior=input.draft_id ? await this.o.journal.read(input.draft_id,actor.actorId) : undefined;
    if (prior && prior.preview.revision!==input.revision) throw new ConflictError('草稿版本已变化');
    const received=prior ? (await this.o.journal.results(prior.preview.draft_id,actor.actorId)).filter(r=>r.status!=='blocked') : [];
    if (prior && received.length && (input.phone!==prior.input.phone || input.occurred_at!==prior.input.occurred_at ||
      input.source_call_id!==prior.input.source_call_id || input.time_precision!==prior.input.time_precision)) {
      throw new ConflictError('已有执行回执，不能改变同一通话来源');
    }
    let modelStatus:IntakePreview['model_status']=organized?'configured':'manual';
    let items=organized?.items??input.items,question=organized?.question;
    if (!items) {
      const model=this.o.model?.(input.provider);
      if (!model && input.provider) throw new IntakeModelUnavailable('所选 Agent 暂不可用，请保留原文，连接恢复后重试。');
      if (!model) {modelStatus='unavailable';question='默认 Agent 暂不可用，请保留原文，连接恢复后重试。';}
      else {
        try {const organized=await model.organize(input.text);items=organized.items;question=organized.question;modelStatus='configured';}
        catch {modelStatus='unavailable';question='Agent 未返回有效草稿，请保留原文后重试。';}
      }
    }
    const valid:IntakeItem[]=[];
    for (const proposed of items??[]) {
      const existing=prior?.preview.items.find(i=>i.id===proposed.id);
      if (existing && received.some(r=>r.id===existing.id)) {
        if (Object.keys(proposed).some(key=>key!=='id' && !isDeepStrictEqual(proposed[key as keyof typeof proposed],existing[key as keyof typeof proposed]))) {
          throw new ConflictError('此项已提交，请保留原回执并单独处理更正');
        }
        valid.push(existing);
        continue;
      }
      const item:IntakeItem={...proposed,id:existing?.id??randomUUID(),ready:false,
        customer_id:proposed.destination==='crm_work_memo' ? undefined : proposed.customer_id??input.customer_id,
        campaign_id:proposed.campaign_id??(proposed.destination==='crm_timeline'?input.campaign_id:undefined)};
      try {
        assertRule(item.destination !== 'apple_note' || actor.actorType === 'human', 'Apple 工作备忘需要顾问核对');
        await this.validate(item,input);item.ready=true;
      }
      catch(error){item.message=errorText(error);}
      if (valid.some(i=>i.id===item.id)) throw new ValidationError('同一草稿项重复');
      valid.push(item);
    }
    if(prior) for(const old of prior.preview.items) {
      if(received.some(r=>r.id===old.id) && !valid.some(i=>i.id===old.id)) valid.push(old);
    }
    const preview={draft_id:prior?.preview.draft_id??randomUUID(),revision:(prior?.preview.revision??0)+1,
      text:input.text,model_status:modelStatus,items:valid,question};
    await this.o.journal.save({input,preview},actor.actorId,prior?.preview.revision,received.map(r=>r.id));
    return preview;
  }
  async read(id:string,actor:ActorContext) {
    const {input,preview}=await this.o.journal.read(id,actor.actorId);
    const receipts=await this.o.journal.results(id,actor.actorId);
    // The private initial claim is intentionally uncertain after a crash. The public journal distinguishes an active worker.
    for (const receipt of receipts) {
      if(receipt.delivery_mode!=='background' || receipt.status!=='needs_review') continue;
      if((await this.o.deliveries?.get(receipt.id))?.status==='running') {
        receipt.status='running';
        receipt.message='首尔正在写入并核对原件';
      }
    }
    return {...preview,context:{customer_id:input.customer_id,campaign_id:input.campaign_id,
      occurred_at:input.occurred_at,phone:input.phone,source_call_id:input.source_call_id,time_precision:input.time_precision},receipts};
  }
  private async execute(item:IntakeItem,input:IntakePreviewInput,actor:ActorContext,remember:(id:string)=>Promise<void>,dispatch:()=>void,observed:Observed):Promise<string> {
    const local={...actor,crmOnly:true};
    if (item.destination === 'apple_note') {
      const notes = this.o.notes;
      assertRule(notes && actor.actorType === 'human', 'Apple 备忘录通道未连接或身份无权写入');
      const noteId = item.operation === 'create' ? item.id : item.target_id!;
      const identity = {note_id:noteId, request_id:item.id};
      let changed: Awaited<ReturnType<typeof notes.mutate>>;
      if (item.operation === 'delete') {
        changed = await notes.mutate({op:'delete', ...identity, expected_etag:item.etag!}, dispatch);
      } else if (item.operation === 'update') {
        changed = await notes.mutate({op:'update', ...identity, title:item.title!, body:item.body!, expected_etag:item.etag!}, dispatch);
      } else {
        changed = await notes.mutate({op:'create', ...identity, title:item.title!, body:item.body!,
          ...(item.note_scope && {expected_scope:item.note_scope})}, dispatch);
      }
      await remember(noteId);
      // A conflict while reading after an acknowledged mutation is uncertain,
      // unlike a version conflict rejected before the Mac applied that mutation.
      const read = await this.readAppleResult(item,observed, changed.status === 'present' ? changed.native_id : undefined)
        .catch((error: unknown) => {
          if (error instanceof ConflictError) throw new ValidationError('写后原笔记发生变化，请按原编号核对');
          throw error;
        });
      assertRule(read, 'Apple 备忘录写后独立读回不一致');
      return read;
    }
    if (item.destination==='crm_work_memo' || (item.destination==='crm_timeline' && !item.outcome)) {
      dispatch();
      const memo=await this.o.store.createMemo({request_id:item.id,body:item.body!,title:item.title,customer_id:item.customer_id},local);
      const seen=(await this.o.store.listMemos({id:memo.id,customer_id:item.customer_id}))[0];
      assertRule(seen?.body===item.body && (seen?.title??'')===(item.title??''),'原备忘读回未通过');
      return memo.id;
    }
    if (item.destination==='crm_timeline') {
      const pre=await this.o.store.previewCallIntake(phoneInput(item,input));
      assertRule(pre.status!=='needs_review' && pre.customer.id===item.customer_id,'通话身份或时间发生变化');
      if(pre.status==='already_recorded') {
        assertRule(item.target_id===pre.interaction.id,'预览后出现新通话记录，请先核对');
        return pre.interaction.id;
      }
      assertRule(!item.target_id,'原通话已失效，请重新核对');
      dispatch();
      const {interaction}=await this.o.store.logInteraction(item.customer_id!,{
        channel:'phone',outcome:item.outcome!,summary:item.body!,source_call_id:sourceOf(item,input),
        occurred_at:input.occurred_at,campaign_id:item.campaign_id,
      },local);
      const read=await this.o.store.previewCallIntake(phoneInput(item,input));
      assertRule(read.status==='already_recorded' && read.interaction.id===interaction.id,'通话读回不一致');
      return interaction.id;
    }
    if (item.destination==='icloud_reminder') {
      const row=await this.o.reminders.executeWork(item,remember,dispatch);
      Object.assign(observed,reminderReadback(row));
      if(row.linkedState)observed.linked_state=row.linkedState;
      return row.id;
    }
    if (item.destination==='icloud_calendar') {
      assertRule(this.o.calendarWrite && this.o.calendar,'工作日历停写');
      let event:CalendarEntry;
      if (item.operation==='create') {
        assertRule(this.o.calendarCreate && this.o.calendar.create,'新建工作日历事件已停写');
        event=await this.o.calendar.create(item,dispatch);
      } else event=await this.o.calendar.update(item,dispatch);
      Object.assign(observed,calendarReadback(event));
      return event.id;
    }
    if (item.destination==='contact_fields') {
      assertRule(this.o.contactsWrite && this.o.cardDav && item.contact_fields,'联系人资料写入已关闭');
      const card=await this.linkedCard(item.customer_id!);
      assertRule(card.href===item.target_id && card.parsed.uid===item.contact_uid && card.etag===item.etag,
        '联系人原件已变，请重新核对');
      const patch=item.contact_fields;
      if (!this.cardMatches(card,patch)) {
        dispatch();
        await this.o.cardDav.updateCardSurgical(card.href,card.etag,card.rawVcard,patch,null);
      }
      const read=await this.linkedCard(item.customer_id!);
      Object.assign(observed,contactReadback(read,this.requestedCardFields(read,patch)));
      assertRule(read.href===card.href && read.parsed.uid===card.parsed.uid &&
        this.cardMatches(read,patch),'原联系人资料读回不一致');
      return read.href;
    }
    if (item.destination==='contact_note') {
      assertRule(this.o.contactsWrite && this.o.cardDav,'联系人备注写入已关闭');
      const card=await this.contact(item.customer_id!);
      assertRule(card.href===item.target_id && (!item.contact_uid || item.contact_uid===card.parsed.uid) && card.etag===item.etag && (card.parsed.note??'')===item.before?.body,'联系人版本或备注已变');
      assertRule(appendContactFacts(card.parsed.note??'',item.body)===item.body,'原草稿需按当前联系人标准重新预览');
      if (item.body!==card.parsed.note) {
        dispatch();await this.o.cardDav.updateCardSurgical(card.href,card.etag,card.rawVcard,{},item.body!);
      }
      const read=await this.o.cardDav.getCard(card.href);
      if(read) Object.assign(observed,contactReadback(read,{body:read.parsed.note}));
      assertRule(read && read.href===card.href && (!item.contact_uid || read.parsed.uid===item.contact_uid) && read.parsed.fn===card.parsed.fn && read.parsed.phones.some(p=>card.parsed.phones.includes(p)) &&
        read.parsed.note===item.body,'原联系人姓名、电话或备注读回不符');
      return card.href;
    }
    throw new ValidationError('此路径尚未接通');
  }
  private logChange(draftId:string,item:IntakeItem,data:StoredIntake,actor:ActorContext,
    source:'direct'|'background',status:'queued'|'running'|'verified'|'blocked'|'needs_review',message?:string,observed?:Observed) {
    const journal=this.o.deliveries;
    if (!journal || item.destination==='crm_timeline' || item.destination==='crm_work_memo') return undefined;
    const after:Record<string,unknown>={...item.contact_fields};
    for (const key of ['title','body','due_at','start','end','status'] as const) {
      if (item[key]!==undefined) after[key]=item[key];
    }
    const seed:DeliverySeed={id:item.id,groupId:draftId,source,destination:item.destination,operation:item.operation,
      actorId:actor.actorId,actorType:actor.actorType,provider:data.input.provider??'manual',reconcileKind:'intake',
      target:item.target_label??item.target_id??'',before:item.before_contact_fields??item.before,after,
      ...(observed && Object.keys(observed).length ? {observed} : {})};
    return (client?:PoolClient)=>journal.record(seed,status,message,client);
  }

  private async executeClaimed(draftId:string,item:IntakeItem,data:StoredIntake,actor:ActorContext,mode:'direct'|'background') {
    const key=item.id,observed:Observed={};
    let receipt:IntakeReceipt, nativeId:string|undefined,dispatched=false;
    try {
      nativeId=await this.execute(item,data.input,actor,async recordId=>{
        nativeId=recordId;
        await this.o.journal.finish(draftId,{id:key,status:'needs_review',delivery_mode:mode,record_id:recordId,message:'已登记原事项编号，待核对实际写入'});
      },()=>{dispatched=true;},observed);
      receipt={id:key,status:'verified',delivery_mode:mode,record_id:nativeId};
      const message=linkedMessage(item,observed);
      if(message)receipt.message=message;
    } catch (error) {
      // Once a reminder has been dispatched, a CRM version conflict needs a
      // read-only reconciliation. Marking it blocked would invite a second write.
      receipt={id:key,status:dispatched && (item.destination==='icloud_reminder' || !(error instanceof ConflictError))?'needs_review':'blocked',
        delivery_mode:mode,record_id:nativeId,message:errorText(error)};
    }
    await this.o.journal.finish(draftId,receipt,this.logChange(draftId,item,data,actor,mode,receipt.status,receipt.message,observed));
    return receipt;
  }

  async confirm(id:string,revision:number,ids:string[],actor:ActorContext,mode:'direct'|'background'='direct') {
    const data=await this.o.journal.read(id,actor.actorId);
    if (data.preview.revision!==revision) throw new ConflictError('请确认最新草稿');
    if (new Set(ids).size!==ids.length || ids.some(x=>!data.preview.items.some(i=>i.id===x))) throw new ValidationError('所选项目与草稿不符');
    const results:IntakeReceipt[]=[];
    for (const key of ids) {
      const item=data.preview.items.find(i=>i.id===key)!;
      if (!item.ready) {results.push({id:key,status:'blocked',message:item.message});continue;}
      const deferred=mode==='background' && item.destination!=='crm_work_memo' && item.destination!=='crm_timeline';
      const actualMode=deferred?'background':'direct';
      const initial:IntakeReceipt={id:key,delivery_mode:actualMode,status:deferred?'queued':'needs_review',
        message:deferred?'已确认，首尔将按此版本写入':'正在派发，待原编号核对'};
      const prior=await this.o.journal.claim(id,revision,actor.actorId,key,initial,
        this.logChange(id,item,data,actor,actualMode,deferred?'queued':'running'));
      if (prior) results.push(prior);
      else if (deferred) results.push(initial);
      else results.push(await this.executeClaimed(id,item,data,actor,'direct'));
    }
    return {items:results};
  }

  private queueTimer?:ReturnType<typeof setInterval>;
  private queueTick?:Promise<void>;
  async runQueued() {
    if (this.queueTick) return this.queueTick;
    const run=async()=>{
      await this.o.deliveries?.markInterruptedIntakes();
      const destinations=['icloud_calendar','icloud_reminder','apple_note','contact_note','contact_fields'];
      const allowed:string[]=[];
      for (const dest of destinations) if (await this.o.deliveries?.backgroundAllowed(dest)!==false) allowed.push(dest);
      const rows=await this.o.journal.listQueued(allowed);
      for (const row of rows) {
        const actor:ActorContext={actorType:'human',actorId:row.actorId};
        const item=row.data.preview.items.find(i=>i.id===row.itemId)!;
        if (await this.o.deliveries?.backgroundAllowed(item.destination)===false) continue;
        const claimed=await this.o.journal.startQueued(row.draftId,row.itemId,this.logChange(row.draftId,item,row.data,actor,'background','running'));
        if (claimed) await this.executeClaimed(row.draftId,item,row.data,actor,'background');
      }
    };
    this.queueTick=run().finally(()=>{this.queueTick=undefined;});
    return this.queueTick;
  }
  startQueue(intervalSec=15) {
    if (this.queueTimer) clearInterval(this.queueTimer);
    if (!(intervalSec>0)) return;
    this.queueTimer=setInterval(()=>{void this.runQueued().catch(error=>console.error('iCloud 已确认写入队列读取失败',error instanceof Error?error.name:'unknown'));},intervalSec*1000);
    this.queueTimer.unref();
  }
  async stopQueue() {
    clearInterval(this.queueTimer);
    this.queueTimer=undefined;
    await this.queueTick;
  }
  async reconcile(id:string,actor:ActorContext) {
    const data=await this.o.journal.read(id,actor.actorId);
    const receipts=await this.o.journal.results(id,actor.actorId);
    for (const receipt of receipts.filter(r=>r.status==='needs_review')) {
      const item=data.preview.items.find(i=>i.id===receipt.id);
      if(!item) continue;
      let verified:string|undefined, message='原件内容尚未匹配此次预览，继续待核对';
      const observed:Observed={};
      try { verified=await this.readOriginal(item,data,observed,receipt.record_id); }
      catch (error) { message=errorText(error); }
      if (verified) {
        receipt.status='verified';receipt.record_id=verified;
        const detail=linkedMessage(item,observed);
        if(detail)receipt.message=detail;
        else delete receipt.message;
      } else receipt.message=message;
      await this.o.journal.finish(id,receipt,this.logChange(id,item,data,actor,receipt.delivery_mode??'direct',receipt.status,
        verified?(receipt.message??'已按原件核对'):message,observed));
    }
    return {items:receipts};
  }
  private async readAppleResult(item: IntakeItem, observed:Observed, nativeId?: string): Promise<string | undefined> {
    const noteId = item.operation === 'create' ? item.id : item.target_id!;
    const current = await this.readAppleNote(noteId);
    Object.assign(observed,current.status==='present' ? {id:current.note_id,native_id:current.native_id,folder:current.folder,etag:current.etag,
      title:current.title,body:current.body,state:current.status} : {id:current.note_id,state:current.status,folder:current.folder});
    if (item.operation === 'delete') return current.status === 'absent' ? noteId : undefined;
    return current.status === 'present' && (!nativeId || current.native_id === nativeId) &&
      current.title === item.title && current.body === item.body ? noteId : undefined;
  }

  private async readOriginal(item:IntakeItem,data:StoredIntake,observed:Observed,nativeId?:string):Promise<string|undefined> {
    if (item.destination === 'apple_note') return this.readAppleResult(item,observed);
    if (item.destination==='icloud_reminder') {
      // Only a known native ID establishes identity. A coincidentally identical title is insufficient.
      const id=nativeId??item.target_id;
      if (!id) return undefined;
      const row = item.operation==='create' && id===workReminderRecordId(item.id)
        ? await this.o.reminders.readIdentifiedWorkReminder(id)
        : (await this.o.reminders.listWork()).find(r=>r.id===id);
      if(row) Object.assign(observed,reminderReadback(row));
      if (!row || !matchesWorkReminder(item,row)) return undefined;
      const state=await this.o.reminders.applyLinkedReadback(item,row);
      if(state)observed.linked_state=state;
      return row.id;
    }
    if(item.destination==='icloud_calendar' && item.target_id && this.o.calendar) {
      const e=await this.o.calendar.get(item.target_id);
      Object.assign(observed,calendarReadback(e));
      if(item.operation==='create') return createdEventMatches(item,e)?e.id:undefined;
      const start=item.start??item.before?.start,end=item.end??item.before?.end,status=item.status??item.before?.status;
      if(e.id===item.target_id && (!item.calendar_uid || e.uid===item.calendar_uid) && e.title===item.title && e.description===item.body &&
        (!start || Date.parse(e.start)===Date.parse(start)) && (!end || Date.parse(e.end)===Date.parse(end)) && (!status || e.status===status)) return e.id;
    }
    if(item.destination==='contact_fields' && item.contact_fields) {
      const card=await this.linkedCard(item.customer_id!);
      Object.assign(observed,contactReadback(card,this.requestedCardFields(card,item.contact_fields)));
      if (card.href===item.target_id && card.parsed.uid===item.contact_uid &&
          this.cardMatches(card,item.contact_fields)) return card.href;
    }
    if(item.destination==='contact_note') {
      const card=await this.contact(item.customer_id!);
      Object.assign(observed,contactReadback(card,{body:card.parsed.note}));
      if (card.href===item.target_id && (!item.contact_uid || card.parsed.uid===item.contact_uid) && card.parsed.note===item.body) return card.href;
    }
    if(item.destination==='crm_work_memo' || (item.destination==='crm_timeline' && !item.outcome)) {
      const memo=(await this.o.store.listMemos({id:item.id,customer_id:item.customer_id})).find(m=>m.body===item.body);
      return memo?.id;
    }
    if(item.destination==='crm_timeline' && item.outcome) {
      const p=await this.o.store.previewCallIntake(phoneInput(item,data.input));
      if(p.status==='already_recorded' && p.customer.id===item.customer_id) {
        const original=(await this.o.store.getCustomer360(p.customer.id)).interactions.find(i=>i.id===p.interaction.id);
        if(original && original.summary===item.body && original.outcome===item.outcome) return p.interaction.id;
      }
    }
    return undefined;
  }
}
