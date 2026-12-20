import { z } from 'zod';
import { CallOccurredAtSchema, FOLLOWUP_ACTION_TYPES, type Campaign, type Followup, type Interaction } from './schemas.js';
import { InviteReplySchema, TaskDeadlineSchema, type InviteReply } from './crm-workflow.js';

const id=z.string().uuid();
const revision=z.number().int().positive();
const action=z.enum(FOLLOWUP_ACTION_TYPES);
const selected=z.object({selection_id:id}).strict();
const call=z.object({
  source_call_id:z.string().trim().min(1).max(200), occurred_at:CallOccurredAtSchema,
  time_precision:z.enum(['minute','second']).optional(),
  outcome:z.enum(['connected','no_answer','invited','rejected']),
}).strict();
const plan=z.object({
  text:z.string().trim().min(1).max(4000),
  call:call.optional(),
  members:z.array(z.object({campaign_id:id,reply:InviteReplySchema}).strict()).max(20).optional(),
  next:z.discriminatedUnion('kind',[
    z.object({kind:z.literal('existing'),id}).strict(),
    z.object({kind:z.literal('new'),title:z.string().trim().min(1).max(500),due_at:TaskDeadlineSchema.nullish(),action_type:action.optional()}).strict(),
    z.object({kind:z.literal('reschedule'),id,due_at:TaskDeadlineSchema}).strict(),
  ]).optional(),
}).strict();

// Only the advisor may choose an existing interaction from a validated preview.
export const AgentPlanSchema=plan.extend({call:call.extend({interaction_id:id.optional()}).optional()});
export type AgentPlan=z.infer<typeof AgentPlanSchema>;
export const AgentToolSchemas={
  find_customers:z.object({query:z.string().trim().min(1).max(80).optional(),customer_id:id.optional(),exclude_paused:z.boolean().optional()}).strict()
    .refine(v=>!!v.query!==!!v.customer_id,'请提供姓名、号码尾号或单一客户编号'),
  customer_brief:selected,
  open_followups:z.object({selection_id:id.optional(),from:z.string().date().optional(),through:z.string().date().optional(),action_type:action.optional(),
    address_query:z.string().trim().min(1).max(40).optional(),exclude_paused:z.boolean().optional()}).strict()
    .refine(v=>v.from || v.through ? !!v.from && !!v.through && v.from<=v.through && Date.parse(v.through)-Date.parse(v.from)<31*86400000
      : !!v.selection_id,'请选择客户或指定不超过 31 天的起止日期'),
  propose_followup:plan.extend({selection_id:id,request_id:id}),
  proposal_status:z.object({proposal_id:id}).strict(),
} as const;
export type AgentTool=keyof typeof AgentToolSchemas;
export const AgentPreviewSchema=z.union([z.object({}).strict(),z.object({revision,edit:AgentPlanSchema}).strict()]);
export const AgentConfirmSchema=z.object({revision,confirmed:z.literal(true)}).strict();
export const AgentRejectSchema=z.object({revision,reason:z.string().trim().max(500).optional()}).strict();

export interface AgentCandidate {
  selection_id:string;
  customer_id?:string;
  name:string;
  phone_last4:string|null;
  expires_at:string;
}
export interface AgentSearchResult {total:number;items:AgentCandidate[]}
export type AgentContact=Pick<Interaction,'id'|'occurred_at'|'channel'|'outcome'|'summary'>;
export interface AgentCampaign {
  campaign_id:string; name:string; event_date:string|null; status:Campaign['status'];
  related?:boolean;
  needs_reconfirmation?:boolean;
  reply:InviteReply|null; attendance:'attended'|'not_attended'|null;
}
export interface AgentTask {
  id:string; title:string; due_at:string|null; action_type:typeof FOLLOWUP_ACTION_TYPES[number];
  selection_id:string; name:string;
  customer_id?:string; phone_last4?:string|null; phone_restriction?:string|null;
  priority?:Followup['priority']; linked_reminder?:boolean;
  status?:'open'; source?:'crm'; expires_at?:string;
}
export interface AgentOpenFollowups {total:number;items:AgentTask[]}
export interface AgentBrief extends AgentCandidate {
  read_at:string;
  restriction:string|null;
  last_attempt:AgentContact|null;
  last_contact:AgentContact|null;
  campaigns:AgentCampaign[];
  followups:AgentTask[];
  coverage:string;
}
export interface AgentReceipt {
  kind:'call'|'campaign'|'task'|'reschedule'|'annotation'|'memo';
  id?:string;
  status:'verified'|'blocked'|'needs_review';
  message:string;
}
export interface AgentStatus {
  proposal_id:string;
  status:'pending'|'needs_input'|'ready'|'verified'|'partial'|'needs_review'|'rejected'|'expired';
  message:string;
  results:AgentReceipt[];
}
export interface AgentProposal extends AgentStatus {
  connection:string; customer_id:string; customer_name:string;
  created_at:string; expires_at:string; revision:number;
  original:AgentPlan; plan:AgentPlan;
  brief?:AgentBrief; candidates?:AgentContact[];
}
export interface AgentToolResults {
  find_customers:AgentSearchResult;
  customer_brief:AgentBrief;
  open_followups:AgentOpenFollowups;
  propose_followup:AgentStatus;
  proposal_status:AgentStatus;
}
