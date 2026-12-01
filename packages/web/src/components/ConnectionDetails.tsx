import { useEffect, useState } from 'react';
import { req } from '../api.js';
import { ProviderChoice, chosenProvider } from './ProviderChoice.js';
interface Google {
  configured: boolean;
  enabled: boolean;
  write_gates: { contacts: boolean; calendar: boolean; tasks: boolean };
  write_guard?: { halted?: boolean };
  live_check?: { ok: boolean } | null;
}
export function ConnectionDetails() {
  const [provider, setProvider] = useState(chosenProvider);
  const [google, setGoogle] = useState<Google | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    let current = true;
    req<Google>('api/v1/google/status')
      .then((v) => {
        if (current) setGoogle(v);
      })
      .catch((e) => {
        if (current) setError(e instanceof Error ? e.message : String(e));
      });
    return () => {
      current = false;
    };
  }, []);
  return (
    <div className="crm-today crm-connection">
      <section className="crm-section">
        <h2>自然语言整理</h2>
        <ProviderChoice value={provider} onChange={setProvider} />
      </section>
      <section className="crm-section">
        <h2>Google 连接</h2>
        {google ? (
          <>
            <p>{google.configured ? (google.live_check?.ok ? '读取已核验' : '已配置，实时读取待核') : '尚未配置'}</p>
            <ul>
              {Object.entries(google.write_gates).map(([key, v]) => (
                <li key={key}>
                  {{ contacts: '联系人', calendar: '日历', tasks: '待办' }[key]} ·{' '}
                  {v ? '写入开关开启，仍按批准的单项范围执行' : '写入关闭'}
                </li>
              ))}
            </ul>
          </>
        ) : (
          <p role="status">{error || '正在读取…'}</p>
        )}
      </section>
    </div>
  );
}
