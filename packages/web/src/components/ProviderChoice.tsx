import { useEffect, useRef, useState } from 'react';
import { req } from '../api.js';
import { btn, inputCls } from '../lib/ui.js';
export type Provider = 'manual' | 'deepseek' | 'antigravity' | 'custom';
const labels: Record<Provider, string> = {
  manual: '手动整理',
  deepseek: 'DeepSeek',
  antigravity: 'Antigravity CLI',
  custom: '自定义兼容 API',
};
export const providerKey = 'crm.v1.provider';
export function chosenProvider(): Provider {
  const v = localStorage.getItem(providerKey);
  return v && Object.hasOwn(labels, v) ? (v as Provider) : 'manual';
}

type Capability={ id: Provider; label: string; configured: boolean; verified: boolean; reason?: string; worker_status?: string };
export function useProviderAvailability(active:boolean) {
  const [entries,setEntries]=useState<Capability[]|null>(null);
  useEffect(()=>{
    if(!active)return;
    const controller=new AbortController();
    req<{providers:Capability[]}>('api/v1/intake/providers',{signal:controller.signal})
      .then(r=>{if(!controller.signal.aborted)setEntries(r.providers);})
      .catch(()=>{if(!controller.signal.aborted)setEntries(null);});
    return ()=>controller.abort();
  },[active]);
  return (id:Provider)=>{
    const row=entries?.find(p=>p.id===id);
    const unavailable=id!=='manual' && entries!==null && !row?.configured;
    return {unavailable,message:unavailable ? row?.reason ?? '未配置' : row?.worker_status==='busy' ? '忙碌中' : ''};
  };
}
export function ProviderChoice({
  value,
  onChange,
  disabled,
}: {
  value: Provider;
  onChange: (p: Provider) => void;
  disabled?: boolean;
}) {
  const [known, setKnown] = useState<Capability[]>([]);
  const [error, setError] = useState('');
  const [loaded, setLoaded] = useState(false);
  const [testing, setTesting] = useState(false);
  const [probeMessage, setProbeMessage] = useState('');
  const activeProbe = useRef(false);
  async function checkConnection() {
    if (value === 'manual' || activeProbe.current) return;
    activeProbe.current = true;
    setTesting(true);
    setProbeMessage('');
    try {
      const { provider } = await req<{ provider: (typeof known)[number] }>(`api/v1/intake/providers/${value}/probe`, {
        method: 'POST',
        body: '{}',
      });
      setKnown((rows) => [...rows.filter((row) => row.id !== provider.id), provider]);
      setProbeMessage(
        provider.verified
          ? provider.label + ' 已通过合成连接测试'
          : provider.label + ' · ' + (provider.reason || '尚未验证'),
      );
    } catch (e) {
      setProbeMessage(labels[value] + ' · ' + (e instanceof Error ? e.message : String(e)));
    } finally {
      activeProbe.current = false;
      setTesting(false);
    }
  }
  useEffect(() => {
    let current = true;
    req<{ providers: typeof known }>('api/v1/intake/providers')
      .then((r) => {
        if (current) {
          setKnown(r.providers);
          setLoaded(true);
        }
      })
      .catch((e) => {
        if (current) setError(e instanceof Error ? e.message : String(e));
      });
    return () => {
      current = false;
    };
  }, []);
  function state(id: Provider) {
    const p = known.find((s) => s.id === id);
    if (id === 'manual') return '可用';
    if (!p) return loaded ? '服务端未提供' : error ? '状态未读取' : '读取中';
    if(p.worker_status==='busy')return '工作机忙碌中';
    return p.verified ? '已验证' : p.configured ? '已配置，待验证' : (p.reason ?? '服务端未配置');
  }
  return (
    <div className="crm-provider">
      <label>
        整理方式
        <select
          disabled={disabled || testing}
          className={inputCls}
          value={value}
          onChange={(e) => {
            const p = e.target.value as Provider;
            localStorage.setItem(providerKey, p);
            window.dispatchEvent(new Event('crm:provider-changed'));
            setProbeMessage('');
            onChange(p);
          }}
        >
          {Object.entries(labels).map(([id, title]) => (
            <option key={id} value={id}>
              {title} · {state(id as Provider)}
            </option>
          ))}
        </select>
      </label>
      {value !== 'manual' && (
        <button type="button" className={btn} disabled={disabled || testing} onClick={() => void checkConnection()}>
          {testing ? '测试中…' : '测试连接'}
        </button>
      )}
      {probeMessage && <p role="status">{probeMessage}</p>}
      {error && <small role="status">整理服务状态 · {error}</small>}
    </div>
  );
}
