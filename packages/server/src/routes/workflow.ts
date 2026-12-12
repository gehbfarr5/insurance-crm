import {
  AnnotationInputSchema, CampaignAttendanceInputSchema, CreateCampaignInputSchema, CreateMemoInputSchema,
  CallResultInputSchema, MemberReviewInputSchema, UpdateCampaignInputSchema,
} from '@insurance-crm/shared';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { ActorContext, CrmStore } from '../services/store.js';

const uuid = z.string().uuid();
const listParams = z.object({ id: uuid.optional(), customer_id: uuid.optional(), limit: z.coerce.number().int().min(1).max(500).optional() }).strict();
const id = { type: 'string', format: 'uuid' };
const str = { type: 'string' };
const time = { type: 'string', format: 'date-time' };
const eventBinding = { type: ['object','null'], required: ['calendar_id','event_uid'], additionalProperties: false,
  properties: { calendar_id: str, event_uid: str, recurrence_id: { type: ['string','null'] }, etag: { type: ['string','null'] },
    verified_at: { type: ['string','null'], format: 'date-time' } } };
const fields = { name: str, event_date: { type: ['string','null'], format: 'date-time' }, source_name: { type: ['string','null'] },
  status: { enum: ['draft','active','completed','archived','cancelled'] }, notes: { type: ['string','null'] }, event_binding: eventBinding,
  cancellation_reason: str, cancellation_source: str };

function tool(name: string, description: string, properties: Record<string, unknown>, required: string[]) {
  return { name, description, inputSchema: { type: 'object', additionalProperties: false, properties, required } };
}

const taskChoices = [
  { type:'object', additionalProperties:false, required:['kind','id','expected_version'],
    properties:{ kind:{const:'existing'}, id, expected_version:{type:'integer',minimum:1} } },
  { type:'object', additionalProperties:false, required:['kind','title'],
    properties:{ kind:{const:'new'}, title:str, due_at:{type:['string','null']},
      action_type:{enum:['call','invite','visit','policy_review','birthday','other']} } },
];
export const workflowTools = [
  tool('crm_confirm_call_result', 'Confirm a CRM-only phone call and the explicit replies per event, optionally linking one task. Retry with the same request_id.',
    { request_id:id, customer_id:id, call:{oneOf:[
      {type:'object',additionalProperties:false,required:['interaction_id'],properties:{interaction_id:id}},
      {type:'object',additionalProperties:false,required:['source_call_id','occurred_at','summary','outcome'],
        properties:{source_call_id:str,occurred_at:time,summary:str,outcome:{enum:['connected','invited','rejected','no_answer']}}},
    ]}, members:{type:'array',items:{type:'object',additionalProperties:false,required:['campaign_id','expected_updated_at','reply'],
      properties:{campaign_id:id,expected_updated_at:{type:['string','null'],format:'date-time'},
        reply:{enum:['invited','accepted','tentative','declined','withdrawn']}}}}, next:{oneOf:taskChoices} },
    ['customer_id','request_id','call','members']),
  tool('crm_list_memos', 'List CRM work and customer memos, newest first.', { id, customer_id: id, limit: {type:'integer',minimum:1,maximum:500} }, []),
  tool('crm_create_memo', 'Save the confirmed text once. A customer memo is the same record shown on that customer timeline.',
    { request_id: id, customer_id: id, title: str, body: str }, ['request_id','body']),
  tool('crm_append_interaction_annotation', 'Append a confirmed detail to the original phone call without a second call count.',
    { interaction_id: id, customer_id: id, request_id: id, text: str }, ['interaction_id','request_id','text']),
  tool('crm_create_campaign', 'Create one CRM event using a stable request ID. Does not create an external calendar event.',
    { request_id: id, ...fields }, ['request_id','name']),
  tool('crm_update_campaign', 'Update recap, confirmed original calendar link or cancellation on the existing CRM event with its last-read version.',
    { campaign_id: id, expected_updated_at: time, ...fields, sync_destination: {enum:['crm_only','icloud_calendar']} }, ['campaign_id','expected_updated_at']),
  tool('crm_record_campaign_attendance', 'Record or correct an observed attendance fact for this member. Read the current attendance ID first.',
    { campaign_id: id, customer_id: id, outcome: {enum:['attended','not_attended']}, previous_attendance_id: {type:['string','null'],format:'uuid'},
      occurred_at: time, correction_reason: str }, ['campaign_id','customer_id','outcome','previous_attendance_id']),
  tool('crm_review_campaign_member', 'Record the advisor-confirmed quote, judgment and optional existing followup for one member.',
    { campaign_id: id, customer_id: id, request_id: id, expected_updated_at: time, quote: str, judgment: str,
      followup_id: id, next:{oneOf:[...taskChoices,
        {type:'object',additionalProperties:false,required:['kind','campaign_id'],properties:{kind:{const:'campaign'},campaign_id:id}},
        {type:'object',additionalProperties:false,required:['kind','event_binding'],properties:{kind:{const:'event'},event_binding:{...eventBinding,type:'object'}}},
      ]}, stage: {enum:['round2_qualified','nurture','closed']} }, ['campaign_id','customer_id','request_id','expected_updated_at']),
];

