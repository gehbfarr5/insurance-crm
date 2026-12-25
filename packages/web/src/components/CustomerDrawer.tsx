import { TaskPanel } from './TaskPanel.js';
import { PreCallBrief } from './PreCallBrief.js';
import { WechatTouchDialog } from './WechatTouchDialog.js';
import { TaskSchedule, TaskSource } from './TaskSchedule.js';
import { changeCrmTask } from '../lib/task-actions.js';
import { activeTasks, beijingTime, outcomeLabel, replySlot } from '../lib/campaign-workflow.js';
import { plannedTime, taskPriorities } from '../lib/task-workflow.js';
import { LockKeyhole } from 'lucide-react';
import { conflictsWithPreference, phoneRestriction } from '@insurance-crm/shared';
import { replies, type Reply } from '../lib/call-queue.js';
import {
  type Customer,
  type DeskCustomer,
  type Followup,
  type Interaction,
  type WechatTouchScenario,
  RAPPORT_TAGS,
} from '@insurance-crm/shared';
import { Calendar, Check, ChevronLeft, ChevronRight, Contact, Copy, MoreHorizontal, Pencil, Phone, Star, Trash2 } from 'lucide-react';
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { ProfileDraft } from '../lib/profile-draft.js';
import { type IcloudPreviewItem, type Customer360Response, type SyncStatusResponse, ApiRequestError, api } from '../api.js';
import { useDialogControl } from '../lib/dialog.js';
import {
  buildInfoCard,
  CHANNEL_LABEL,
  copyText,
  fmtDateTime,
  fmtMoney,
  fmtShortDate,
  OUTCOME_LABEL,
  OUTCOME_TONE,
  RAPPORT_LABEL,
  RAPPORT_TONE,
} from '../lib/format.js';
import { dismissToast, pushToast } from '../lib/toast-bus.js';
import { stateLabel } from '../lib/connection-status.js';
import type { KjgxState } from '../lib/kjgx.js';
import { badgeCls, btn, btnPrimary, inputCls, selectCls } from '../lib/ui.js';
import { CallSummary, DialLink, DeskRegistration, type QuickOutcome } from './DeskTable.js';
import type { PersonRef } from './CustomerPicker.js';
import { CallTimeEditor } from './CallTimeEditor.js';
import { ChannelConflict } from './TaskSchedule.js';
import { ageLabel } from '@insurance-crm/shared';
import { customerNumber } from '../lib/customer-identity.js';
import { EditCustomerDialog } from './EditCustomerDialog.js';

export type { ProfileDraft } from '../lib/profile-draft.js';

const NOTE_KINDS: ReadonlyArray<{
  value: string;
  label: string;
  channel: Interaction['channel'];
  outcome: Interaction['outcome'];
}> = [
  { value: 'note', label: '仅备注', channel: 'other', outcome: 'followed_up' },
  { value: 'wechat', label: '微信沟通', channel: 'wechat', outcome: 'followed_up' },
  { value: 'visit', label: '当面沟通', channel: 'in_person_visit', outcome: 'followed_up' },
  { value: 'policy_review', label: '保单检视', channel: 'policy_review', outcome: 'followed_up' },
];

type TimelineItem =
  | { kind: 'interaction'; ts: number; dateStr: string; data: Interaction }
  | { kind: 'followup'; ts: number; dateStr: string; data: Followup };

function PropertyRow({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex min-h-9 items-start justify-between gap-3 rounded-md px-2.5 py-2 text-[13px] transition-colors hover:bg-[var(--hover)]">
      <dt className="w-24 shrink-0 text-[12px] text-[color:var(--muted-foreground)]">{label}</dt>
      <dd className="tnum min-w-0 flex-1 text-right font-[440] text-[color:var(--foreground)] break-words">
        {children}
      </dd>
    </div>
  );
}

function wasRejected(error: unknown) {
  return error instanceof ApiRequestError && error.status >= 400 && error.status < 500 && error.status !== 408;
}

export type ProfileTab = 'overview' | 'policies' | 'campaigns' | 'calls' | 'tasks';

