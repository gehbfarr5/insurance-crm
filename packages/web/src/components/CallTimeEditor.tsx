import { isFutureCall, type CallTimeCorrection, type Interaction, type InteractionAnnotation } from '@insurance-crm/shared';
import { useRef, useState } from 'react';
import { api, ApiRequestError, req } from '../api.js';
import { btn, btnPrimary, inputCls } from '../lib/ui.js';

const local = (iso:string) => new Date(Date.parse(iso) + 8 * 3600000).toISOString().slice(0,19);

export function CallTimeEditor({row,linked,onSaved}:{row:Interaction;linked:boolean;onSaved:()=>void}) {
  const [open,setOpen]=useState(false);
  const [time,setTime]=useState(()=>local(row.occurred_at));
  const [reason,setReason]=useState('');
  const [error,setError]=useState('');
  const [pending,setPending]=useState<CallTimeCorrection>();
  const [busy,setBusy]=useState(false);
  const lock=useRef(false);
  const at=time?new Date(time+'+08:00'):null;
  const valid=at && Number.isFinite(at.valueOf()) && local(at.toISOString()).slice(0,time.length)===time;
  const future=!!valid && isFutureCall(at!.toISOString());
  const changed=valid && local(row.occurred_at)!==local(at!.toISOString());
  const blocked=busy || (!pending && (!reason.trim() || !changed || future));
  async function save() {
    if (blocked || lock.current) return;
    const payload=pending ?? {request_id:crypto.randomUUID(), customer_id:row.customer_id,
      reason:reason.trim(), expected_occurred_at:row.occurred_at, occurred_at:at!.toISOString()};
    lock.current=true; setBusy(true); setError(''); setPending(payload);
    let posted=false;
    try {
      const result=await req<InteractionAnnotation>('api/v1/interactions/'+row.id+'/correct-time',
        {method:'POST',body:JSON.stringify(payload)});
      posted=true;
      const fresh=await api.getCustomer360(row.customer_id,row.id);
      if (result.id!==payload.request_id || result.interaction_id!==row.id ||
          !fresh.interaction_annotations?.some(a=>a.id===result.id && a.interaction_id===row.id && a.text===result.text) ||
          !fresh.interactions.some(i=>i.id===row.id && i.customer_id===row.customer_id &&
            Date.parse(i.occurred_at)===Date.parse(payload.occurred_at))) {
        throw new Error('原通话已变化，请刷新档案核对最新时间。');
      }
      setPending(undefined); setOpen(false); setReason(''); onSaved();
    }catch(e){
      const rejected=!posted && e instanceof ApiRequestError && [400,403,404,409,422].includes(e.status);
      if(rejected)setPending(undefined);
      setError((e instanceof Error?e.message:'未能核实更正')+(rejected?'':' 请按原编号核对。'));
    }finally{lock.current=false; setBusy(false)}
  }
  return <>
    {isFutureCall(row.occurred_at) && <p className="workflow-warn">原通话时间在未来，请核实。</p>}
    {linked ? <small className="workflow-sub">已关联场次答复，时间有误请补充原通话，保留答复顺序。</small>
      : !open ? <button type="button" className="crm-link text-[12px]" onClick={()=>setOpen(true)}>更正通话时间</button>
      : <div className="crm-phone-review">
        <strong>原时间 · {local(row.occurred_at).replace('T',' ')} 北京</strong>
        <label>实际通话时间 · 北京
          <input type="datetime-local" step="1" className={inputCls} value={time}
            disabled={!!pending} onChange={e=>setTime(e.target.value)}/></label>
        {future && <p role="alert">实际通话时间不能在未来</p>}
        <label>更正原因<input className={inputCls} value={reason} maxLength={500}
          disabled={!!pending} onChange={e=>setReason(e.target.value)}/></label>
        <small>保留原时间、原因和摘要，只更新这一通 CRM 记录。</small>
        {error && <p role="alert" className="crm-error">{error}</p>}
        <div className="crm-actions">
          {!pending && <button type="button" className={btn} onClick={()=>setOpen(false)}>取消</button>}
          <button type="button" className={btnPrimary} disabled={blocked} onClick={()=>void save()}>
            {busy?'正在核对…':pending?'按原编号核对更正':'确认更正时间'}</button>
        </div>
      </div>}
  </>;
}
