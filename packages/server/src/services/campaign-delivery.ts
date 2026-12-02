import type {AppleDeliveryStatus,CalendarEntry,EventBinding} from '@insurance-crm/shared';
import {AppleDeliveryJournal,type CampaignEventValues,type CampaignPlan,type CampaignWork,type DeliveryInternal,type DeliverySeed} from './apple-deliveries.js';
import {ConflictError,ValidationError,type CrmStore} from './store.js';
import type {WorkCalendar} from './work-calendar.js';

type Job=DeliveryInternal & {work:CampaignWork};
function sameBinding(a:EventBinding,b:EventBinding) {
  return a.calendar_id===b.calendar_id && a.event_uid===b.event_uid && (a.recurrence_id??null)===(b.recurrence_id??null);
}
function values(entry:CalendarEntry):CampaignEventValues {
  return {title:entry.title,body:entry.description,start:entry.start,end:entry.end,status:entry.status};
}
function matches(entry:CalendarEntry,target:CampaignEventValues) {
  return entry.title===target.title && entry.description===target.body && entry.status===target.status &&
    Date.parse(entry.start)===Date.parse(target.start) && Date.parse(entry.end)===Date.parse(target.end);
}
function makePlan(row:Job,entry:CalendarEntry):CampaignPlan {
  if (entry.status==='cancelled') throw new ConflictError('原日程已取消，请核对活动与日历');
  const before=values(entry),after={...before};
  const start=Date.parse(before.start),duration=Date.parse(before.end)-start;
  if (!entry.etag || !Number.isFinite(duration) || duration<=0) throw new ValidationError('未能核对原日程的时长及版本');
  const previousDate=row.before.event_date;
  if (previousDate!=null && (typeof previousDate!=='string' || Date.parse(previousDate)!==start)) {
    throw new ConflictError('原日历开始时间与 CRM 修改前的活动时间不一致');
  }
  if (row.operation==='cancel') {
    if (row.after.event_date!=null && Date.parse(String(row.after.event_date))!==start) {
      throw new ValidationError('取消须保留原场次时间，请核对活动改期与取消的决定');
    }
    const reason=row.after.cancellation_reason,source=row.after.cancellation_source;
    if (typeof reason!=='string' || !reason.trim() || typeof source!=='string' || !source.trim()) {
      throw new ValidationError('取消须包含顾问确认的原因与决定来源');
    }
    after.title='❌ '+before.title.replace(/^(?:(?:✅|📨|❌)\s*)+/u,'');
    after.body='取消原因：'+reason+'\n决定来源：'+source+(before.body?'\n\n'+before.body:'');
    after.status='cancelled';
  } else {
    const next=Date.parse(String(row.after.event_date));
    if (!Number.isFinite(next)) throw new ValidationError('改期须明确新的活动开始时间');
    after.start=new Date(next).toISOString();
    after.end=new Date(next+duration).toISOString();
  }
  return {targetId:entry.id,uid:entry.uid,etag:entry.etag,before,after};
}
function seedOf(row:Job):DeliverySeed {
  return {id:row.id,groupId:row.group_id,source:'background',actorId:row.actor_id,actorType:row.actor_type,
    destination:row.destination,operation:row.operation,target:row.target,reconcileKind:'campaign_binding',before:row.before,after:row.after};
}

