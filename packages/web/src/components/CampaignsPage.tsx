import type {
  Campaign,
  CampaignAttendance,
  CampaignListItem,
  CampaignMember,
  CreateCampaignInput,
  Customer,
} from '@insurance-crm/shared';
import { Plus, RefreshCw, Search } from 'lucide-react';
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { ApiRequestError, ApiUnauthorizedError, api } from '../api.js';
import { CampaignBinding } from './CampaignBinding.js';
import { MemberReview } from './MemberReview.js';
import { fmtDateTime } from '../lib/format.js';
import { badgeCls, btn, btnPrimary, inputCls, selectCls } from '../lib/ui.js';

const STATUS_LABEL: Record<string, string> = {
  draft: '草稿',
  active: '进行中',
  completed: '已完成',
  archived: '已归档',
  cancelled:'已取消',
};

const STAGE_LABEL: Record<CampaignMember['stage'], string> = {
  imported: '待筛查',
  screened_in: '已入选',
  screened_out: '未入选',
  invited: '已邀约',
  attended: '已到场',
  round2_qualified: '进入二轮',
  nurture: '待培育',
  closed: '已结束',
};

const ATTENDANCE_LABEL: Record<CampaignAttendance['outcome'], string> = {
  attended: '已到场',
  not_attended: '未到场',
};

const card = 'min-w-0 rounded-xl border border-[var(--card-border)] bg-[var(--card)]';
const muted = 'text-[13px] text-[color:var(--muted-foreground)]';
const formLabel = 'grid min-w-0 gap-1.5 text-[13px] font-medium';
const textArea = `${inputCls} h-auto min-h-24 w-full resize-y py-2`;

type Member = CampaignListItem['members'][number];
type CampaignFields = Pick<Campaign, 'name' | 'status'> & {
  cancellation_reason:string; cancellation_source:string;
  sync_destination:'crm_only'|'icloud_calendar';
  source_name: string;
  event_date: string;
  notes: string;
};
type Editor =
  | { kind: 'create'; requestId: string; pending?: CreateCampaignInput }
  | { kind: 'edit'; campaign: Campaign };