export function canAccessCrmWorkflow(actor: ActorContext, action?: string): boolean {
  if (actor.actorType === 'human') return true;
  if (actor.actorType !== 'agent' || !action) return false;
  const grants = (process.env.CRM_WORKFLOW_AGENT_SCOPES ?? '').split(',').map(item => item.trim());
  return grants.includes(actor.actorId + ':' + action);
}

export async function runWorkflowTool(name: string, args: Record<string, unknown>, store: CrmStore, actor: ActorContext) {
  const { campaign_id, customer_id, interaction_id, ...body } = args;
  switch (name) {
    case 'crm_confirm_call_result': return store.confirmCallResult(uuid.parse(customer_id), CallResultInputSchema.parse(body), actor);
    case 'crm_list_memos': return store.listMemos(listParams.parse(args));
    case 'crm_create_memo': return store.createMemo(CreateMemoInputSchema.parse(args), actor);
    case 'crm_append_interaction_annotation':
      return store.appendInteractionAnnotation(uuid.parse(interaction_id), AnnotationInputSchema.parse({ ...body, customer_id }), actor);
    case 'crm_create_campaign': return store.createCampaign(CreateCampaignInputSchema.parse(args), actor);
    case 'crm_update_campaign': return store.updateCampaign(uuid.parse(campaign_id), UpdateCampaignInputSchema.parse(body), actor);
    case 'crm_record_campaign_attendance': return store.recordCampaignAttendance(uuid.parse(campaign_id), uuid.parse(customer_id),
      CampaignAttendanceInputSchema.parse(body), actor);
    case 'crm_review_campaign_member': return store.reviewCampaignMember(uuid.parse(campaign_id), uuid.parse(customer_id),
      MemberReviewInputSchema.parse(body), actor);
    default: throw new Error('Unknown CRM workflow operation');
  }
}

export function registerWorkflowRest(v1: FastifyInstance, store: CrmStore,
  actorOf: (req: FastifyRequest) => ActorContext, handleError: (err: unknown, reply: FastifyReply) => unknown) {
  function handler(name: string, status: number, input: (req: FastifyRequest) => Record<string, unknown>) {
    return async (req: FastifyRequest, reply: FastifyReply) => {
      const actor = actorOf(req);
      if (!canAccessCrmWorkflow(actor, name)) return reply.code(403).send({ error: 'FORBIDDEN', message: '该身份尚未获得此操作权限' });
      try { return reply.code(status).send(await runWorkflowTool(name, input(req), store, actor)); }
      catch (err) { return handleError(err, reply); }
    };
  }
  v1.get('/memos', handler('crm_list_memos', 200, r => r.query as Record<string, unknown>));
  v1.post('/memos', handler('crm_create_memo', 201, r => r.body as Record<string, unknown>));
  v1.post('/interactions/:id/annotations', handler('crm_append_interaction_annotation', 201, r => ({
    ...r.body as object, interaction_id: (r.params as {id:string}).id,
  })));
  v1.post('/campaigns/:id/members/:customerId/reviews', handler('crm_review_campaign_member', 200, r => ({
    ...r.body as object, campaign_id: (r.params as {id:string}).id, customer_id: (r.params as {customerId:string}).customerId,
  })));
}
