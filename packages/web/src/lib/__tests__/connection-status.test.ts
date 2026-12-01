import { describe, expect, it } from 'vitest';
import type { TodayResult } from '@insurance-crm/shared';
import { cloudReading, displayReading, googleReading, kjgxProbeState, probeIntervalMs, type GoogleStatus } from '../connection-status.js';

const date = '2026-12-02T08:30:00.000Z';
const time = Date.parse(date);
const snapshot: TodayResult = {
  calendar: {status:'ready', last_success_at:date, items:[]},
  reminders: {status:'ready', last_success_at:date, items:[]},
};
const google: GoogleStatus = {
  configured: true, enabled: true, write_gates: {contacts:false, calendar:false, tasks:false},
  live_check: {ok:true, client_group:{}, work_calendar:{}, birthday_calendar:{}, task_lists:[{found:true}]},
};

describe('connection readings', () => {
  it('reports iCloud from both upstream source statuses, including valid empty lists', () => {
    expect(cloudReading(null).state).toBe('unverified');
    expect(cloudReading(snapshot)).toMatchObject({state:'connected',lastSuccess:time});
    const unavailable = {status:'unavailable',last_success_at:date,items:[]} as const;
    expect(cloudReading({...snapshot, reminders:{...unavailable,items:[]}}).state).toBe('partial');
    expect(cloudReading({calendar:{...unavailable,items:[]},reminders:{...unavailable,items:[]}})).toMatchObject({state:'unavailable',lastSuccess:time});
  });

  it('distinguishes Google config, disabled sync, successful reads, failures and missing targets', () => {
    expect(googleReading({...google,configured:false},null,false).state).toBe('unconfigured');
    expect(googleReading({...google,enabled:false},null,false).state).toBe('disabled');
    expect(googleReading({...google,live_check:null},null,false).state).toBe('unverified');
    expect(googleReading({...google,live_check:{ok:false}},time,false).state).toBe('unavailable');
    expect(googleReading({...google,live_check:{...google.live_check!,work_calendar:null}},time,false).state).toBe('partial');
    expect(googleReading(google,time,false).state).toBe('connected');
    expect(googleReading(google,time,true)).toMatchObject({state:'unavailable',lastSuccess:time});
  });

  it('marks old and offline results without changing the recorded last successful read', () => {
    const verified = cloudReading(snapshot);
    expect(displayReading(verified,true,time+probeIntervalMs*2+1,0).state).toBe('stale');
    expect(displayReading(verified,false,time,0)).toMatchObject({state:'offline',lastSuccess:time});
    expect(displayReading(verified,true,time,time+1).state).toBe('stale');
    expect(displayReading(verified,true,time,0).state).toBe('connected');
  });

  it('distinguishes an expired KJGX session from an unreachable service', () => {
    expect(kjgxProbeState({ok:false,session_expired:false})).toBe('unavailable');
    expect(kjgxProbeState({ok:false,session_expired:true})).toBe('expired');
    expect(kjgxProbeState({ok:true,session_expired:false})).toBe('connected');
  });
});
