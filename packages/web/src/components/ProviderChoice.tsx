import {useCallback, useEffect, useState} from 'react';
import {agentProvider, type AgentProvider, type AgentProviderList, type AgentProviderStatus} from '@insurance-crm/shared';
import {req} from '../api.js';
import {useAssistantRequest} from '../lib/assistant.js';
import {btn, inputCls} from '../lib/ui.js';
import './agent-service.css';

// Only structured actions and previously saved drafts can still carry this marker.
export type Provider = AgentProvider | 'manual';
export const providerKey = 'crm.v1.provider';
const changed = 'crm:provider-changed';
type Snapshot = {list?: AgentProviderList; preference?: string | null; error?: string};
type Status = '检查中' | '可用' | '忙碌' | '暂不可用';

export function resolveAgent({list, preference, error}: Snapshot) {
  // Never switch away from an explicitly selected but unavailable service.
  const selected = !preference || preference === 'manual' ? list?.default_provider : preference;
  const row = list?.providers.find(p=>p.id===selected);
  const provider = row?.id ?? null;
  const label = row?.label ?? '';
  let status: Status = '检查中';
  let reason = '';
  if (error || (list && !row?.configured)) {
    status = '暂不可用';
    reason = error || row?.reason || '当前服务未配置，请在设置中核对。';
  } else if (row?.worker_status==='busy') {
    status = '忙碌';
    reason = '当前服务正在处理请求，请稍后刷新。';
  } else if (row) {
    status = '可用';
    reason = row.reason ?? '';
  }
  return {provider, label, ready:status==='可用', status, reason};
}

export function useAgentProvider(active=true) {
  const [snapshot, setSnapshot] = useState<Snapshot>({});
  const [revision, setRevision] = useState(0);
  const refresh = useCallback(()=>{setSnapshot({});setRevision(n=>n+1);},[]);
  useEffect(()=>{
    if (!active) {setSnapshot({});return;}
    let pending:AbortController | null = null;
    async function read() {
      if (pending || document.hidden) return;
      const controller = new AbortController();
      pending = controller;
      const timer = window.setTimeout(()=>{
        if(controller.signal.aborted)return;
        controller.abort();
        setSnapshot({error:'读取 Agent 状态超时，请刷新重试。'});
      },12000);
      try {
        const list = await req<AgentProviderList>('api/v1/intake/providers',{signal:controller.signal});
        if (controller.signal.aborted) return;
        if (!agentProvider.safeParse(list.default_provider).success || !Array.isArray(list.providers) ||
            list.providers.some(row=>!agentProvider.safeParse(row.id).success || typeof row.label!=='string' || typeof row.configured!=='boolean')) {
          throw new Error('未取得有效的 Agent 服务配置。');
        }
        setSnapshot({list,preference:localStorage.getItem(providerKey)});
      } catch (e) {
        if (!controller.signal.aborted) setSnapshot({error:'未能核实 Agent 状态。'+(e instanceof Error?e.message:String(e))});
      } finally {
        window.clearTimeout(timer);
        pending=null;
      }
    }
    const readVisible = ()=>{void read();};
    const storage = (e:StorageEvent)=>{if (!e.key || e.key===providerKey) refresh();};
    const offline = ()=>{pending?.abort();setSnapshot({error:'网络已断开，重新连接后可继续。'});};
    readVisible();
    const poll=window.setInterval(readVisible,30000);
    window.addEventListener(changed,refresh);
    window.addEventListener('storage',storage);
    window.addEventListener('online',refresh);
    window.addEventListener('offline',offline);
    document.addEventListener('visibilitychange',readVisible);
    return ()=>{
      pending?.abort();
      window.clearInterval(poll);
      window.removeEventListener(changed,refresh);
      window.removeEventListener('storage',storage);
      window.removeEventListener('online',refresh);
      window.removeEventListener('offline',offline);
      document.removeEventListener('visibilitychange',readVisible);
    };
  },[active,revision,refresh]);
  return {...resolveAgent(active?snapshot:{}),refresh,list:snapshot.list};
}

type AgentState = ReturnType<typeof useAgentProvider>;

export function AgentStatus({agent,compact=false}:{agent:AgentState;compact?:boolean}) {
  const {label,status,reason,refresh} = agent;
  const title=<span className="agent-service-title" data-status={status} role="status">
    <span aria-hidden="true" />保顾 Agent · {status}
  </span>;
  const info=<div className="agent-service-info">
    {label && <p>本次输入由 {label} 在云端处理。仅发送本次提交的文字及相关筛选条件，写入前会请你确认。</p>}
    {reason && <p>{reason}</p>}
    <button type="button" className="crm-link" disabled={status==='检查中'} onClick={refresh}>刷新状态</button>
  </div>;
  if(!compact)return <div className="agent-service">{title}{info}</div>;
  return <details className="agent-service agent-service-compact"
    onBlur={e=>{if(!e.currentTarget.contains(e.relatedTarget))e.currentTarget.open=false;}}
    onKeyDown={e=>{
      if(e.key==='Escape' && e.currentTarget.open){
        e.preventDefault();e.stopPropagation();
        e.currentTarget.open=false;
        e.currentTarget.querySelector('summary')?.focus();
      }
    }}>
    <summary title="查看 Agent 服务和数据去向">{title}</summary>
    {info}
  </details>;
}

