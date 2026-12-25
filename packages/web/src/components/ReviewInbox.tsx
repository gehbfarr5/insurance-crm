import { Asterisk, ChevronRight, FileInput, GitCompareArrows, MessageSquare, Phone, RefreshCw, ScrollText, Settings2, Smartphone } from 'lucide-react';
import type { AgentProposal } from '@insurance-crm/shared';
import { AgentProposalReview, isClosed, sourceLabel, statusLabels } from './AgentProposalReview.js';
import { WechatReviewList } from './WechatOpportunitiesPanel.js';
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type Ref } from 'react';
import type { AppleDeliveryList, ImportStagingItem, KjgxWritebackJob, SyncConflict } from '@insurance-crm/shared';
import { req, type KjgxWorkerStatusResponse, type SyncStatusResponse } from '../api.js';
import { type CallDraft, callLabels, hasCallDraftContent, isAppointmentDraft } from '../lib/call-queue.js';
import { identityHint } from '../lib/customer-identity.js';
import { beijingTime } from '../lib/campaign-workflow.js';
import { type GoogleStatus } from '../lib/connection-status.js';
import { btn, btnGhost, btnPrimary } from '../lib/ui.js';
import { AppleLogButton } from './AppleLogDialog.js';
import { ImportReviewIntake } from './ImportReviewIntake.js';
import './inbox.css';

interface Props {
  linkedProposal?:string;
  clearLink?:(value:undefined)=>void;
  linkedWechat?:boolean;
  clearWechatLink?:()=>void;
  entryId?:string;
  positions?:Map<string,InboxPosition>;
  callDrafts: CallDraft[];
  onResume: (draft:CallDraft)=>void;
  onDismissDraft?: (id:string)=>void;
  onChanged: ()=>void;
  onToast: (message:string)=>void;
  onSettings: ()=>void;
  onWechatSettings?: ()=>void;
  onOpenCampaign?: (campaignId:string)=>void;
  onUnauthorized?: ()=>void;
  onCustomer: (id:string)=>void;
}

const labels = {all:'全部', calls:'通话与预约', wechat:'群活动', proposals:'外部建议', imports:'导入待审', conflicts:'资料冲突', logs:'写入回执', jobs:'科技个险'};
type Group = keyof typeof labels;
export type InboxPosition = {group:Group; record?:string};
const icons = {calls:Phone, wechat:MessageSquare, proposals:Asterisk, imports:FileInput, conflicts:GitCompareArrows, logs:ScrollText, jobs:Smartphone};
const fields:Record<string,string> = {name:'姓名',fullName:'姓名',phones:'电话',primary_phone:'主号码',phone:'电话',
  birthday:'生日',address:'地址',company:'单位',company_or_occupation:'单位',gender:'性别',note:'备注',carddav_etag:'原卡版本'};
const origin = {excel_upload:'名单导入', legacy_812_migration:'旧档迁移', family_card_ocr:'家庭卡', agent_note_extract:'笔记提取'};
const provider = {icloud_contact:'iCloud 通讯录',icloud_reminder:'iCloud 提醒',kjgx_app:'科技个险',
  google_contact:'Google 通讯录',google_task:'Google 待办',google_calendar:'Google 日历'};
const jobNames = {create_customer:'新建客户',update_profile:'更新资料',log_visit:'拜访记录',sync_tags:'同步标签'};
const channels:Record<string,string> = {contacts:'联系人',calendar:'日历',tasks:'待办'};
const errorText = (e:unknown) => e instanceof Error ? e.message : String(e);
const time = (s:string) => new Date(s).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai',month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit',hour12:false});
function display(v:unknown):string {
  if (Array.isArray(v)) return v.map(display).join('、') || '空';
  if (v == null || v === '') return '空';
  if (typeof v === 'object') return Object.entries(v).map(([k,value])=>(fields[k] ?? k)+' · '+display(value)).join('，') || '空';
  return String(v);
}

