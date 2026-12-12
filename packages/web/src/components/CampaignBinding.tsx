import { useState } from 'react';
import type { Campaign, CalendarEntry, EventBinding, TodayResult } from '@insurance-crm/shared';
import { api, req } from '../api.js';
import { beijingTime, eventBinding, eventKey } from '../lib/campaign-workflow.js';
import { btn, btnPrimary, inputCls } from '../lib/ui.js';

export function EventLookup({initialDay,disabled=false,onChange}:{
  initialDay?:string;
  disabled?:boolean;
  onChange:(target:EventBinding|null)=>void;
}) {
  const [day,setDay]=useState(initialDay || beijingTime(new Date().toISOString()).slice(0,10));
  const [choices,setChoices]=useState<CalendarEntry[]>([]);
  const [key,setKey]=useState('');
  const [busy,setBusy]=useState(false);
  const [message,setMessage]=useState('');
  const [verifiedAt,setVerifiedAt]=useState<string|null>(null);
  function reset(){
    setChoices([]);setKey('');setVerifiedAt(null);setMessage('');onChange(null);
  }
  async function lookup() {
    if(!day || busy) return;
    reset();
    setBusy(true);
    try {
      const from=new Date(day+'T00:00:00+08:00');
      const to=new Date(+from+86400000);
      const params=new URLSearchParams({from:from.toISOString(),to:to.toISOString()});
      const {calendar}=await req<TodayResult>('api/v1/today?'+params);
      if (calendar.status!=='ready' || !calendar.last_success_at) throw new Error(calendar.message || '工作日历尚未核实');
      const available=calendar.items.filter(c=>c.status.toLowerCase()!=='cancelled');
      setChoices(available);
      setVerifiedAt(calendar.last_success_at);
      if(!available.length) setMessage('当天未找到可关联的日程。');
    } catch(e) { setMessage(e instanceof Error?e.message:String(e)); }
    finally {setBusy(false)}
  }
  return <div className="workflow-lookup">
    <div className="workflow-line">
      <input aria-label="原日程日期（北京时间）" className={inputCls} type="date" value={day} disabled={busy || disabled}
        onChange={e=>{reset();setDay(e.target.value)}}/>
      <button type="button" className={btn} disabled={disabled || !day || busy} onClick={()=>void lookup()}>
        {busy?'读取中…':'查找原日程'}
      </button>
    </div>
    {!!choices.length && <select className={inputCls} aria-label="选择原日程" value={key} disabled={disabled || busy}
      onChange={e=>{
        setKey(e.target.value);
        const original=choices.find(c=>eventKey(c)===e.target.value);
        onChange(original?eventBinding(original,verifiedAt):null);
      }}>
      <option value="">核对原日程和具体场次</option>
      {choices.map(c=><option key={eventKey(c)} value={eventKey(c)}>
        {beijingTime(c.start)} · {c.title} · {c.uid.slice(-8)}{c.recurrence_id?' · '+c.recurrence_id:''}
      </option>)}
    </select>}
    {message && <p role="status" className="workflow-sub">{message}</p>}
  </div>;
}

export function CampaignBinding({ campaign, onChanged }: { campaign: Campaign; onChanged: () => Promise<void> }) {
  const [original,setOriginal]=useState<EventBinding|null>(null);
  const [busy,setBusy]=useState(false);
  const [message,setMessage]=useState('');
  async function bind() {
    if (!original || busy) return;
    setBusy(true);
    setMessage('');
    try {
      const saved = await api.updateCampaign(campaign.id, {
        expected_updated_at: campaign.updated_at,
        event_binding: original,
        sync_destination:'crm_only',
      });
      const row = (await api.getCampaigns()).find(i=>i.id===saved.id);
      if (
        row?.event_binding?.event_uid !== original.event_uid ||
        row.event_binding?.calendar_id !== original.calendar_id ||
        (row.event_binding?.recurrence_id ?? null) !== (original.recurrence_id ?? null)
      ) throw new Error('关联尚未读回，请刷新活动核对。');
      setOriginal(null);
      setMessage('已核对日历关联。');
      await onChanged();
    } catch(e) {setMessage(e instanceof Error?e.message:String(e))}
    finally {setBusy(false)}
  }
  return <details className="campaign-binding">
    <summary className="crm-link">{campaign.event_binding ? '已关联工作日历 · 查看' : '关联已有工作日程'}</summary>
    {campaign.event_binding && <p className="workflow-sub">
      原事件 · {campaign.event_binding.event_uid}
      {campaign.event_binding.recurrence_id ? ' · 实例 '+campaign.event_binding.recurrence_id : ''}
    </p>}
    <EventLookup disabled={busy} initialDay={beijingTime(campaign.event_date).slice(0,10)} onChange={value=>{setMessage('');setOriginal(value)}}/>
    {original && <button type="button" className={btnPrimary} disabled={busy} onClick={()=>void bind()}>
      {campaign.event_binding?'确认更换原日程':'确认关联'}
    </button>}
    {message && <p role="status">{message}</p>}
  </details>;
}
