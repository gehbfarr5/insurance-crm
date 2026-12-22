import type { KjgxProbeResponse } from '../api.js';

export type ConnectionState = 'checking' | 'connected' | 'partial' | 'unavailable' | 'unverified' | 'unconfigured' | 'expired' | 'disabled';

export const stateLabel: Record<ConnectionState, string> = {
  checking: '检查中', connected: '已连接', partial: '部分可用', unavailable: '读取失败',
  unverified: '待核验', unconfigured: '未配置', expired: '需登录', disabled: '已停用',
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
  write_mode?: 'pilot' | 'production';
  write_gates: { contacts: boolean; calendar: boolean; tasks: boolean };
  write_guard?: Record<string, { status: string; operationId?: string; reason?: string | null }>;
  live_check?: { ok: boolean; client_group?: unknown; work_calendar?: unknown; birthday_calendar?: unknown; task_lists?: Array<{found: boolean}> } | null;
}

export function googleReading(status: GoogleStatus | null, lastSuccess: number | null, failed: boolean): ConnectionReading {
  if (failed) return { state: 'unavailable', detail: '无法读取 Google 连接状态。', lastSuccess };
  if (!status) return { state: 'checking', detail: '正在检查联系人、日历和待办。', lastSuccess };
  if (!status.configured) return { state: 'unconfigured', detail: 'CRM 尚未配置 Google 凭据。', lastSuccess };
  if (!status.enabled) return { state: 'disabled', detail: 'Google 同步已关闭。', lastSuccess };
  const halted = Object.entries(status.write_guard ?? {}).filter(([, item]) => item.status === 'HALTED_UNKNOWN');
  if (halted.length) {
    const names: Record<string, string> = { contacts: '联系人', calendar: '日历', tasks: '待办' };
    return { state: 'partial', detail: halted.map(([key]) => names[key] ?? key).join('、') +
      '写入结果待核对，相关通道已暂停写入。' + (status.live_check?.ok ? '' : '当前读取也尚未确认。'), lastSuccess };
  }
  const live = status.live_check;
  if (!live) return { state: 'unverified', detail: '凭据已配置，尚无实时读回结果。', lastSuccess };
  if (!live.ok) return { state: 'unavailable', detail: 'Google 联系人、日历或待办读取失败。', lastSuccess };
  const missing = !live.client_group || !live.work_calendar || !live.birthday_calendar || !live.task_lists?.length || live.task_lists.some(list => !list.found);
  if (missing) return { state: 'partial', detail: 'Google 可访问，预设的联系人分组、日历或待办列表未全部找到。', lastSuccess };
  return { state: 'connected', detail: '已读到联系人分组、工作及生日日历和待办列表。', lastSuccess };
}

export function kjgxProbeState(probe: Pick<KjgxProbeResponse, 'ok' | 'session_expired'>) {
  if (probe.ok) return 'connected' as const;
  return probe.session_expired ? 'expired' as const : 'unavailable' as const;
}
