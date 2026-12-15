import {intakeConfirmInput,intakeItemInput,intakePreviewInput,todayQueryRequest,type TodayQueryRequest,type TodayQueryResult} from '@insurance-crm/shared';
import type {FastifyInstance,FastifyReply,FastifyRequest} from 'fastify';
import {z} from 'zod';
import { AppleNotesUnavailable } from '../services/apple-notes.js';
import {IntakeModelUnavailable,type PlannerIntake} from '../services/planner-intake.js';
import {defaultAgentProvider,intakeProviderStatus,probeIntakeProvider} from '../services/intake-model.js';
import type {ActorContext} from '../services/store.js';
import { TodayQueryModelError } from '../services/today-query.js';
import {canAccessCrmWorkflow} from './workflow.js';

const notesDeletion = intakeItemInput.extend({destination:z.literal('apple_note'), operation:z.literal('delete')});
const serverPreviewInput = intakePreviewInput.extend({
  items:z.array(z.union([intakeItemInput, notesDeletion])).max(12).optional(),
});
const timeRange=z.object({from:z.string().datetime({offset:true}),to:z.string().datetime({offset:true})});
export const plannerTools=[
  {name:'crm_today_read',description:'Read the iCloud work calendar and reminders; availability is explicit per source.',
    inputSchema:{type:'object',required:['from','to'],properties:{from:{type:'string',format:'date-time'},to:{type:'string',format:'date-time'}}}},
  {name:'crm_intake_confirm',description:'Execute only the selected items of the human-reviewed, actor-owned draft revision and read the original objects back.',
    inputSchema:{type:'object',required:['draft_id','revision','confirmed','item_ids'],additionalProperties:false,
      properties:{draft_id:{type:'string',format:'uuid'},revision:{type:'integer'},confirmed:{const:true},delivery_mode:{enum:['direct','background']},item_ids:{type:'array',items:{type:'string',format:'uuid'}}}}},
];
export function canUsePlannerTool(actor:ActorContext,name:string) {
  return name==='crm_intake_confirm' ? actor.actorType==='human' : canAccessCrmWorkflow(actor,name);
}
export function runPlannerTool(planner:PlannerIntake,name:string,args:unknown,actor:ActorContext) {
  if(!canUsePlannerTool(actor,name)) throw new Error('当前身份未获准处理此项');
  if(name==='crm_today_read') {const p=timeRange.parse(args);return planner.today(p.from,p.to);}
  if(name==='crm_intake_confirm') {
    const p=intakeConfirmInput.parse(args);return planner.confirm(p.draft_id,p.revision,p.item_ids,actor,p.delivery_mode);
  }
  throw new Error('未知的工作台工具');
}

export function registerPlannerRoutes(v1:FastifyInstance, planner:PlannerIntake, actorOf:(req:FastifyRequest)=>ActorContext,
  onError:(err:unknown,reply:FastifyReply)=>unknown, todayQuery:(input:TodayQueryRequest)=>Promise<TodayQueryResult>) {
  function handler(action:string,fn:(req:FastifyRequest,actor:ActorContext)=>Promise<unknown>) {
    return async(req:FastifyRequest,reply:FastifyReply)=>{
      const actor=actorOf(req);
      if (!canAccessCrmWorkflow(actor,action) || ((action==='intake_confirm' || action==='intake_reconcile') && actor.actorType!=='human')) {
        return reply.code(403).send({error:'FORBIDDEN',message:'当前身份未获准处理此项'});
      }
      try{return await fn(req,actor);}catch(error){
        if(error instanceof IntakeModelUnavailable) return reply.code(503).send({error:'MODEL_UNAVAILABLE',message:error.message});
        return onError(error,reply);
      }
    };
  }
  const params=z.object({id:z.string().uuid()});
  v1.get('/today',handler('crm_today_read',(req,actor)=>runPlannerTool(planner,'crm_today_read',req.query,actor)));
  v1.post('/today/query', async (req, reply) => {
    if (actorOf(req).actorType !== 'human') return reply.code(403).send({error:'FORBIDDEN'});
    try {
      return await todayQuery(todayQueryRequest.parse(req.body));
    } catch (error) {
      if (error instanceof TodayQueryModelError) {
        return reply.code(error.status).send({error:'TODAY_MODEL_UNAVAILABLE',message:error.message});
      }
      return onError(error, reply);
    }
  });
  async function readAppleNotes(req:FastifyRequest, reply:FastifyReply, read:()=>Promise<unknown>) {
    if (actorOf(req).actorType !== 'human') return reply.code(403).send({error:'FORBIDDEN'});
    try { return await read(); }
    catch (error) {
      if (error instanceof AppleNotesUnavailable) return reply.code(503).send({error:'NOTES_UNAVAILABLE',message:error.message});
      return onError(error, reply);
    }
  }
  v1.get('/apple-notes', (req, reply) => readAppleNotes(req, reply, () => planner.listAppleNotes()));
  v1.get('/apple-notes/:id', (req, reply) => readAppleNotes(req, reply, () => planner.readAppleNote(params.parse(req.params).id)));
  v1.get('/intake/providers',async(req,reply)=>{
    reply.header('cache-control','no-store');
    if (actorOf(req).actorType!=='human') return reply.code(403).send({error:'FORBIDDEN'});
    const default_provider=defaultAgentProvider();
    if (!default_provider) return reply.code(503).send({error:'AGENT_CONFIGURATION',message:'默认 Agent 配置无效，请检查服务端设置。'});
    return {default_provider,providers:intakeProviderStatus()};
  });
  v1.post('/intake/providers/:id/probe',async(req,reply)=>{
    if (actorOf(req).actorType!=='human') return reply.code(403).send({error:'FORBIDDEN'});
    try {
      const {id}=z.object({id:intakePreviewInput.shape.provider.unwrap()}).parse(req.params);
      return {provider:await probeIntakeProvider(id)};
    } catch (error) {return onError(error,reply);}
  });
  v1.post('/intake/preview',handler('intake_preview',(req,actor)=>planner.preview(serverPreviewInput.parse(req.body),actor)));
  v1.get('/intake/:id',handler('intake_preview',(req,actor)=>planner.read(params.parse(req.params).id,actor)));
  v1.post('/intake/confirm',handler('intake_confirm',(req,actor)=>runPlannerTool(planner,'crm_intake_confirm',req.body,actor)));
  v1.post('/intake/:id/reconcile',handler('intake_reconcile',(req,actor)=>planner.reconcile(params.parse(req.params).id,actor)));
}
