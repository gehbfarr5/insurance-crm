import { useEffect, useState } from 'react';
import { req } from '../api.js';
import { googleReading, probeIntervalMs, stateLabel, type GoogleStatus } from '../lib/connection-status.js';
import { ProviderChoice, chosenProvider } from './ProviderChoice.js';
import './settings.css';

const timeFormat = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false,
});

function useGoogleConnection(active: boolean) {
  const [result, setResult] = useState<{ data: GoogleStatus | null; lastSuccess: number | null; failed: boolean }>({
    data: null, lastSuccess: null, failed: false,
  });
  useEffect(() => {
    if (!active) return;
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
  }, [active]);
  return result;
}

export function ConnectionDetails({
  active,
  section = 'all',
}: {
  active: boolean;
  section?: 'all' | 'ai' | 'kjgx' | 'contacts' | 'reminders' | 'google';
}) {
  const [provider, setProvider] = useState(chosenProvider);
  const snapshot = useGoogleConnection(active && (section === 'all' || section === 'google'));
  const google = snapshot.data;
  const reading = googleReading(google, snapshot.lastSuccess, snapshot.failed);
  const showAi = section === 'all' || section === 'ai';
  const showGoogle = section === 'all' || section === 'google';
  if (!showAi && !showGoogle) return null;
  return (
    <>
      {showAi && (
        <section className="crm-settings-group" aria-labelledby="settings-provider">
          <h2 id="settings-provider">自然语言整理</h2>
          <div className="crm-settings-row">
            <ProviderChoice value={provider} onChange={setProvider} />
          </div>
        </section>
      )}
      {showGoogle && (
        <section className="crm-settings-group" aria-labelledby="settings-google">
          <h2 id="settings-google">Google 备用连接</h2>
          <div className="crm-settings-row">
            <p role="status">{stateLabel[reading.state]} · {reading.detail}</p>
            {reading.lastSuccess && <p className="crm-settings-meta">最近成功读取 {timeFormat.format(reading.lastSuccess)}</p>}
          </div>
          {google && <dl>
            {Object.entries(google.write_gates).map(([key, enabled]) => (
              <div key={key} className="crm-settings-row crm-settings-status">
                <dt>{{ contacts: '联系人', calendar: '日历', tasks: '待办' }[key]}</dt>
                <dd>{google.write_guard?.[key]?.status === 'HALTED_UNKNOWN'
                  ? '已停写，待核对原件 ' + (google.write_guard[key]?.operationId ?? '')
                  : snapshot.failed ? '读取失败，当前开关待核对'
                  : !google.enabled || !google.configured || !enabled ? '写入关闭'
                  : google.write_guard?.[key]?.status === 'READY' ? '写入开关开启，按已批准范围执行' : '写入状态待核对'}</dd>
              </div>
            ))}
          </dl>}
        </section>
      )}
    </>
  );
}