function toFields(campaign?: Campaign): CampaignFields {
  return {
    sync_destination: campaign?.event_binding?.verified_at ? 'icloud_calendar' : 'crm_only',
    name: campaign?.name ?? '',
    source_name: campaign?.source_name ?? '',
    event_date: fmtDateTime(campaign?.event_date).replace(' ', 'T'),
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
  const uncertain = editor.kind === 'create' && editor.pending !== undefined;

  const updateField = <K extends keyof CampaignFields>(key: K, value: CampaignFields[K]) => {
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
      <form className="space-y-4" onSubmit={(event) => { event.preventDefault(); onSubmit(fields); }}>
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
            活动时间（设备时区）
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
            活动备注与复盘
            <textarea className={textArea} value={fields.notes} onChange={(e) => updateField('notes', e.target.value)}
              maxLength={20000} />
          </label>
        </fieldset>
        <div className="flex flex-wrap gap-2">
          <button type="submit" className={btnPrimary} disabled={busy || isOutdated || !fields.name.trim()}>
            {busy ? '保存中…' : uncertain ? '重试保存' : '保存活动'}
          </button>
          <button type="button" className={btn} onClick={onCancel} disabled={busy}>取消</button>
        </div>
      </form>
    </section>
  );
}

type MemberSelection = { id: string; name: string; existing?: Member };
type MemberFields = { stage: CampaignMember['stage']; invite_result: string };

function MemberEditor({
  selection,
  busy,
  latest,
  onCancel,
  onUseLatest,
  onSave,
}: {
  selection: MemberSelection;
  busy: boolean;
  latest?: Member;
  onCancel: () => void;
  onUseLatest: (member: Member) => void;
  onSave: (fields: MemberFields) => void;
}) {
  const [stage, setStage] = useState<CampaignMember['stage']>(selection.existing?.stage ?? 'imported');
  const [inviteResult, setInviteResult] = useState(selection.existing?.invite_result ?? '');
  const disabled = busy || !!latest;

  return (
    <form className="grid gap-3 rounded-lg border border-[var(--card-border)] p-3 sm:grid-cols-2"
      onSubmit={(event) => {
        event.preventDefault();
        if (!disabled) onSave({ stage, invite_result: inviteResult });
      }}>
      <p className="font-medium sm:col-span-2">{selection.existing ? '编辑邀约' : '加入名单'} · {selection.name}</p>
      {latest && (
        <div className="flex flex-wrap items-center gap-2 sm:col-span-2">
          <p className={muted}>{selection.existing ? '邀约记录已被更新。' : '该客户已在活动名单中。'}</p>
          <button type="button" className={btn} disabled={busy} onClick={() => onUseLatest(latest)}>载入当前记录</button>
        </div>
      )}
      <label className={formLabel}>
        跟进阶段
        <select className={selectCls} value={stage} onChange={(e) => setStage(e.target.value as CampaignMember['stage'])} disabled={disabled}>
          {(Object.entries(STAGE_LABEL) as Array<[CampaignMember['stage'], string]>)
            .filter(([value]) => value !== 'attended' || selection.existing?.stage === 'attended')
            .map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select>
      </label>
      <label className={formLabel}>
        邀约结果
        <input className={inputCls} value={inviteResult} onChange={(e) => setInviteResult(e.target.value)}
          disabled={disabled} placeholder="例如：已确认参加、时间待定" />
      </label>
      <div className="flex gap-2 sm:col-span-2">
        <button type="submit" className={btnPrimary} disabled={disabled}>{selection.existing ? '保存邀约' : '加入名单'}</button>
        <button type="button" className={btn} onClick={onCancel} disabled={busy}>取消</button>
      </div>
    </form>
  );
}

function CampaignRoster({
  campaign,
  busy,
  onUnauthorized,
  onSaveMember,
  onAttendance, onCustomer, reload,
}: {
  campaign: CampaignListItem;
  busy: boolean;
  onUnauthorized: () => void;
  onCustomer:(id:string)=>void; reload:()=>Promise<void>;
  onSaveMember: (selection: MemberSelection, fields: MemberFields) => Promise<boolean>;
  onAttendance: (member: Member, outcome: CampaignAttendance['outcome'], reason?:string) => void;
}) {
  const [review,setReview]=useState<string | null>(null);
  const [correcting,setCorrecting]=useState<{member:Member;outcome:CampaignAttendance['outcome']} | null>(null);
  const [reason,setReason]=useState('');
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<Awaited<ReturnType<typeof api.searchCustomers>>>();
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState('');
  const [memberSelection, setMemberSelection] = useState<MemberSelection | null>(null);
  const searchGeneration = useRef(0);
  const members = new Set(campaign.members.map((member) => member.customer_id));
  const candidates = results?.customers.filter((customer) => customer.status === 'active' && !members.has(customer.id)) ?? [];
  const latestMember = memberSelection && campaign.members.find((member) =>
    member.customer_id === memberSelection.id && member.updated_at !== memberSelection.existing?.updated_at);

  const search = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const term = query.trim();
    if (!term || searching || busy) return;
    const generation = ++searchGeneration.current;
    setSearching(true);
    setSearchError('');
    setResults(undefined);
    try {
      const response = await api.searchCustomers({ query: term, limit: 30 });
      if (generation === searchGeneration.current) setResults(response);
    } catch (err) {
      if (generation !== searchGeneration.current) return;
      if (err instanceof ApiUnauthorizedError) onUnauthorized();
      else setSearchError(errorMessage(err));
    } finally {
      if (generation === searchGeneration.current) setSearching(false);
    }
  };

  const editMember = (member: Member) => {
    setMemberSelection({ id: member.customer_id, name: member.customer_name, existing: member });
  };

  const identityHint = (customer: Customer) => {
    const phone = customer.primary_phone ?? customer.phones[0]?.value;
    if (phone) return `手机尾号 ${phone.replace(/\D/g, '').slice(-4)}`;
    if (customer.kjgx_customer_no) return `个险编号 ${customer.kjgx_customer_no}`;
    return `CRM 编号尾号 ${customer.id.slice(-8)}`;
  };

  return (
    <section aria-label="活动名单" className={`${card} space-y-4 p-4 sm:p-5`}>
      <header className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="text-[16px] font-semibold">活动名单</h2>
        <p className={muted}>
          {campaign.members.length} 人 · {campaign.members.filter((member) => member.attendance?.outcome === 'attended').length} 人到场
        </p>
      </header>
      <form className="flex items-end gap-2" onSubmit={(event) => void search(event)}>
        <label className={`${formLabel} flex-1`}>
          查找 CRM 客户
          <input type="search" className={`${inputCls} min-w-0 w-full`} placeholder="姓名或手机号" value={query} disabled={busy}
            onChange={(e) => {
              searchGeneration.current += 1;
              setQuery(e.target.value);
              setSearching(false);
              setResults(undefined);
              setSearchError('');
            }} />
        </label>
        <button type="submit" className={btn} disabled={busy || searching || !query.trim()}>
          <Search size={14} aria-hidden="true" /> 搜索
        </button>
      </form>
      {searching && <p role="status" className={muted}>正在查找客户…</p>}
      {searchError && <ErrorNotice>{searchError}</ErrorNotice>}
      {results?.truncated && <p className={muted}>搜索结果已截断，请输入更完整的姓名或号码。</p>}
      {results && candidates.length === 0 && <p className={muted}>没有可加入的客户。</p>}
      {candidates.length > 0 && (
        <ul className="divide-y divide-[var(--card-border)] rounded-md border border-[var(--card-border)]">
          {candidates.map((customer) => (
            <li key={customer.id} className="flex flex-wrap items-center justify-between gap-2 p-2.5">
              <span className="min-w-0 break-words text-[13px]">
                <strong>{customer.name}</strong> <span className={muted}>· {identityHint(customer)}</span>
              </span>
              <button type="button" className={btn} disabled={busy}
                aria-label={`选择客户 ${customer.name}，${identityHint(customer)}`}
                onClick={() => setMemberSelection({ id: customer.id, name: customer.name })}>
                选择
              </button>
            </li>
          ))}
        </ul>
      )}
      {memberSelection && (
        <MemberEditor key={`${memberSelection.id}-${memberSelection.existing?.updated_at ?? ''}`} selection={memberSelection}
          busy={busy} latest={latestMember || undefined} onUseLatest={editMember}
          onCancel={() => setMemberSelection(null)} onSave={(fields) => {
            const selection = memberSelection;
            void onSaveMember(selection, fields).then((saved) => {
              if (saved) setMemberSelection((current) => current === selection ? null : current);
            });
          }} />
      )}
      {campaign.members.length === 0 && <p className={muted}>名单为空。</p>}
      <ul className="divide-y divide-[var(--card-border)]">
        {campaign.members.map((member) => (
          <li key={member.id} className="flex flex-col gap-2 py-3 sm:flex-row sm:items-start sm:justify-between">
            <div className="min-w-0 space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <button type="button" className="crm-link" onClick={()=>onCustomer(member.customer_id)}>{member.customer_name}</button>
                <span className={badgeCls()} title="跟进阶段">{STAGE_LABEL[member.stage]}</span>
              </div>
              {member.round2_notes && <p className={muted}>顾问判断 · {member.round2_notes}</p>}
              {Boolean(member.attendance_history?.length) && <details className={muted}><summary>出席更正记录</summary>{(member.attendance_history??[]).map(h=><p key={h.id}>{fmtDateTime(h.occurred_at)} · {h.previous_outcome ? ATTENDANCE_LABEL[h.previous_outcome]+' → ':''}{ATTENDANCE_LABEL[h.outcome]} · {h.recorded_by_actor}{h.correction_reason?' · '+h.correction_reason:''}</p>)}</details>}
              {member.reviews?.map(r=><p key={r.interaction_id} className={muted}>{[r.quote,r.judgment,r.followup_id?'已关联原待办':''].filter(Boolean).join(' · ')}</p>)}
              {member.invite_result && <p className={`${muted} whitespace-pre-wrap break-words`}>邀约 · {member.invite_result}</p>}
              <div className={`${muted} flex flex-wrap items-center gap-2`}>
                <span>出席</span>
                <span className={badgeCls(member.attendance?.outcome === 'attended' ? 'success' : 'neutral')}>
                  {member.attendance ? ATTENDANCE_LABEL[member.attendance.outcome] : '未登记'}
                </span>
                {member.attendance && <time dateTime={member.attendance.occurred_at}>{fmtDateTime(member.attendance.occurred_at)}</time>}
              </div>
            </div>
            <div className="flex shrink-0 flex-wrap items-center gap-1.5" aria-label={`${member.customer_name}的名单操作`}>
              <button type="button" className={btn} disabled={busy} aria-label={`编辑 ${member.customer_name} 的邀约`}
                onClick={() => editMember(member)}>编辑邀约</button>
              <button type="button" className={btn} onClick={()=>setReview(member.id)}>记会后沟通</button>
              {(['attended', 'not_attended'] as const).map((outcome) => (
                <button key={outcome} type="button" className={btn} disabled={busy || member.attendance?.outcome === outcome}
                  aria-label={`将 ${member.customer_name} 标为${ATTENDANCE_LABEL[outcome]}`}
                  onClick={() => {if(member.attendance){setReason('');setCorrecting({member,outcome});}else onAttendance(member,outcome);}}>
                  {outcome === 'attended' ? '记到场' : '记未到场'}
                </button>
              ))}
            </div>
          </li>
        ))}
      </ul>
      {correcting && <form className="crm-review" onSubmit={e=>{e.preventDefault();onAttendance(correcting.member,correcting.outcome,reason.trim());setCorrecting(null);}}>
        <label>更正 {correcting.member.customer_name} 的出席 · {ATTENDANCE_LABEL[correcting.outcome]}<input className={inputCls} required value={reason} onChange={e=>setReason(e.target.value)} placeholder="更正原因"/></label>
        <div className="crm-actions"><button type="button" className={btn} onClick={()=>setCorrecting(null)}>取消</button><button className={btnPrimary} disabled={!reason.trim()}>确认更正</button></div></form>}
      {review && campaign.members.filter(m=>m.id===review).map(m=><MemberReview key={m.id} member={m} campaignId={campaign.id} close={()=>setReview(null)} reload={reload}/>)}
    </section>
  );
}

export function CampaignsPage({
  focus,onCustomer,onToast,
  onUnauthorized,
}: {
  focus:{id:string;sequence:number} | null; onCustomer:(id:string)=>void;
  onToast: (message: string) => void;
  onUnauthorized: () => void;
}) {
  const [campaigns, setCampaigns] = useState<CampaignListItem[]>([]);
  const [selectedId, setSelectedId] = useState<string>();
  const [editor, setEditor] = useState<Editor | null>(null);
  useEffect(()=>{if(focus){setSelectedId(focus.id);setEditor(null);}},[focus]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [listError, setListError] = useState('');
  const [actionError, setActionError] = useState('');
  const loadGeneration = useRef(0);
  const isMutating = useRef(false);
  const busy = loading || saving;
  const ordered = [...campaigns].sort((a, b) => (b.event_date ?? b.created_at).localeCompare(a.event_date ?? a.created_at));
  const [archiveQuery,setArchiveQuery]=useState('');
  const campaign = ordered.find((item) => item.id === selectedId) ?? ordered[0];
  const latestEdit = editor?.kind === 'edit' ? campaigns.find((item) => item.id === editor.campaign.id) : undefined;
  const isOutdated = editor?.kind === 'edit' && latestEdit !== undefined && latestEdit.updated_at !== editor.campaign.updated_at;

  const load = useCallback(async () => {
    const generation = ++loadGeneration.current;
    setLoading(true);
    setListError('');
    try {
      const data = await api.getCampaigns();
      if (generation === loadGeneration.current) setCampaigns(data);
    } catch (err) {
      if (generation !== loadGeneration.current) return;
      if (err instanceof ApiUnauthorizedError) onUnauthorized();
      else setListError(errorMessage(err));
    } finally {
      if (generation === loadGeneration.current) setLoading(false);
    }
  }, [onUnauthorized]);

  useEffect(() => {
    void load();
    return () => { loadGeneration.current += 1; };
  }, [load]);

  const mutate = async (action: () => Promise<void>, message: string, onError?: (err: unknown) => void) => {
    if (busy || isMutating.current) return false;
    isMutating.current = true;
    setSaving(true);
    setActionError('');
    try {
      await action();
      onToast(message);
      await load();
      return true;
    } catch (err) {
      if (err instanceof ApiUnauthorizedError) {
        onUnauthorized();
        return false;
      }
      setActionError(errorMessage(err));
      onError?.(err);
      await load();
      return false;
    } finally {
      isMutating.current = false;
      setSaving(false);
    }
  };

  const saveCampaign = (fields: CampaignFields) => {
    if (!editor || !fields.name.trim() || isOutdated) return;
    const values = {
      name: fields.name.trim(),
      source_name: fields.source_name.trim() || null,
      event_date: fields.event_date ? new Date(fields.event_date).toISOString() : null,
      status: fields.status,
      notes: fields.notes.trim() ? fields.notes : null,
      ...(String(fields.status)==='cancelled'?{cancellation_reason:fields.cancellation_reason.trim(),cancellation_source:fields.cancellation_source.trim()}:{}),
    };
    const created = editor.kind === 'create' ? editor.pending ?? { request_id: editor.requestId, ...values } : null;

    void mutate(async () => {
      if (created) {
        const result = await api.createCampaign(created);
        setCampaigns((previous) => previous.some((item) => item.id === result.id)
          ? previous.map((item) => item.id === result.id ? { ...item, ...result } : item)
          : [...previous, { ...result, members: [] }]);
        setSelectedId(result.id);
      } else if (editor.kind === 'edit') {
        const initial = toFields(editor.campaign);
        const result = await api.updateCampaign(editor.campaign.id, {
          expected_updated_at: editor.campaign.updated_at,
          ...(changesBoundCalendar(editor,fields) ? {sync_destination:fields.sync_destination} : {}),
          ...(fields.name !== initial.name ? { name: values.name } : {}),
          ...(fields.source_name !== initial.source_name ? { source_name: values.source_name } : {}),
          ...(fields.event_date !== initial.event_date ? { event_date: values.event_date } : {}),
          ...(String(fields.status)==='cancelled'?{cancellation_reason:fields.cancellation_reason.trim(),cancellation_source:fields.cancellation_source.trim()}:{}),
          ...(fields.status !== initial.status ? { status: values.status } : {}),
          ...(fields.notes !== initial.notes ? { notes: values.notes } : {}),
        });
        setCampaigns((previous) => previous.map((item) => item.id === result.id ? { ...item, ...result } : item));
      }
      setEditor(null);
    }, editor.kind === 'create' ? '平台会已创建' : '平台会已更新', (err) => {
      if (editor.kind === 'create' && created && (!(err instanceof ApiRequestError) || err.status >= 500)) {
        setEditor({ ...editor, pending: created });
      }
    });
  };

  const saveMember = (campaignId: string, selection: MemberSelection, fields: MemberFields) => {
    const existing = selection.existing;
    const result = fields.invite_result.trim() || null;
    return mutate(async () => {
      const updated = await api.saveCampaignMember(campaignId, {
        customer_id: selection.id,
        expected_updated_at: existing?.updated_at ?? null,
        ...(!existing || existing.stage !== fields.stage ? { stage: fields.stage } : {}),
        ...(!existing || (existing.invite_result ?? '') !== fields.invite_result ? { invite_result: result } : {}),
      });
      setCampaigns((previous) => previous.map((item) => {
        if (item.id !== campaignId) return item;
        const before = item.members.find((member) => member.customer_id === selection.id);
        const after = { ...before, ...updated, customer_name: selection.name };
        return {
          ...item,
          members: before ? item.members.map((member) => member.id === after.id ? after : member) : [...item.members, after],
        };
      }));
    }, existing ? '邀约已保存' : '客户已加入名单');
  };

  const recordAttendance = (campaignId: string, member: Member, outcome: CampaignAttendance['outcome'],reason?:string) => {
    void mutate(async () => {
      const attendance = await api.saveCampaignAttendance(campaignId, member.customer_id, {
        outcome,
        previous_attendance_id: member.attendance?.id ?? null,
        ...(reason?{correction_reason:reason}:{}),
      });
      setCampaigns((previous) => previous.map((item) => item.id === campaignId
        ? { ...item, members: item.members.map((row) => row.id === member.id ? { ...row, attendance } : row) }
        : item));
    }, `${member.customer_name} · ${ATTENDANCE_LABEL[outcome]}`);
  };

  return (
    <div className="mx-auto max-w-7xl space-y-4 px-3.5 py-4 sm:px-6 sm:py-6">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-[18px] font-semibold">平台会</h1>
        <div className="flex flex-wrap gap-2">
          <button type="button" className={btn} disabled={busy} onClick={() => void load()}>
            <RefreshCw size={14} aria-hidden="true" /> 刷新
          </button>
          <button type="button" className={btnPrimary} disabled={busy || !!editor}
            onClick={() => {
              setActionError('');
              setEditor({ kind: 'create', requestId: crypto.randomUUID() });
            }}>
            <Plus size={15} aria-hidden="true" /> 新建平台会
          </button>
        </div>
      </header>
      {loading && <p role="status" className={muted}>正在读取平台会…</p>}
      {listError && <ErrorNotice>{`读取平台会失败：${listError}`}</ErrorNotice>}
      {actionError && <ErrorNotice>{actionError}</ErrorNotice>}
      <div className="grid items-start gap-4 md:grid-cols-[15rem_minmax(0,1fr)]">
        <aside aria-label="平台会档案列表" className={`${card} p-2`}>
          {!loading && !listError && ordered.length === 0 && <p className={`${muted} p-2`}>暂无平台会。</p>}
          <input className={inputCls} aria-label="查找活动名称或日期" placeholder="按名称或日期查找" value={archiveQuery} onChange={e=>setArchiveQuery(e.target.value)}/>
          <ul className="space-y-1">
            {ordered.filter(c=>[c.name,c.event_date?.slice(0,10)].join(' ').includes(archiveQuery.trim())).map((item) => (
              <li key={item.id}>
                <button type="button" aria-current={campaign?.id === item.id ? 'true' : undefined} disabled={busy || !!editor}
                  className={`flex w-full min-w-0 flex-col gap-1 rounded-md px-3 py-2.5 text-left text-[13px] disabled:cursor-default ${
                    campaign?.id === item.id ? 'bg-[var(--primary-soft-bg)] text-[color:var(--primary-soft-fg)]' : 'hover:bg-[var(--hover)]'
                  }`}
                  onClick={() => { setSelectedId(item.id); setActionError(''); }}>
                  <span className="break-words font-medium">{item.name}</span>
                  <span>{STATUS_LABEL[item.status]}{item.event_date ? ` · ${fmtDateTime(item.event_date)}` : ''}</span>
                </button>
              </li>
            ))}
          </ul>
        </aside>
        <div className="min-w-0 space-y-4">
          {editor ? (
            <CampaignEditor key={editor.kind === 'create' ? editor.requestId : `${editor.campaign.id}:${editor.campaign.updated_at}`}
              editor={editor} busy={busy} isOutdated={isOutdated} onSubmit={saveCampaign}
              onCancel={() => { setEditor(null); setActionError(''); }}
              onUseLatest={() => {
                if (latestEdit) setEditor({ kind: 'edit', campaign: latestEdit });
                setActionError('');
              }} />
          ) : campaign && (
            <>
              <section className={`${card} space-y-3 p-4 sm:p-5`} aria-label="活动档案">
                <header className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <h2 className="min-w-0 break-words text-[16px] font-semibold">{campaign.name}</h2>
                      <span className={badgeCls()}>{STATUS_LABEL[campaign.status]}</span>
                    </div>
                    <p className={`${muted} break-words`}>
                      {campaign.event_date ? fmtDateTime(campaign.event_date) : '时间待定'}
                      {campaign.source_name ? ` · ${campaign.source_name}` : ''}
                    </p>
                  </div>
                  <button type="button" className={btn} disabled={busy}
                    onClick={() => { setActionError(''); setEditor({ kind: 'edit', campaign }); }}>编辑活动</button>
                </header>
                <div className="space-y-1 border-t border-[var(--card-border)] pt-3">
                  <CampaignBinding key={campaign.id} campaign={campaign} onChanged={load}/>
                  <h3 className="text-[13px] font-medium">活动备注与复盘</h3>
                  <p className={`${muted} whitespace-pre-wrap break-words`}>{campaign.notes || '暂无记录。'}</p>
                </div>
              </section>
              <CampaignRoster key={campaign.id} campaign={campaign} busy={busy || !!listError} onUnauthorized={onUnauthorized}
                onSaveMember={(selection, fields) => saveMember(campaign.id, selection, fields)}
                onCustomer={onCustomer} reload={load} onAttendance={(member, outcome,reason) => recordAttendance(campaign.id, member, outcome,reason)} />
            </>
          )}
        </div>
      </div>
    </div>
  );
}
