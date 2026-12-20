import { z } from 'zod';

export const SharedPhoneSchema = z.object({
  phone: z.string().min(1).max(64),
  owner_ids: z.array(z.string().uuid()).min(1).max(100),
}).strict();
export type SharedPhone = z.infer<typeof SharedPhoneSchema>;
export interface PhoneOwner { id: string; name: string }

const text = z.string().max(20000).refine(value => value.trim().length > 0, '内容不能为空');
const shortText = z.string().trim().min(1).max(500);
export const EventBindingSchema = z.object({
  calendar_id: shortText,
  event_uid: shortText,
  recurrence_id: shortText.nullish(),
  etag: shortText.nullish(),
  verified_at: z.string().datetime({ offset: true }).nullish(),
}).strict();
export type EventBinding = z.infer<typeof EventBindingSchema>;

export const CreateMemoInputSchema = z.object({
  request_id: z.string().uuid(), title: z.string().max(300).optional(), body: text,
  customer_id: z.string().uuid().nullish(),
}).strict();
export type CreateMemoInput = z.infer<typeof CreateMemoInputSchema>;
export interface Memo {
  id: string; customer_id: string | null; title: string; body: string;
  created_at: string; recorded_by_actor: string;
}

export const CallTimeCorrectionSchema = z.object({
  request_id: z.string().uuid(), customer_id: z.string().uuid(),
  expected_occurred_at: z.string().datetime({offset:true}), occurred_at: z.string().datetime({offset:true}),
  reason: shortText,
}).strict();
export type CallTimeCorrection = z.infer<typeof CallTimeCorrectionSchema>;

export const AnnotationInputSchema = z.object({ request_id: z.string().uuid(), customer_id: z.string().uuid().optional(), text }).strict();
export type AnnotationInput = z.infer<typeof AnnotationInputSchema>;
export interface InteractionAnnotation {
  id: string; interaction_id: string; text: string; created_at: string; recorded_by_actor: string;
}

export const InviteReplySchema = z.enum(['invited', 'accepted', 'tentative', 'declined', 'withdrawn']);
export type InviteReply = z.infer<typeof InviteReplySchema>;
export const TaskDeadlineSchema = z.union([z.string().date(), z.string().datetime({ offset: true })]);
const existingTask = z.object({
  kind: z.literal('existing'), id: z.string().uuid(), expected_version: z.number().int().positive(),
}).strict();
const newTask = z.object({
  kind: z.literal('new'), title: shortText, due_at: TaskDeadlineSchema.nullish(),
  action_type: z.enum(['call','invite','visit','policy_review','birthday','other']).optional(),
}).strict();
export const CallResultInputSchema = z.object({
  shared_phone: SharedPhoneSchema.optional(),
  expected_phone: z.string().max(64).nullable().optional(),
  call_reason: z.string().trim().min(1).max(300).optional(),
  request_id: z.string().uuid(),
  call: z.union([
    z.object({ interaction_id: z.string().uuid() }).strict(),
    z.object({
      source_call_id: z.string().trim().min(1).max(200), occurred_at: z.string().datetime({ offset: true }),
      summary: text, outcome: z.enum(['connected', 'invited', 'rejected', 'no_answer']),
    }).strict(),
  ]),
  members: z.array(z.object({
    campaign_id: z.string().uuid(), expected_updated_at: z.string().datetime({ offset: true }).nullable(),
    reply: InviteReplySchema,
  }).strict()).max(20),
  next: z.discriminatedUnion('kind', [existingTask, newTask]).optional(),
}).strict().refine(v => new Set(v.members.map(m => m.campaign_id)).size === v.members.length,
  '同一场次只能登记一次答复');
export type CallResultInput = z.infer<typeof CallResultInputSchema>;

export const MemberReviewInputSchema = z.object({
  request_id: z.string().uuid(),
  expected_updated_at: z.string().datetime({ offset: true }),
  quote: text.optional(), judgment: text.optional(),
  followup_id: z.string().uuid().nullish(),
  next: z.discriminatedUnion('kind', [
    existingTask, newTask,
    z.object({ kind: z.literal('campaign'), campaign_id: z.string().uuid(),
      expected_event_date: z.string().datetime({ offset: true }).optional() }).strict(),
    z.object({ kind: z.literal('event'), event_binding: EventBindingSchema }).strict(),
  ]).optional(),
  stage: z.enum(['round2_qualified', 'nurture', 'closed']).optional(),
}).strict().refine(v => !(v.next && v.followup_id), '请只选择一种下一步')
  .refine(v => v.quote || v.judgment || v.followup_id || v.next || v.stage, '请记录原话、顾问判断或明确的下一步');
export type MemberReviewInput = z.infer<typeof MemberReviewInputSchema>;
export interface MemberReview {
  next?: MemberReviewInput['next'];
  interaction_id: string; followup_id: string | null;
  quote: string | null; judgment: string | null; created_at: string;
}
