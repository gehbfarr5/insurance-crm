import { describe, expect, it } from 'vitest';
import { parseHuaweiRecordingFilename } from '../call-recording.js';

describe('parseHuaweiRecordingFilename', () => {
  it('parses standard Huawei contact + mobile + compact timestamp filenames', () => {
    const r = parseHuaweiRecordingFilename('兰小红_15180866341_20261222140530.m4a');
    expect(r.contact_name).toBe('兰小红');
    expect(r.phone).toBe('15180866341');
    expect(r.occurred_at).toBe('2026-12-22T14:05:30+08:00');
    expect(r.time_source).toBe('filename');
  });

  it('parses phone-only Huawei filenames with hyphenated timestamps', () => {
    const r = parseHuaweiRecordingFilename('通话录音_15285909681_2026-12-17_14-12-00.amr');
    expect(r.contact_name).toBeNull();
    expect(r.phone).toBe('15285909681');
    expect(r.occurred_at).toBe('2026-12-17T14:12:00+08:00');
    expect(r.time_source).toBe('filename');
  });

  it('parses parenthesized mobile and falls back to file mtime when timestamp absent', () => {
    const mtime = Date.parse('2026-12-22T06:30:00.000Z'); // 14:30 CST
    const r = parseHuaweiRecordingFilename('何莉(15285909681).m4a', mtime);
    expect(r.contact_name).toBe('何莉');
    expect(r.phone).toBe('15285909681');
    expect(r.occurred_at).toBe('2026-12-22T14:30:00+08:00');
    expect(r.time_source).toBe('file_mtime');
  });

  it('handles generic filenames without phone or name cleanly', () => {
    const now = Date.parse('2026-12-22T07:00:00.000Z');
    const r = parseHuaweiRecordingFilename('record_001.m4a', undefined, now);
    expect(r.phone).toBeNull();
    expect(r.contact_name).toBeNull();
    expect(r.occurred_at).toBe('2026-12-22T15:00:00+08:00');
    expect(r.time_source).toBe('now');
  });
});
