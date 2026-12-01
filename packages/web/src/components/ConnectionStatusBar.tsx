import { ChevronDown } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { TodayResult } from '@insurance-crm/shared';
import { req } from '../api.js';
import { cloudReading, displayReading, googleReading, probeIntervalMs, stateLabel, type ConnectionReading, type GoogleStatus } from '../lib/connection-status.js';
import type { useKjgxConnection } from '../lib/kjgx.js';
import './connection-status.css';

export function useGoogleConnection(enabled: boolean) {
  const [result, setResult] = useState<{ data: GoogleStatus | null; lastSuccess: number | null; failed: boolean }>({
    data: null, lastSuccess: null, failed: false,
  });
  useEffect(() => {
    if (!enabled) {
      setResult({ data: null, lastSuccess: null, failed: false });
      return;
    }
    const controller = new AbortController();
    let due = 0;
    let pending = false;
    async function read() {
      if (pending || due > Date.now() || document.visibilityState === 'hidden' || !navigator.onLine) return;
      pending = true;
      try {
        const data = await req<GoogleStatus>('api/v1/google/status', { signal: controller.signal });
        if (controller.signal.aborted) return;
        const success = data.live_check?.ok ? Date.now() : null;
        setResult(old => ({ data, lastSuccess: success ?? old.lastSuccess, failed: false }));
      } catch {
        if (!controller.signal.aborted) setResult(old => ({ ...old, failed: true }));
      } finally {
        pending = false;
        due = Date.now() + probeIntervalMs;
      }
    }
    const refresh = () => { void read(); };
    const reconnect = () => { due = 0; refresh(); };
    const initial = window.setTimeout(refresh, 0);
    const interval = window.setInterval(refresh, 45_000);
    window.addEventListener('online', reconnect);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      controller.abort();
      window.clearTimeout(initial);
      window.clearInterval(interval);
      window.removeEventListener('online', reconnect);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [enabled]);
  return result;
}

// Today already reads both iCloud sources. Elsewhere a one-day query can verify
// connectivity without fetching customer, activity, memo or CRM task collections.
function useOffPageCloud(enabled: boolean, source: TodayResult | null, online: boolean, reconnectedAt: number) {
  const [latest, setLatest] = useState<ConnectionReading | null>(null);
  const checkedAt = useRef(0);
  useEffect(() => {
    if (!source) return;
    const reading = cloudReading(source);
    checkedAt.current = Date.now();
    setLatest(reading);
  }, [source]);
  useEffect(() => {
    if (!enabled || !online) return;
    const controller = new AbortController();
    let pending = false;
    async function read() {
      if (pending || document.visibilityState === 'hidden') return;
      if (checkedAt.current >= reconnectedAt && Date.now() - checkedAt.current < probeIntervalMs) return;
      pending = true;
      setLatest(old => old ?? { state:'checking', detail:'正在读取工作日历和工作提醒。', lastSuccess:null });
      const day = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0,10);
      const start = new Date(day + 'T00:00:00+08:00');
      const bounds = new URLSearchParams({from:start.toISOString(),to:new Date(+start + 86400_000).toISOString()});
      try {
        const fresh = await req<TodayResult>('api/v1/today?' + bounds, { signal:controller.signal });
        if (!controller.signal.aborted) setLatest(old => cloudReading(fresh, old?.lastSuccess));
      } catch {
        if (!controller.signal.aborted) setLatest(old => ({
          state:'unavailable', detail:'暂时无法核验工作日历和工作提醒。', lastSuccess:old?.lastSuccess ?? null,
        }));
      } finally {
        pending = false;
        if (!controller.signal.aborted) checkedAt.current = Date.now();
      }
    }
    const refresh = () => { void read(); };
    // Moving straight back to Today should let its own read handle this view.
    const initial = window.setTimeout(refresh, 200);
    const interval = window.setInterval(refresh, 45_000);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      controller.abort();
      window.clearTimeout(initial);
      window.clearInterval(interval);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [enabled, online, reconnectedAt]);
  return latest;
}

const timeFormat = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false,
});

export function ConnectionStatusBar({ kjgx, source, google, access = 'ready', awayFromToday = false }: {
  kjgx: ReturnType<typeof useKjgxConnection>;
  source: TodayResult | null;
  google: ReturnType<typeof useGoogleConnection>;
  access?: 'ready' | 'checking' | 'unreachable';
  awayFromToday?: boolean;
}) {
  const details = useRef<HTMLDetailsElement>(null);
  const [online, setOnline] = useState(navigator.onLine);
  const [reconnectedAt, setReconnectedAt] = useState(0);
  const [now, setNow] = useState(Date.now);
  const previousIcloud = useRef<number | null>(null);
  useEffect(() => {
    const disconnected = () => setOnline(false);
    const connected = () => { setOnline(true); setReconnectedAt(Date.now()); };
    const tick = window.setInterval(() => setNow(Date.now()), 60_000);
    window.addEventListener('online', connected);
    window.addEventListener('offline', disconnected);
    return () => {
      window.clearInterval(tick);
      window.removeEventListener('online', connected);
      window.removeEventListener('offline', disconnected);
    };
  }, []);
  const deskReading = useOffPageCloud(awayFromToday && access === 'ready', source, online, reconnectedAt);
  const icloud = awayFromToday && deskReading ? deskReading : cloudReading(source, previousIcloud.current);
  useEffect(() => { previousIcloud.current = icloud.lastSuccess; }, [icloud.lastSuccess]);
  const techDetail = {
    checking: '正在核验科技个险会话。', connected: '科技个险客户查询会话已验证。', expired: '需要重新登录科技个险。',
    unconfigured: '当前没有科技个险会话或托管凭据。', unavailable: '科技个险会话探测未成功。',
  }[kjgx.state];
  const services: Array<[string, ConnectionReading]> = [
    ['科技个险', { state: kjgx.state, detail: techDetail, lastSuccess: kjgx.lastSuccess }],
    ['iCloud', icloud], ['Google', googleReading(google.data, google.lastSuccess, google.failed)],
  ];
  const readings = services.map(([name, value]) => {
    let reading = displayReading(value, online, now, reconnectedAt);
    if (online && access !== 'ready') {
      reading = { ...reading, state: access === 'checking' ? 'checking' : 'unverified',
        detail: access === 'checking' ? '正在连接 CRM。' : 'CRM 暂不可达，集成状态待核验。' };
    }
    return { name, ...reading };
  });
  return (
    <div className="crm-connect-strip">
      <details ref={details} className="crm-connect" onKeyDown={e => {
        if (e.key === 'Escape' && details.current?.open) {
          details.current.open = false;
          details.current.querySelector('summary')?.focus();
        }
      }}>
        <summary title="展开连接详情">
          <span className="crm-connect-label">连接状态</span>
          {readings.map(r => (
            <span className="crm-connect-service" key={r.name}>
              <i className="crm-connect-dot" data-state={r.state} aria-hidden="true" />
              <b>{r.name}</b><span className="crm-connect-state">{stateLabel[r.state]}</span>
            </span>
          ))}
          <ChevronDown size={15} className="crm-connect-chevron" aria-hidden="true" />
        </summary>
        <div className="crm-connect-details">
          <dl>{readings.map(r => (
            <div key={r.name}>
              <dt>{r.name} · {stateLabel[r.state]}</dt><dd>{r.detail}</dd>
              <dd className="crm-connect-time">{r.lastSuccess ? '最近成功读取 ' + timeFormat.format(r.lastSuccess) : '暂无成功读回'}</dd>
            </div>
          ))}</dl>
        </div>
      </details>
    </div>
  );
}
