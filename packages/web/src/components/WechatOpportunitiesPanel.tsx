import {
  WECHAT_UPDATE_KIND_LABELS,
  formatEmptyGroupEventTitle,
  formatOpportunityCampaignNotes,
  type WechatAllowedSender,
  type WechatGroupMember,
  type WechatGroupSession,
  type WechatOpportunity,
  type WechatOpportunityStatus,
} from '@insurance-crm/shared';
import {
  AlertTriangle,
  CheckCircle2,
  ExternalLink,
  MessageSquare,
  RefreshCw,
  RotateCcw,
  Sparkles,
  XCircle,
} from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiUnauthorizedError, api } from '../api.js';
import { beijingTime, dateFromForm } from '../lib/campaign-workflow.js';
import { pushToast } from '../lib/toast-bus.js';
import { btn, btnGhost, btnPrimary, inputCls, selectCls } from '../lib/ui.js';

export interface WechatStatus {
  configured: boolean;
  doctor: { ok: boolean; checks: Array<{ name: string; ok: boolean; detail?: string }>; error?: string };
  watched_group_count: number;
  pending_opportunity_count: number;
  providers: Array<{ id: string; label: string }>;
  default_provider: string | null;
  google_calendar_enabled: boolean;
  last_auto_scan_at?: string | null;
  last_auto_scan_error?: string | null;
}

const cardCls = 'min-w-0 rounded-xl border border-[var(--card-border)] bg-[var(--card)] p-3.5 sm:p-4';
const mutedCls = 'text-[12.5px] text-[color:var(--muted-foreground)]';

const STATUS_TABS: Array<{ id: WechatOpportunityStatus; label: string }> = [
  { id: 'pending_review', label: '待审核' },
  { id: 'promoted', label: '已建场' },
  { id: 'dismissed', label: '已忽略' },
];

function MetaFact({ label, value }: { label: string; value: string | null }) {
  return (
    <span className="inline-flex items-baseline gap-1">
      <span className="text-[color:var(--muted-foreground)]">{label}</span>
      <span className={value ? 'text-[var(--foreground)]' : 'text-[color:var(--muted-foreground)]'}>
        {value ?? '待核'}
      </span>
    </span>
  );
}

