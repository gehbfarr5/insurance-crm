import { z } from 'zod';

const opaqueId = z.string().trim().min(1).max(512);
const calendarTarget = { customerId: z.string().uuid(), calendarId: opaqueId };

export const googleWritePilotSchema = z.object({
  actorId: opaqueId,
  contacts: z.object({
    customerId: z.string().uuid(),
    groupResourceName: z.string().regex(/^contactGroups\/[A-Za-z0-9_-]+$/),
    contactResourceName: z.string().regex(/^people\/[A-Za-z0-9_-]+$/),
  }).strict().optional(),
  calendar: z.union([
    z.object({ ...calendarTarget, requestId: z.string().uuid().transform((id) => id.toLowerCase()) }).strict(),
    z.object({ ...calendarTarget, eventId: opaqueId }).strict(),
  ]).optional(),
  tasks: z.object({ followupId: z.string().uuid(), listId: opaqueId }).strict().optional(),
}).strict();

export type GoogleWritePilot = z.infer<typeof googleWritePilotSchema>;

export class GoogleWritePilotDeniedError extends Error {
  readonly code = 'GOOGLE_WRITE_PILOT_DENIED';

  constructor() {
    super('操作超出 Google 试点授权范围');
    this.name = 'GoogleWritePilotDeniedError';
  }
}