export class CampaignDeliveryWorker {
  private timer?:ReturnType<typeof setInterval>;
  private active?:Promise<void>;
  constructor(private readonly store:CrmStore,private readonly journal:AppleDeliveryJournal,
    private readonly calendar:WorkCalendar|undefined,readonly enabled:boolean) {}
  start(seconds:number) {
    if (this.timer || !this.enabled || !this.calendar || !Number.isFinite(seconds) || seconds<=0) return;
    this.timer=setInterval(()=>{void this.run().catch(e=>console.error('[crm-campaign-delivery]',e instanceof Error?e.name:'error'));},seconds*1000);
    this.timer.unref();
  }
  async stop() {if(this.timer) clearInterval(this.timer);this.timer=undefined;await this.active;}
  async run() {
    if (!this.active) this.active=this.processPending().finally(()=>{this.active=undefined;});
    return this.active;
  }
  private async processPending() {
    if (!this.enabled || !this.calendar) return;
    for(let n=0;n<20;n++) {
      if (!await this.journal.backgroundAllowed('icloud_calendar')) return;
      const job=await this.journal.nextCampaign();
      if (!job) return;
      // No external write can precede a persisted plan. A recovered prepared
      // attempt only reads the original; an unknown result must never resend itself.
      await this.apply(job.row,job.recover && !!job.row.work.plan);
    }
  }
  private async findJob(id:string) {
    const row=await this.journal.internal(id);
    if (row?.work?.kind!=='campaign') throw new ValidationError('未找到关联原活动日程的日志');
    return {...row,work:row.work};
  }
  async reconcile(id:string) {
    const row=await this.findJob(id);
    if (row.status==='blocked' || row.status==='needs_review') await this.apply(row,true);
    return this.journal.get(id);
  }
  async retry(id:string) {
    const row=await this.findJob(id);
    if (row.status!=='blocked') throw new ValidationError('仅已确认未写入的活动变更可重新排队');
    await this.journal.record(seedOf(row),'queued','顾问要求按原活动编号和已确认的版本重新核对');
    return this.journal.get(id);
  }
  private async bindingFor(work:CampaignWork) {
    const current=await this.store.getCampaignBinding(work.campaignId);
    if (!current || !sameBinding(current,work.eventBinding) || current.recurrence_id || !current.etag || !current.verified_at) {
      throw new ConflictError('活动原日历的关联或版本已变化，请重新核对');
    }
    return current;
  }
  private async apply(row:Job,readOnly:boolean) {
    const seed=seedOf(row);
    let dispatched=false,observedTarget=false,status:AppleDeliveryStatus='blocked',message='';
    try {
      if (!this.calendar?.resolveBinding) throw new ValidationError('未连接可按原活动编号定位的工作日历');
      const current=await this.bindingFor(row.work);
      let plan=row.work.plan;
      let event=plan ? await this.calendar.get(plan.targetId) :
        await this.calendar.resolveBinding(current,typeof row.before.event_date==='string' ? row.before.event_date : '');
      if (!event.editable || event.all_day || event.recurrence_id || !event.etag ||
        event.uid!==current.event_uid || event.calendar_id!==current.calendar_id) throw new ValidationError('原日程须属于同一工作日历且可单独更新');
      seed.observed={id:event.id,uid:event.uid,etag:event.etag,...values(event)};
      if (!plan) {
        if (current.etag!==event.etag) throw new ConflictError('原日程版本已变化，请核对手机与 CRM 上的原场次');
        if (readOnly) throw new ValidationError('已核对原日程，本次修改尚未派发，可重新排队');
        plan=await this.journal.prepareCampaign(row.id,makePlan(row,event));
      }
      if (plan.targetId!==event.id || plan.uid!==event.uid) throw new ConflictError('原日程编号已变化');
      if (!matches(event,plan.after)) {
        if (!matches(event,plan.before) || event.etag!==plan.etag || current.etag!==plan.etag) {
          throw new ConflictError('原日程版本或内容已变化，已保留当前原件');
        }
        if (readOnly) throw new ValidationError('已核对原日程，修改尚未写入，可重新排队');
        const latest=await this.bindingFor(row.work);
        if(latest.etag!==current.etag) throw new ConflictError('派发前活动绑定版本已变化');
        if (!this.enabled || !await this.journal.backgroundAllowed('icloud_calendar')) {
          await this.journal.record(seed,'queued','后台日历已暂停，保留此次修改');return;
        }
        await this.calendar.update({id:row.id,ready:true,operation:'update',destination:'icloud_calendar',
          target_id:plan.targetId,calendar_uid:plan.uid,etag:plan.etag,title:plan.after.title,body:plan.after.body,
          ...(row.operation==='cancel'?{status:'cancelled'}:{start:plan.after.start,end:plan.after.end})},()=>{dispatched=true;});
        event=await this.calendar.get(plan.targetId);
      }
      seed.observed={id:event.id,uid:event.uid,etag:event.etag,...values(event)};
      if (!event.etag || event.uid!==plan.uid || event.id!==plan.targetId || event.calendar_id!==current.calendar_id ||
        !matches(event,plan.after)) throw new Error('按原编号独立读回后，实际日程仍与确认内容不一致');
      observedTarget=true;
      if (current.etag!==event.etag && !await this.store.advanceCampaignBinding(row.work.campaignId,current,event.etag)) {
        const latest=await this.bindingFor(row.work);
        if (latest.etag!==event.etag) throw new ConflictError('日历已写入，但 CRM 的原活动绑定已变化');
      }
      status='verified';message='已按原活动编号核对 iCloud 日程、备注和时间，并保存最新版本';
    } catch(error) {
      status=observedTarget || (dispatched && !(error instanceof ConflictError)) ||
        (readOnly && !!row.work.plan && !seed.observed) ? 'needs_review':'blocked';
      message=error instanceof Error?error.message:'原活动日程未能核对';
    }
    await this.journal.record(seed,status,message);
  }
}
