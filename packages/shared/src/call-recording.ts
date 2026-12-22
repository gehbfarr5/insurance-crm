import { z } from 'zod';
import { normalizePhone } from './dedup.js';

export interface ParsedHuaweiRecordingMeta {
  filename: string;
  phone: string | null;
  contact_name: string | null;
  occurred_at: string;
  time_source: 'filename' | 'file_mtime' | 'now';
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function formatBeijingIso(ms: number): string {
  const dt = new Date(ms + 8 * 3600_000);
  return `${dt.getUTCFullYear()}-${pad2(dt.getUTCMonth() + 1)}-${pad2(dt.getUTCDate())}T${pad2(dt.getUTCHours())}:${pad2(dt.getUTCMinutes())}:${pad2(dt.getUTCSeconds())}+08:00`;
}

function validYmdHms(y: number, m: number, d: number, hh: number, mm: number, ss: number): boolean {
  if (y < 2015 || y > 2099 || m < 1 || m > 12 || d < 1 || d > 31) return false;
  if (hh < 0 || hh > 23 || mm < 0 || mm > 59 || ss < 0 || ss > 59) return false;
  const check = new Date(Date.UTC(y, m - 1, d));
  return check.getUTCFullYear() === y && check.getUTCMonth() === m - 1 && check.getUTCDate() === d;
}

/**
 * Parse Huawei / HarmonyOS standard call recording filenames such as:
 * - "兰小红_15180866341_20261222140530.m4a"
 * - "15180866341_20261222140530.amr"
 * - "兰小红(15180866341)_2026-12-22_14-05-30.m4a"
 * - "通话录音_张三 13800138000_20261222_140530.m4a"
 * - "兰小红_20261222140530.m4a"
 */
export function parseHuaweiRecordingFilename(
  rawFilename: string,
  fallbackLastModifiedMs?: number,
  nowMs = Date.now(),
): ParsedHuaweiRecordingMeta {
  const baseName = rawFilename.split(/[\\/]/).pop()?.trim() ?? '';
  const stem = baseName.replace(/\.[a-z0-9]{2,5}$/i, '');

  let occurredAt: string | null = null;
  let timeSource: ParsedHuaweiRecordingMeta['time_source'] = 'now';
  let remainder = stem;

  // 1) Compact 14-digit YYYYMMDDHHmmss or split YYYY[-_]?MM[-_]?DD[_ -]?HH[-_:]?mm[-_:]?ss
  const tsPatterns: RegExp[] = [
    /(?<!\d)(20\d{2})(\d{2})(\d{2})[_ -]?(\d{2})(\d{2})(\d{2})(?!\d)/,
    /(?<!\d)(20\d{2})[-_./](\d{2})[-_./](\d{2})[_ T-](\d{2})[-_:](\d{2})[-_:](\d{2})(?!\d)/,
    /(?<!\d)(20\d{2})[-_./](\d{2})[-_./](\d{2})[_ T-](\d{2})[-_:](\d{2})(?!\d)/,
  ];
  for (const pat of tsPatterns) {
    const m = pat.exec(remainder);
    if (!m) continue;
    const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
    const hh = Number(m[4]), mm = Number(m[5]), ss = Number(m[6] ?? '0');
    if (validYmdHms(y, mo, d, hh, mm, ss)) {
      occurredAt = `${y}-${pad2(mo)}-${pad2(d)}T${pad2(hh)}:${pad2(mm)}:${pad2(ss)}+08:00`;
      timeSource = 'filename';
      remainder = (remainder.slice(0, m.index) + ' ' + remainder.slice(m.index + m[0].length)).trim();
      break;
    }
  }

  if (!occurredAt) {
    if (typeof fallbackLastModifiedMs === 'number' && Number.isFinite(fallbackLastModifiedMs) && fallbackLastModifiedMs > 1_500_000_000_000) {
      occurredAt = formatBeijingIso(fallbackLastModifiedMs);
      timeSource = 'file_mtime';
    } else {
      occurredAt = formatBeijingIso(nowMs);
      timeSource = 'now';
    }
  }

  // 2) Extract Chinese mobile (1[3-9]xxxxxxxxx) or landline (0xxx-xxxxxxxx)
  let phone: string | null = null;
  const mobileMatch = /(?<!\d)(?:\+?86[- ]?)?(1[3-9]\d{9})(?!\d)/.exec(remainder);
  if (mobileMatch) {
    phone = normalizePhone(mobileMatch[1]!) || null;
    remainder = (remainder.slice(0, mobileMatch.index) + ' ' + remainder.slice(mobileMatch.index + mobileMatch[0].length)).trim();
  } else {
    const landlineMatch = /(?<!\d)(0\d{2,3}[-]?\d{7,8})(?!\d)/.exec(remainder);
    if (landlineMatch) {
      phone = normalizePhone(landlineMatch[1]!) || null;
      remainder = (remainder.slice(0, landlineMatch.index) + ' ' + remainder.slice(landlineMatch.index + landlineMatch[0].length)).trim();
    }
  }

  // 3) Clean remaining text to extract optional contact name
  const cleanedName = remainder
    .replace(/(?:通话录音|录音|call[\s_-]?record(?:ing)?|record(?:ing)?)/giu, ' ')
    .replace(/[()（）[\]【】_@\-+.,:;]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  let contactName: string | null = null;
  if (cleanedName && !/^\d+$/.test(cleanedName) && cleanedName.length >= 2 && cleanedName.length <= 24) {
    contactName = cleanedName;
  }

  return {
    filename: baseName,
    phone,
    contact_name: contactName,
    occurred_at: occurredAt,
    time_source: timeSource,
  };
}

export const CallRecordingOutcomeSchema = z.enum(['connected', 'invited', 'rejected', 'no_answer']);

export const CallRecordingDraftSchema = z.object({
  outcome: CallRecordingOutcomeSchema,
  summary: z.string().trim().min(1).max(1200),
  policy_clues: z.array(z.string().trim().min(1).max(240)).max(8).default([]),
  objections_or_facts: z.array(z.string().trim().min(1).max(240)).max(8).default([]),
  campaign_replies: z.array(z.object({
    campaign_id: z.string().uuid(),
    campaign_name: z.string().trim().min(1).max(120).optional(),
    reply: z.enum(['invited', 'accepted', 'tentative', 'declined', 'withdrawn']),
    reason: z.string().trim().max(240).optional(),
  })).max(6).default([]),
  suggested_followup: z.object({
    title: z.string().trim().min(1).max(160),
    action_type: z.enum(['call', 'invite', 'visit', 'policy_review', 'birthday', 'other']).default('call'),
    due_at: z.string().trim().nullable().optional(),
  }).nullable().default(null),
  questions: z.array(z.string().trim().min(1).max(240)).max(5).default([]),
});

export type CallRecordingDraft = z.infer<typeof CallRecordingDraftSchema>;

export const CallRecordingCommitInputSchema = z.object({
  request_id: z.string().uuid(),
  customer_id: z.string().uuid(),
  source_call_id: z.string().trim().min(4).max(120),
  occurred_at: z.string().datetime({ offset: true }),
  outcome: CallRecordingOutcomeSchema,
  summary: z.string().trim().min(1).max(1500),
  policy_clues: z.array(z.string().trim().min(1).max(240)).max(8).default([]),
  objections_or_facts: z.array(z.string().trim().min(1).max(240)).max(8).default([]),
  members: z.array(z.object({
    campaign_id: z.string().uuid(),
    expected_updated_at: z.string().datetime({ offset: true }).nullable(),
    reply: z.enum(['invited', 'accepted', 'tentative', 'declined', 'withdrawn']),
  })).max(6).default([]),
  next: z.object({
    kind: z.literal('new'),
    title: z.string().trim().min(1).max(160),
    action_type: z.enum(['call', 'invite', 'visit', 'policy_review', 'birthday', 'other']).default('call'),
    due_at: z.string().datetime({ offset: true }).nullable().optional(),
  }).nullable().optional(),
  sync_google_contact: z.boolean().default(false),
  sync_google_task: z.boolean().default(false),
});

export type CallRecordingCommitInput = z.infer<typeof CallRecordingCommitInputSchema>;
