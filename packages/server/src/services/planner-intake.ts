import { randomUUID } from 'node:crypto';
import { normalizePhone, type IntakeItem, type IntakePreviewInput, type IntakePreview,
  type IntakeReceipt, type TodayResult, type TodaySource } from '@insurance-crm/shared';
import type { CardDavTransport } from './carddav-client.js';
import { AppleNotesUnavailable, type AppleNotesWorker } from './apple-notes.js';
import { z } from 'zod';
import type { WorkCalendar } from './work-calendar.js';
import { matchesWorkReminder, type RemindersSyncService } from './reminders-sync.js';
import { IntakeJournal, type StoredIntake } from './intake-journal.js';
import type { IntakeModel } from './intake-model.js';
import { ConflictError, ValidationError, type CrmStore, type ActorContext } from './store.js';

export interface PlannerOptions {
  store: CrmStore; journal: IntakeJournal; reminders: RemindersSyncService; calendar?: WorkCalendar;
  notes?: AppleNotesWorker;
  cardDav?: CardDavTransport; contactsWrite: boolean; calendarWrite: boolean;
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
const validDue = (s:string) => /^\d{4}-\d{2}-\d{2}$/.test(s)
  ? Number.isFinite(Date.parse(s)) && new Date(s).toISOString().slice(0,10)===s
  : /T.*(?:Z|[+-]\d\d:\d\d)$/.test(s) && Number.isFinite(Date.parse(s));
const present = (s?: string) => !!s?.trim();
const sourceOf=(item:IntakeItem,input:IntakePreviewInput)=>input.source_call_id || 'crm-intake:'+item.id;
const phoneInput=(item:IntakeItem,input:IntakePreviewInput)=>({phone:input.phone!,occurred_at:input.occurred_at!,
  time_precision:input.time_precision,source_call_id:sourceOf(item,input)});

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
  async today(from:string,to:string):Promise<TodayResult> {
    const span=Date.parse(to)-Date.parse(from);
    assertRule(span>0 && span<=63*86400000,'日历范围须大于零且不超过 63 天');
    const [calendar,reminders]=await Promise.all([
      this.source('calendar/'+from+'/'+to,async()=>{
        assertRule(this.o.calendar,'iCloud 工作日历未连接');
        return (await this.o.calendar.list(from,to)).map(e=>({...e,editable:e.editable && this.o.calendarWrite}));
      }),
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
  async readAppleNote(id: string) {
    if (!this.o.notes) throw new AppleNotesUnavailable('当前 CRM 未连接 Mac 原生 Apple 备忘录');
    return this.o.notes.get(id);
  }

  private async validateAppleNote(item: IntakeItem) {
    const notes = this.o.notes;
    assertRule(notes, '当前 CRM 未连接 Mac 原生 Apple 备忘录，保留本项草稿');
    if (item.operation === 'create') {
      assertRule(!item.target_id && !item.etag, '新备忘不能指向已有编号或版本');
      assertRule(present(item.title), '请填写新备忘的标题');
      assertRule(typeof item.body === 'string', '请填写新备忘的最终正文');
      const {folder} = await notes.probe();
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
    if (item.destination==='apple_note') return this.validateAppleNote(item);
    if (item.destination==='icloud_reminder') {
      assertRule(this.o.reminders.isConfigured,'iCloud 工作待办未连接');
      assertRule(item.status!=='cancelled','请选择完成或改期；本入口不删除提醒');
      assertRule(!item.due_at || validDue(item.due_at),'提醒日期须为真实日期或含时区的时刻');
      const rows=await this.o.reminders.listWork();
      const matches=item.target_id ? rows.filter(r=>r.id===item.target_id) : rows.filter(r=>r.title===item.title && !r.completed);
      assertRule(matches.length<2,'有多条同名提醒，请选择原事项');
      if (matches.length) {
        const match=matches[0];
        item.operation='update';item.target_id=match.id;
        item.before={title:match.title,body:match.notes,due_at:match.due_at,status:match.completed?'done':'open'};
        item.title=item.title??match.title; item.body=item.body??match.notes;
      } else {
        assertRule(!item.target_id && item.operation==='create','未找到原工作提醒');
        assertRule(item.status!=='done','不能新建一条已完成提醒');
        assertRule(present(item.title),'请填写提醒标题');
        item.body=item.body??'';
      }
      item.target_label=workList+' · '+item.title;
      assertRule(this.o.reminders.writeEnabled,'iCloud 工作待办写入尚未开启');
      return;
    }
    if (item.destination==='icloud_calendar') {
      assertRule(this.o.calendar,'iCloud 工作日历未连接');
      assertRule(item.operation==='update' && item.target_id,'请选择原工作日历事件，只支持更新原场次');
      const event=await this.o.calendar.get(item.target_id);
      assertRule(event.editable && event.etag,'此日程暂不能按原版本更新');
      assertRule(!item.etag || event.etag===item.etag,'日程版本已变，请载入原事件复核');
      assertRule(Boolean(item.start)===Boolean(item.end) && (!item.start || Date.parse(item.end!)>Date.parse(item.start)),'改期须同时指定正确的起止时间');
      assertRule(!item.status || item.status==='cancelled','日程仅支持取消原场次或改期');
      item.etag=event.etag;item.target_label='工作 · '+event.title;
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
        assertRule(item.start && item.end &&
          (Date.parse(item.start)!==Date.parse(event.start) || Date.parse(item.end)!==Date.parse(event.end)),
          '只支持原日程改期或取消，请修改起止时间或明确取消');
        assertRule(item.title===event.title && (!event.description || item.body.includes(event.description)),
          '改期应保留原活动标题和已有描述记录');
      }
      assertRule(this.o.calendarWrite,'原工作日历写入未开启');
      return;
    }
    assertRule(item.destination==='contact_note' && item.customer_id && item.operation==='update','请选择原客户并预览原联系人备注');
    const card=await this.contact(item.customer_id);
    assertRule(!item.target_id || item.target_id===card.href,'原联系人地址已变化');
    assertRule(!item.etag || item.etag===card.etag,'联系人备注版本已变');
    item.target_id=card.href;item.etag=card.etag!;
    const original=card.parsed.note??'';
    item.before={body:original};
    assertRule(present(item.body),'请填写本次追加的时间记录');
    const line=item.body!.trim();
    if (original && !line.startsWith(original+'\n') && original!==line) {
      if (original.split(/\r?\n/).includes(line)) item.body=original;
      else item.body=original.trimEnd()+'\n'+line;
    }
    assertRule(this.o.contactsWrite,'联系人备注写入尚未开启');
  }
  async preview(input:IntakePreviewInput, actor:ActorContext):Promise<IntakePreview> {
    const prior=input.draft_id ? await this.o.journal.read(input.draft_id,actor.actorId) : undefined;
    if (prior && prior.preview.revision!==input.revision) throw new ConflictError('草稿版本已变化');
    const received=prior ? (await this.o.journal.results(prior.preview.draft_id,actor.actorId)).filter(r=>r.status!=='blocked') : [];
    if (prior && received.length && (input.phone!==prior.input.phone || input.occurred_at!==prior.input.occurred_at ||
      input.source_call_id!==prior.input.source_call_id || input.time_precision!==prior.input.time_precision)) {
      throw new ConflictError('已有执行回执，不能改变同一通话来源');
    }
    let modelStatus:IntakePreview['model_status']='manual',items=input.items,question:string|undefined;
    if (!items) {
      const model=this.o.model?.(input.provider);
      if (!model && input.provider) throw new IntakeModelUnavailable('所选模型尚未配置');
      if (!model) {modelStatus='unavailable';question='自然语言模型未配置。保留原文，可手动选择目的地并填写最终正文。';}
      else {
        try {const organized=await model.organize(input.text);items=organized.items;question=organized.question;modelStatus='configured';}
        catch {modelStatus='unavailable';question='模型尚未返回有效草稿。可重新整理或手动填写。';}
      }
    }
    const valid:IntakeItem[]=[];
    for (const proposed of items??[]) {
      const existing=prior?.preview.items.find(i=>i.id===proposed.id);
      if (existing && received.some(r=>r.id===existing.id)) {
        if (Object.keys(proposed).some(key=>key!=='id' && proposed[key as keyof typeof proposed]!==existing[key as keyof typeof proposed])) {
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
    return {...preview,context:{customer_id:input.customer_id,campaign_id:input.campaign_id,
      occurred_at:input.occurred_at,phone:input.phone,source_call_id:input.source_call_id,time_precision:input.time_precision},
      receipts:await this.o.journal.results(id,actor.actorId)};
  }
  private async execute(item:IntakeItem,input:IntakePreviewInput,actor:ActorContext,remember:(id:string)=>Promise<void>,dispatch:()=>void):Promise<string> {
    const local={...actor,crmOnly:true};
    if (item.destination === 'apple_note') {
      const notes = this.o.notes;
      assertRule(notes && actor.actorType === 'human', 'Mac 备忘录通道未连接或身份无权写入');
      const noteId = item.operation === 'create' ? item.id : item.target_id!;
      const identity = {note_id:noteId, request_id:item.id};
      let changed: Awaited<ReturnType<typeof notes.mutate>>;
      if (item.operation === 'delete') {
        changed = await notes.mutate({op:'delete', ...identity, expected_etag:item.etag!}, dispatch);
      } else if (item.operation === 'update') {
        changed = await notes.mutate({op:'update', ...identity, title:item.title!, body:item.body!, expected_etag:item.etag!}, dispatch);
      } else {
        changed = await notes.mutate({op:'create', ...identity, title:item.title!, body:item.body!}, dispatch);
      }
      await remember(noteId);
      // A conflict while reading after an acknowledged mutation is uncertain,
      // unlike a version conflict rejected before the Mac applied that mutation.
      const read = await this.readAppleResult(item, changed.status === 'present' ? changed.native_id : undefined)
        .catch((error: unknown) => {
          if (error instanceof ConflictError) throw new ValidationError('Mac 写后原笔记发生变化，请按原编号核对');
          throw error;
        });
      assertRule(read, 'Mac 备忘录写后独立读回不一致');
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
    if (item.destination==='icloud_reminder') return (await this.o.reminders.executeWork(item,remember,dispatch)).id;
    if (item.destination==='icloud_calendar') {
      assertRule(this.o.calendarWrite && this.o.calendar,'原工作日历停写');return (await this.o.calendar.update(item,dispatch)).id;
    }
    if (item.destination==='contact_note') {
      assertRule(this.o.contactsWrite && this.o.cardDav,'联系人备注写入已关闭');
      const card=await this.contact(item.customer_id!);
      assertRule(card.href===item.target_id && card.etag===item.etag && (card.parsed.note??'')===item.before?.body,'联系人版本或备注已变');
      if (item.body!==card.parsed.note) {
        dispatch();await this.o.cardDav.updateCardSurgical(card.href,card.etag,card.rawVcard,{},item.body!);
      }
      const read=await this.o.cardDav.getCard(card.href);
      assertRule(read && read.parsed.fn===card.parsed.fn && read.parsed.phones.some(p=>card.parsed.phones.includes(p)) &&
        read.parsed.note===item.body,'原联系人姓名、电话或备注读回不符');
      return card.href;
    }
    throw new ValidationError('此路径尚未接通');
  }
  async confirm(id:string,revision:number,ids:string[],actor:ActorContext) {
    const data=await this.o.journal.read(id,actor.actorId);
    if (data.preview.revision!==revision) throw new ConflictError('请确认最新草稿');
    if (new Set(ids).size!==ids.length || ids.some(x=>!data.preview.items.some(i=>i.id===x))) throw new ValidationError('所选项目与草稿不符');
    const results:IntakeReceipt[]=[];
    for (const key of ids) {
      const item=data.preview.items.find(i=>i.id===key)!;
      if (!item.ready) {results.push({id:key,status:'blocked',message:item.message});continue;}
      const prior=await this.o.journal.claim(id,revision,actor.actorId,key);
      if (prior) {results.push(prior);continue;}
      let receipt:IntakeReceipt;
      let nativeId:string|undefined, dispatched=false;
      try {receipt={id:key,status:'verified',record_id:await this.execute(item,data.input,actor,async recordId=>{
        nativeId=recordId;
        await this.o.journal.finish(id,{id:key,status:'needs_review',record_id:recordId,message:'已取得原事项编号，待独立读回'});
      },()=>{dispatched=true;})};}
      catch (error) {receipt={id:key,status:dispatched && !(error instanceof ConflictError)?'needs_review':'blocked',record_id:nativeId,message:errorText(error)};}
      await this.o.journal.finish(id,receipt);results.push(receipt);
    }
    return {items:results};
  }
  async reconcile(id:string,actor:ActorContext) {
    const data=await this.o.journal.read(id,actor.actorId);
    const receipts=await this.o.journal.results(id,actor.actorId);
    for (const receipt of receipts.filter(r=>r.status==='needs_review')) {
      const item=data.preview.items.find(i=>i.id===receipt.id);
      if(!item) continue;
      try {
        const verified=await this.readOriginal(item,data,receipt.record_id);
        if (verified) {
          receipt.status='verified';receipt.record_id=verified;delete receipt.message;
          await this.o.journal.finish(id,receipt);
        }
      } catch { /* The existing uncertain receipt stays visible if the read failed. */ }
    }
    return {items:receipts};
  }
  private async readAppleResult(item: IntakeItem, nativeId?: string): Promise<string | undefined> {
    const noteId = item.operation === 'create' ? item.id : item.target_id!;
    const current = await this.readAppleNote(noteId);
    if (item.operation === 'delete') return current.status === 'absent' ? noteId : undefined;
    return current.status === 'present' && (!nativeId || current.native_id === nativeId) &&
      current.title === item.title && current.body === item.body ? noteId : undefined;
  }

  private async readOriginal(item:IntakeItem,data:StoredIntake,nativeId?:string):Promise<string|undefined> {
    if (item.destination === 'apple_note') return this.readAppleResult(item);
    if (item.destination==='icloud_reminder') {
      // Only a known native ID establishes identity. A coincidentally identical title is insufficient.
      const id=nativeId??item.target_id;
      if (!id) return undefined;
      const row=(await this.o.reminders.listWork()).find(r=>r.id===id && matchesWorkReminder(item,r));
      return row?.id;
    }
    if(item.destination==='icloud_calendar' && item.target_id && this.o.calendar) {
      const e=await this.o.calendar.get(item.target_id);
      if(e.title===item.title && e.description===item.body && (!item.start || Date.parse(e.start)===Date.parse(item.start)) &&
        (!item.end || Date.parse(e.end)===Date.parse(item.end)) && (!item.status || e.status===item.status)) return e.id;
    }
    if(item.destination==='contact_note') {
      const card=await this.contact(item.customer_id!);
      if (card.href===item.target_id && card.parsed.note===item.body) return card.href;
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