export function WechatReviewList({
  revision = 0,
  onToast,
  onChanged,
  onUnauthorized,
  onPromoted,
  onOpenCampaign,
  onOpenWechatSettings,
  onPendingCountChange,
}: {
  revision?: number;
  onToast: (message: string) => void;
  onChanged?: () => void;
  onUnauthorized?: () => void;
  onPromoted?: (campaignId: string) => void;
  onOpenCampaign?: (campaignId: string) => void;
  onOpenWechatSettings?: () => void;
  onPendingCountChange?: (count: number) => void;
}) {
  const [status, setStatus] = useState<WechatStatus | null>(null);
  const [tab, setTab] = useState<WechatOpportunityStatus>('pending_review');
  const [opportunities, setOpportunities] = useState<WechatOpportunity[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [submittingId, setSubmittingId] = useState<string | null>(null);

  // Lightweight promote <dialog> state
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [promotingOpp, setPromotingOpp] = useState<WechatOpportunity | null>(null);
  const [promoteRequestId, setPromoteRequestId] = useState('');
  const [promoteName, setPromoteName] = useState('');
  const [promoteDate, setPromoteDate] = useState('');
  const [promoteLocation, setPromoteLocation] = useState('');
  const [promoteNotes, setPromoteNotes] = useState('');
  const [includeMatched, setIncludeMatched] = useState(true);
  const [syncCalendar, setSyncCalendar] = useState(false);
  const [dialogError, setDialogError] = useState('');

  const loadAll = useCallback(async (targetTab: WechatOpportunityStatus) => {
    setLoading(true);
    try {
      const [st, oppRes] = await Promise.all([
        api.getWechatStatus(),
        api.getWechatOpportunities(targetTab),
      ]);
      setStatus(st);
      setOpportunities(oppRes.opportunities);
      onPendingCountChange?.(st.pending_opportunity_count);
      setError('');
    } catch (err) {
      if (err instanceof ApiUnauthorizedError) {
        onUnauthorized?.();
        return;
      }
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [onPendingCountChange, onUnauthorized]);

  useEffect(() => {
    void loadAll(tab);
  }, [tab, revision, loadAll]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (promotingOpp) {
      if (!dialog.open) dialog.showModal();
    } else if (dialog.open) {
      dialog.close();
    }
  }, [promotingOpp]);

  const openPromoteDialog = (opp: WechatOpportunity) => {
    setDialogError('');
    setPromotingOpp(opp);
    setPromoteRequestId(crypto.randomUUID());
    setPromoteName(opp.title);
    setPromoteDate(beijingTime(opp.event_date).replace(' ', 'T'));
    setPromoteLocation(opp.location ?? '');
    setPromoteNotes(formatOpportunityCampaignNotes(opp));
    const matchedCount = (opp.matched_customers ?? []).length;
    setIncludeMatched(matchedCount > 0 && matchedCount <= 10);
    // Client-first calendar rule (insurance-ops-spec v1.6.3 / D-034):
    // Client activities default to NOT adding a calendar event on discovery.
    setSyncCalendar(opp.category === 'training' && Boolean(status?.google_calendar_enabled && opp.event_date));
  };

  const closePromoteDialog = () => {
    if (submittingId) return;
    setPromotingOpp(null);
    setDialogError('');
  };

  const handlePromote = async (opp: WechatOpportunity) => {
    if (submittingId || !promoteName.trim()) return;
    let eventDateIso: string | null = null;
    try {
      eventDateIso = dateFromForm(promoteDate);
    } catch (err) {
      setDialogError(err instanceof Error ? err.message : String(err));
      return;
    }

    const matched = opp.matched_customers ?? [];
    const customerIds = matched.length > 0 && matched.length <= 10 && includeMatched
      ? matched.map((c) => c.id)
      : [];

    setSubmittingId(opp.id);
    setDialogError('');
    try {
      const res = await api.promoteWechatOpportunity(opp.id, {
        request_id: promoteRequestId,
        name: promoteName.trim(),
        event_date: eventDateIso,
        location: promoteLocation.trim() || null,
        notes: promoteNotes.trim() || null,
        customer_ids: customerIds,
        sync_google_calendar: syncCalendar,
      });
      setPromotingOpp(null);
      const msg = res.calendar_warning
        ? `已建场「${res.campaign_name}」（${res.members_added} 位初筛客户）。${res.calendar_warning}`
        : `已建场「${res.campaign_name}」${res.members_added > 0 ? `，带入 ${res.members_added} 位初筛客户` : ''}${res.calendar_sync_status === 'synced' ? '，并同步 Google 工作日历' : ''}。`;
      onToast(msg);
      await loadAll(tab);
      onPromoted?.(res.campaign_id);
    } catch (err) {
      if (err instanceof ApiUnauthorizedError) {
        onUnauthorized?.();
        return;
      }
      setDialogError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmittingId(null);
    }
  };

  const handleRestore = async (opp: WechatOpportunity) => {
    if (submittingId) return;
    setSubmittingId(opp.id);
    setError('');
    try {
      await api.restoreWechatOpportunity(opp.id);
      await loadAll(tab);
      onChanged?.();
      pushToast({ text: `已恢复待审核：${opp.title}`, durationMs: 3200 });
    } catch (err) {
      if (err instanceof ApiUnauthorizedError) {
        onUnauthorized?.();
        return;
      }
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmittingId(null);
    }
  };

  const handleDismiss = async (opp: WechatOpportunity) => {
    if (submittingId) return;
    setSubmittingId(opp.id);
    setError('');
    try {
      await api.dismissWechatOpportunity(opp.id);
      await loadAll(tab);
      onChanged?.();
      pushToast({
        id: `wechat-dismiss:${opp.id}`,
        text: `已忽略：${opp.title}`,
        durationMs: 6000,
        undoLabel: '撤销',
        undoDescription: `撤销忽略 ${opp.title}`,
        onUndo: () => {
          void api.restoreWechatOpportunity(opp.id)
            .then(async () => {
              await loadAll(tab);
              onChanged?.();
              pushToast({ text: `已恢复待审核：${opp.title}`, durationMs: 3200 });
            })
            .catch((err) => {
              if (err instanceof ApiUnauthorizedError) {
                onUnauthorized?.();
                return;
              }
              pushToast({
                text: `撤销失败：${opp.title}`,
                note: err instanceof Error ? err.message : String(err),
                durationMs: 6000,
              });
            });
        },
      });
    } catch (err) {
      if (err instanceof ApiUnauthorizedError) {
        onUnauthorized?.();
        return;
      }
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmittingId(null);
    }
  };

  const runtimeUnhealthy = Boolean(status && (!status.configured || !status.doctor.ok));
  const promotingMatched = promotingOpp?.matched_customers ?? [];

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5" role="tablist" aria-label="群活动状态筛选">
          {STATUS_TABS.map((t) => (
            <button
              key={t.id}
              type="button"
              role="tab"
              aria-selected={tab === t.id}
              className={tab === t.id ? btnPrimary : btn}
              onClick={() => setTab(t.id)}
            >
              {t.label}
              {t.id === 'pending_review' && status && status.pending_opportunity_count > 0
                ? ` (${status.pending_opportunity_count})`
                : ''}
            </button>
          ))}
        </div>
        <button type="button" className={btnGhost} onClick={() => void loadAll(tab)} disabled={loading}>
          <RefreshCw size={13} aria-hidden /> 刷新
        </button>
      </div>

      {(error || runtimeUnhealthy) && (
        <p role="alert" className="inbox-alert text-[12.5px]">
          {error || (status?.configured
            ? `微信运行时异常 · ${status.doctor.error ?? '请检查连接'}`
            : '微信运行时未配置')}
          {onOpenWechatSettings && (
            <button type="button" className="crm-link" onClick={onOpenWechatSettings}>
              前往微信群设置
            </button>
          )}
        </p>
      )}

      {loading ? (
        <p role="status" className="inbox-empty">正在读取群活动…</p>
      ) : opportunities.length === 0 ? (
        <p className="inbox-empty">
          {tab === 'pending_review' && (status?.watched_group_count ?? 0) === 0 ? (
            <>
              尚未启用监听群。
              {onOpenWechatSettings && (
                <button type="button" className="crm-link ml-1" onClick={onOpenWechatSettings}>
                  前往「设置 → 微信群发现」勾选监听群
                </button>
              )}
            </>
          ) : tab === 'pending_review' ? '暂无待审核的微信群活动' : '当前分类暂无记录'}
        </p>
      ) : (
        <div className="space-y-2.5">
          {opportunities.map((opp) => {
            const sourceGroupNames =
              opp.source_groups.length > 0
                ? [...new Set(opp.source_groups.map((g) => g.chat_name))].join('、')
                : opp.chat_name;
            const isChangeAlert = opp.update_kind !== 'new_event';
            const feeOrQuota = [opp.fee_or_ticket, opp.quota_note].filter(Boolean).join(' / ') || null;
            const matchLine = [
              opp.audience_criteria ? `门槛：${opp.audience_criteria}` : null,
              opp.matched_customer_count > 0 ? `CRM 匹配 ${opp.matched_customer_count} 位` : null,
            ].filter(Boolean).join(' · ');

            return (
              <article key={opp.id} className={`${cardCls} space-y-2`}>
                {/* Line 1: Title + max 1-2 actionable flags + right actions */}
                <header className="flex flex-wrap items-start justify-between gap-2">
                  <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                    <h3 className="text-[14px] font-semibold leading-snug">{opp.title}</h3>
                    {isChangeAlert && (
                      <span className="inline-flex items-center gap-1 rounded border border-red-400/50 bg-red-50 px-1.5 py-0.5 text-[11.5px] font-medium text-red-800 dark:bg-red-950/40 dark:text-red-200">
                        <AlertTriangle size={11} aria-hidden /> {WECHAT_UPDATE_KIND_LABELS[opp.update_kind]}
                      </span>
                    )}
                    {opp.has_key_image && (
                      <span className="inline-flex items-center gap-1 rounded border border-amber-400/50 bg-amber-50 px-1.5 py-0.5 text-[11.5px] font-medium text-amber-800 dark:bg-amber-950/40 dark:text-amber-200">
                        ⚠️ 有海报
                      </span>
                    )}
                    {opp.category === 'training' && (
                      <span className="rounded bg-[var(--secondary)] px-1.5 py-0.5 text-[11.5px] text-[color:var(--muted-foreground)]">
                        培训
                      </span>
                    )}
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    {isChangeAlert && opp.related_campaign_id && onOpenCampaign && (
                      <button type="button" className={btn} onClick={() => onOpenCampaign(opp.related_campaign_id!)}>
                        <ExternalLink size={13} aria-hidden /> 原场次
                      </button>
                    )}
                    {opp.status === 'pending_review' && (
                      <>
                        <button
                          type="button"
                          className={btnPrimary}
                          disabled={Boolean(submittingId)}
                          onClick={() => openPromoteDialog(opp)}
                        >
                          建场
                        </button>
                        <button
                          type="button"
                          className={btn}
                          disabled={Boolean(submittingId)}
                          onClick={() => void handleDismiss(opp)}
                        >
                          <XCircle size={13} aria-hidden /> 忽略
                        </button>
                      </>
                    )}
                    {opp.status === 'promoted' && opp.promoted_campaign_id && onOpenCampaign && (
                      <button type="button" className={btn} onClick={() => onOpenCampaign(opp.promoted_campaign_id!)}>
                        <ExternalLink size={13} aria-hidden /> 打开平台会
                      </button>
                    )}
                    {opp.status === 'dismissed' && (
                      <button
                        type="button"
                        className={btn}
                        disabled={Boolean(submittingId)}
                        onClick={() => void handleRestore(opp)}
                      >
                        <RotateCcw size={13} aria-hidden /> 恢复
                      </button>
                    )}
                  </div>
                </header>

                {/* Line 2: 4 key facts in one compact line */}
                <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[12px]">
                  <MetaFact label="时间" value={opp.event_date ? beijingTime(opp.event_date) : null} />
                  <span aria-hidden className="text-[color:var(--muted-foreground)]">·</span>
                  <MetaFact label="截止" value={opp.registration_deadline ? beijingTime(opp.registration_deadline) : null} />
                  <span aria-hidden className="text-[color:var(--muted-foreground)]">·</span>
                  <MetaFact label="地点" value={opp.location} />
                  <span aria-hidden className="text-[color:var(--muted-foreground)]">·</span>
                  <MetaFact label="费用/名额" value={feeOrQuota} />
                </div>

                {/* Line 3: concise summary + audience/match line */}
                <div className="space-y-0.5">
                  <p className="text-[13px] leading-snug">{opp.summary}</p>
                  {matchLine && <p className={mutedCls}>{matchLine}</p>}
                </div>

                {/* Line 4: muted source group + collapsed original details */}
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px] text-[color:var(--muted-foreground)]">
                  <span className="inline-flex items-center gap-1">
                    <MessageSquare size={11} aria-hidden />
                    {sourceGroupNames}
                  </span>
                  <details className="min-w-0">
                    <summary className="cursor-pointer select-none hover:text-[var(--foreground)]">
                      查看群原文与核对细节
                    </summary>
                    <div className="mt-2 space-y-1.5 rounded-md border border-[var(--card-border)] bg-[var(--secondary)] p-2.5 text-[12px] text-[var(--foreground)]">
                      {opp.checkin_time && <p><span className="text-[color:var(--muted-foreground)]">签到：</span>{opp.checkin_time}</p>}
                      {opp.required_materials && <p><span className="text-[color:var(--muted-foreground)]">携带材料：</span>{opp.required_materials}</p>}
                      {opp.has_key_image && (
                        <p className="text-[color:var(--muted-foreground)]">
                          含关键配图，如需解码海报细节可发原图给 Muse 核对。
                        </p>
                      )}
                      {opp.action_steps.length > 0 && (
                        <ul className="list-disc space-y-0.5 pl-4">
                          {opp.action_steps.map((step, i) => <li key={i}>{step}</li>)}
                        </ul>
                      )}
                      {opp.source_excerpt && (
                        <p className="whitespace-pre-wrap break-words rounded bg-[var(--card)] p-2 text-[11.5px] text-[color:var(--muted-foreground)]">
                          {opp.source_excerpt}
                        </p>
                      )}
                    </div>
                  </details>
                </div>
              </article>
            );
          })}
        </div>
      )}

      {/* Lightweight native <dialog> promote modal */}
      <dialog
        ref={dialogRef}
        aria-labelledby="wechat-promote-title"
        className="w-[min(520px,calc(100vw-24px))] rounded-xl border border-[var(--card-border)] bg-[var(--card)] p-0 text-[var(--foreground)] shadow-xl backdrop:bg-black/40"
        onCancel={(e) => {
          e.preventDefault();
          closePromoteDialog();
        }}
        onClick={(e) => {
          if (e.target === dialogRef.current) closePromoteDialog();
        }}
      >
        {promotingOpp && (
          <form
            className="space-y-4 p-4 sm:p-5"
            onSubmit={(e) => {
              e.preventDefault();
              void handlePromote(promotingOpp);
            }}
          >
            <header className="space-y-0.5">
              <h2 id="wechat-promote-title" className="text-[15px] font-semibold">建场确认</h2>
              <p className={mutedCls}>不会自动向客户发消息</p>
            </header>

            <div className="grid gap-3">
              <label className="grid gap-1 text-[12.5px] font-medium">
                活动名称
                <input
                  required
                  className={inputCls}
                  value={promoteName}
                  onChange={(e) => setPromoteName(e.target.value)}
                />
              </label>
              <label className="grid gap-1 text-[12.5px] font-medium">
                活动时间（北京时间）
                <input
                  type="datetime-local"
                  className={inputCls}
                  value={promoteDate}
                  onChange={(e) => setPromoteDate(e.target.value)}
                />
              </label>
              <label className="grid gap-1 text-[12.5px] font-medium">
                活动地点
                <input
                  className={inputCls}
                  value={promoteLocation}
                  onChange={(e) => setPromoteLocation(e.target.value)}
                />
              </label>
              <label className="grid gap-1 text-[12.5px] font-medium">
                备注
                <textarea
                  className={`${inputCls} h-auto min-h-20 resize-y py-2`}
                  value={promoteNotes}
                  onChange={(e) => setPromoteNotes(e.target.value)}
                />
              </label>
            </div>

            {promotingMatched.length > 0 && promotingMatched.length <= 10 && (
              <label className="flex items-center gap-2 text-[12.5px]">
                <input
                  type="checkbox"
                  checked={includeMatched}
                  onChange={(e) => setIncludeMatched(e.target.checked)}
                />
                同时带入已匹配的 {promotingMatched.length} 位初筛客户
              </label>
            )}
            {promotingMatched.length > 10 && (
              <p className={mutedCls}>
                当前匹配 {promotingMatched.length} 位客户，建场后将直接打开平台会名单按条件筛客。
              </p>
            )}

            {promotingOpp.category !== 'training' ? (
              <div className="space-y-1 text-[12px]">
                <p className={mutedCls}>客户活动默认仅在 CRM 建场、暂不写日历（客户确认后再同步）。</p>
                {status?.google_calendar_enabled && (
                  <label className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      checked={syncCalendar}
                      onChange={(e) => setSyncCalendar(e.target.checked)}
                    />
                    例外：同时建空场排期板（<code>{formatEmptyGroupEventTitle(promoteName || promotingOpp.title)}</code>）
                  </label>
                )}
              </div>
            ) : (
              status?.google_calendar_enabled && (
                <label className="flex items-center gap-2 text-[12.5px]">
                  <input
                    type="checkbox"
                    checked={syncCalendar}
                    onChange={(e) => setSyncCalendar(e.target.checked)}
                  />
                  内部培训：同步至 Google「工作 💼」日历
                </label>
              )
            )}

            {dialogError && (
              <p role="alert" className="rounded-md border border-[var(--error-border)] bg-[var(--error-bg)] px-3 py-2 text-[12.5px] text-[color:var(--error)]">
                {dialogError}
              </p>
            )}

            <div className="flex flex-wrap justify-end gap-2">
              <button
                type="button"
                className={btn}
                disabled={submittingId === promotingOpp.id}
                onClick={closePromoteDialog}
              >
                取消
              </button>
              <button
                type="submit"
                className={btnPrimary}
                disabled={submittingId === promotingOpp.id || !promoteName.trim()}
              >
                <CheckCircle2 size={14} aria-hidden />
                {submittingId === promotingOpp.id ? '建场中…' : '确认建场'}
              </button>
            </div>
          </form>
        )}
      </dialog>
    </div>
  );
}

