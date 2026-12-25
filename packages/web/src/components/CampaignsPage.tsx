import type {
  Campaign,
  CampaignAttendance,
  CampaignListItem,
  CreateCampaignInput,
} from '@insurance-crm/shared';
import { campaignFactBlock, campaignPhase } from '@insurance-crm/shared';
import { Plus, RefreshCw, Sparkles } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ApiRequestError, ApiUnauthorizedError, api } from '../api.js';
import { CampaignCancellation } from './CampaignCancellation.js';
import { CampaignBinding } from './CampaignBinding.js';
import { CampaignLinkageCard } from './CampaignLinkageCard.js';
import { CampaignRoster, type MemberSelection } from './CampaignRoster.js';
import { WechatOpportunitiesPanel } from './WechatOpportunitiesPanel.js';
import { beijingTime, dateFromForm, mayNeedNotice, scopeChanged, sameScope, type Member, type MemberEdit } from '../lib/campaign-workflow.js';
import './campaign-workflow.css';

import { badgeCls, btn, btnPrimary, inputCls, selectCls } from '../lib/ui.js';

const STATUS_LABEL: Record<string, string> = {
  draft: '草稿',
  active: '进行中',
  completed: '已完成',
  archived: '已归档',
  cancelled:'已取消',
};

function statusLabel(c:Campaign) {
  if(c.status !== 'active') return STATUS_LABEL[c.status];
  return {unscheduled:'待定时间', upcoming:'未开场', arrival:'今日待开场', started:'已开场', past:'历史场次'}[campaignPhase(c)];
}

const ATTENDANCE_LABEL: Record<CampaignAttendance['outcome'], string> = {
  attended: '已到场',
  not_attended: '未到场',
};

const card = 'min-w-0 rounded-xl border border-[var(--card-border)] bg-[var(--card)]';
const muted = 'text-[13px] text-[color:var(--muted-foreground)]';
const formLabel = 'grid min-w-0 gap-1.5 text-[13px] font-medium';
const textArea = `${inputCls} h-auto min-h-24 w-full resize-y py-2`;


type CampaignFields = Pick<Campaign, 'name' | 'status'> & {
  cancellation_reason:string; cancellation_source:string;
  sync_destination:'crm_only'|'icloud_calendar';
  source_name: string;
  event_date: string;
  notes: string;
};
type Editor =
  | { kind: 'create'; requestId: string; pending?: CreateCampaignInput }
  | { kind: 'edit'; campaign: CampaignListItem };

function toFields(campaign?: Campaign): CampaignFields {
  return {
    sync_destination: 'crm_only',
    name: campaign?.name ?? '',
    source_name: campaign?.source_name ?? '',
    event_date: beijingTime(campaign?.event_date).replace(' ', 'T'),
    status: campaign?.status ?? 'active',
    notes: campaign?.notes ?? '',
    cancellation_reason: (campaign as (Campaign & {cancellation_reason?:string}) | undefined)?.cancellation_reason ?? '',
    cancellation_source:(campaign as (Campaign & {cancellation_source?:string}) | undefined)?.cancellation_source ?? '',
  };
}

function changesBoundCalendar(editor: Editor, fields: CampaignFields) {
  if (editor.kind !== 'edit' || !editor.campaign.event_binding?.verified_at) return false;
  const previous=toFields(editor.campaign);
  return (fields.status==='cancelled' && previous.status!=='cancelled') ||
    (fields.status!=='cancelled' && !!fields.event_date && fields.event_date!==previous.event_date);
}

function errorMessage(err: unknown) {
  return err instanceof Error ? err.message : String(err);
}

function ErrorNotice({ children }: { children: string }) {
  return (
    <p role="alert" className="break-words rounded-md border border-[var(--error-border)] bg-[var(--error-bg)] px-3 py-2 text-[13px] text-[color:var(--error)]">
      {children}
    </p>
  );
}

