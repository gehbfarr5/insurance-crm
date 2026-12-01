import { useState } from 'react';
import type { useGoogleConnection } from './ConnectionStatusBar.js';
import { googleReading, stateLabel } from '../lib/connection-status.js';
import { ProviderChoice, chosenProvider } from './ProviderChoice.js';
export function ConnectionDetails({google: snapshot}: { google: ReturnType<typeof useGoogleConnection> }) {
  const [provider, setProvider] = useState(chosenProvider);
  const google = snapshot.data;
  const reading = googleReading(google, snapshot.lastSuccess, snapshot.failed);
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
            <p>{stateLabel[reading.state]} · {reading.detail}</p>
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
          <p role="status">{reading.detail}</p>
        )}
      </section>
    </div>
  );
}