type Feed<T> = { data?:T; error?:string; revision:number|string };
// Each source can fail independently. Never show a previous response as an
// actionable list after a refresh, including during the render before useEffect.
function useSource<T>(path:string, revision:number|string):Feed<T> {
  const [snapshot,setSnapshot] = useState<Feed<T>>({revision:-1});
  useEffect(()=>{
    const controller=new AbortController();
    const timer=window.setTimeout(()=>{
      controller.abort();
      setSnapshot({revision,error:'读取超时，请重试。'});
    },20000);
    req<T>('api/v1/'+path,{signal:controller.signal}).then(data=>{
      if (!controller.signal.aborted) setSnapshot({revision,data});
    }).catch(e=>{
      if (controller.signal.aborted) return;
      const err = e as { status?: number; data?: unknown };
      if (path === 'sync/reminders/status' && err?.status === 502 && err.data && typeof err.data === 'object' &&
          typeof (err.data as { configured?: unknown }).configured === 'boolean') {
        setSnapshot({ revision, data: err.data as T });
        return;
      }
      setSnapshot({revision,error:errorText(e)});
    }).finally(()=>window.clearTimeout(timer));
    return ()=>{ controller.abort(); window.clearTimeout(timer); };
  },[path,revision]);
  return snapshot.revision===revision ? snapshot : {revision};
}

function Source({feed,label,retry}:{feed:Feed<unknown>;label:string;retry:()=>void}) {
  if (feed.error) return <p role="alert" className="inbox-alert">{label}读取失败 · {feed.error}
    <button className={btnGhost} type="button" onClick={retry}>重试</button></p>;
  return feed.data===undefined ? <p role="status" className="inbox-empty">正在读取{label}…</p> : null;
}
function unique<T extends {id:string}>(rows:T[]) {
  return Array.from(new Map(rows.map(row=>[row.id,row])).values());
}

export function pendingImports(rows:ImportStagingItem[]) {
  const batches = new Map<string,ImportStagingItem[]>();
  const line = (item:ImportStagingItem) => Number(item.source_ref?.match(/^crm2:row:(\d+)$/)?.[1] ?? 0);
  for (const row of unique(rows).filter(r=>r.status==='pending_review').sort((a,b)=>b.created_at.localeCompare(a.created_at))) {
    const group=batches.get(row.batch_id) ?? [];
    group.push(row);
    batches.set(row.batch_id,group);
  }
  return [...batches.values()].flatMap(group=>group.sort((a,b)=>line(a)-line(b)||a.created_at.localeCompare(b.created_at)));
}
export function importPlan(row:ImportStagingItem) {
  const name = row.normalized_draft.name;
  const clash = row.match_reason==='ambiguous_phone' || row.validation_warnings.some(w=>w.includes('姓名不同') || w.includes('不能合并'));
  if (clash || typeof name!=='string' || !name.trim() || (row.match_reason==='phone_exact' && !row.matched_customer_id)) {
    return {label:'需核对身份',blocked:true};
  }
  if (row.matched_customer_id) return {label:'待合并',blocked:false};
  if (row.match_reason==='name_review') return {label:'同名待核对',blocked:false};
  return {label:(row.normalized_draft.primary_phone || row.normalized_draft.phone) ? '可新增' : '电话待补',blocked:false};
}
export function pendingJobs(rows:KjgxWritebackJob[]) {
  return unique(rows).filter(j=>j.execution_status!=='cancelled' && j.execution_status!=='succeeded' && j.approval_status!=='rejected'
    && (j.execution_status==='failed' || j.execution_status==='blocked_ota' || j.approval_status==='pending_review'))
    .sort((a,b)=>b.updated_at.localeCompare(a.updated_at));
}
export function canDecide(row:SyncConflict) {
  return row.status==='open' && row.entity_type==='customer' && row.source_system==='icloud_contact'
    && ['name','fullName','phones','primary_phone','birthday','address','company','company_or_occupation'].includes(row.field_name);
}
export function channelIssues(status?:GoogleStatus) {
  const issues=Object.entries(status?.write_guard ?? {}).filter(([,guard])=>guard.status==='HALTED_UNKNOWN')
    .map(([key,guard])=>'Google '+(channels[key] ?? key)+'已停写，需按原编号核对'+(guard.operationId?' · '+guard.operationId:''));
  if (status?.enabled && status.configured && status.live_check?.ok===false) issues.push('Google 读取失败，原件状态未知。');
  return issues;
}

