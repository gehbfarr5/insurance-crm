import { useEffect, useState } from 'react';
import { req } from '../api.js';
import { googleReading, probeIntervalMs, stateLabel, type GoogleStatus } from '../lib/connection-status.js';
import { ProviderChoice, chosenProvider } from './ProviderChoice.js';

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

export function ConnectionDetails({ active }: { active: boolean }) {
  const [provider, setProvider] = useState(chosenProvider);
  const snapshot = useGoogleConnection(active);
  const google = snapshot.data;
  const reading = googleReading(google, snapshot.lastSuccess, snapshot.failed);
  return (
    <div className="crm-today crm-connection">
      <section className="crm-section">
        <h2>自然语言整理</h2>
        <ProviderChoice value={provider} onChange={setProvider} />
      </section>
      <section className="crm-section">
        <h2>Google 备用连接</h2>
        <p role="status">{stateLabel[reading.state]} · {reading.detail}</p>
        {reading.lastSuccess && <p>最近成功读取 {timeFormat.format(reading.lastSuccess)}</p>}
        {google && <ul>
          {Object.entries(google.write_gates).map(([key, v]) => (
            <li key={key}>
              {{ contacts: '联系人', calendar: '日历', tasks: '待办' }[key]} ·{' '}
              {v ? '写入开关开启，仍按批准的单项范围执行' : '写入关闭'}
            </li>
          ))}
        </ul>}
      </section>
    </div>
  );
}