function usesCli(row:AgentProviderStatus) {
  return row.id==='codex' || row.id==='antigravity';
}

// A directly configured HTTP API can be available without a worker heartbeat.
function serviceState(row:AgentProviderStatus) {
  if (usesCli(row) && (row.worker_status==='offline'||row.worker_status==='timeout')) return '离线';
  if (!row.configured) return '未配置';
  if (row.worker_status==='busy') return '处理中';
  return row.verified ? '已验证' : '已配置，待验证';
}

function canTest(row:AgentProviderStatus) {
  return row.configured && row.worker_status!=='busy' && serviceState(row)!=='离线';
}

export function ProviderChoice() {
  const {provider,list,refresh,reason,status} = useAgentProvider();
  const current=list?.providers.find(row=>row.id===provider);
  const [notice,setNotice] = useState('');
  const [testing,setTesting] = useState<AgentProviderStatus>();
  const {busy,error,run,cancel} = useAssistantRequest(105000);
  function choose(value:string) {
    if (busy || !list?.providers.some(row=>row.id===value&&row.configured&&serviceState(row)!=='离线')) return;
    cancel();
    setNotice('');
    try {
      localStorage.setItem(providerKey,value);
      window.dispatchEvent(new Event(changed));
    } catch (e) {
      setNotice('未能保存服务选择。'+(e instanceof Error ? e.message : String(e)));
    }
  }
  function probe(target:AgentProviderStatus|undefined) {
    if (!target || busy || !canTest(target)) return;
    setTesting(target);
    setNotice('');
    void run(async signal=>{
      const result=await req<{provider:AgentProviderStatus}>('api/v1/intake/providers/'+target.id+'/probe',{
        method:'POST',signal,body:'{}',
      });
      if(result.provider.id!==target.id)throw new Error('测试结果与请求的服务不一致。');
      return result.provider;
    },row=>{
      setNotice(target.label+' · '+(row.verified?'已通过合成连接测试':row.reason||'尚未验证'));
      refresh();
    });
  }
  return <div className="crm-provider">
    <label>保顾 Agent 服务
      <select disabled={busy||!list} className={inputCls} value={provider??''} onChange={e=>choose(e.target.value)}>
        {!provider && <option disabled value="">{status==='检查中'?'正在检查…':'请选择已配置的服务'}</option>}
        {list?.providers.map(row=><option key={row.id} value={row.id} disabled={!row.configured||serviceState(row)==='离线'}>
          {row.label}{row.id===list.default_provider?'（默认）':''} · {serviceState(row)}
        </option>)}
      </select>
    </label>
    <p className="crm-settings-meta">本设备的助手、快捷聊天和跟进会将你提交的文字发给所选服务。服务不可用时不会自动切换。</p>
    {!current && reason && <p role="status">{reason}</p>}
    <div className="crm-actions">
      <button type="button" className={btn} disabled={busy || status==='检查中'} onClick={refresh}>刷新状态</button>
      <button type="button" className={btn} disabled={busy || !current || !canTest(current)} onClick={()=>probe(current)}>
        {busy && testing?.id===provider?'测试中…':'测试连接'}
      </button>
    </div>
    {notice && <p role="status">{notice}</p>}
    {error && <p role="alert" className="crm-error">{testing?.label} · {error}</p>}
    {list && <section className="crm-service-manager" aria-label="服务管理">
      <h3>服务管理</h3>
      <p className="crm-settings-meta">测试使用固定样本「周五整理办公用品。」不发送客户资料，不写入 CRM，也不切换服务。</p>
      <ul>
        {list.providers.map(row=>{
          const state=serviceState(row);
          const selected=provider===row.id;
          const running=busy && testing?.id===row.id;
          return <li key={row.id}>
            <div className="crm-service-name">
              <strong>{row.label}</strong>
              <span>{[usesCli(row)?'CLI':'API',row.id===list.default_provider&&'服务器默认',selected&&'本设备所选'].filter(Boolean).join(' · ')}</span>
            </div>
            <span className="crm-service-state" data-state={state}>{running?'测试中…':state}</span>
            {!selected && canTest(row) && <button type="button" className="crm-link" disabled={busy}
              aria-label={'测试 '+row.label} onClick={()=>probe(row)}>测试</button>}
            {row.reason && row.reason!==state && <small>{row.reason}</small>}
          </li>;
        })}
      </ul>
      <p className="crm-settings-meta">服务凭据由服务器管理。其他应用通过 MCP 访问 CRM 的权限，请在「外部助手」中单独设置。</p>
    </section>}
  </div>;
}

export function AgentNotice({agent,composing=false,attachments=false,multiple=false}:{
  agent:AgentState;composing?:boolean;attachments?:boolean;multiple?:boolean;
}) {
  if (agent.status==='检查中') return null;
  if (agent.ready) return composing ? <p className="agent-disclosure">
    发送后，{agent.label} 将在云端处理本次文字{multiple?'和关联姓名':''}{attachments?'及附件中的文字':''}。写入前需确认。
  </p> : null;
  return <p className="crm-error" role="status">
    {agent.reason} <button type="button" className="crm-link" onClick={agent.refresh}>刷新状态</button>
  </p>;
}
