import { useEffect, useState, type ReactNode } from 'react';
import { ChartNoAxesColumn } from 'lucide-react';
import type { RecentWork } from '@insurance-crm/shared';
import { req } from '../api.js';
import { AppleLogButton } from './AppleLogDialog.js';
import './recent-work.css';

const weekDay = new Intl.DateTimeFormat('zh-CN',{weekday:'short',timeZone:'Asia/Shanghai'});
const timeOf = new Intl.DateTimeFormat('zh-CN',{hour:'2-digit',minute:'2-digit',hour12:false,timeZone:'Asia/Shanghai'});

export function RecentWorkPanel({report,status,offline,onCustomer,onCampaign,onScreening}:{
  report?:RecentWork; status:ReactNode; offline:boolean; onCustomer:(id:string)=>void; onCampaign:(id:string)=>void; onScreening:(id:string,name:string)=>void;
}) {
  const [day,setDay]=useState<string|null>(null);
  const [detail,setDetail]=useState<{base:RecentWork; day:string; result?:RecentWork; error?:string}|null>(null);
  const selected=report?.days.some(d=>d.date===day) ? day : report?.today;
  useEffect(()=>{
    if (!report || !selected || selected===report.today || offline) return;
    let live=true;
    req<RecentWork>('api/v1/recent-work?day='+selected).then(result=>{
      if(live) setDetail({day:selected,base:report,result});
    }).catch(e=>{if(live) setDetail({day:selected,base:report,error:e instanceof Error?e.message:String(e)});});
    return ()=>{live=false;};
  },[selected,report,offline]);
  const chosen=selected===report?.today ? report : detail?.day===selected && detail?.base===report ? detail?.result : undefined;
  const error=detail?.day===selected && detail?.base===report ? detail?.error : undefined;
  const w=report?.week;
  return <section className="crm-section crm-work-report" aria-labelledby="crm-work-title">
    <header className="crm-section-head"><h2 id="crm-work-title"><ChartNoAxesColumn size={19}/>近期工作</h2><AppleLogButton disabled={offline} label="查看写入日志"/></header>
    {status}
    {w && report && <>
      <p className="crm-work-subhead">近 7 天 · {report.days[21].date.slice(5)} 至 {report.today.slice(5)}</p>
      <div className="crm-work-stats">
        {([['外呼电话',w.calls,'通'],['实际联系客户',w.contacted,'位'],['登记拜访',w.visits,'次'],['新建工作日程',w.appointments,'项'],['完成跟进',w.completed,'项'],['筛出客户',w.screened_customers,'位']] as const).map(([label,n,unit])=>
          <div key={label}><span>{label}</span><b>{n}<small>{unit}</small></b></div>)}
      </div>
      {report.attention && (report.attention.blocked + report.attention.needs_review > 0) && <div className="crm-work-attention">
        <strong>待处理的 iCloud 写入</strong>
        {report.attention.needs_review>0 && <AppleLogButton disabled={offline} initialStatus="needs_review" label={report.attention.needs_review+' 项待核对'}/>}
        {report.attention.blocked>0 && <AppleLogButton disabled={offline} initialStatus="blocked" label={report.attention.blocked+' 项已阻止'}/>}
      </div>}
      <h3>近 4 周</h3>
      <div className="crm-heatmap" role="group" aria-label="选择日期查看当天工作">
        {report.days.slice(0,7).map(d=><span aria-hidden="true" key={d.date}>{weekDay.format(new Date(d.date+'T12:00:00+08:00')).replace('周','')}</span>)}
        {report.days.map(({date,count})=><button type="button" key={date} data-level={count===0?0:count<4?1:count<8?2:3}
          aria-label={date+'，'+count+' 项工作'} title={date+' · '+count+' 项工作'} aria-pressed={selected===date} onClick={()=>setDay(date)}>
          {Number(date.slice(8))}</button>)}
      </div>
      <h3>{selected?.slice(5)} · 当天工作</h3>
      {chosen ? chosen.entries.length ? <ul className="crm-work-entries">{chosen.entries.map(entry=>
        <li key={entry.id}><time dateTime={entry.occurred_at}>{timeOf.format(new Date(entry.occurred_at))}</time><div>{entry.title}
          <div className="crm-work-links">
            {entry.customer_id && <button disabled={offline} onClick={()=>onCustomer(entry.customer_id!)}>原客户</button>}
            {entry.campaign_id && <button disabled={offline} onClick={()=>onCampaign(entry.campaign_id!)}>原活动</button>}
            {entry.screening_id && <button disabled={offline} onClick={()=>onScreening(entry.screening_id!,entry.title)}>打开名单</button>}
            {entry.log_group_id && <AppleLogButton disabled={offline} groupId={entry.log_group_id} label="写入明细"/>}
          </div></div></li>)}</ul> : <p className="crm-empty">当天没有已记录的工作。</p>
        : <p className="crm-source-note" role="status">{offline?'联网后可查看这一天的明细。':error || '正在读取当天记录…'}</p>}
    </>}
  </section>;
}
