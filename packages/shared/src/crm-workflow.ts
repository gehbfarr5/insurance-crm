import { z } from 'zod';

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

export const AnnotationInputSchema = z.object({ request_id: z.string().uuid(), text }).strict();
export type AnnotationInput = z.infer<typeof AnnotationInputSchema>;
export interface InteractionAnnotation {
  id: string; interaction_id: string; text: string; created_at: string; recorded_by_actor: string;
}

export const MemberReviewInputSchema = z.object({
  request_id: z.string().uuid(),
  expected_updated_at: z.string().datetime({ offset: true }),
  quote: text.optional(), judgment: text.optional(),
  followup_id: z.string().uuid().nullish(),
  stage: z.enum(['round2_qualified', 'nurture', 'closed']).optional(),
}).strict().refine(v => v.quote || v.judgment || v.followup_id || v.stage, '请记录原话、顾问判断或明确的下一步');
export type MemberReviewInput = z.infer<typeof MemberReviewInputSchema>;
export interface MemberReview {
  interaction_id: string; followup_id: string | null;
  quote: string | null; judgment: string | null; created_at: string;
}