export function CustomerDrawer({
  customer, drafts, standalone = false, initialDetail, initialTab, onTab,
  open, pointer,
  onClose,
  previous, next, onQuick,
  onDial,
  onUpdateField,
  onDeleteCustomer,
  sync,
  kjgxState,
  onToast,
  onChanged,
  refreshSignal = 0, onOpenMemo, onCalendar, onOpenTask, onCampaign,
}: {
  customer: DeskCustomer | null;
  open: boolean;
  pointer: boolean;
  drafts: Map<string, ProfileDraft>;
  standalone?: boolean;
  initialDetail?: Customer360Response;
  initialTab: ProfileTab;
  onTab: (tab: ProfileTab) => void;
  onClose: () => void;
  previous?:()=>void; next?:()=>void;
  onQuick: (c: DeskCustomer, o?: QuickOutcome) => void;
  onDial: (c: DeskCustomer) => boolean;
  onUpdateField?: (
    c: DeskCustomer,
    patch: Partial<Pick<Customer, 'rapport_tag' | 'visit_priority' | 'next_followup_at'>>,
    successText?: string,
  ) => void;
  onDeleteCustomer?: (c: DeskCustomer) => void;
  sync: SyncStatusResponse | null;
  kjgxState: KjgxState;
  onToast: (msg: string) => void;
  onChanged: () => void;
  refreshSignal?: number; onOpenMemo:(c:PersonRef)=>void; onCalendar:()=>void; onOpenTask?:(id:string)=>void; onCampaign:(id:string)=>void;
}) {
  const [asideWidth, setAsideWidth] = useState(391);
  const [rescheduling,setRescheduling]=useState<string>();
  const taskLock=useRef(false);
  const [taskTitle,setTaskTitle]=useState<string|null>(null);
  const [detailTab, selectTab] = useState<ProfileTab>(initialTab);
  const setDetailTab = (tab: ProfileTab) => { selectTab(tab); onTab(tab); };
  const profile = useRef<HTMLDivElement>(null);
  const tabPanel = useRef<HTMLDivElement>(null);
  const tabPanelId = useId();
  const tabId = (tab: ProfileTab) => tabPanelId + '-' + tab;
  function tabProps(tab: ProfileTab) {
    return {
      id: tabId(tab), role: 'tab', className: 'ac-detail-tab',
      'aria-selected': detailTab === tab, 'aria-controls': tabPanelId,
      tabIndex: detailTab === tab ? 0 : -1,
      onClick: (event: React.MouseEvent<HTMLButtonElement>) => {
        const target = event.currentTarget;
        target.focus({ preventScroll: true });
        setDetailTab(tab);
        if (tabPanel.current) tabPanel.current.scrollTop = 0;
        if (window.matchMedia('(max-width: 960px)').matches) {
          target.scrollIntoView({block:'start', inline:'nearest'});
        } else {
          target.scrollIntoView({block:'nearest', inline:'nearest'});
        }
      },
    };
  }
  function navigateTabs(event: React.KeyboardEvent<HTMLDivElement>) {
    if (event.altKey || event.ctrlKey || event.metaKey || event.nativeEvent.isComposing) return;
    const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role=tab]')];
    const index = buttons.findIndex(button => button === event.target);
    if (index < 0) return;
    const next = { Home:0, End:buttons.length-1, ArrowLeft:(index+buttons.length-1)%buttons.length,
      ArrowRight:(index+1)%buttons.length }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    buttons[next]?.click();
  }
  const [moreOpen, setMoreOpen] = useState(false);
  const close = onClose;
  const menu = useRef<HTMLDivElement>(null);
  const moreButton = useRef<HTMLButtonElement>(null);
  const [focusTask, setFocusTask] = useState<string | null>(null);
  const receiptToast = 'profile-receipt:' + customer?.id;
  function notifyReceipt(message: string) {
    if (customer) pushToast({ id: receiptToast, text: customer.name + ' · ' + message, durationMs: 3200 });
  }
  function showTask(id: string) {
    // A just-resolved receipt must not cover the linked task on a short screen.
    dismissToast(receiptToast);
    setDetailTab('tasks');
    setFocusTask(id);
  }
  useLayoutEffect(() => {
    if (!focusTask || detailTab !== 'tasks') return;
    const row = document.getElementById('followup-' + focusTask);
    if (row) {
      row.focus({ preventScroll: true });
      row.scrollIntoView({ block: 'center' });
    } else {
      onToast('没有找到关联待办，请刷新档案后核对。');
    }
    setFocusTask(null);
  }, [focusTask, detailTab, onToast]);
  const titleId = useId();
  const [detail, setDetail] = useState<Customer360Response | null>(null);
  const [detailError, setDetailError] = useState('');
  const customerId = customer?.id;
  useLayoutEffect(() => {
    if (open && customerId && !pointer && !document.querySelector('dialog[open]')) {
      profile.current?.focus({preventScroll:true});
    }
  }, [customerId, open, pointer]);
  const draft = useMemo(() => {
    const id = customerId ?? '';
    return drafts.get(id) ?? new ProfileDraft(drafts, id);
  }, [customerId, drafts]);
  const fields = useSyncExternalStore(draft.subscribe, draft.snapshot, draft.snapshot);
  const note = fields.get('note');
  const noteKind = note?.kind ?? 'note';
  const noteText = note?.text ?? '';
  const noteAwaitingReceipt = Boolean(note?.requestId);
  const [editingCall, setEditingCall] = useState<string | null>(null);
  const [working, setBusy] = useState(false);
  const busy = working || [...fields.values()].some(field => field.sending);

  async function submitAnnotation(interactionId: string) {
    if (!customer || busy) return;
    const key = `call:${interactionId}` as const;
    const request = draft.begin(key);
    if (!request) return;
    let written = false;
    try {
      const text = request.text.trim();
      const res = await api.annotateCall(interactionId, request.requestId, text, customer.id);
      written = true;
      const refreshed = await api.getCustomer360(customer.id, interactionId);
      if (refreshed.customer.id !== customer.id || !refreshed.interaction_annotations?.some(a =>
        a.id === res.id && a.interaction_id === interactionId && a.text === text
      )) throw new Error('原通话补充尚未读回，请用原编号重试。');
      draft.finish(key, request, 'saved');
      setEditingCall(null);
      setDetail(refreshed);
      onChanged();
      notifyReceipt('已在原通话读回补充');
    } catch (error) {
      draft.finish(key, request, !written && wasRejected(error) ? 'rejected' : 'uncertain');
      notifyReceipt(error instanceof Error ? error.message : String(error));
    }
  }
  const [tick, setTick] = useState(0);
  const [copied, setCopied] = useState(false);
  const [contactPreview,setContactPreview] = useState<IcloudPreviewItem | null>(null);
  const [editOpen, setEditOpen] = useState(false);
  const [wechatTouch, setWechatTouch] = useState<{ scenario?: WechatTouchScenario } | null>(null);
  const [pendingDeleteIds, setPendingDeleteIds] = useState<Set<string>>(() => new Set());
  const [historyBusy, setHistoryBusy] = useState(false);

  const [campaigns,setCampaigns]=useState<Awaited<ReturnType<typeof api.getCampaigns>>>();
  const [campaignError,setCampaignError]=useState('');
  useEffect(()=>{
    if(!open || !customerId) return;
    let active=true;
    setCampaigns(undefined);setCampaignError('');
    api.getCampaigns().then(rows=>{if(active)setCampaigns(rows.filter(c=>c.members.some(m=>m.customer_id===customerId)));})
      .catch((e: Error)=>{if(active)setCampaignError(e.message);});
    return ()=>{active=false;};
  },[customerId,open,refreshSignal]);

  useEffect(() => {
    setDetail(null);
    setDetailError('');
    setEditingCall(null);
    setCopied(false);
    setContactPreview(null);
    setEditOpen(false);
    setWechatTouch(null);
    setMoreOpen(false);
    selectTab(initialTab);
    setPendingDeleteIds(new Set());
    setHistoryBusy(false);
  }, [customerId]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.isComposing || e.keyCode === 229 || e.defaultPrevented ||
          document.querySelector('dialog[open]') || moreButton.current?.closest('[inert]')) return;
      e.preventDefault();
      if (moreOpen) {
        setMoreOpen(false);
        moreButton.current?.focus({ preventScroll: true });
        return;
      }
      close();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, moreOpen, close]);

  useEffect(() => {
    if (!moreOpen) return;
    const outside = (e: Event) => {
      if (e.target instanceof Node && !menu.current?.contains(e.target)) setMoreOpen(false);
    };
    const back = (event: Event) => {
      if (event.defaultPrevented || document.querySelector('dialog[open]') || menu.current?.closest('[inert]')) return;
      event.preventDefault();
      setMoreOpen(false);
      moreButton.current?.focus({ preventScroll: true });
    };
    window.addEventListener('crm:back', back);
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('focusin', outside, true);
    return () => {
      window.removeEventListener('crm:back', back);
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('focusin', outside, true);
    };
  }, [moreOpen]);

  const startResizeAside = (e: React.MouseEvent) => {
    e.preventDefault();
    const startX = e.clientX;
    const startW = asideWidth;
    const onMove = (ev: MouseEvent) => setAsideWidth(Math.min(480, Math.max(300, startW + (ev.clientX - startX))));
    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  useEffect(() => {
    if (!open || !customerId) return;
    // Direct navigation already read the entire profile to resolve the row.
    if (initialDetail && tick === 0) {
      setDetail(initialDetail);
      setDetailError('');
      return;
    }
    const controller = new AbortController();
    setDetailError('');
    api.getCustomer360(customerId, undefined, controller.signal)
      .then(d => {
        if (controller.signal.aborted) return;
        if (d.customer.id !== customerId) throw new Error('客户资料不匹配');
        setDetail(d);
      })
      .catch((err: unknown) => {
        if (!controller.signal.aborted) setDetailError(err instanceof Error ? err.message : String(err));
      });
    return () => controller.abort();
  }, [open, customerId, tick, refreshSignal, initialDetail]);

  const copyCard = useCallback(async () => {
    if (!detail || !customer) return;
    const ok = await copyText(buildInfoCard(detail, customer.age));
    setCopied(ok);
    onToast(ok ? '完整信息卡已复制，可直接发给 MUSE' : '复制失败，请重试');
    if (ok) setTimeout(() => setCopied(false), 2000);
  }, [detail, customer, onToast]);

  const writeContacts = async () => {
    if (!customer) return;
    setBusy(true);
    try {
      const rows = await api.previewIcloudSync({customer_id:customer.id});
      if (rows.length !== 1 || rows[0]!.customer_id !== customer.id) throw new Error('无法核对原联系人');
      setContactPreview(rows[0]!);
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const saveNote = async () => {
    if (!customer || busy) return;
    const request = draft.begin('note');
    if (!request) return;
    const kind = NOTE_KINDS.find(k => k.value === request.kind) ?? NOTE_KINDS[0]!;
    try {
      const { interaction } = await api.logInteraction(customer.id, {
        request_id: request.requestId,
        crm_only: true,
        channel: kind.channel,
        outcome: kind.outcome,
        summary: request.text.trim(),
      });
      if (interaction.customer_id !== customer.id) throw new Error('回执客户不匹配');
      draft.finish('note', request, 'saved');
      setTick(t => t + 1);
      onChanged();
      notifyReceipt('已保存沟通记录');
    } catch (err) {
      draft.finish('note', request, wasRejected(err) ? 'rejected' : 'uncertain');
      notifyReceipt(!request.retry && wasRejected(err) && err instanceof Error ? err.message : '尚未收到保存回执，可以用原编号重试。');
    }
  };

  const handleDeleteInteraction = (it: Interaction) => {
    setPendingDeleteIds((prev) => new Set(prev).add(it.id));
    pushToast({
      text: `即将删除「${OUTCOME_LABEL[it.outcome] ?? it.outcome}」记录`,
      durationMs: 5000,
      onUndo: () => {
        setPendingDeleteIds((prev) => {
          const next = new Set(prev);
          next.delete(it.id);
          return next;
        });
      },
      onExpire: () => {
        void api
          .deleteInteraction(it.id)
          .then(() => {
            setTick((t) => t + 1);
            onChanged();
          })
          .catch((err) => {
            setPendingDeleteIds((prev) => {
              const next = new Set(prev);
              next.delete(it.id);
              return next;
            });
            onToast(err instanceof Error ? err.message : '删除失败');
          });
      },
    });
  };

  const timeline = useMemo<TimelineItem[]>(() => {
    if (!detail) return [];
    const items: TimelineItem[] = [];
    for (const it of detail.interactions) {
      if(detailTab==='tasks')continue;
      if (pendingDeleteIds.has(it.id)) continue;
      items.push({
        kind: 'interaction',
        ts: Date.parse(it.occurred_at) || 0,
        dateStr: it.occurred_at,
        data: it,
      });
    }
    for (const fu of detail.followups) {
      if(detailTab==='calls')continue;
      const refDate = fu.completed_at ?? fu.due_at ?? fu.created_at;
      items.push({
        kind: 'followup',
        ts: Date.parse(refDate) || 0,
        dateStr: refDate,
        data: fu,
      });
    }
    return items.sort((a, b) => b.ts - a.ts);
  }, [detail, pendingDeleteIds,detailTab]);

  async function loadOlderInteractions() {
    if (!customerId || !detail || historyBusy || !detail.interactions_truncated) return;
    setHistoryBusy(true);
    try {
      const older = await api.getCustomer360(customerId, undefined, undefined, detail.interactions.length, 20);
      if (older.customer.id !== customerId) throw new Error('客户资料不匹配');
      setDetail(previous => {
        if (!previous || previous.customer.id !== customerId) return previous;
        const seen = new Set(previous.interactions.map(row => row.id));
        return {
          ...previous,
          interactions: [...previous.interactions, ...older.interactions.filter(row => !seen.has(row.id))],
          interactions_total: older.interactions_total,
          interactions_truncated: older.interactions_truncated,
        };
      });
    } catch (error) {
      onToast(error instanceof Error ? error.message : '更早沟通记录暂时无法读取');
    } finally {
      setHistoryBusy(false);
    }
  }

  const c = detail?.customer;
  const contactsEnabled = Boolean(sync?.contacts?.contacts_write_enabled);
  const initialTask=detail && customerId ? activeTasks(detail.followups,customerId)[0] : undefined;

  function refreshTask() {
    setTick(t=>t+1);
    onChanged();
  }
  async function changeTask(task:Followup, change:Parameters<typeof changeCrmTask>[2]){
    if(taskLock.current || busy || task.icloud_reminder_id || task.customer_id!==customer?.id)return;
    taskLock.current=true;
    setBusy(true);
    try {
      const owner=customer.name+' · 编号 '+customer.id.slice(-6);
      const updated=await changeCrmTask(task,owner,change,refreshTask);
      setDetail(previous=>previous && previous.customer.id===task.customer_id ? {...previous,
        followups:previous.followups.map(f=>f.id===updated.id && f.version<updated.version ? updated : f)} : previous);
      if(rescheduling===task.id) setFocusTask(task.id);
      setRescheduling(undefined);
    } catch(e) {onToast(e instanceof Error?e.message:'请核对待办状态');setTick(t=>t+1)}
    finally {taskLock.current=false;setBusy(false)}
  }

  if (!open || !customer) return null;

  const restriction=phoneRestriction(detail?.customer??customer);
  const contact=detail?.customer??customer;
  const contactChanged = contact.id !== customer.id || contact.name !== customer.name ||
    (contact.primary_phone ?? '') !== (customer.primary_phone ?? '');

  return (
    <>
      <div ref={profile} tabIndex={-1} className="ac-split-detail" role="region" aria-labelledby={titleId}>
        {/* Compact Action Bar (Back/Breadcrumb lives in global topbar) */}
        <header className="ac-split-topbar">
          <div className="flex min-w-0 items-center gap-2">
            {!standalone && <>
              <button className={btn} type="button" disabled={!previous || busy} aria-label="上一位客户" onClick={previous}><ChevronLeft size={15} aria-hidden="true"/></button>
              <button className={btn} type="button" disabled={!next || busy} aria-label="下一位客户" onClick={next}><ChevronRight size={15} aria-hidden="true"/></button>
            </>}
            <span className="truncate text-[13px] font-[440] text-[color:var(--foreground)]">{customer.name}</span>
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            <button type="button" className={`${btn} h-[28px]`} onClick={() => onOpenMemo({ id: customer.id, name: customer.name, phone: contactChanged ? undefined : customer.primary_phone ?? undefined })}>
              记一笔
            </button>
            <button type="button" className={`${btn} h-[28px]`} onClick={onCalendar}>
              查看空档
            </button>
            <button type="button" className={`${btnPrimary} h-[28px]`} onClick={() => onQuick(customer)}>
              <Phone className="size-3.5" aria-hidden="true" /> {restriction?'补记通话':'记通话'}
            </button>
            <div className="relative" ref={menu}>
              <button
                ref={moreButton}
                type="button"
                aria-label="更多操作"
                aria-expanded={moreOpen}
                onClick={() => setMoreOpen((v) => !v)}
                className="crm-control crm-control--ghost crm-control--icon"
              >
                <MoreHorizontal size={15} />
              </button>
              {moreOpen && (
                <div
                  className="absolute right-0 top-[calc(100%+6px)] z-40 w-48 rounded-[10px] border border-[var(--border)] bg-[var(--background)] p-1.5 shadow-xl"
                  style={{ borderWidth: '0.5px' }}
                >
                  <button
                    type="button"
                    onClick={() => { setMoreOpen(false); void copyCard(); }}
                    disabled={!detail}
                    className="flex h-8 w-full cursor-pointer items-center gap-2 rounded-md px-2 text-left text-[13px] hover:bg-[var(--hover)] disabled:opacity-40"
                  >
                    {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
                    复制完整信息卡
                  </button>
                  <button
                    type="button"
                    onClick={() => { setMoreOpen(false); void writeContacts(); }}
                    disabled={busy || !contactsEnabled}
                    title={contactsEnabled ? undefined : '通讯录写入闸门未开启'}
                    className="flex h-8 w-full cursor-pointer items-center gap-2 rounded-md px-2 text-left text-[13px] hover:bg-[var(--hover)] disabled:opacity-40"
                  >
                    <Contact className="size-3.5" />
                    写入通讯录
                  </button>
                  <button
                    type="button"
                    onClick={() => { setMoreOpen(false); setEditOpen(true); }}
                    disabled={!c}
                    className="flex h-8 w-full cursor-pointer items-center gap-2 rounded-md px-2 text-left text-[13px] hover:bg-[var(--hover)] disabled:opacity-40"
                  >
                    <Pencil className="size-3.5" />
                    编辑资料
                  </button>
                  {onDeleteCustomer && (
                    <>
                      <div className="my-1 h-[0.5px] bg-[var(--border)]" />
                      <button
                        type="button"
                        onClick={() => { setMoreOpen(false); onDeleteCustomer(customer); }}
                        className="flex h-8 w-full cursor-pointer items-center gap-2 rounded-md px-2 text-left text-[13px] text-[color:var(--error)] hover:bg-[var(--error-bg)]"
                      >
                        <Trash2 className="size-3.5" />
                        删除客户
                      </button>
                    </>
                  )}
                </div>
              )}
            </div>
          </div>
        </header>

        {detailError && <div role="alert" className="crm-error flex flex-wrap items-center gap-2 px-4 py-2 text-[13px]">
          {detail ? '未能刷新，当前为上次读取的档案' : '未读到客户档案'} · {detailError}
          <button type="button" className="crm-link" onClick={() => setTick(t => t + 1)}>重新读取</button>
        </div>}
        {/* Accordee Split Body */}
        <div className="ac-split-body">
          {/* Left Resizable Profile Column */}
          <aside className="ac-split-aside" style={{ width: asideWidth }}>
            <div
              role="separator"
              aria-orientation="vertical"
              tabIndex={0} aria-valuemin={300} aria-valuemax={480} aria-valuenow={asideWidth}
              onKeyDown={e=>{if(e.key==='ArrowLeft'||e.key==='ArrowRight'){e.preventDefault();setAsideWidth(w=>Math.min(480,Math.max(300,w+(e.key==='ArrowLeft'?-10:10))))}}}
              onMouseDown={startResizeAside}
              className="ac-split-resizer"
              title="拖动调整左栏宽度"
            />
            <div className="border-b border-[var(--card-border)] px-5 py-4" style={{ borderBottomWidth: '0.5px' }}>
              <div className="flex flex-wrap items-center gap-2">
                <h2 id={titleId} className="text-[16px] font-[440] tracking-tight">
                  {customer.name}
                </h2>
                <span className={badgeCls(RAPPORT_TONE[customer.rapport_tag] ?? 'neutral')}>
                  {RAPPORT_LABEL[customer.rapport_tag] ?? customer.rapport_tag}
                </span>
                {onUpdateField && (
                  <button
                    type="button"
                    onClick={() =>
                      onUpdateField(
                        customer,
                        { visit_priority: customer.visit_priority === 'high' ? null : 'high' },
                        customer.visit_priority === 'high' ? '已取消重点跟进' : '已设为重点跟进',
                      )
                    }
                    aria-label={customer.visit_priority === 'high' ? '取消重点跟进' : '设为重点跟进'}
                    className={`ml-auto inline-flex h-6 cursor-pointer items-center gap-1 rounded-md border px-2 text-[12px] transition-colors ${
                      customer.visit_priority === 'high'
                        ? 'border-[var(--warning-border)] bg-[var(--warning-bg)] text-[color:var(--warning)]'
                        : 'border-[var(--card-border)] bg-transparent text-[color:var(--muted-foreground)] hover:bg-[var(--hover)] hover:text-[color:var(--foreground)]'
                    }`}
                    style={{ borderWidth: '0.5px' }}
                  >
                    <Star className={`size-3 ${customer.visit_priority === 'high' ? 'fill-current' : ''}`} />
                    <span>重点</span>
                  </button>
                )}
              </div>
              <p className="tnum mt-1 text-[13px] text-[color:var(--muted-foreground)]">
                {[
                  customer.gender !== '未知' ? customer.gender : '',
                  ageLabel(contact), customerNumber(contact.id),
                  customer.total_premium ? `${fmtMoney(customer.total_premium)}（${customer.policy_total} 张）` : '',
                ]
                  .filter(Boolean)
                  .join(' · ') || '资料待补全'}
              </p>
            </div>

            <div className="flex-1 space-y-3 px-3 py-3">
              <PreCallBrief
                customer={customer}
                detail={detail}
                campaigns={campaigns}
                onWechatTouch={(scenario) => setWechatTouch({ scenario })}
              />
              <section className="v2-commit">
                <div className="flex items-center justify-between gap-1"><span className="flex items-center gap-1"><Calendar size={14}/> 下一步</span>
                  <button className={btn} onClick={()=>setTaskTitle('')}>建待办</button></div>
                {initialTask
                  ? <button type="button" className="crm-link text-left" onClick={() => showTask(initialTask.id)}>
                      {initialTask.title} · {taskPriorities[initialTask.priority]}
                      <span className="block tnum font-medium">计划 {plannedTime(initialTask.due_at,true)}</span>
                    </button>
                  : <p>{detail ? '暂无未完成的承诺' : detailError ? '待核对' : '正在读取…'}</p>}
                {initialTask && <ChannelConflict task={initialTask} restriction={restriction} busy={busy} onChange={()=>void changeTask(initialTask,{wechat:true})}/>}
                {contact.next_followup_at && <small>原手填跟进日 · {fmtShortDate(contact.next_followup_at)}</small>}
                {customer.last_call_summary && <p>上次通话 · {customer.last_call_summary}</p>}
                {contact.tags.length>0 && <small>标签 · {contact.tags.join('、')}</small>}
                <label className="flex items-center justify-between gap-2">电话偏好
                  {(() => {
                    const allContactStopped = contact.status !== 'active' || contact.tags.some(tag => ['停止联系','暂停联系','禁止联系'].includes(tag.trim()));
                    const preference = allContactStopped ? (contact.status === 'active' ? '暂停全部联系' : '客户已停用') :
                      contact.tags.includes('暂停电话') || contact.tags.some(tag => ['不再电话','请勿来电','拒绝电话'].includes(tag.trim())) ? '暂停电话' :
                      contact.tags.includes('仅微信') ? '仅微信' : '';
                    return <select className={selectCls} aria-label="电话偏好" disabled={!detail||busy||allContactStopped}
                    value={preference}
                    onChange={async e=>{
                      const value=e.target.value;
                      if(!window.confirm('确认将「'+contact.name+'」的电话偏好改为「'+(value||'清除本项偏好')+'」？其他停联限制仍然有效。'))return;
                      const tags=contact.tags.filter(tag=>!['暂停电话','仅微信'].includes(tag));
                      if(value)tags.push(value);
                      setBusy(true);
                      try{
                        await api.updateCustomer(contact.id,{expected_version:contact.version,tags,crm_only:true});
                        const fresh=await api.getCustomer360(contact.id);
                        if(fresh.customer.tags.includes('暂停电话')!==(value==='暂停电话')||fresh.customer.tags.includes('仅微信')!==(value==='仅微信'))throw new Error('电话偏好尚未核实');
                        setDetail(fresh);onToast('已核实电话偏好');onChanged();
                      }catch(e){onToast(e instanceof Error?e.message:'未能保存电话偏好');setTick(v=>v+1)}
                      finally{setBusy(false)}
                    }}>
                    <option value="">未指定</option><option value="暂停电话">暂停电话</option><option value="仅微信">仅微信</option>
                    {preference==='暂停全部联系' && <option value="暂停全部联系">暂停全部联系（需先核对停联标签）</option>}
                    {preference==='客户已停用' && <option value="客户已停用">客户已停用</option>}
                  </select>;
                  })()}
                </label>
              </section>
              <section aria-label="核心资料">
                <h3 className="px-2.5 pb-1 text-[11px] text-[color:var(--muted-foreground)]">核心资料</h3>
                <dl className="space-y-0.5">
                  <PropertyRow label="手机">
                    {restriction?<span>{restriction}</span>:contactChanged ?
                      <button type="button" className="crm-link" disabled={busy} onClick={()=>{setTick(t=>t+1);onChanged()}}>资料已变，刷新核对</button>
                      : customer.primary_phone ? (
                      <span className="inline-flex items-center justify-end gap-1.5">
                        <DialLink customer={customer} onDial={onDial} compact/>
                        <button
                          type="button"
                          aria-label="复制手机号"
                          disabled={!detail || !!detailError}
                          onClick={() =>
                            void copyText(customer.primary_phone!).then((ok) =>
                              onToast(ok ? '已复制手机号 · 尾号 '+customer.primary_phone!.slice(-4) : '复制失败'),
                            )
                          }
                          className="touch-icon-hit grid size-6 cursor-pointer place-items-center rounded text-[color:var(--muted-foreground)] hover:bg-[var(--hover)] hover:text-[color:var(--foreground)]"
                        >
                          <Copy className="size-3" />
                        </button>
                      </span>
                    ) : '—'}
                  </PropertyRow>
                  <PropertyRow label="身份证">{c?.id_no ?? customer.id_no ?? '—'}</PropertyRow>
                  <PropertyRow label="出生日期">{contact.birthday ?? '—'}</PropertyRow>
                  {contact.birthday && contact.age_override != null && <PropertyRow label="原手填估龄">{contact.age_override} 岁 · 仅供核对</PropertyRow>}
                  <PropertyRow label="居住地址">{customer.address ?? '—'}</PropertyRow>
                  <PropertyRow label="单位 / 职业">{customer.company_or_occupation ?? '—'}</PropertyRow>
                  <PropertyRow label="科技个险">
                    {customer.kjgx_customer_no ?? customer.kjgx_db_customer_id ?? '—'}
                    {(customer.kjgx_customer_no || customer.kjgx_db_customer_id) &&
                      kjgxState !== 'connected' && kjgxState !== 'checking' && (
                      <small role="status" className="block font-normal text-[color:var(--warning)]">{stateLabel[kjgxState]}</small>
                    )}
                  </PropertyRow>
                  {customer.manual_summary && (
                    <PropertyRow label="客户备注">
                      {customer.manual_summary.replace(/\[#CRM-BEGIN\][\s\S]*?\[#CRM-END\]/g, '').trim() || '—'}
                    </PropertyRow>
                  )}
                </dl>
              </section>
            </div>
          </aside>

          {/* Right Tabbed Workspace */}
          <section className="ac-split-main">
            <div className="ac-split-tabs" role="tablist" aria-label="客户详情分区" onKeyDown={navigateTabs}>
              <button type="button" {...tabProps('overview')}>
                <span>概览</span>
                <span className="tnum inline-flex h-4 items-center rounded-[4px] bg-[var(--kbd-bg)] px-1 text-[10px] text-[color:var(--link)]">
                  {detail
                    ? Math.max(
                        0,
                        (detail.interactions_total ?? detail.interactions.length) -
                          detail.interactions.filter(i => pendingDeleteIds.has(i.id)).length,
                      ) + detail.followups.length
                    : '—'}
                </span>
              </button>
              <button type="button" {...tabProps('calls')}>沟通</button>
              <button type="button" {...tabProps('tasks')}>跟进</button>
              <button type="button" {...tabProps('policies')}>
                <span>保单明细</span>
                <span className="tnum inline-flex h-4 items-center rounded-[4px] bg-[var(--kbd-bg)] px-1 text-[10px] text-[color:var(--link)]">
                  {detail ? detail.policies.length : '—'}
                </span>
              </button>
              <button type="button" {...tabProps('campaigns')}>
                <span>关联活动</span>
                <span className="tnum inline-flex h-4 items-center rounded-[4px] bg-[var(--kbd-bg)] px-1 text-[10px] text-[color:var(--link)]">
                  {campaigns ? campaigns.length : '—'}
                </span>
              </button>
            </div>

            <div ref={tabPanel} id={tabPanelId} role="tabpanel" aria-labelledby={tabId(detailTab)}
              className="ac-split-scroll" tabIndex={0}>
              {['overview','calls','tasks'].includes(detailTab) && (
                <div className="mx-auto max-w-[760px] space-y-5">
                  {detailTab==='overview'&&<div className="v2-commit">
                    <div className="flex flex-wrap justify-between gap-2"><CallSummary c={customer}/>
                      <DeskRegistration customer={customer} onQuick={onQuick} restriction={restriction}/></div>
                    {onUpdateField&&<div className="flex flex-wrap items-center gap-2">
                      <small>沟通感受</small>
                      {RAPPORT_TAGS.map(t=><button key={t} type="button" className={btn} aria-pressed={contact.rapport_tag===t}
                        onClick={()=>onUpdateField(customer,{rapport_tag:t},'已更新沟通感受')}>{RAPPORT_LABEL[t]}</button>)}
                    </div>}
                  </div>}
                  {detailTab==='tasks'&&<button className={btn} onClick={()=>setTaskTitle('回电')}>安排回电</button>}
                  {/* Quick follow-up note composer */}
                  {detailTab!=='tasks'&&<section aria-label="快捷记跟进" className="rounded-[8px] border border-[var(--card-border)] bg-[var(--card)] p-4" style={{ borderWidth: '0.5px' }}>
                    <form
                      className="space-y-2.5"
                      onSubmit={(e) => {
                        e.preventDefault();
                        void saveNote();
                      }}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[13px] font-[440] text-[color:var(--foreground)]">快捷写跟进</span>
                        <select
                          aria-label="记录类型"
                          disabled={busy || noteAwaitingReceipt}
                          value={noteKind}
                          onChange={e => draft.edit('note', noteText, e.target.value)}
                          className={`${selectCls} h-7 leading-7`}
                        >
                          {NOTE_KINDS.map((k) => (
                            <option key={k.value} value={k.value}>
                              {k.label}
                            </option>
                          ))}
                        </select>
                      </div>
                      <textarea
                        rows={2}
                        aria-label="沟通内容"
                        disabled={busy || noteAwaitingReceipt}
                        value={noteText}
                        onChange={e => draft.edit('note', e.target.value, noteKind)}
                        onKeyDown={(e) => {
                          if (!e.nativeEvent.isComposing && e.keyCode !== 229 && (e.metaKey || e.ctrlKey) && e.key === 'Enter' && noteText.trim() && !busy) {
                            e.preventDefault();
                            void saveNote();
                          }
                        }}
                        placeholder="记录沟通要点或客户反馈（Cmd/Ctrl + Enter 提交）"
                        className="crm-field !h-auto w-full resize-none py-2 leading-relaxed"
                      />
                      <div className="flex items-center justify-end gap-2">
                        <button type="submit" disabled={busy || !noteText.trim()} className={btnPrimary}>
                          {note?.sending ? '保存中…' : noteAwaitingReceipt ? '用原编号重试' : '保存跟进'}
                        </button>
                      </div>
                    </form>
                  </section>}

                  {/* Reverse-chronological Timeline */}
                  <section aria-label="跟进时间轴" className={detailTab === 'tasks' ? 'space-y-2.5 max-[960px]:pb-14' : 'space-y-2.5'}>
                    <h3 className="text-[13px] font-[440] text-[color:var(--muted-foreground)]">跟进时间轴</h3>
                    {detail && timeline.length === 0 && (
                      <p className="rounded-[8px] border border-[var(--card-border)] px-4 py-6 text-center text-[13px] text-[color:var(--muted-foreground)]" style={{ borderWidth: '0.5px' }}>
                        暂无沟通或跟进记录
                      </p>
                    )}
                    {timeline.length > 0 && (
                      <ol className="divide-y divide-[var(--card-border)] rounded-[8px] border border-[var(--card-border)] bg-[var(--card)]" style={{ borderWidth: '0.5px' }}>
                        {timeline.map((item, idx) => {
                          if (item.kind === 'interaction') {
                            const it = item.data;
                            const callKey = `call:${it.id}` as const;
                            const annotation = fields.get(callKey);
                            const editing = editingCall === it.id;
                            return (
                              <li
                                key={`it-${it.id}`}
                                className="ac-fade-in-up px-4 py-3.5"
                                style={{ animationDelay: `${Math.min(idx * 35, 180)}ms` }}
                              >
                                <div className="flex items-center justify-between gap-2">
                                  <div className="flex flex-wrap items-center gap-2">
                                    <span className={badgeCls(OUTCOME_TONE[it.outcome] ?? 'neutral')}>
                                      {it.record_kind==='member_review'?'会后沟通':it.record_kind==='customer_memo'?'客户备忘':(CHANNEL_LABEL[it.channel] ?? it.channel)+' · '+(OUTCOME_LABEL[it.outcome] ?? it.outcome)}
                                    </span>
                                    <span className="text-[12px] text-[color:var(--muted-foreground)]">
                                      {it.recorded_by_actor}
                                    </span>
                                  </div>
                                  <div className="flex items-center gap-2">
                                    <span className="tnum text-[12px] text-[color:var(--muted-foreground)]">
                                      {fmtDateTime(it.occurred_at)}
                                    </span>
                                    {it.outcome !== 'attended' && it.outcome !== 'not_attended' && it.record_kind !== 'member_review' && !detail?.call_links?.some(link=>link.interaction_id===it.id) && (
                                      <button
                                        type="button"
                                        onClick={() => handleDeleteInteraction(it)}
                                        aria-label="删除此记录"
                                        className="touch-icon-hit inline-flex h-6 shrink-0 cursor-pointer items-center gap-1 rounded px-1.5 text-[12px] text-[color:var(--muted-foreground)] transition-colors hover:bg-[var(--hover)] hover:text-[color:var(--error)]"
                                      >
                                        <Trash2 className="size-3" />
                                      </button>
                                    )}
                                  </div>
                                </div>
                                <p className="mt-1.5 whitespace-pre-wrap break-words text-[13px] leading-relaxed text-[color:var(--text-subtle)]">
                                  {it.summary}
                                </p>
                                <div className="mt-1 flex flex-wrap items-center gap-3">
                                  {detail?.call_links?.filter(l=>l.interaction_id===it.id).map(l=>{
                                    const campaign=campaigns?.find(c=>c.id===l.campaign_id);
                                    const member=campaign?.members.find(m=>m.id===l.member_id);
                                    return <button className="crm-link text-[12px]" key={l.member_id} onClick={()=>onCampaign(l.campaign_id)}>
                                      {campaign?.name??'关联活动'} · {replySlot(member,it.id,campaign?.event_date)} · {replies[l.reply as Reply]??l.reply}</button>;
                                  })}
                                  {detail?.followup_links?.filter(l=>l.interaction_id===it.id).map(l=>{
                                    const task=detail.followups.find(f=>f.id===l.followup_id);
                                    return task?<button key={l.followup_id} className="crm-link text-[12px]" onClick={()=>showTask(task.id)}>{task.title} · {plannedTime(task.due_at)} · {task.status==='done'?'已履约':task.status==='cancelled'?'已取消':'待跟进'}</button>:null;
                                  })}
                                  {it.campaign_id && <button className="crm-link text-[12px]" onClick={()=>onCampaign(it.campaign_id!)}>原活动</button>}
                                  {detail?.campaign_review_links?.filter(l=>l.interaction_id===it.id && l.followup_id).map(l=>{
                                    const f=detail.followups.find(t=>t.id===l.followup_id);
                                    return f && <button type="button" className="crm-link text-[12px]" key={f.id}
                                      onClick={() => showTask(f.id)}>原待办 · {f.title}</button>;
                                  })}
                                  {it.channel === 'phone' && <button type="button" className="crm-link text-[12px]"
                                    aria-expanded={editing} onClick={() => setEditingCall(editing ? null : it.id)}>
                                    {editing ? '收起补充' : annotation?.sending ? '保存补充中…' : annotation?.requestId ? '补充待核对' : annotation?.text ? '继续补充' : '补充原通话'}
                                  </button>}
                                </div>
                                {it.channel==='phone' && <CallTimeEditor key={it.id+it.occurred_at} row={it}
                                  linked={!!detail?.call_links?.some(l=>l.interaction_id===it.id)}
                                  onSaved={()=>{refreshTask();onToast('通话时间已更正，原时间及原因已保留')}}/>}
                                {editing && <div className="crm-review mt-2">
                                  <label>补充原通话<textarea className={inputCls} value={annotation?.text ?? ''}
                                    disabled={busy || !!annotation?.requestId} onChange={e => draft.edit(callKey, e.target.value)} /></label>
                                  <div className="crm-actions">
                                    <button className={btn} onClick={() => setEditingCall(null)}>收起</button>
                                    <button className={btnPrimary} disabled={busy || !annotation?.text.trim()} onClick={() => void submitAnnotation(it.id)}>
                                      {annotation?.sending ? '保存中…' : annotation?.requestId ? '用原编号重试' : '保存补充'}
                                    </button>
                                  </div>
                                </div>}
                                {it.attitude_note && it.attitude_note!==it.summary && <p className="mt-1 text-[12px] text-[color:var(--muted-foreground)]">顾问判断 · {it.attitude_note}</p>}
                                {detail?.interaction_annotations?.filter(a=>a.interaction_id===it.id).map(a=><p key={a.id} className="mt-1.5 rounded-md bg-[var(--surface-subtle)] px-2.5 py-1.5 text-[12px] text-[color:var(--link)]">补充 · {a.text}</p>)}
                              </li>
                            );
                          }

                          const fu = item.data;
                          return (
                            <li
                              id={'followup-'+fu.id}
                              key={`fu-${fu.id}`}
                              tabIndex={-1}
                              className="ac-fade-in-up px-4 py-3.5 focus:bg-[var(--hover)] focus:outline-2 focus:-outline-offset-2 focus:outline-[var(--foreground)]"
                              style={{ animationDelay: `${Math.min(idx * 35, 180)}ms` }}
                            >
                              <div className="flex flex-wrap items-center gap-2">
                                <span className={badgeCls(fu.status === 'done' ? 'success' : 'warning')}>
                                  待办 · {fu.status === 'done' ? '已完成' : fu.status === 'cancelled' ? '已取消' : '待跟进'}
                                </span>
                                <b data-priority={fu.priority}>{taskPriorities[fu.priority]}</b>
                                <span className="tnum text-[13px]">计划 {plannedTime(fu.due_at,true)}</span>
                              </div>
                              <p className="mt-1.5 break-words text-[13px] font-[440]">{fu.title}</p>
                              <small className="tnum text-[12px] text-[color:var(--muted-foreground)]">
                                创建 {beijingTime(fu.created_at)}{fu.completed_at && ' · 完成 '+beijingTime(fu.completed_at)}
                              </small>
                              <TaskSource task={fu}/>
                              <ChannelConflict task={fu} restriction={restriction} busy={busy} onChange={()=>void changeTask(fu,{wechat:true})}/>
                              {fu.status!=='cancelled' && (fu.icloud_reminder_id ? <div className="crm-actions">
                                <span className="workflow-sub"><LockKeyhole size={13} aria-hidden/> 关联 iCloud，需先核对原提醒才能完成、恢复或改期。
                                  {fu.sync_state==='conflict' && '原提醒与档案仍有字段差异。'}
                                </span>
                                {onOpenTask && <button type="button" className={btn} disabled={busy} onClick={()=>onOpenTask(fu.id)}>核对原提醒</button>}
                              </div> : rescheduling===fu.id ?
                                <TaskSchedule task={fu} key={fu.id+fu.version} due={fu.due_at} busy={busy} onSave={due_at=>void changeTask(fu,{due_at})}
                                  onCancel={()=>{setRescheduling(undefined);setFocusTask(fu.id)}}/> :
                                <div className="crm-actions">
                                  <button type="button" className={btn} disabled={busy}
                                    aria-label={[(fu.status==='open'?'标记完成':'恢复为未完成'),customer.name,fu.title,plannedTime(fu.due_at),taskPriorities[fu.priority]].join(' · ')}
                                    onClick={()=>void changeTask(fu,{status:fu.status==='open'?'done':'open'})}>
                                    {fu.status==='open'?'标记完成':'恢复为未完成'}
                                  </button>
                                  {fu.status==='open' && !conflictsWithPreference(fu,restriction) && <button type="button" className={btn} disabled={busy} onClick={()=>setRescheduling(fu.id)}>改期</button>}
                                  <small className="workflow-sub">仅 CRM</small>
                                </div>)}
                              {fu.notes && (
                                <p className="mt-1 whitespace-pre-wrap break-words text-[13px] text-[color:var(--muted-foreground)]">
                                  {fu.notes}
                                </p>
                              )}
                            </li>
                          );
                        })}
                      </ol>
                    )}
                    {detail?.interactions_truncated && detailTab !== 'tasks' && (
                      <button type="button" className={btn} disabled={historyBusy} onClick={() => void loadOlderInteractions()}>
                        {historyBusy ? '读取更早记录…' : `加载更早沟通记录（${detail.interactions.length}/${detail.interactions_total ?? '更多'}）`}
                      </button>
                    )}
                  </section>
                </div>
              )}

              {detailTab === 'policies' && (
                <div className="mx-auto max-w-[760px]">
                  <div className="v2-commit mb-3">
                    <p>资料来源 · {contact.premium_source||contact.source_type||'待核实'}</p>
                    <small>科技个险指标最近同步 · {contact.kjgx_metrics_synced_at?fmtDateTime(contact.kjgx_metrics_synced_at):'暂无核实时间'}</small>
                    <div className="crm-actions">{['安排保单检视','送合同','补资料'].map(t=><button key={t} className={btn} onClick={()=>setTaskTitle(t)}>{t}</button>)}</div>
                  </div>
                  {detail && detail.policies.length === 0 && (
                    <p className="rounded-[8px] border border-[var(--card-border)] px-4 py-8 text-center text-[13px] text-[color:var(--muted-foreground)]" style={{ borderWidth: '0.5px' }}>
                      暂无逐单明细。可经科技个险或获客户授权后向人工服务核实。
                    </p>
                  )}
                  {detail && detail.policies.length > 0 && (
                    <ul className="divide-y divide-[var(--card-border)] rounded-[8px] border border-[var(--card-border)] bg-[var(--card)]" style={{ borderWidth: '0.5px' }}>
                      {detail.policies.map((p, idx) => (
                        <li
                          key={p.id}
                          className="ac-fade-in-up flex items-start justify-between gap-3 px-4 py-3.5"
                          style={{ animationDelay: `${Math.min(idx * 35, 180)}ms` }}
                        >
                          <div className="min-w-0">
                            <div className="truncate text-[13px] font-[440]">{p.product_name ?? '未命名险种'}</div>
                            <div className="tnum mt-0.5 text-[12px] text-[color:var(--muted-foreground)]">
                              {p.policy_no} · {p.holder_role}
                            </div>
                          </div>
                          <div className="tnum shrink-0 text-[13px] font-[440]">{fmtMoney(p.annual_premium)}</div>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              )}

              {detailTab === 'campaigns' && (
                <div className="mx-auto max-w-[760px] space-y-2">
                  {campaignError && <p role="status" className="text-[13px] text-[color:var(--warning)]">相关活动未读到 · {campaignError}</p>}
                  {!campaignError && !campaigns && <p role="status" className="today-meta">正在读取关联活动…</p>}
                  {campaigns?.length === 0 && (
                    <p className="rounded-[8px] border border-[var(--card-border)] px-4 py-8 text-center text-[13px] text-[color:var(--muted-foreground)]" style={{ borderWidth: '0.5px' }}>
                      暂无关联活动记录
                    </p>
                  )}
                  {campaigns && campaigns.length > 0 && (
                    <ul className="divide-y divide-[var(--card-border)] rounded-[8px] border border-[var(--card-border)] bg-[var(--card)]" style={{ borderWidth: '0.5px' }}>
                      {campaigns.map((camp) => (
                        <li key={camp.id} className="flex items-center justify-between px-4 py-3">
                          <span className="text-[13px] font-[440]">{camp.name}
                            <small className="block">{beijingTime(camp.event_date)||'时间待定'} · {outcomeLabel(camp.members.find(m=>m.customer_id===customer.id)!)}</small>
                          </span>
                          <button type="button" className={btn} onClick={() => onCampaign(camp.id)}>打开活动</button>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              )}
            </div>
          </section>
        </div>
      </div>

      {taskTitle!==null && <TaskPanel onOpenTask={onOpenTask} onChanged={refreshTask} initialTitle={taskTitle} customer={{id:customer.id,name:customer.name}} onClose={()=>setTaskTitle(null)}
        onSaved={msg=>{onToast(msg);setTick(x=>x+1);onChanged()}}/>}
      {open && wechatTouch && (
        <WechatTouchDialog
          customer={{
            ...contact,
            consecutive_no_answer: customer.consecutive_no_answer,
            last_call_outcome: customer.last_call_outcome,
          }}
          detail={detail}
          initialScenario={wechatTouch.scenario}
          onClose={() => setWechatTouch(null)}
          onSaved={(msg) => {
            onToast(msg);
            setTick((x) => x + 1);
            onChanged();
          }}
        />
      )}
      {open && contactPreview && customer?.id === contactPreview.customer_id && <ConfirmContactWrite item={contactPreview}
        onClose={()=>setContactPreview(null)} onSynced={()=>{setTick(t=>t+1);onChanged()}} onToast={onToast}/>}

      <EditCustomerDialog
        customer={editOpen && c ? c : null}
        open={open && editOpen && Boolean(c)}
        onClose={() => setEditOpen(false)}
        onSave={async (patch) => {
          if (!c) return;
          await api.updateCustomer(c.id, { expected_version: c.version, ...patch });
          onToast(`已保存 ${c.name} 资料${patch.enqueue_kjgx_writeback ? '，并生成科技个险回写任务' : ''}`);
          setTick((t) => t + 1);
          onChanged();
        }}
      />
    </>
  );
}

function ConfirmContactWrite({item,onClose,onSynced,onToast}:{item:IcloudPreviewItem;onClose:()=>void;onSynced:()=>void;onToast:(s:string)=>void}) {
  const {ref,close}=useDialogControl(true,onClose);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  async function confirm() {
    if (busy) return; setBusy(true);setError('');
    try {
      const result=await api.applyIcloudSync({customer_id:item.customer_id,create_missing:true,
        approved_previews:{[item.customer_id]:item.approval_hash}});
      onSynced();
      if (result.created_conflicts.length) throw new Error('原卡有变更，请核对同步冲突');
      onToast(
        result.pushed_customers.length && result.pulled_customers.length
          ? 'iCloud 联系人已双向核对并读回'
          : result.pushed_customers.length
            ? 'iCloud 联系人已读回'
            : result.pulled_customers.length
              ? '已从 iCloud 联系人回拉最新资料'
              : '客户资料已经一致',
      );
      close();
    } catch(e) {setError(e instanceof Error?e.message:String(e));}
    finally {setBusy(false);}
  }
  return <dialog ref={ref} aria-label="预览写入 iCloud 联系人" className="crm-modal"><div className="crm-modal-inner">
    <h2>写入 iCloud 联系人</h2><p>{item.contact_link_status==='unlinked'?'新建 · 客户组':'更新原卡'} · {item.customer_name}</p>
    <p>{item.sanitized_payload.phones.join('、')}</p>
    <p>{[item.sanitized_payload.birthday,item.sanitized_payload.address,item.sanitized_payload.company].filter(Boolean).join(' · ')}</p>
    <h3>写入后的备注</h3><p className="crm-note-line">{item.planned_followup_note}</p>
    {!!item.diff.conflicts.length && <p role="status">有 {item.diff.conflicts.length} 个字段需要核对。</p>}
    {error && <p role="alert">{error}</p>}
    <div className="crm-actions"><button className={btn} onClick={close}>关闭</button>
      <button className={btnPrimary} disabled={busy || !!item.diff.conflicts.length} onClick={()=>void confirm()}>确认写入</button></div>
  </div></dialog>;
}