type Decision = {kind:'import';row:ImportStagingItem;action:'commit'|'reject'} |
  {kind:'conflict';row:SyncConflict;action:'keep_crm'|'take_remote'};
export async function submitReview(choice:Decision) {
  const id=encodeURIComponent(choice.row.id);
  const post={method:'POST', body:'{}',signal:AbortSignal.timeout(30000)};
  const mismatch='返回的决定与当前记录不符，请刷新后核对。';
  if (choice.kind==='conflict') {
    if (!canDecide(choice.row)) throw new Error('此项需要核对原件。');
    const result=await req<SyncConflict>('api/v1/sync/conflicts/'+id+'/resolve',
      {...post,body:JSON.stringify({resolution:choice.action})});
    if (result.id!==choice.row.id || result.entity_id!==choice.row.entity_id || result.field_name!==choice.row.field_name ||
        result.status!=='resolved_'+choice.action) throw new Error(mismatch);
    return choice.action==='take_remote' ? '已采纳原卡内容，CRM 档案已更新。' : '已保留 CRM 内容，未向原卡写入。';
  }
  if (choice.row.status!=='pending_review') throw new Error('这份草稿已有决定。');
  const path='api/v1/staging/'+id;
  if (choice.action==='reject') {
    const result=await req<ImportStagingItem>(path+'/reject',post);
    if (result.id!==choice.row.id || result.status!=='rejected') throw new Error(mismatch);
    return '已跳过这条导入，未修改档案。';
  }
  if (importPlan(choice.row).blocked) throw new Error('请先核对姓名和电话归属。');
  const {staging,customer}=await req<{staging:ImportStagingItem;customer:{id:string}}>(path+'/commit',post);
  const match=choice.row.matched_customer_id;
  if (staging.id!==choice.row.id || !customer.id || staging.matched_customer_id!==customer.id ||
      (match ? staging.status!=='merged' || match!==customer.id : staging.status!=='committed')) throw new Error(mismatch);
  return match ? '已合并到原客户，档案字段保持不变。' : '已建立客户档案。';
}

function Section({group,visible,children,aside}:{group:Exclude<Group,'all'>;visible:boolean;children:ReactNode;aside?:ReactNode}) {
  const Icon=icons[group];
  return <section className="inbox-section" hidden={!visible} aria-labelledby={'inbox-'+group}>
    <header><h2 id={'inbox-'+group}><Icon size={15} aria-hidden="true"/>{labels[group]}</h2>{aside}</header>
    {children}
  </section>;
}
type ReturnTarget = {sourceRef?:Ref<HTMLDetailsElement>};
function RecordRow({sourceRef,name,detail,status,children}:ReturnTarget & {name:string;detail:string;status:string;children:ReactNode}) {
  return <details className="inbox-record" ref={sourceRef}>
    <summary><ChevronRight aria-hidden="true" size={14}/><span><strong>{name}</strong><small>{detail}</small></span>
      <span className="inbox-state">{status}</span></summary>
    <div className="inbox-detail">{children}</div>
  </details>;
}
function Values({pairs}:{pairs:[string,unknown][]}) {
  return <dl className="inbox-values">{pairs.map(([label,value])=><div key={label}><dt>{label}</dt><dd>{display(value)}</dd></div>)}</dl>;
}

type Controls = {busy:boolean; apply:(choice:Decision)=>void};
function Decide({options,busy,apply}:{options:Array<[string,string,Decision]>} & Controls) {
  const [selected,select]=useState<number>();
  const choice=selected===undefined ? undefined : options[selected];
  if (choice) return <div className="inbox-confirm" role="group" aria-label="核对本次操作">
    <p>{choice[1]}</p>
    <button type="button" disabled={busy} className={btn} onClick={()=>select(undefined)}>取消</button>
    <button type="button" disabled={busy} className={btnPrimary} onClick={()=>apply(choice[2])}>{busy?'核对中…':'确认'+choice[0]}</button>
  </div>;
  return <div className="inbox-tools">{options.map(([label],i)=><button key={label} className={btn}
    type="button" disabled={busy} onClick={()=>select(i)}>{label}</button>)}</div>;
}

