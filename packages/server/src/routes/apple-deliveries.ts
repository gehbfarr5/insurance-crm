import {z} from 'zod';
import type {FastifyInstance,FastifyReply,FastifyRequest} from 'fastify';
import {appleDeliveryStatuses,appleDeliveryCategories} from '@insurance-crm/shared';
import type {ActorContext} from '../services/store.js';
import type {AppleDeliveryJournal} from '../services/apple-deliveries.js';
import type {IcloudSyncService} from '../services/icloud-sync.js';
import type {RemindersSyncService} from '../services/reminders-sync.js';
import type {ContactDeliveryWorker} from '../services/contact-delivery.js';
import type {CampaignDeliveryWorker} from '../services/campaign-delivery.js';

export function registerAppleDeliveryRoutes(v1:FastifyInstance,journal:AppleDeliveryJournal,worker:ContactDeliveryWorker,
  campaigns:CampaignDeliveryWorker,contacts:IcloudSyncService, reminders:RemindersSyncService,
  actorOf:(req:FastifyRequest)=>ActorContext, onError:(err:unknown,reply:FastifyReply)=>unknown) {
  const query=z.object({id:z.string().uuid().optional(),group_id:z.string().uuid().optional(),status:z.enum(appleDeliveryStatuses).optional(),
    cursor:z.string().max(400).optional(),limit:z.coerce.number().int().min(1).max(100).default(30)});
  const params=z.object({id:z.string().uuid()});
  function human(fn:(req:FastifyRequest,actor:ActorContext)=>Promise<unknown>) {
    return async (req:FastifyRequest,reply:FastifyReply)=>{
      const actor=actorOf(req);
      if(actor.actorType!=='human') return reply.code(403).send({error:'FORBIDDEN',message:'仅顾问可查看或管理写入日志'});
      try {return await fn(req,actor);} catch(e){return onError(e,reply);}
    };
  }
  v1.get('/apple-deliveries',human(async req=>journal.list(query.parse(req.query))));
  v1.post('/apple-deliveries/:id/reconcile',human(async req=>{
    const {id}=params.parse(req.params);
    const row=await journal.get(id);
    if(row?.reconcile_kind==='campaign_binding') return {item:await campaigns.reconcile(id)};
    const handler=row?.reconcile_kind==='legacy_contact'?contacts:row?.reconcile_kind==='legacy_reminder'?reminders:undefined;
    return {item:handler ? await handler.reconcileDelivery(id) : await worker.reconcile(id)};
  }));
  v1.post('/apple-deliveries/:id/retry',human(async req=>{
    const id=params.parse(req.params).id;
    const row=await journal.get(id);
    return {item:row?.reconcile_kind==='campaign_binding'?await campaigns.retry(id):await worker.retry(id)};
  }));
  v1.get('/apple-delivery-rules',human(async()=>({rules:await journal.getRules(),automatic_contact_fields:worker.enabled,automatic_campaign_events:campaigns.enabled})));
  v1.patch('/apple-delivery-rules/:category',human(async(req,actor)=>{
    const {category}=z.object({category:z.enum(appleDeliveryCategories)}).parse(req.params);
    const {enabled}=z.object({enabled:z.boolean()}).strict().parse(req.body);
    return {rules:await journal.setRule(category,enabled,actor.actorId),automatic_contact_fields:worker.enabled,automatic_campaign_events:campaigns.enabled};
  }));
}
