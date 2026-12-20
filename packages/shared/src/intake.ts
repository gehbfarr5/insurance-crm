import { z } from 'zod';

export const agentProvider = z.enum(['deepseek', 'antigravity', 'custom', 'codex']);
export type AgentProvider = z.infer<typeof agentProvider>;
export interface AgentProviderStatus {
  id: AgentProvider;
  label: string;
  configured: boolean;
  verified: boolean;
  reason?: string;
  worker_status?: 'online' | 'busy' | 'timeout' | 'offline';
}
export interface AgentProviderList {
  default_provider: AgentProvider;
  providers: AgentProviderStatus[];
}

export const intakeDestination = z.enum([
  'crm_timeline', 'crm_work_memo', 'icloud_reminder', 'icloud_calendar', 'contact_note', 'contact_fields', 'apple_note',
]);
export const IntakeContactFieldsSchema = z.object({
  fullName:z.string().trim().min(1).max(180).optional(),
  phones:z.array(z.string().trim().min(1).max(60)).min(1).max(16).optional(),
  birthday:z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  address:z.string().trim().min(1).max(800).optional(),
  company:z.string().trim().min(1).max(320).optional(),
}).strict();
export type IntakeContactFields=z.infer<typeof IntakeContactFieldsSchema>;
export const intakeItemInput = z.object({
  id: z.string().uuid().optional(),
  destination: intakeDestination,
  operation: z.enum(['create', 'update']).default('create'),
  target_id: z.string().min(1).max(2000).optional(),
  contact_fields: IntakeContactFieldsSchema.optional(),
  customer_id: z.string().uuid().optional(),
  campaign_id: z.string().uuid().optional(),
  title: z.string().trim().max(500).optional(),
  body: z.string().max(16000).optional(),
  due_at: z.string().max(64).nullable().optional(),
  start: z.string().datetime({offset:true}).optional(),
  end: z.string().datetime({offset:true}).optional(),
  status: z.enum(['open', 'done', 'cancelled']).optional(),
  outcome: z.enum(['connected','no_answer','rejected','invited','followed_up']).optional(),
  etag: z.string().max(500).optional(),
});
// Apple note deletion enters via the scoped server preview route.
export type IntakeItemInput = Omit<z.infer<typeof intakeItemInput>, 'operation'> & {operation:'create'|'update'|'delete'};
export type IntakeItem = IntakeItemInput & {
  id: string;
  ready: boolean;
  message?: string;
  before?: { title?: string; body?: string; due_at?: string | null; start?: string; end?: string; status?: string };
  target_label?: string;
  calendar_uid?:string;
  contact_uid?:string;
  before_contact_fields?:Partial<Record<keyof IntakeContactFields,string|string[]|null>>;
  note_scope?: string;
  linked_followup?: {id:string; version:number};
};
export const intakePreviewInput = z.object({
  provider:agentProvider.optional(),
  text: z.string().trim().min(1).max(16000),
  customer_id: z.string().uuid().optional(),
  campaign_id: z.string().uuid().optional(),
  phone: z.string().trim().min(1).max(64).optional(),
  occurred_at: z.string().datetime({offset:true}).optional(),
  time_precision: z.enum(['minute','second']).default('minute'),
  source_call_id: z.string().max(200).optional(),
  draft_id: z.string().uuid().optional(),
  revision: z.number().int().positive().optional(),
  items: z.array(intakeItemInput).max(12).optional(),
});
export type IntakePreviewInput = Omit<z.infer<typeof intakePreviewInput>, 'items'> & {items?:IntakeItemInput[]};
export interface IntakePreview {
  draft_id: string;
  revision: number;
  text: string;
  model_status: 'configured' | 'unavailable' | 'manual';
  items: IntakeItem[];
  question?: string;
}
export const intakeConfirmInput = z.object({
  draft_id: z.string().uuid(), revision: z.number().int().positive(), confirmed: z.literal(true),
  delivery_mode:z.enum(['direct','background']).optional(),
  item_ids: z.array(z.string().uuid()).min(1).max(12),
}).strict();
export interface IntakeReceipt {
  id: string;
  status: 'queued' | 'running' | 'verified' | 'blocked' | 'needs_review';
  delivery_mode?:'direct'|'background';
  record_id?: string;
  message?: string;
}
export interface CalendarEntry {
  id: string; calendar_id: string; uid: string; etag: string | null;
  title: string; description: string; start: string; end: string; all_day: boolean; location: string;
  status: string; recurrence_id?: string; editable: boolean;
}
export interface WorkReminder {
  id: string; list_id: string; title: string; notes: string; due_at: string | null;
  completed: boolean; all_day?: boolean | null; editable: boolean; customer_id: string | null; followup_id: string | null;
  followup_version?: number; priority?: number;
}
export interface TodaySource<T> {
  status: 'ready' | 'unavailable'; last_success_at: string | null; message?: string; items: T[];
}
export interface TodayResult {
  calendar: TodaySource<CalendarEntry>;
  reminders: TodaySource<WorkReminder>;
}

export interface TodayAppleNote {
  note_id:string;
  title:string;
  body:string;
  etag:string;
  folder:string;
  modified_at:string;
}