function CampaignEditor({
  editor,
  busy,
  isOutdated,
  onSubmit,
  onCancel,
  onUseLatest,
}: {
  editor: Editor;
  busy: boolean;
  isOutdated: boolean;
  onSubmit: (fields: CampaignFields) => void;
  onCancel: () => void;
  onUseLatest: () => void;
}) {
  const [fields, setFields] = useState(() => toFields(editor.kind === 'edit' ? editor.campaign : undefined));
  const [review,setReview]=useState(false);
  const changesSchedule=editor.kind==='edit' && scopeChanged(editor.campaign,fields.event_date,fields.status);
  const affected=changesSchedule && editor.kind==='edit' ? editor.campaign.members.filter(mayNeedNotice) : [];
  const uncertain = editor.kind === 'create' && editor.pending !== undefined;

  const updateField = <K extends keyof CampaignFields>(key: K, value: CampaignFields[K]) => {
    setReview(false);
    setFields((previous) => ({ ...previous, [key]: value }));
  };

  return (
    <section className={`${card} space-y-4 p-4 sm:p-5`} aria-label="编辑平台会">
      <h2 className="text-[16px] font-semibold">{editor.kind === 'create' ? '新建平台会' : '编辑平台会'}</h2>
      {isOutdated && (
        <div className="flex flex-wrap items-center gap-2">
          <p className={muted}>活动已被更新。请载入最新版本再编辑。</p>
          <button type="button" className={btn} onClick={onUseLatest} disabled={busy}>载入最新版本</button>
        </div>
      )}
      {uncertain && <p className={muted}>上次保存结果未确认。重试会沿用相同的提交编号和内容。</p>}
      <form className="space-y-4" onSubmit={(event) => { event.preventDefault(); if(changesSchedule && !review){setReview(true);return} onSubmit(fields); }}>
        <fieldset className="grid min-w-0 gap-3 sm:grid-cols-2" disabled={busy || uncertain || isOutdated}>
          <label className={formLabel}>
            活动名称
            <input className={inputCls} value={fields.name} onChange={(e) => updateField('name', e.target.value)}
              maxLength={200} required />
          </label>
          <label className={formLabel}>
            名单来源
            <input className={inputCls} value={fields.source_name} onChange={(e) => updateField('source_name', e.target.value)}
              maxLength={200} />
          </label>
          <label className={formLabel}>
            活动时间（北京时间）
            <input className={`${inputCls} min-w-0`} type="datetime-local" value={fields.event_date}
              onChange={(e) => updateField('event_date', e.target.value)} />
          </label>
          <label className={formLabel}>
            活动状态
            <select className={selectCls} value={fields.status}
              onChange={(e) => updateField('status', e.target.value as Campaign['status'])}>
              {(Object.entries(STATUS_LABEL) as Array<[Campaign['status'], string]>).map(([value, label]) => (
                <option key={value} value={value}>{label}</option>
              ))}
            </select>
          </label>
          {changesBoundCalendar(editor, fields) && <label className={formLabel}>日历处理
            <select className={selectCls} value={fields.sync_destination}
              onChange={e=>updateField('sync_destination',e.target.value as CampaignFields['sync_destination'])}>
              <option value="icloud_calendar">后台更新已关联的 iCloud 原日程</option>
              <option value="crm_only">仅保存 CRM</option>
            </select>
          </label>}
          {String(fields.status)==='cancelled' && <><label className={formLabel}>取消原因<input required className={inputCls} value={fields.cancellation_reason} onChange={e=>updateField('cancellation_reason',e.target.value)}/></label>
            <label className={formLabel}>决定来源<input required className={inputCls} value={fields.cancellation_source} onChange={e=>updateField('cancellation_source',e.target.value)}/></label></>}
          <label className={`${formLabel} sm:col-span-2`}>
            活动备注
            <textarea className={textArea} value={fields.notes} onChange={(e) => updateField('notes', e.target.value)}
              maxLength={20000} />
          </label>
        </fieldset>
        {changesSchedule && editor.kind==='edit' && <div className="workflow-summary">
          <strong>{fields.status==='cancelled'?'取消整场':fields.event_date?'调整场次时间':'转为待重约'} · {editor.campaign.name}</strong>
          <p>{beijingTime(editor.campaign.event_date)||'时间待定'} → {fields.status==='cancelled'?'已取消':fields.event_date.replace('T',' ')||'待重约'}</p>
          {editor.campaign.event_binding && <p>
            原日程 · {editor.campaign.event_binding.event_uid.slice(-8)}
            {editor.campaign.event_binding.recurrence_id?' · 本次实例 '+editor.campaign.event_binding.recurrence_id:''}
          </p>}
          <p>{changesBoundCalendar(editor,fields) && fields.sync_destination==='icloud_calendar'?
            '仅向原日历提交所选场次，写后需另行核对。':'仅更新 CRM，原日程不变，不新增提醒。'}</p>
          <p>潜在待通知 {affected.length} 人。客户须逐人联系，不会自动通知。</p>
          {fields.event_date !== toFields(editor.campaign).event_date &&
            <p>原先明确答应的 {editor.campaign.members.filter(m=>m.invite_reply==='accepted').length} 人需重新确认。
              旧时段和答复保留在成员记录中。仅登记通知不会计为答应。</p>}
          {affected.length>0 && <details><summary>查看受影响的成员</summary>
            {affected.map(m=><p key={m.id}>{m.customer_name} · {m.customer_phone_last4 || m.customer_id.slice(-6)}</p>)}
          </details>}
          {review && <p role="status" className="workflow-warn">本次只修改这一场。若仅一人不参加，请返回名单编辑个人答复。</p>}
        </div>}
        <div className="flex flex-wrap gap-2">
          <button type="submit" className={btnPrimary} disabled={busy || isOutdated || !fields.name.trim()}>
            {busy ? '保存中…' : uncertain ? '重试保存' : changesSchedule ? review ? '确认变更本场' : '预览变更' : '保存活动'}
          </button>
          <button type="button" className={btn} onClick={onCancel} disabled={busy}>取消</button>
        </div>
      </form>
    </section>
  );
}

