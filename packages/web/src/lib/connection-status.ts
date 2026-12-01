import type { TodayResult } from '@insurance-crm/shared';
import type { KjgxProbeResponse } from '../api.js';

export type ConnectionState = 'checking' | 'connected' | 'partial' | 'unavailable' | 'unverified' | 'unconfigured' | 'expired' | 'disabled' | 'offline' | 'stale';

export const stateLabel: Record<ConnectionState, string> = {
  checking: '检查中', connected: '已连接', partial: '部分可用', unavailable: '读取失败',
  unverified: '待核验', unconfigured: '未配置', expired: '需登录', disabled: '已停用',
  offline: '离线', stale: '待刷新',
};

export const probeIntervalMs = 5 * 60_000;
export interface ConnectionReading {
  state: ConnectionState;
  detail: string;
  lastSuccess: number | null;
}

export interface GoogleStatus {
  configured: boolean;
  enabled: boolean;
  write_gates: { contacts: boolean; calendar: boolean; tasks: boolean };
  live_check?: { ok: boolean; client_group?: unknown; work_calendar?: unknown; birthday_calendar?: unknown; task_lists?: Array<{found: boolean}> } | null;
}

export function googleReading(status: GoogleStatus | null, lastSuccess: number | null, failed: boolean): ConnectionReading {
  if (failed) return { state: 'unavailable', detail: '无法读取 Google 连接状态。', lastSuccess };
  if (!status) return { state: 'checking', detail: '正在检查联系人、日历和待办。', lastSuccess };
  if (!status.configured) return { state: 'unconfigured', detail: 'CRM 尚未配置 Google 凭据。', lastSuccess };
  if (!status.enabled) return { state: 'disabled', detail: 'Google 同步已关闭。', lastSuccess };
  const live = status.live_check;
  if (!live) return { state: 'unverified', detail: '凭据已配置，尚无实时读回结果。', lastSuccess };
  if (!live.ok) return { state: 'unavailable', detail: 'Google 联系人、日历或待办读取失败。', lastSuccess };
  const missing = !live.client_group || !live.work_calendar || !live.birthday_calendar || !live.task_lists?.length || live.task_lists.some(list => !list.found);
  if (missing) return { state: 'partial', detail: 'Google 可访问，预设的联系人分组、日历或待办列表未全部找到。', lastSuccess };
  return { state: 'connected', detail: '已读到联系人分组、工作及生日日历和待办列表。', lastSuccess };
}

export function cloudReading(source: TodayResult | null, previousSuccess: number | null = null): ConnectionReading {
  if (!source) return { state: 'unverified', detail: '等待读取工作日历和工作提醒。', lastSuccess: previousSuccess };
  const sources = [source.calendar, source.reminders];
  const successTimes = sources.map(s => Date.parse(s.last_success_at ?? '')).filter(Number.isFinite);
  const lastSuccess = successTimes.length ? Math.max(...successTimes) : previousSuccess;
  const calendarReady = source.calendar.status === 'ready';
  const remindersReady = source.reminders.status === 'ready';
  const detail = '工作日历' + (calendarReady ? '可读' : '读取失败') + '，工作提醒' + (remindersReady ? '可读' : '读取失败') + '。';
  const state = calendarReady && remindersReady ? 'connected' : calendarReady || remindersReady ? 'partial' : 'unavailable';
  return { state, detail, lastSuccess };
}

export function kjgxProbeState(probe: Pick<KjgxProbeResponse, 'ok' | 'session_expired'>) {
  if (probe.ok) return 'connected' as const;
  return probe.session_expired ? 'expired' as const : 'unavailable' as const;
}

export function displayReading(reading: ConnectionReading, online: boolean, now: number, reconnectedAt: number): ConnectionReading {
  if (!online) return { ...reading, state: 'offline', detail: '设备网络已断开。' };
  if (reading.state === 'connected' || reading.state === 'partial') {
    const last = reading.lastSuccess ?? 0;
    if (!last || last < reconnectedAt || now - last > probeIntervalMs * 2) {
      return { ...reading, state: 'stale', detail: '上次核验已过期，等待更新。' };
    }
  }
  return reading;
}
