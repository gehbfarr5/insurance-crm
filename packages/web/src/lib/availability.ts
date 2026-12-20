import type { CalendarEntry, Followup, WorkReminder } from '@insurance-crm/shared';
import { beijingTime } from './campaign-workflow.js';
import { eventOverlaps } from './today-date.js';

export function preciseTime(due?: string | null) {
  return !!due && due.includes('T') && Number.isFinite(Date.parse(due));
}

export function openCommitments(tasks: Followup[], skipId?: string) {
  return tasks.filter(t => t.status === 'open' && t.id !== skipId && preciseTime(t.due_at))
    .sort((a,b) => Date.parse(a.due_at!) - Date.parse(b.due_at!) || a.id.localeCompare(b.id));
}

// Linked reminders are represented by their CRM follow-up. Keep only
// standalone open reminders here so one promise does not warn twice.
export function openUnlinkedReminderItems(reminders: WorkReminder[]) {
  return reminders.filter(r => !r.completed && !r.followup_id && !!r.due_at)
    .sort((a,b) => Date.parse(a.due_at!) - Date.parse(b.due_at!) || a.due_at!.localeCompare(b.due_at!) || a.id.localeCompare(b.id));
}

export function openUnlinkedReminders(reminders: WorkReminder[]) {
  return openUnlinkedReminderItems(reminders).filter(r => !r.all_day && preciseTime(r.due_at));
}

// An event has a duration. A CRM task only promises a point in time; never
// invent a duration or turn an undated / date-only deadline into a busy slot.
export function overlaps(
  due: string,
  events: CalendarEntry[],
  tasks: Followup[],
  skipId?: string,
  reminders: WorkReminder[] = [],
) {
  const when = Date.parse(due);
  const day = beijingTime(due).slice(0,10);
  const active = events.filter(e => !['cancelled','canceled'].includes(e.status.toLowerCase()));
  const unlinked = reminders.filter(r => !r.completed && !r.followup_id);
  return {
    meetings: active.filter(e => !e.all_day && Date.parse(e.start) <= when && when < Date.parse(e.end)),
    allDay: active.filter(e => e.all_day && eventOverlaps(e, day)),
    commitments: openCommitments(tasks, skipId).filter(t =>
      Math.floor(Date.parse(t.due_at!) / 60000) === Math.floor(when / 60000)),
    reminders: openUnlinkedReminders(unlinked).filter(r =>
      Math.floor(Date.parse(r.due_at!) / 60000) === Math.floor(when / 60000)),
    reminderAllDay: unlinked.filter(r => !!r.due_at && beijingTime(r.due_at).slice(0,10) === day &&
      (r.all_day || !preciseTime(r.due_at))),
  };
}

export function dayRange(day: string) {
  const from = new Date(day + 'T00:00:00+08:00');
  return { from: from.toISOString(), to: new Date(from.getTime() + 86400000).toISOString() };
}