export function ImportRecord({row,onCustomer,sourceRef,...controls}:{row:ImportStagingItem;onCustomer:Props['onCustomer']} & Controls & ReturnTarget) {
  const {blocked,label}=importPlan(row), d=row.normalized_draft;
  const match=row.matched_customer_id, phone=d.primary_phone ?? d.phone;
  const line=row.source_ref?.match(/^crm2:row:(\d+)$/)?.[1];
  const name=typeof d.name==='string' && d.name.trim() ? d.name : '姓名待补';
  const options:Parameters<typeof Decide>[0]['options']=[];
  if (!blocked) options.push([match?'合并备注':'新建档案',match
    ? '请确认是同一人。只将备注追加到现有档案，不覆盖原资料。'
    : '确认「'+name+'」是独立客户并新建档案？'+(!phone?'电话需稍后补充。':''),{kind:'import',row,action:'commit'}]);
  options.push(['跳过','将拒绝此行，本批重复导入也不会再次建档。',{kind:'import',row,action:'reject'}]);
  return <RecordRow sourceRef={sourceRef} name={name} detail={[origin[row.source_kind],line?'第 '+line+' 行':'',phone || '无电话',time(row.created_at)].filter(Boolean).join(' · ')} status={label}>
    <Values pairs={Object.entries(d).map(([key,v])=>[fields[key] ?? key,v])}/>
    <p className="inbox-meta">批次 {row.batch_id}{!line && row.source_ref && ' · '+row.source_ref}</p>
    {row.validation_warnings.map((w,i)=><p className="inbox-warning" key={i}>{w}</p>)}
    {blocked && <p>请先核对原名单，修正后重新导入。当前草稿不会自动合并。</p>}
    {match && <button type="button" className="crm-link" onClick={()=>onCustomer(match)}>查看匹配客户</button>}
    <Decide {...controls} options={options}/>
  </RecordRow>;
}
export function ConflictRecord({row,onCustomer,onSettings,sourceRef,...controls}:{row:SyncConflict} & Pick<Props,'onCustomer'|'onSettings'> & Controls & ReturnTarget) {
  return <RecordRow sourceRef={sourceRef} name={(row.customer_name || row.entity_id)+' · '+(fields[row.field_name] ?? row.field_name)}
    detail={provider[row.source_system]+' · '+time(row.created_at)} status="内容不一致">
    <Values pairs={[[ '上次一致', row.base_value ],['CRM 当前值',row.crm_value],['原件内容',row.remote_value]]}/>
    {row.entity_type==='customer' && <button type="button" className="crm-link" onClick={()=>onCustomer(row.entity_id)}>查看客户档案</button>}
    {canDecide(row) ? <Decide {...controls} options={[
      ['保留 CRM','保留 CRM 现值，暂不写入 iCloud。',{kind:'conflict',row,action:'keep_crm'}],
      ['采纳原件','用原卡内容替换 CRM 此字段，其他字段保持不变。',{kind:'conflict',row,action:'take_remote'}],
    ]}/> : <p>需要按原件核对，暂不能直接解决。<button type="button" className="crm-link" onClick={onSettings}>查看连接</button></p>}
  </RecordRow>;
}