export function WechatSettingsPanel({
  active,
  onToast,
  onUnauthorized,
  onOpenWechatInbox,
}: {
  active: boolean;
  onToast?: (message: string) => void;
  onUnauthorized?: () => void;
  onOpenWechatInbox?: () => void;
}) {
  const [status, setStatus] = useState<WechatStatus | null>(null);
  const [groups, setGroups] = useState<WechatGroupSession[]>([]);
  const [groupsError, setGroupsError] = useState('');
  const [togglingGroup, setTogglingGroup] = useState('');
  const [editingSendersChat, setEditingSendersChat] = useState<string | null>(null);
  const [membersByChat, setMembersByChat] = useState<Record<string, WechatGroupMember[]>>({});
  const [membersLoadingChat, setMembersLoadingChat] = useState<string | null>(null);
  const [membersError, setMembersError] = useState('');
  const [senderSearch, setSenderSearch] = useState('');
  const [draftSenders, setDraftSenders] = useState<WechatAllowedSender[]>([]);
  const [savingSenders, setSavingSenders] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [lookbackHours, setLookbackHours] = useState(72);
  const [selectedProvider, setSelectedProvider] = useState('');
  const [scanSummary, setScanSummary] = useState('');
  const [error, setError] = useState('');

  const loadStatus = useCallback(async () => {
    try {
      const st = await api.getWechatStatus();
      setStatus(st);
      setSelectedProvider((prev) => prev || st.default_provider || '');
      setError('');
    } catch (err) {
      if (err instanceof ApiUnauthorizedError) {
        onUnauthorized?.();
        return;
      }
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [onUnauthorized]);

  const loadGroups = useCallback(async () => {
    try {
      const res = await api.getWechatGroups();
      setGroups(res.groups);
      setGroupsError(res.error ?? '');
    } catch (err) {
      if (err instanceof ApiUnauthorizedError) {
        onUnauthorized?.();
        return;
      }
      setGroupsError(err instanceof Error ? err.message : String(err));
    }
  }, [onUnauthorized]);

  useEffect(() => {
    if (!active) return;
    void loadStatus();
    void loadGroups();
  }, [active, loadStatus, loadGroups]);

  const handleToggleGroup = async (group: WechatGroupSession) => {
    if (togglingGroup) return;
    setTogglingGroup(group.chat_username);
    try {
      await api.setWechatWatchedGroup(group.chat_username, {
        chat_name: group.chat_name,
        enabled: !group.enabled,
      });
      if (group.enabled && editingSendersChat === group.chat_username) {
        setEditingSendersChat(null);
      }
      await Promise.all([loadGroups(), loadStatus()]);
      onToast?.(!group.enabled ? `已加入监听白名单：${group.chat_name}` : `已移出监听白名单：${group.chat_name}`);
    } catch (err) {
      if (err instanceof ApiUnauthorizedError) {
        onUnauthorized?.();
        return;
      }
      setGroupsError(err instanceof Error ? err.message : String(err));
    } finally {
      setTogglingGroup('');
    }
  };

  const openSenderPicker = async (group: WechatGroupSession) => {
    if (editingSendersChat === group.chat_username) {
      setEditingSendersChat(null);
      setMembersError('');
      return;
    }
    setEditingSendersChat(group.chat_username);
    setDraftSenders(group.allowed_senders ?? []);
    setSenderSearch('');
    setMembersError('');
    if (!membersByChat[group.chat_username]) {
      setMembersLoadingChat(group.chat_username);
      try {
        const res = await api.getWechatGroupMembers(group.chat_username);
        if (res.error) setMembersError(res.error);
        setMembersByChat((prev) => ({ ...prev, [group.chat_username]: res.members }));
      } catch (err) {
        if (err instanceof ApiUnauthorizedError) {
          onUnauthorized?.();
          return;
        }
        setMembersError(err instanceof Error ? err.message : String(err));
      } finally {
        setMembersLoadingChat(null);
      }
    }
  };

  const toggleDraftSender = (member: WechatGroupMember) => {
    setDraftSenders((prev) => {
      if (prev.some((s) => s.username === member.username)) {
        return prev.filter((s) => s.username !== member.username);
      }
      return [...prev, { username: member.username, display_name: member.display || member.username }];
    });
  };

  const handleSaveSenders = async (group: WechatGroupSession, nextSenders: WechatAllowedSender[]) => {
    if (savingSenders) return;
    setSavingSenders(true);
    setMembersError('');
    try {
      await api.setWechatWatchedGroup(group.chat_username, {
        chat_name: group.chat_name,
        enabled: group.enabled,
        allowed_senders: nextSenders,
      });
      setEditingSendersChat(null);
      await Promise.all([loadGroups(), loadStatus()]);
      onToast?.(
        nextSenders.length > 0
          ? `已保存「${group.chat_name}」通知来源人白名单（${nextSenders.length} 位）`
          : `已清空「${group.chat_name}」发送人限制（监听全部成员）`,
      );
    } catch (err) {
      if (err instanceof ApiUnauthorizedError) {
        onUnauthorized?.();
        return;
      }
      setMembersError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingSenders(false);
    }
  };

  const handleScan = async () => {
    if (scanning) return;
    setScanning(true);
    setError('');
    setScanSummary('');
    try {
      const res = await api.scanWechatGroups({
        lookback_hours: lookbackHours,
        provider: selectedProvider || undefined,
      });
      const summary = `已扫描 ${res.scanned_groups.length} 个白名单群：新增 ${res.new_opportunities} 条待审机会，跳过重复 ${res.skipped_duplicates} 条。${res.warnings.length ? ` 提示：${res.warnings.join('；')}` : ''}`;
      setScanSummary(summary);
      onToast?.(`扫描完成，新增 ${res.new_opportunities} 条待审机会`);
      await loadStatus();
    } catch (err) {
      if (err instanceof ApiUnauthorizedError) {
        onUnauthorized?.();
        return;
      }
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setScanning(false);
    }
  };

  const isHealthy = Boolean(status?.configured && status.doctor.ok);

  return (
    <section className="crm-settings-group" aria-labelledby="settings-wechat-panel">
      <h2 id="settings-wechat-panel">微信群活动发现（weixin-runtime · 只读）</h2>

      <div className="crm-settings-row flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2 text-[13px]">
          <span
            className="inline-block h-2.5 w-2.5 rounded-full"
            style={{ backgroundColor: isHealthy ? 'var(--success, #16a34a)' : 'var(--warning, #d97706)' }}
            aria-hidden
          />
          <span className="font-medium">
            {status ? (isHealthy ? '在线（只读）' : status.configured ? '异常' : '未配置') : '正在检查连接…'}
          </span>
          {status && (
            <span className={mutedCls}>
              · 已监听 {status.watched_group_count} 个业务群 · 待审核 {status.pending_opportunity_count} 条
            </span>
          )}
        </div>
        {status && status.pending_opportunity_count > 0 && onOpenWechatInbox && (
          <button type="button" className={btn} onClick={onOpenWechatInbox}>
            前往待核对处理 ({status.pending_opportunity_count})
          </button>
        )}
      </div>

      <div className="crm-settings-row space-y-2">
        <div className="flex flex-wrap items-center gap-2">
          <select
            aria-label="扫描时间范围"
            className={`${selectCls} w-auto`}
            value={lookbackHours}
            onChange={(e) => setLookbackHours(Number(e.target.value))}
            disabled={scanning}
          >
            <option value={24}>最近 24 小时</option>
            <option value={72}>最近 3 天</option>
            <option value={168}>最近 7 天</option>
          </select>
          {status && status.providers.length > 0 && (
            <select
              aria-label="抽取模型"
              className={`${selectCls} w-auto`}
              value={selectedProvider}
              onChange={(e) => setSelectedProvider(e.target.value)}
              disabled={scanning}
            >
              {status.providers.map((p) => (
                <option key={p.id} value={p.id}>{p.label}</option>
              ))}
            </select>
          )}
          <button
            type="button"
            className={btnPrimary}
            disabled={scanning || !isHealthy || (status?.watched_group_count ?? 0) === 0}
            onClick={() => void handleScan()}
          >
            <Sparkles size={14} aria-hidden /> {scanning ? '扫描分析中…' : '立即扫描微信群'}
          </button>
        </div>
        {status?.last_auto_scan_error && (
          <p role="alert" className="text-[12.5px] text-[color:var(--error)]">
            最近一次后台自动扫描异常：{status.last_auto_scan_error}
          </p>
        )}
        {scanSummary && <p role="status" className="text-[12.5px] break-words">{scanSummary}</p>}
        {error && (
          <p role="alert" className="text-[12.5px] text-[color:var(--error)]">{error}</p>
        )}
      </div>

      <div className="crm-settings-row space-y-2">
        <div className="flex items-center justify-between gap-2">
          <strong className="text-[13px]">监听群白名单 · 仅允许群聊 @chatroom</strong>
          <button type="button" className={btnGhost} onClick={() => void loadGroups()}>
            <RefreshCw size={13} aria-hidden /> 刷新群列表
          </button>
        </div>
        {groupsError && (
          <p role="alert" className="text-[12.5px] text-[color:var(--error)]">{groupsError}</p>
        )}
        {groups.length === 0 ? (
          <p className={mutedCls}>暂无可用微信群会话。</p>
        ) : (
          <ul className="space-y-2">
            {groups.map((g) => {
              const allowed = g.allowed_senders ?? [];
              const isEditing = editingSendersChat === g.chat_username;
              const rawMembers = membersByChat[g.chat_username] ?? [];
              const draftSet = new Set(draftSenders.map((s) => s.username));
              const q = senderSearch.trim().toLowerCase();
              const visibleMembers = rawMembers
                .filter((m) =>
                  !q ||
                  [m.display, m.contact_display, m.group_nickname, m.username]
                    .some((field) => field.toLowerCase().includes(q)),
                )
                .sort(
                  (a, b) =>
                    Number(draftSet.has(b.username)) - Number(draftSet.has(a.username)) ||
                    Number(b.is_owner) - Number(a.is_owner) ||
                    a.display.localeCompare(b.display, 'zh-CN'),
                );

              return (
                <li
                  key={g.chat_username}
                  className="space-y-2 rounded-md border border-[var(--card-border)] bg-[var(--card)] px-3 py-2 text-[13px]"
                >
                  <div className="flex items-center justify-between gap-2">
                    <label className="flex min-w-0 cursor-pointer items-center gap-2">
                      <input
                        type="checkbox"
                        checked={g.enabled}
                        disabled={Boolean(togglingGroup)}
                        onChange={() => void handleToggleGroup(g)}
                      />
                      <span className="truncate font-medium" title={g.chat_name}>{g.chat_name}</span>
                    </label>
                    <span className="shrink-0 text-[11.5px] text-[color:var(--muted-foreground)]">
                      {g.last_scanned_at ? `上次 ${beijingTime(g.last_scanned_at)}` : g.last_time ?? ''}
                    </span>
                  </div>

                  {g.enabled && (
                    <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--card-border)] pt-2 text-[12px]">
                      <span className={mutedCls}>
                        {allowed.length > 0
                          ? `通知来源人：仅监听 ${allowed.map((s) => s.display_name).join('、')}（${allowed.length} 位）`
                          : '通知来源人：全部群成员（建议限定固定内勤/管理员）'}
                      </span>
                      <button
                        type="button"
                        className={btnGhost}
                        onClick={() => void openSenderPicker(g)}
                      >
                        {isEditing ? '收起' : '管理发送人'}
                      </button>
                    </div>
                  )}

                  {g.enabled && isEditing && (
                    <div className="space-y-2 rounded-md border border-[var(--card-border)] bg-[var(--secondary)] p-2.5 text-[12px]">
                      <input
                        type="search"
                        className={inputCls}
                        placeholder="搜索群成员姓名或微信号"
                        aria-label="搜索群成员姓名或微信号"
                        value={senderSearch}
                        onChange={(e) => setSenderSearch(e.target.value)}
                      />
                      {membersError && (
                        <p role="alert" className="text-[12px] text-[color:var(--error)]">{membersError}</p>
                      )}
                      {membersLoadingChat === g.chat_username ? (
                        <p role="status" className={mutedCls}>正在读取群成员…</p>
                      ) : visibleMembers.length === 0 ? (
                        <p className={mutedCls}>未找到匹配的群成员。</p>
                      ) : (
                        <ul className="max-h-48 space-y-1 overflow-auto pr-1">
                          {visibleMembers.map((m) => (
                            <li
                              key={m.username}
                              className="flex items-center justify-between gap-2 rounded bg-[var(--card)] px-2 py-1"
                            >
                              <label className="flex min-w-0 cursor-pointer items-center gap-2">
                                <input
                                  type="checkbox"
                                  checked={draftSet.has(m.username)}
                                  onChange={() => toggleDraftSender(m)}
                                />
                                <span className="truncate font-medium">{m.display}</span>
                                {m.is_owner && (
                                  <span className="shrink-0 rounded bg-[var(--secondary)] px-1 py-0.5 text-[11px] text-[color:var(--muted-foreground)]">
                                    群主
                                  </span>
                                )}
                              </label>
                              <span className="shrink-0 text-[11px] text-[color:var(--muted-foreground)]">
                                {m.username}
                              </span>
                            </li>
                          ))}
                        </ul>
                      )}
                      <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
                        <button
                          type="button"
                          className={btnGhost}
                          disabled={savingSenders}
                          onClick={() => setEditingSendersChat(null)}
                        >
                          取消
                        </button>
                        <button
                          type="button"
                          className={btn}
                          disabled={savingSenders}
                          onClick={() => void handleSaveSenders(g, [])}
                        >
                          清空限制（全部成员）
                        </button>
                        <button
                          type="button"
                          className={btnPrimary}
                          disabled={savingSenders}
                          onClick={() => void handleSaveSenders(g, draftSenders)}
                        >
                          {savingSenders ? '保存中…' : `保存发送人白名单（${draftSenders.length}）`}
                        </button>
                      </div>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
        <p className="crm-settings-meta">
          仅只读扫描白名单业务群（配置固定发送人后先按成员白名单前置过滤再抽取）并跨群去重；客户活动默认仅在 CRM 建场、不自动加日历，请前往「待核对 → 群活动」审阅。
        </p>
      </div>
    </section>
  );
}
