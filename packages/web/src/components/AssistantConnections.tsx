import { useEffect, useState } from 'react';
import type { AssistantConnection, AssistantConnections, ConnectionMode } from '@insurance-crm/shared';
import { assistantRequest, useAssistantRequest } from '../lib/assistant.js';
import { beijingTime } from '../lib/campaign-workflow.js';
import { btn } from '../lib/ui.js';
import './assistant-workflow.css';

const titles={off:'关闭',read:'只读',propose:'可提建议'};
function AccessRow({row,busy,apply}:{row:AssistantConnection;busy:boolean;apply:(mode:ConnectionMode)=>void}) {
  const [mode,setMode]=useState(row.mode);
  const fields=[['最近访问',row.last_seen],['最近查询',row.last_query],['最近建议',row.last_proposal],['最近回执',row.last_receipt]];
  return <div className="crm-settings-row assistant-fields">
    <div className="assistant-access">
      <strong>{row.label}</strong>
      <select className="crm-field" aria-label={row.label+' 访问权限'} disabled={busy||(!row.configured&&row.mode==='off')}
        value={mode} onChange={e=>setMode(e.target.value as ConnectionMode)}>
        <option value="off">关闭</option>
        <option value="read" disabled={!row.configured}>只读</option>
        <option value="propose" disabled={!row.configured||row.max_mode==='read'||row.mode==='off'}>可提建议</option>
      </select>
      <button className={btn} type="button" disabled={busy||mode===row.mode} onClick={()=>apply(mode)}>应用</button>
    </div>
    <details className="assistant-details">
      <summary>{row.configured?'已配置 · '+titles[row.mode]:'未配置'} · {row.auth==='oauth'?'OAuth':'专用令牌'} · {row.last_seen?'最近访问 '+beijingTime(row.last_seen):'暂无访问'}</summary>
      {fields.map(([name,date])=><p key={name}>{name} · {date?beijingTime(date):'暂无'}</p>)}
    </details>
    {mode!==row.mode && <p>应用后{mode==='off'?'关闭此连接。':mode==='read'?'允许此客户端读取受限的客户资料和待办。':'允许此客户端查询并提交建议，写入前仍须在保顾核对。'}</p>}
  </div>;
}

export function AssistantConnectionsPanel(){
  const [data,setData]=useState<AssistantConnections>();
  const [notice,setNotice]=useState('');
  const {run,busy,error}=useAssistantRequest();
  const [refresh,refreshNow]=useState(0);
  useEffect(()=>{
    void run(signal=>assistantRequest<AssistantConnections>('connections',signal),setData);
  },[run,refresh]);
  function apply(row:AssistantConnection,mode:ConnectionMode) {
    setNotice('');
    void run(signal=>assistantRequest<AssistantConnections>('connections/'+encodeURIComponent(row.id),signal,{mode}),result=>{
      if(result.connections.find(item=>item.id===row.id)?.mode!==mode)throw new Error('未读回所选权限，请刷新核实。');
      setData(result);
      setNotice(row.label+' · '+titles[mode]+'，已读回。');
    });
  }
  return <section className="crm-settings-group" aria-labelledby="settings-agents">
    <h2 id="settings-agents">外部助手</h2>
    <div className="crm-settings-row assistant-fields">
      <p>按客户端单独授权。先选「只读」并应用，才能开启「可提建议」。只读可查脱敏客户摘要、活动答复与未完成待办。建议需在「待核对」确认。关闭连接会停止后续访问。</p>
      {data && <p>连接地址 · <code>{data.endpoint}</code></p>}
      <p className="crm-settings-meta">时间均为北京时间。请在服务端配置各客户端的凭据，切勿在聊天中粘贴密钥。</p>
      <button className="crm-link" type="button" disabled={busy} onClick={()=>{setNotice('');refreshNow(value=>value+1)}}>刷新连接状态</button>
      <p role="status">{busy?'正在读取…':notice}</p>
      {error && <p role="alert" className="crm-error">{error} 当前状态未核实，请刷新。</p>}
    </div>
    {data?.connections.map(row=><AccessRow key={row.id+row.mode+refresh} row={row} busy={busy||!!error} apply={mode=>apply(row,mode)}/>)}
    {data && <div className="crm-settings-row assistant-fields">
      <strong>Dify · {data.workflow.label} · {data.workflow.configured?'已配置':'未配置'}</strong>
      <p>此功能单独配置。每次只发送手工核对过的脱敏片段，结果可追加到本地草稿。</p>
    </div>}
  </section>;
}
