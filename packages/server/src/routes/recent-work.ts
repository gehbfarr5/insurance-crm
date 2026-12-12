import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import { z } from 'zod';
import { CALL_FILTERS, DESK_SORT_FIELDS, FOLLOWUP_VIEWS } from '@insurance-crm/shared';
import type { CrmStore, ActorContext } from '../services/store.js';
import type { AppleDeliveryJournal } from '../services/apple-deliveries.js';
import type { IntakeJournal } from '../services/intake-journal.js';
import { RecentWorkService, addConfirmedAppleWork, summarizeWork } from '../services/recent-work.js';
import { querySavedDesk } from '../services/desk.js';

const uuid = z.string().uuid();
const params = z.object({id:uuid});
const offset = z.coerce.number().int().min(0).default(0);
const filters = z.object({
  query:z.string().max(256).optional(), gender:z.enum(['男','女']).optional(), min_age:z.number().nonnegative().optional(),
  max_age:z.number().nonnegative().optional(), min_premium:z.number().nonnegative().optional(), max_premium:z.number().nonnegative().optional(),
  address_query:z.string().max(256).optional(), call_filter:z.enum(CALL_FILTERS).optional(), view:z.enum(FOLLOWUP_VIEWS).optional(),
  contact_from:z.string().date().optional(), contact_through:z.string().date().optional(),
  sort_by:z.enum(DESK_SORT_FIELDS).optional(), sort_dir:z.enum(['asc','desc']).optional(),
}).strict();
const save = z.object({ id:uuid, name:z.string().trim().min(1).max(80), selection_key:z.string().regex(/^[a-f0-9]{64}$/), filters }).strict();

export function registerRecentWorkRoutes(v1: FastifyInstance, store: CrmStore, pool: Pool | undefined,
  actorOf: (r: FastifyRequest)=>ActorContext, onError:(error:unknown,reply:FastifyReply)=>unknown, journal:AppleDeliveryJournal, intake:IntakeJournal) {
  const work = new RecentWorkService(store,pool);
  const human = (handler:(req:FastifyRequest, actor:string)=>Promise<unknown>) => async(req:FastifyRequest,reply:FastifyReply) => {
    const actor = actorOf(req);
    if (actor.actorType !== 'human') return reply.code(403).send({error:'FORBIDDEN', message:'此功能仅供顾问使用'});
    try { return await handler(req,actor.actorId); } catch(err) { return onError(err,reply); }
  };
  v1.get('/recent-work', human(async (req,actor) => {
    const {day} = z.object({day:z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional()}).parse(req.query);
    const now = new Date();
    const from = new Date(Date.parse(new Date(now.valueOf()+8*3600000).toISOString().slice(0,10)+'T00:00:00+08:00') - 27*86400000).toISOString();
    const [facts,current,legacy,attention] = await Promise.all([work.facts(from,actor),journal.activitySince(from),work.legacyAppleFacts(from),journal.attentionCounts()]);
    const deliveries=[...current,...legacy];
    const groups = [...new Set(deliveries.filter(d=>d.reconcile_kind==='intake').map(d=>d.group_id))];
    addConfirmedAppleWork(facts,deliveries,await intake.verifiedWorkLinks(groups));
    return {...summarizeWork(facts,day,now),attention};
  }));
  v1.get('/screenings',human(async(req,actor)=>({items:await work.snapshots(actor,z.object({offset}).parse(req.query).offset)})));
  v1.post('/screenings',human((req,actor)=>work.save(save.parse(req.body),actor)));
  v1.get('/screenings/:id/customers',human(async(req,actor)=>{
    const list=await work.snapshot(params.parse(req.params).id,actor);
    const page=z.object({offset,positions:z.literal('original').optional(),limit:z.coerce.number().int().min(1).max(200).default(50)}).parse(req.query);
    return querySavedDesk(store,list.customer_ids,page.offset,page.limit,
      {phoneMarks:list.phone_marks,originalPage:page.positions==='original'});
  }));
}
