import { useCallback, useEffect, useRef, useState } from 'react';
import { req } from '../api.js';
import { plannedTime } from '../lib/task-workflow.js';
import { clearVerifiedReminder } from '../lib/intake-session.js';
import { useDialogControl } from '../lib/dialog.js';
import { btn, inputCls } from '../lib/ui.js';
import type { IntakeReceipt, AppleDelivery, AppleDeliveryList, AppleDeliveryStatus, AppleDeliveryCategory } from '@insurance-crm/shared';
import './apple-log.css';

const statuses: Record<AppleDeliveryStatus, string> = {
  queued: '待写入', running: '正在处理', verified: 'iCloud 已读回',
  blocked: '未写入', needs_review: '需要核对',
};
const destinations: Record<string, string> = {
  icloud_calendar: '工作日历', calendar_note: '日历备注', contact_note: '联系人备注',
  contact_fields: '联系人资料', icloud_contact: '通讯录', apple_note: '备忘录', icloud_reminder: '提醒事项',
};
const operations: Record<string, string> = {
  create: '新建', update: '更新', delete: '删除', complete: '完成', cancel: '取消', append: '追加',
};
const fields: Record<string, string> = {
  linked_state:'CRM 核对结果', list_id:'列表编号', all_day:'全天',
  title: '标题', body: '正文', description: '日历备注', note: '联系人备注', notes: '备注', desc: '备注',
  start: '开始', end: '结束', status: '状态', completed: '已完成', due_at: '到期', due_date: '到期',
  fullName: '姓名', name: '姓名', phones: '电话', birthday: '生日', address: '地址', company: '单位',
  crm_followup_id:'CRM 待办编号',crm_version:'CRM 版本',native_id:'原件编号',native_href:'原卡地址',native_uid:'原卡编号',customer_id:'客户编号',group:'分组',folder: '文件夹', list_title: '提醒列表', location: '地点', etag:'原件版本', id:'原件编号',
};
const stamp = (value: string) => new Date(value).toLocaleString('zh-CN', {
  timeZone: 'Asia/Shanghai', month:'numeric', day:'numeric', hour:'2-digit', minute:'2-digit', second:'2-digit',
});
function display(value: unknown): string {
  if (value == null || value === '') return '空';
  if (typeof value === 'boolean') return value ? '是' : '否';
  if (Array.isArray(value)) return value.map(display).join('、');
  if (typeof value === 'object') return Object.entries(value).map(([k,v]) => (fields[k] ?? k) + ' · ' + display(v)).join('\n');
  return String(value);
}
function fieldText(key:string, value:unknown, reminder:boolean) {
  if(reminder && typeof value==='string') {
    if(key==='status' && (value==='open' || value==='done')) return value==='done'?'已完成':'未完成';
    if((key==='due_at' || key==='due_date') && Number.isFinite(Date.parse(value))) return plannedTime(value,true);
    if(key==='linked_state' && (value==='in_sync' || value==='conflict')) return value==='in_sync'?'已核对一致':'其他字段仍需核对';
  }
  return display(value);
}
function FieldValues({title, data, reminder}: {title:string; data?:Record<string,unknown>|null; reminder:boolean}) {
  const entries = Object.entries(data ?? {});
  if (!entries.length) return null;
  return <section><h4>{title}</h4><dl className="crm-log-fields">{entries.map(([key,value]) =>
    <div key={key}><dt>{fields[key] ?? key}</dt><dd>{fieldText(key,value,reminder)}</dd></div>)}</dl></section>;
}
const categories: Record<AppleDeliveryCategory,string> = {contacts:'联系人及备注',calendar:'日历及备注',notes:'备忘录',reminders:'提醒事项'};
type RulesResponse = {
  rules: Record<AppleDeliveryCategory,boolean>;
  automatic_contact_fields: boolean;
  automatic_campaign_events: boolean;
};
function BackgroundRules() {
  const [open,setOpen] = useState(false);
  const [config,setConfig] = useState<RulesResponse|null>(null);
  const rules = config?.rules;
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState('');
  useEffect(()=>{
    if (!open) return;
    let current=true;
    setConfig(null); setError('');
    req<RulesResponse>('api/v1/apple-delivery-rules')
      .then(r=>{if(current)setConfig(r);})
      .catch(e=>{if(current)setError(String(e.message||e));});
    return ()=>{current=false;};
  },[open]);
  async function change(key:AppleDeliveryCategory) {
    if (!rules || busy) return;
    setBusy(true);setError('');
    try {
      await req('api/v1/apple-delivery-rules/'+key,{method:'PATCH',body:JSON.stringify({enabled:!rules[key]})});
      const verified=await req<RulesResponse>('api/v1/apple-delivery-rules');
      setConfig(verified);
    } catch(e) {setError(e instanceof Error?e.message:String(e));}
    finally{setBusy(false);}
  }
  return <details onToggle={e=>setOpen(e.currentTarget.open)}><summary>后台写入规则</summary>
    {rules && <div className="crm-log-rule-list">{(Object.keys(categories) as AppleDeliveryCategory[]).map(key=>
      <label key={key}><input type="checkbox" checked={rules[key]} disabled={busy} onChange={()=>void change(key)}/>{categories[key]}</label>)}</div>}
    {config && <p>已关联客户资料自动更新{config.automatic_contact_fields && rules?.contacts?'已开启':'已暂停'}，已关联活动改期及取消{config.automatic_campaign_events && rules?.calendar?'已开启':'已暂停'}。</p>}
    {open && !rules && !error && <p role="status">正在读取规则…</p>}
    {error && <p role="alert">{error}</p>}
  </details>;
}
type LogProps = {id?:string; groupId?:string; label?:string; disabled?:boolean; initialStatus?:'blocked'|'needs_review'};
export function AppleLogButton({id, groupId, label = '查看写入日志', disabled, initialStatus}: LogProps) {
  const [open,setOpen] = useState(false);
  return <>
    <button type="button" className="crm-link" disabled={disabled} onClick={()=>setOpen(true)}>{label}</button>
    {open && <AppleLogDialog id={id} groupId={groupId} initialStatus={initialStatus} onClose={()=>setOpen(false)}/>}
  </>;
}
function AppleLogDialog({id, groupId, initialStatus, onClose}: LogProps & {onClose:()=>void}) {
  const {ref, close} = useDialogControl(true,onClose);
  const [rows,setRows] = useState<AppleDelivery[]>([]);
  const [filter,setFilter] = useState<string>(initialStatus ?? '');
  const [cursor,setCursor] = useState<string|null>(null);
  const [expanded,setExpanded] = useState<string|null>(id ?? null);
  const [loading,setLoading] = useState(false);
  const [error,setError] = useState('');
  const [checking,setChecking] = useState(false);
  const generation = useRef(0);
  const reload = useCallback(async (page?:string) => {
    const seq = ++generation.current;
    setLoading(true); setError('');
    const params = new URLSearchParams({limit:'25'});
    if (id) params.set('id', id);
    if (groupId) params.set('group_id', groupId);
    if (filter) params.set('status', filter);
    if (page) params.set('cursor', page);
    try {
      const data = await req<AppleDeliveryList>('api/v1/apple-deliveries?' + params);
      if (seq !== generation.current) return;
      setRows(old => page ? [...old, ...data.items.filter(i=>!old.some(x=>x.id===i.id))] : data.items);
      setCursor(data.next_cursor ?? null);
    } catch (e) {
      if (seq === generation.current) setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (seq === generation.current) setLoading(false);
    }
  }, [id,groupId,filter]);
  useEffect(() => {
    setRows([]); setCursor(null); void reload();
    return () => {generation.current++;};
  }, [reload]);
  async function reconcile(row: AppleDelivery, retry=false) {
    if (checking || !row.reconcile_kind) return;
    setChecking(true); setError('');
    try {
      const path = retry ? 'apple-deliveries/' + encodeURIComponent(row.id) + '/retry' : row.reconcile_kind === 'intake'
        ? 'intake/' + encodeURIComponent(row.group_id!) + '/reconcile'
        : 'apple-deliveries/' + encodeURIComponent(row.id) + '/reconcile';
      const response=await req<{items?:IntakeReceipt[]}>('api/v1/' + path,{method:'POST',body:'{}'});
      if(row.destination==='icloud_reminder' && row.reconcile_kind==='intake' && row.group_id && response?.items) {
        clearVerifiedReminder(row.group_id,response.items);
      }
      await reload();
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setChecking(false); }
  }
  return <dialog ref={ref} className="crm-modal crm-log-modal" aria-label="iCloud 写入日志">
    <div className="crm-modal-inner">
      <header className="crm-section-head"><h2>iCloud 写入日志</h2><button className={btn} onClick={close}>关闭</button></header>
      {!id && !groupId && <BackgroundRules/>}
      <div className="crm-log-tools">
        {!id && <label>写入状态<select className={inputCls} value={filter} onChange={e=>setFilter(e.target.value)}>
          <option value="">全部状态</option>
          {Object.entries(statuses).map(([v,text])=><option key={v} value={v}>{text}</option>)}
        </select></label>}
        <button className={btn} disabled={loading || checking} onClick={()=>void reload()}>刷新日志</button>
      </div>
      {error && <p role="alert" className="crm-status">{error}</p>}
      {loading && <p role="status">正在读取日志…</p>}
      {!error && !loading && !rows.length && <p className="crm-empty">当前范围没有写入记录。</p>}
      <ul className="crm-log-list">{rows.map(row=><li key={row.id}>
        <button className="crm-log-row" aria-expanded={expanded===row.id} onClick={()=>setExpanded(expanded===row.id ? null : row.id)}>
          <span><strong>{destinations[row.destination] ?? row.destination} · {operations[row.operation] ?? row.operation}</strong>
            <small>{stamp(row.created_at)} · {row.source==='background'?'后台处理':'当场写入'}</small></span>
          <span className={'crm-log-state crm-log-'+row.status}>{statuses[row.status] ?? row.status}</span>
        </button>
        {expanded===row.id && <div className="crm-log-detail">
          <dl className="crm-log-fields"><div><dt>目标</dt><dd>{row.target}</dd></div>
            <div><dt>发起人</dt><dd>{row.actor_id}{row.provider ? ' · '+row.provider : ''}</dd></div>
            <div><dt>操作编号</dt><dd>{row.id}</dd></div></dl>
          <FieldValues reminder={row.destination==='icloud_reminder'} title="写入前" data={row.before}/><FieldValues reminder={row.destination==='icloud_reminder'} title="拟写内容" data={row.after}/>
          <FieldValues reminder={row.destination==='icloud_reminder'} title="实际读回" data={row.observed}/>
          <h4>执行记录</h4>
          <ol>{row.history.map((attempt,index)=><li key={index}><time dateTime={attempt.at}>{stamp(attempt.at)}</time>
            <span>{statuses[attempt.status] ?? attempt.status}{attempt.message && ' · '+attempt.message}</span></li>)}</ol>
          {row.status==='blocked' && (row.reconcile_kind==='contact_fields' || row.reconcile_kind==='campaign_binding') &&
            <button className={btn} disabled={checking || loading} onClick={()=>void reconcile(row,true)}>重新排队</button>}
          {row.reconcile_kind && (row.reconcile_kind!=='intake' || row.group_id) && (row.status==='needs_review' || (row.status==='running' && Date.now()-Date.parse(row.updated_at)>300_000)) &&
            <button className={btn} disabled={checking || loading} onClick={()=>void reconcile(row)}>重新读取原件核对</button>}
        </div>}
      </li>)}</ul>
      {cursor && <button className={btn} disabled={loading || checking} onClick={()=>void reload(cursor)}>查看更早记录</button>}
    </div>
  </dialog>;
}
