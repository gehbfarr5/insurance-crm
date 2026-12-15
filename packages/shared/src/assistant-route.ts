import { z } from 'zod';
import { agentProvider, intakePreviewInput, type IntakePreview } from './intake.js';
import type { FollowupInterpretation } from './assistant-connections.js';
import { AgentToolSchemas } from './agent.js';
import type { TodayQueryResult } from './today-query.js';

// A refinement carries only current filters. No selection, customer IDs or result rows.
export const dueContext = AgentToolSchemas.open_followups.innerType().omit({selection_id:true})
  .extend({from:z.string().date(),through:z.string().date()}).strict()
  .refine(filters=>AgentToolSchemas.open_followups.safeParse(filters).success,'请选择不超过 31 天的起止日期');
export type DueContext = z.infer<typeof dueContext>;

// Only an explicit selection in the CRM may supply a customer ID.
export const assistantRouteRequest = intakePreviewInput.pick({ text: true, customer_id: true })
  .extend({ provider: agentProvider, due_context:dueContext.optional() }).strict()
  .refine(input=>!input.due_context || !input.customer_id,'待办追问只接受筛选条件');
export type AssistantRouteRequest = z.infer<typeof assistantRouteRequest>;

export type AssistantRouteResult =
  | TodayQueryResult
  | { kind: 'customer'; query?: string }
  | ({ kind: 'due' } & DueContext)
  | { kind: 'follow'; query?: string; suggestion: FollowupInterpretation }
  | { kind: 'intake'; preview: IntakePreview };