export function CampaignsPage({
  selectedId,onSelect,onCustomer,onToast,onUnauthorized,active=true,revision=0,onChanged,
}:{
  selectedId:string|null;onSelect:(id:string)=>void;onCustomer:(id:string)=>void;
  onToast:(message:string)=>void;onUnauthorized:()=>void;
  active?:boolean;revision?:number;onChanged?:()=>void;
}) {
  const [campaigns,setCampaigns]=useState<CampaignListItem[]>([]);
  // An open roster can cross midnight or the advertised start time.
  const [, tick] = useState(0);
  useEffect(()=>{
    if(!active)return;
    const update=()=>tick(n=>n+1);
    const timer=window.setInterval(update,30_000);
    window.addEventListener('focus',update);
    return ()=>{window.clearInterval(timer);window.removeEventListener('focus',update)};
  },[active]);
  const [cancelling,setCancelling]=useState(false);
  const [viewMode,setViewMode]=useState<'campaigns'|'wechat'>('campaigns');
  const [wechatPendingCount,setWechatPendingCount]=useState(0);
  const [editor,setEditor]=useState<Editor|null>(null);
  const [loading,setLoading]=useState(true);
  const [saving,setSaving]=useState(false);
  const [listError,setListError]=useState('');
  const [actionError,setActionError]=useState('');
  const [archiveQuery,setArchiveQuery]=useState('');
  const generation=useRef(0);
  const mutating=useRef(false);
  const lastSelected=useRef<string|null>(null);
  const busy=loading || saving;
  const ordered=useMemo(()=>[...campaigns].sort((a,b)=>(b.event_date??b.created_at).localeCompare(a.event_date??a.created_at)),[campaigns]);
  const target=selectedId??lastSelected.current;
  const campaign=target ? ordered.find(c=>c.id===target) : ordered.find(c=>c.status==='active')??ordered[0];
  const filtered=ordered.filter(c=>[c.name,beijingTime(c.event_date),c.source_name].join(' ').toLowerCase().includes(archiveQuery.trim().toLowerCase()));
  const latestEdit=editor?.kind==='edit'?campaigns.find(c=>c.id===editor.campaign.id):undefined;
  const isOutdated=editor?.kind==='edit' && !sameScope(editor.campaign,latestEdit);
  useEffect(()=>{
    if(selectedId && selectedId!==lastSelected.current) {
      setEditor(null);setActionError('');
      lastSelected.current=selectedId;
    } else if (!selectedId && !lastSelected.current && campaign) lastSelected.current=campaign.id;
  },[selectedId,campaign]);

  const load=useCallback(async ()=>{
    const ticket=++generation.current;
    setLoading(true);
    try {
      const result=await api.getCampaigns();
      if(ticket!==generation.current)return;
      setCampaigns(result);setListError('');
      return result;
    } catch(e) {
      if(ticket!==generation.current)return;
      if(e instanceof ApiUnauthorizedError)onUnauthorized();
      else setListError(errorMessage(e));
    } finally { if(ticket===generation.current)setLoading(false) }
  },[onUnauthorized]);
  useEffect(()=>{
    if(active && !mutating.current) void load();
  },[active,load,revision]);

  useEffect(()=>{
    if(!active) return;
    let cancelled=false;
    api.getWechatStatus()
      .then(s=>{if(!cancelled)setWechatPendingCount(s.pending_opportunity_count)})
      .catch(()=>{});
    return ()=>{cancelled=true};
  },[active,revision]);

  async function reload(){
    await load();
    onChanged?.();
  }

  type Receipt={check:(rows:CampaignListItem[])=>boolean;message:string;verified?:()=>void};
  async function mutate(action:()=>Promise<Receipt>,onError?:(e:unknown)=>void) {
    if(busy || mutating.current || listError)return false;
    mutating.current=true;
    setSaving(true);setActionError('');
    try {
      const result=await action();
      const rows=await load();
      if(!rows || !result.check(rows))throw new Error('提交后尚未核对到相同结果，请先刷新原记录。');
      result.verified?.();
      onToast(result.message);onChanged?.();
      return true;
    } catch(e) {
      if(e instanceof ApiUnauthorizedError){onUnauthorized();return false}
      setActionError(errorMessage(e));onError?.(e);
      await load();
      return false;
    } finally {mutating.current=false;setSaving(false)}
  }

  function saveCampaign(fields:CampaignFields){
    if(!editor || !fields.name.trim() || isOutdated)return;
    let eventDate:string|null;
    try {eventDate=dateFromForm(fields.event_date)}
    catch(e){setActionError(errorMessage(e));return}
    const values={
      name:fields.name.trim(),source_name:fields.source_name.trim()||null,event_date:eventDate,
      status:fields.status,notes:fields.notes.trim()?fields.notes:null,
      ...(fields.status==='cancelled'?{cancellation_reason:fields.cancellation_reason.trim(),cancellation_source:fields.cancellation_source.trim()}:{}),
    };
    if(editor.kind==='create'){
      const input=editor.pending??{request_id:editor.requestId,...values};
      void mutate(async()=>{
        const created=await api.createCampaign(input);
        return {check:rows=>rows.some(c=>c.id===created.id && c.name===input.name && c.status===input.status),
          message:'已核实新建平台会',verified:()=>{setEditor(null);onSelect(created.id)}};
      },e=>{
        if(!(e instanceof ApiRequestError) || e.status>=500 || e.status===408) setEditor({...editor,pending:input});
      });
      return;
    }
    const original=editor.campaign;
    const initial=toFields(original);
    const external=changesBoundCalendar(editor,fields) && fields.sync_destination==='icloud_calendar';
    void mutate(async()=>{
      const result=await api.updateCampaign(original.id,{
        expected_updated_at:original.updated_at,
        sync_destination:external?'icloud_calendar':'crm_only',
        ...(fields.name!==initial.name?{name:values.name}:{}),
        ...(fields.source_name!==initial.source_name?{source_name:values.source_name}:{}),
        ...(fields.event_date!==initial.event_date?{event_date:values.event_date}:{}),
        ...(fields.status==='cancelled'?{cancellation_reason:values.cancellation_reason,cancellation_source:values.cancellation_source}:{}),
        ...(fields.status!==initial.status?{status:values.status}:{}),
        ...(fields.notes!==initial.notes?{notes:values.notes}:{}),
      });
      return {check:rows=>rows.some(c=>c.id===original.id && c.updated_at===result.updated_at &&
        c.name===values.name && c.status===fields.status && beijingTime(c.event_date)===fields.event_date.replace('T',' ')),
        message:external?'CRM 已核实，原日历等待核对':'CRM 平台会已核实',verified:()=>setEditor(null)};
    });
  }
  function saveMember(campaignId:string,selection:MemberSelection,fields:MemberEdit) {
    const existing=selection.existing;
    return mutate(async()=>{
      const body={
        customer_id:selection.id,expected_updated_at:existing?.updated_at??null,
        expected_campaign_updated_at:campaign?.updated_at,
        ...(!existing || existing.stage!==fields.stage?{stage:fields.stage}:{}),
        ...(fields.invite_reply && fields.invite_reply!==existing?.invite_reply?{invite_reply:fields.invite_reply}:{}),
        ...(fields.notified_at!==undefined?{notified_at:fields.notified_at}:{}),
        ...(!existing || (existing.invite_result??'')!==fields.invite_result?{invite_result:fields.invite_result||null}:{}),
      };
      const saved=await api.saveCampaignMember(campaignId,body);
      return {
        check:rows=>!!rows.find(c=>c.id===campaignId)?.members.some(m=>m.id===saved.id && m.updated_at===saved.updated_at && m.customer_id===selection.id &&
          m.stage===fields.stage && (!fields.invite_reply || m.invite_reply===fields.invite_reply) &&
          (fields.notified_at===undefined || (m.notified_at??null)===fields.notified_at) &&
          (m.invite_result??'')===fields.invite_result),
        message:existing?'已核实本场邀约记录':'已核实加入名单',
      };
    });
  }
  function recordAttendance(campaignId:string,member:Member,outcome:CampaignAttendance['outcome'],reason?:string,occurred?:string) {
    return mutate(async()=>{
      const result=await api.saveCampaignAttendance(campaignId,member.customer_id,{
        expected_campaign_updated_at:campaign?.updated_at, occurred_at:occurred,
        outcome,previous_attendance_id:member.attendance?.id??null,...(reason?{correction_reason:reason}:{}),
      });
      return {check:rows=>!!rows.find(c=>c.id===campaignId)?.members.some(m=>m.id===member.id &&
        m.attendance?.id===result.id && m.attendance?.outcome===outcome),
        message:member.customer_name+' · '+ATTENDANCE_LABEL[outcome]};
    });
  }
  function select(id:string){setActionError('');onSelect(id)}

  return <div className="campaigns-page" aria-busy={busy}>
    <header className="campaigns-toolbar">
      <h1>平台会</h1>
      <div className="flex flex-wrap items-center gap-1.5" role="tablist" aria-label="平台会视图切换">
        <button
          type="button"
          role="tab"
          aria-selected={viewMode==='campaigns'}
          className={viewMode==='campaigns'?btnPrimary:btn}
          onClick={()=>setViewMode('campaigns')}
        >
          平台会档案
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={viewMode==='wechat'}
          className={viewMode==='wechat'?btnPrimary:btn}
          onClick={()=>setViewMode('wechat')}
        >
          <Sparkles size={14} aria-hidden/> 微信活动发现{wechatPendingCount>0?` (${wechatPendingCount})`:''}
        </button>
      </div>
      {viewMode==='campaigns' && <>
        <button type="button" className={btn} disabled={busy} onClick={()=>void load()}>
          <RefreshCw size={14} aria-hidden/> 刷新
        </button>
        {ordered.some(c=>c.status==='active' || c.status==='draft') && <button type="button" className={btn}
          disabled={busy || !!editor || !!listError} onClick={()=>setCancelling(true)}>取消场次</button>}
        <button type="button" className={btnPrimary} disabled={busy || !!editor || !!listError}
          onClick={()=>{setActionError('');setEditor({kind:'create',requestId:crypto.randomUUID()})}}>
          <Plus size={14} aria-hidden/> 新建平台会
        </button>
      </>}
    </header>
    {viewMode==='wechat' ? (
      <WechatOpportunitiesPanel
        active={active && viewMode==='wechat'}
        onToast={onToast}
        onUnauthorized={onUnauthorized}
        onPendingCountChange={setWechatPendingCount}
        onPromoted={(campaignId)=>{void reload().then(()=>{setViewMode('campaigns');select(campaignId)})}}
        onOpenCampaign={(campaignId)=>{setViewMode('campaigns');select(campaignId)}}
      />
    ) : <>
    {cancelling && <CampaignCancellation campaigns={ordered} onClose={()=>setCancelling(false)} reload={reload}/>}
    {loading && <p role="status" className="campaigns-loading">正在读取平台会…</p>}
    {listError && <ErrorNotice>{'无法核实最新名单，暂时只读。'+listError}</ErrorNotice>}
    {actionError && <ErrorNotice>{actionError}</ErrorNotice>}
    <div className="campaigns-layout">
      <aside aria-label="平台会档案列表" className="campaigns-archive">
        <input className={inputCls} type="search" aria-label="查找活动名称或日期" placeholder="按活动、来源或日期查找" value={archiveQuery}
          onChange={e=>setArchiveQuery(e.target.value)}/>
        <ul>
          {filtered.map(item=><li key={item.id}>
            <button type="button" aria-current={campaign?.id===item.id?'true':undefined}
              disabled={busy || !!editor} onClick={()=>select(item.id)}>
              <span>{item.name}</span>
              <small>{statusLabel(item)} · {beijingTime(item.event_date)||'时间待定'}</small>
            </button>
          </li>)}
        </ul>
        {!loading && !listError && !filtered.length && <p className={muted}>{ordered.length?'未找到匹配场次':'暂无平台会'}</p>}
      </aside>
      <div className="campaigns-detail">
        {editor ? <CampaignEditor key={editor.kind==='create'?editor.requestId:editor.campaign.id+editor.campaign.updated_at+editor.campaign.members.map(m=>m.updated_at).join('')}
          editor={editor} busy={busy} isOutdated={isOutdated || !!listError} onSubmit={saveCampaign}
          onCancel={()=>{setEditor(null);setActionError('')}}
          onUseLatest={()=>{if(latestEdit)setEditor({kind:'edit',campaign:latestEdit});setActionError('')}}/>
        : campaign ? <>
          <section aria-label="活动档案" className="campaign-overview">
            <header>
              <div>
                <h2>{campaign.name} <span className={badgeCls()}>{statusLabel(campaign)}</span></h2>
                <p className="workflow-sub">{beijingTime(campaign.event_date)||'时间待定'}{campaign.source_name?' · '+campaign.source_name:''}</p>
              </div>
              <button type="button" className={btn} disabled={busy || !!listError} onClick={()=>{setActionError('');setEditor({kind:'edit',campaign})}}>编辑活动</button>
            </header>
            {campaign.status==='cancelled' && <p className="workflow-warn">
              本场已取消 · {campaign.cancellation_reason} · {campaign.cancellation_source}
            </p>}
            {!listError && <CampaignBinding key={campaign.id+campaign.updated_at} campaign={campaign} onChanged={reload}/>}
            <CampaignLinkageCard key={'link-'+campaign.id} campaign={campaign} onToast={onToast}/>
            <details className="workflow-sub"><summary>{campaignFactBlock(campaign,'review')?'活动备注':'活动备注与整场复盘'}</summary><p className="whitespace-pre-wrap">{campaign.notes || '暂无记录。'}</p></details>
          </section>
          <CampaignRoster key={campaign.id} campaign={campaign} campaigns={ordered} busy={busy} issue={actionError || listError}
            readOnly={!!listError} onUnauthorized={onUnauthorized} onCustomer={onCustomer} onSelect={select} reload={reload}
            onSaveMember={(selection,fields)=>saveMember(campaign.id,selection,fields)}
            onAttendance={(member,outcome,reason,occurred)=>recordAttendance(campaign.id,member,outcome,reason,occurred)}/>
        </> : !loading && !listError && <div className="roster-empty">{target?'未找到指定活动，请从列表选择其他场次。':'新建平台会，或从客户名单加入本场。'}</div>}
      </div>
    </div>
    </>}
  </div>;
}