export function ReviewInbox({linkedProposal,clearLink,linkedWechat,clearWechatLink,callDrafts,onResume,onDismissDraft,onChanged,onToast,onSettings,onWechatSettings,onOpenCampaign,onUnauthorized,onCustomer,entryId,positions}:Props) {
  // Keep a location in the workspace only. Decisions and row data must be reloaded.
  const saved=entryId ? positions?.get(entryId) : undefined;
  const [group,setGroup]=useState<Group>(saved?.group ?? 'all');
  const [returning,setReturning]=useState(saved?.record);
  const source=useRef<HTMLDetailsElement>(null);
  const activeFilter=useRef<HTMLButtonElement>(null);
  function remember(next:InboxPosition) {
    setReturning(undefined);
    if(entryId)positions?.set(entryId,next);
  }
  function navigation(record?:string) {
    return {
      sourceRef:record && record===returning ? source : undefined,
      onCustomer:(id:string)=>{remember({group,record});onCustomer(id)},
      onSettings:()=>{remember({group,record});onSettings()},
    };
  }
  const [epoch,setEpoch]=useState(0);
  const [proposalEpoch,refreshProposals]=useState(0);
  const [review,setReview]=useState<AgentProposal>();
  const [wechatPendingOverride,setWechatPendingOverride]=useState<number|null>(null);
  const proposals=useSource<{proposals:AgentProposal[]}>('assistant/proposals',[entryId,epoch,proposalEpoch].join('/'));
  const wechatStatus=useSource<{configured:boolean;doctor:{ok:boolean};pending_opportunity_count:number}>('wechat/status',epoch);
  const suggestions=proposals.data?.proposals??[];
  const [importEpoch,refreshImports]=useState(0);
  const [conflictEpoch,refreshConflicts]=useState(0);
  const [logEpoch,refreshLogs]=useState(0);
  const [busy,setBusy]=useState(false);
  const [notice,setNotice]=useState('');
  useEffect(()=>{
    if(!linkedWechat)return;
    setGroup('wechat');
    remember({group:'wechat'});
    clearWechatLink?.();
  },[linkedWechat,clearWechatLink]);
  useEffect(()=>{
    if(!linkedProposal || !proposals.data || review)return;
    const target=proposals.data.proposals.find(row=>row.proposal_id===linkedProposal);
    setGroup('proposals');
    setNotice(target?'':'当前账户未找到这条建议，请核对来源和登录身份。');
    setReview(target);
    clearLink?.(undefined);
  },[linkedProposal,proposals.data,clearLink,review]);
  const lock=useRef(false);
  const logSection=useRef<HTMLDivElement>(null);
  const drafts=useSource<ImportStagingItem[]>('staging?status=pending_review',epoch+importEpoch);
  const conflicts=useSource<SyncConflict[]>('sync/conflicts?status=open',epoch+conflictEpoch);
  const jobs=useSource<KjgxWritebackJob[]>('kjgx/jobs',epoch);
  const worker=useSource<KjgxWorkerStatusResponse>('kjgx/worker/status',epoch);
  const google=useSource<GoogleStatus>('google/status',epoch);
  const reminders=useSource<SyncStatusResponse>('sync/reminders/status',epoch);
  const pending=useSource<AppleDeliveryList>('apple-deliveries?status=needs_review&limit=25',epoch+logEpoch);
  const blocked=useSource<AppleDeliveryList>('apple-deliveries?status=blocked&limit=25',epoch+logEpoch);
  useLayoutEffect(()=>{
    const row=source.current;
    if(!row)return;
    setReturning(undefined);
    row.open=true;
    row.querySelector('summary')?.focus({preventScroll:true});
    row.scrollIntoView({block:'nearest',inline:'nearest'});
  },[drafts.data,conflicts.data,jobs.data,proposals.data]);
  function reload() {
    setEpoch(v=>v+1);
    setWechatPendingOverride(null);
    setNotice('');
  }
  useEffect(()=>{
    const target=logSection.current;
    const closed=()=>refreshLogs(v=>v+1);
    const reconnect=()=>setEpoch(v=>v+1);
    target?.addEventListener('close',closed,true);
    window.addEventListener('online',reconnect);
    return ()=>{
      target?.removeEventListener('close',closed,true);
      window.removeEventListener('online',reconnect);
    };
  },[]);

  async function decide(decision:Decision) {
    if (lock.current) return;
    lock.current=true;
    setBusy(true);
    setNotice('');
    try {
      const message=await submitReview(decision);
      onToast(message);
      onChanged();
    } catch (e) {
      const message='本次操作未确认。'+errorText(e)+' 已重新请求原记录，请核对后再处理。';
      setNotice(message);
      onToast(message);
    } finally {
      if (decision.kind==='import') refreshImports(v=>v+1);
      else refreshConflicts(v=>v+1);
      setBusy(false);
      lock.current=false;
    }
  }

  const calls=unique(callDrafts).filter(d=>(!d.verified || d.pending) && (!d.fromDial || hasCallDraftContent(d))).sort((a,b)=>b.occurred.localeCompare(a.occurred));
  const staging=pendingImports(drafts.data ?? []);
  const open=unique(conflicts.data ?? []).filter(row=>row.status==='open').sort((a,b)=>b.created_at.localeCompare(a.created_at));
  const tasks=pendingJobs(jobs.data ?? []);
  const logItems=unique([...(pending.data?.items ?? []),...(blocked.data?.items ?? [])])
    .filter(item=>item.status==='blocked'||item.status==='needs_review').sort((a,b)=>b.updated_at.localeCompare(a.updated_at));
  const moreLogs=!!(pending.data?.next_cursor || blocked.data?.next_cursor);
  const alerts=channelIssues(google.data);
  const sync=reminders.data?.auto_sync;
  if (reminders.data?.configured && (reminders.data.ok === false || reminders.data.bridge?.authenticated === false)) {
    alerts.push('iCloud 提醒桥接异常 · ' + (reminders.data.error || reminders.data.bridge?.error || '连接未就绪'));
  }
  if (sync?.last_result?.errors.length) alerts.push(...[...new Set(sync.last_result.errors)]
    .map(issue=>'提醒同步 · '+(sync.last_run_at? time(sync.last_run_at)+' · ':'')+issue));
  const problems:string[]=[];
  const machine=worker.data;
  if (machine) {
    if (machine.h5_gate?.armed && machine.h5_gate.matched===false) problems.push('科技个险页面已变化，回写已暂停。');
    if (machine.ota_gate_armed && machine.worker?.bundle_hash_matched===false) problems.push('工作机版本与登记版本不符，请核查后再执行。');
    if (machine.execution_mode==='direct_khzx_api' && !machine.session_present && (tasks.length || machine.credentials_configured)) {
      problems.push('科技个险需要重新登录，回写任务仍保留。');
    } else if (!machine.online && tasks.length) problems.push('工作机未连接，队列仍保留。');
  }
  const counts:Partial<Record<Group,string>>={calls:String(calls.length)};
  function count(feeds:Feed<unknown>[],n:number,more=false) {
    if (feeds.some(f=>f.error)) return '未读全';
    return feeds.every(f=>f.data!==undefined) ? String(n)+(more?'+':'') : '…';
  }
  counts.wechat=wechatPendingOverride!==null
    ? String(wechatPendingOverride)
    : count([wechatStatus],wechatStatus.data?.pending_opportunity_count ?? 0);
  counts.imports=count([drafts],staging.length);
  counts.proposals=count([proposals],suggestions.filter(row=>!isClosed(row)).length);
  counts.conflicts=count([conflicts],open.length);
  counts.logs=count([pending,blocked,google,reminders],logItems.length+alerts.length,moreLogs);
  counts.jobs=count([jobs,worker],tasks.length+problems.length);
  useLayoutEffect(()=>{
    // The filter strip is independently scrollable on phones. Leave the page at the source record.
    const button=activeFilter.current, strip=button?.parentElement;
    if(!button || !strip || strip.scrollWidth<=strip.clientWidth)return;
    const left=button.getBoundingClientRect().left-strip.getBoundingClientRect().left;
    if(left<0 || left+button.offsetWidth>strip.clientWidth){
      strip.scrollLeft+=left+(button.offsetWidth-strip.clientWidth)/2;
    }
  },[group,counts.calls,counts.wechat,counts.proposals,counts.imports,counts.conflicts,counts.logs,counts.jobs]);
  const show=(id:Group)=>group==='all'||group===id;
  const controls={busy,apply:decide};
  const settings=<button type="button" className="crm-link" onClick={navigation().onSettings}>查看连接与队列</button>;
  return <section className="review-inbox" aria-labelledby="inbox-title">
    <header className="inbox-top">
      <h1 id="inbox-title">待核对</h1>
      <div className="inbox-tools">
        <button type="button" className="crm-link" onClick={navigation().onSettings}><Settings2 size={14} aria-hidden="true"/>连接设置</button>
        <button type="button" className={btn} disabled={busy} onClick={reload}><RefreshCw size={13} aria-hidden="true"/>刷新</button>
      </div>
    </header>
    <div className="inbox-filters" role="group" aria-label="按类别筛选">
      {(Object.keys(labels) as Group[]).map(id=><button type="button" key={id} aria-pressed={group===id} ref={group===id?activeFilter:undefined}
        onClick={()=>{remember({group:id});setGroup(id)}}>{labels[id]}{counts[id] && <span>{counts[id]}</span>}</button>)}
    </div>
    {notice && <p className="inbox-alert" role="alert">{notice}</p>}
    <Section visible={show('calls')} group="calls" aside={<span className="inbox-meta">本设备 · 当前会话</span>}>
      {!calls.length && <p className="inbox-empty">暂无待补录通话或预约草稿</p>}
      {calls.map(d=>{
        const booking=isAppointmentDraft(d);
        return <div key={d.id} className="inbox-row">
          <div><strong>{d.person?.name || '客户待确认'}</strong>
            <small>{d.person && identityHint(d.person.id,d.person.phone)+' · '}
              <span className="whitespace-nowrap">{booking?'拟预约':d.outcome?callLabels[d.outcome]:'待补录'}</span> · <span className="whitespace-nowrap">{beijingTime(d.occurred)} 北京</span></small>
            {d.summary && <p className="inbox-note">{d.summary}</p>}
            {d.pending && <p className="inbox-warning">上次提交结果未确认，请核对{booking?'原预约':'原通话'}。</p>}
          </div>
          <div className="inbox-tools">
            <button type="button" className={btn} onClick={()=>onResume(d)}>{d.pending?'核对回执':booking?'继续核对预约':'继续补录'}</button>
            {!d.pending && onDismissDraft && <button type="button" className="crm-link" onClick={()=>onDismissDraft(d.id)}>放弃草稿</button>}
          </div>
        </div>
      })}
    </Section>

    <Section visible={show('wechat')} group="wechat" aside={onWechatSettings ? <button type="button" className="crm-link" onClick={onWechatSettings}>监听群设置</button> : undefined}>
      <WechatReviewList
        revision={epoch}
        onToast={onToast}
        onChanged={onChanged}
        onUnauthorized={onUnauthorized}
        onOpenWechatSettings={onWechatSettings}
        onOpenCampaign={onOpenCampaign}
        onPromoted={(campaignId)=>{onChanged();onOpenCampaign?.(campaignId);}}
        onPendingCountChange={setWechatPendingOverride}
      />
    </Section>

    <Section visible={show('proposals')} group="proposals" aside={<span className="inbox-meta">含保顾助手草稿</span>}>
      <Source label="助手建议" feed={proposals} retry={reload}/>
      {proposals.data && !suggestions.some(row=>!isClosed(row)) && <p className="inbox-empty">暂无待核对的建议</p>}
      {suggestions.filter(row=>group==='proposals'||!isClosed(row)).map(row=>{
        const links=navigation('proposals:'+row.proposal_id);
        return <RecordRow key={row.proposal_id} sourceRef={links.sourceRef} name={row.customer_name}
          detail={sourceLabel(row.connection)+' · '+time(row.created_at)} status={statusLabels[row.status]}>
          <p className="inbox-note">{row.original.text}</p>
          <button type="button" className={btn} onClick={()=>setReview(row)}>{isClosed(row)?'查看处理结果':'核对建议'}</button>
          <button type="button" className="crm-link" onClick={()=>links.onCustomer(row.customer_id)}>查看客户档案</button>
        </RecordRow>;
      })}
    </Section>
    {review && <AgentProposalReview key={review.proposal_id} initial={review} onChanged={onChanged}
      onClose={()=>{setReview(undefined);refreshProposals(v=>v+1)}} onCustomer={navigation('proposals:'+review.proposal_id).onCustomer}/>}
    <Section visible={show('imports')} group="imports">
      <ImportReviewIntake onToast={onToast} onChanged={()=>{refreshImports(v=>v+1);onChanged();}}/>
      <Source label="导入待审" feed={drafts} retry={reload}/>
      {drafts.data && !staging.length && <p className="inbox-empty">没有待审的导入草稿</p>}
      {staging.map(row=><ImportRecord key={row.id} row={row} {...navigation('imports:'+row.id)} {...controls}/>)}
    </Section>

    <Section visible={show('conflicts')} group="conflicts">
      <Source label="资料冲突" feed={conflicts} retry={reload}/>
      {conflicts.data && !open.length && <p className="inbox-empty">暂无需要核对的资料冲突</p>}
      {open.map(row=><ConflictRecord key={row.id} row={row} {...navigation('conflicts:'+row.id)} {...controls}/>)}
    </Section>

    <div ref={logSection}>
      <Section visible={show('logs')} group="logs" aside={<AppleLogButton label="全部写入日志"/>}>
        <div className="inbox-log-links">
          <AppleLogButton initialStatus="needs_review" label={'待核对原件 '+count([pending],pending.data?.items.length ?? 0,!!pending.data?.next_cursor)}/>
          <AppleLogButton initialStatus="blocked" label={'未写入 '+count([blocked],blocked.data?.items.length ?? 0,!!blocked.data?.next_cursor)}/>
        </div>
        <Source label="待核对原件" feed={pending} retry={reload}/>
        <Source label="未写入记录" feed={blocked} retry={reload}/>
        {pending.data && blocked.data && !logItems.length && <p className="inbox-empty">iCloud 暂无待核对或未写入的回执</p>}
        {logItems.map(item=><div className="inbox-row" key={item.id}>
          <div><strong>{item.target}</strong><small>{time(item.updated_at)} · {item.status==='blocked'?'未写入':'需要核对'} · {item.history.at(-1)?.message}</small></div>
          <AppleLogButton id={item.id} label="查看原记录"/>
        </div>)}
        {moreLogs && <p className="inbox-empty">每类列出最近 25 项，选择上方类别可继续查看更早记录。</p>}
        <Source label="Google 状态" feed={google} retry={reload}/>
        <Source label="提醒同步" feed={reminders} retry={reload}/>
        {alerts.map(text=><div key={text} className="inbox-row"><p className="inbox-warning">{text}</p>{settings}</div>)}
      </Section>
    </div>

    <Section visible={show('jobs')} group="jobs" aside={settings}>
      <Source label="工作机" feed={worker} retry={reload}/>
      {problems.map(text=><p className="inbox-warning" key={text}>{text}</p>)}
      <Source label="科技个险回写" feed={jobs} retry={reload}/>
      {jobs.data && worker.data && !tasks.length && !problems.length && <p className="inbox-empty">暂无异常或待审核的回写任务</p>}
      {tasks.map(j=>{
        const links=navigation('jobs:'+j.id);
        return <RecordRow key={j.id} sourceRef={links.sourceRef} name={j.customer_name || j.customer_id}
        detail={jobNames[j.job_type]+' · '+time(j.updated_at)}
        status={j.execution_status==='blocked_ota'?'已停写':j.execution_status==='failed'?'回写失败':'待审核'}>
        <p className="inbox-meta">任务 {j.id} · 已尝试 {j.attempts} 次</p>
        {j.field_diff.map((diff,i)=><p key={i}>{fields[diff.field] ?? diff.field}　{diff.before || '空'} → {diff.after || '空'}</p>)}
        {j.receipt && <p>{j.receipt.error || j.receipt.route_result} · {j.receipt.readback_matched?'读回一致':'读回尚未匹配'}</p>}
        <div className="inbox-tools">
          <button type="button" className="crm-link" onClick={()=>links.onCustomer(j.customer_id)}>查看客户档案</button>
          <button type="button" className="crm-link" onClick={links.onSettings}>查看连接与队列</button>
        </div>
      </RecordRow>})}
    </Section>
  </section>;
}
