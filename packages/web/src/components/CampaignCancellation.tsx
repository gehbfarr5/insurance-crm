import {useRef,useState} from 'react';
import type { CampaignListItem } from '@insurance-crm/shared';
import {api} from '../api.js';
import {applyCancellations,beijingTime,dayOfWeek,mayNeedNotice,type CancellationItem,type CancellationResult} from '../lib/campaign-workflow.js';
import {btn,btnPrimary,inputCls} from '../lib/ui.js';
import {WorkflowPanel} from './WorkflowPanel.js';

export function CampaignCancellation({campaigns,onClose,reload}:{
  campaigns:CampaignListItem[];
  onClose:()=>void;
  reload:()=>Promise<void>;
}) {
  const [selected,setSelected]=useState<CancellationItem[]>([]);
  const [reason,setReason]=useState('');
  const [source,setSource]=useState('');
  const [filter,setFilter]=useState('');
  const [busy,setBusy]=useState(false);
  const [confirm,setConfirm]=useState(false);
  const [error,setError]=useState('');
  const [results,setResults]=useState<CancellationResult[]>([]);
  const lock=useRef(false);
  const eligible=campaigns.filter(c=>['draft','active'].includes(c.status));
  const visible=eligible.filter(c=>[c.name,beijingTime(c.event_date),dayOfWeek(c.event_date)].join(' ').includes(filter.trim()));
  const complete=results.length>0;
  const edit=()=>{
    if(busy)return;
    if(confirm && !complete)setConfirm(false);
    else onClose();
  };
  async function submit(){
    if(lock.current || !reason.trim() || !source.trim() || !selected.length || complete)return;
    if(!confirm){setConfirm(true);return}
    lock.current=true;setError('');setBusy(true);
    try {
      const rows=await applyCancellations(selected,reason,source,{read:api.getCampaigns,save:api.updateCampaign});
      setResults(rows);
      await reload();
    }catch(e){setError(e instanceof Error?e.message:'提交中断，请核对原场次。')}
    finally {lock.current=false;setBusy(false)}
  }
  return <WorkflowPanel title={complete?'取消结果':confirm?'逐场确认取消范围':'选择需取消的场次'} busy={busy} onClose={onClose} onSubmit={()=>void submit()}
    actions={<>
      <button type="button" className={btn} disabled={busy} onClick={edit}>{complete?'完成':confirm?'返回修改':'返回'}</button>
      {!complete && <button className={btnPrimary} disabled={!selected.length || !reason.trim() || !source.trim() || busy}>
        {busy?'逐场核实中…':confirm?'确认取消 '+selected.length+' 场':'逐场预览 · '+selected.length}
      </button>}
    </>}>
    {!confirm ? <>
      <p className="workflow-sub">只勾选通知明确取消的场次。仅一人无法出席时，请在该成员的「编辑邀约」里选择退出本场。</p>
      <label>取消原因<input className={inputCls} required maxLength={2000} value={reason} onChange={e=>setReason(e.target.value)}/></label>
      <label>决定来源<input className={inputCls} placeholder="例如，活动负责人通知" required maxLength={500} value={source} onChange={e=>setSource(e.target.value)}/></label>
      <input className={inputCls} type="search" placeholder="查找场次、日期或星期" aria-label="筛选可取消场次" value={filter} onChange={e=>setFilter(e.target.value)}/>
      {!visible.length && <p className="workflow-sub">没有匹配的可取消场次。</p>}
      {visible.map(c=>{
        const selectedItem=selected.find(i=>i.campaign.id===c.id);
        return <div key={c.id} className="workflow-summary">
          <label className="workflow-check">
            <input type="checkbox" checked={!!selectedItem} onChange={e=>{
              setSelected(e.target.checked?[...selected,{campaign:c,updateCalendar:false}]:selected.filter(i=>i.campaign.id!==c.id))
            }}/>
            {c.name} · {dayOfWeek(c.event_date)} {beijingTime(c.event_date)}
          </label>
          {selectedItem && c.event_binding?.verified_at && <label className="workflow-check">
            <input type="checkbox" checked={selectedItem.updateCalendar} onChange={e=>{
              const updateCalendar=e.target.checked;
              setSelected(list=>list.map(i=>i.campaign.id===c.id?{...i,updateCalendar}:i));
            }}/>同步取消已关联的 iCloud 原日程
          </label>}
        </div>
      })}
    </> : <>
      <p>取消原因 · {reason}</p><p>决定来源 · {source}</p>
      <p className="workflow-sub">仅处理下列 {selected.length} 场。其余场次不变。保留邀约和出席历史，需由你实际通知客户。</p>
      {selected.map(({campaign:c,updateCalendar})=>{
        const row=results.find(i=>i.id===c.id);
        const affected=c.members.filter(mayNeedNotice);
        return <div className="workflow-summary" key={c.id}>
          <strong>{c.name} · {dayOfWeek(c.event_date)} {beijingTime(c.event_date)}</strong>
          <p>场次 {c.id.slice(-6)} · {updateCalendar?'CRM 和 iCloud 原日程':'仅 CRM'}</p>
          {updateCalendar && <p>原件 {c.event_binding?.event_uid.slice(-8)} · {c.event_binding?.recurrence_id || '单次日程'}</p>}
          <details>
            <summary>潜在待通知 {affected.length} 人</summary>
            {affected.map(m=><p key={m.id}>{m.customer_name} · {m.customer_phone_last4||m.customer_id.slice(-6)}</p>)}
          </details>
          {row && <p role="status" className={row.status==='verified'?'workflow-sub':'crm-error'}>{row.message}</p>}
        </div>
      })}
    </>}
    {error && <p className="crm-error" role="alert">{error}</p>}
  </WorkflowPanel>;
}

