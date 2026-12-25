import {
  WECHAT_CATEGORY_LABELS,
  WECHAT_REGISTRATION_TYPE_LABELS,
  WECHAT_TRIAGE_LABELS,
  WECHAT_UPDATE_KIND_LABELS,
  computeSixCriteriaChecklist,
  formatEmptyGroupEventTitle,
  formatOpportunityCampaignNotes,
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
  Settings2,
  Sparkles,
  UsersRound,
  XCircle,
} from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { ApiUnauthorizedError, api } from '../api.js';
import { beijingTime, dateFromForm } from '../lib/campaign-workflow.js';
import { badgeCls, btn, btnGhost, btnPrimary, inputCls, selectCls } from '../lib/ui.js';

interface WechatStatus {
  configured: boolean;
  doctor: { ok: boolean; checks: Array<{ name: string; ok: boolean; detail?: string }>; error?: string };
  watched_group_count: number;
  pending_opportunity_count: number;
  providers: Array<{ id: string; label: string }>;
  default_provider: string | null;
  google_calendar_enabled: boolean;
}

const cardCls = 'min-w-0 rounded-xl border border-[var(--card-border)] bg-[var(--card)] p-4';
const mutedCls = 'text-[13px] text-[color:var(--muted-foreground)]';

const STATUS_TABS: Array<{ id: WechatOpportunityStatus; label: string }> = [
  { id: 'pending_review', label: '待审核' },
  { id: 'promoted', label: '已建场' },
  { id: 'dismissed', label: '已忽略' },
];

export function WechatOpportunitiesPanel({
  active = true,
  onToast,
  onUnauthorized,
  onPromoted,
  onOpenCampaign,
  onPendingCountChange,
}: {
  active?: boolean;
  onToast: (message: string) => void;
  onUnauthorized: () => void;
  onPromoted?: (campaignId: string) => void;
  onOpenCampaign?: (campaignId: string) => void;
  onPendingCountChange?: (count: number) => void;
}) {
  const [status, setStatus] = useState<WechatStatus | null>(null);
  const [tab, setTab] = useState<WechatOpportunityStatus>('pending_review');
  const [opportunities, setOpportunities] = useState<WechatOpportunity[]>([]);
  const [groups, setGroups] = useState<WechatGroupSession[]>([]);
  const [groupsError, setGroupsError] = useState('');
  const [showGroups, setShowGroups] = useState(false);
  const [loading, setLoading] = useState(true);
  const [scanning, setScanning] = useState(false);
  const [togglingGroup, setTogglingGroup] = useState('');
  const [error, setError] = useState('');
  const [scanSummary, setScanSummary] = useState('');
  const [lookbackHours, setLookbackHours] = useState(72);
  const [selectedProvider, setSelectedProvider] = useState('');

  // Promote preview modal state (inline expandable per card)
  const [promotingId, setPromotingId] = useState<string | null>(null);
  const [promoteRequestId, setPromoteRequestId] = useState('');
  const [promoteName, setPromoteName] = useState('');
  const [promoteDate, setPromoteDate] = useState('');
  const [promoteLocation, setPromoteLocation] = useState('');
  const [promoteNotes, setPromoteNotes] = useState('');
  const [selectedCustomerIds, setSelectedCustomerIds] = useState<string[]>([]);
  const [syncCalendar, setSyncCalendar] = useState(false);
  const [submittingId, setSubmittingId] = useState<string | null>(null);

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
      setSelectedProvider((prev) => prev || st.default_provider || '');
      setError('');
    } catch (err) {
      if (err instanceof ApiUnauthorizedError) {
        onUnauthorized();
        return;
      }
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [onPendingCountChange, onUnauthorized]);

  const loadGroups = useCallback(async () => {
    try {
      const res = await api.getWechatGroups();
      setGroups(res.groups);
      setGroupsError(res.error ?? '');
    } catch (err) {
      if (err instanceof ApiUnauthorizedError) {
        onUnauthorized();
        return;
      }
      setGroupsError(err instanceof Error ? err.message : String(err));
    }
  }, [onUnauthorized]);

  useEffect(() => {
    if (!active) return;
    void loadAll(tab);
  }, [active, tab, loadAll]);

  useEffect(() => {
    if (showGroups && active) {
      void loadGroups();
    }
  }, [showGroups, active, loadGroups]);

  const handleToggleGroup = async (group: WechatGroupSession) => {
    if (togglingGroup) return;
    setTogglingGroup(group.chat_username);
    try {
      await api.setWechatWatchedGroup(group.chat_username, {
        chat_name: group.chat_name,
        enabled: !group.enabled,
      });
      await Promise.all([loadGroups(), loadAll(tab)]);
      onToast(!group.enabled ? `已加入监听白名单：${group.chat_name}` : `已移出监听白名单：${group.chat_name}`);
    } catch (err) {
      if (err instanceof ApiUnauthorizedError) {
        onUnauthorized();
        return;
      }
      setGroupsError(err instanceof Error ? err.message : String(err));
    } finally {
      setTogglingGroup('');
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
      onToast(`扫描完成，新增 ${res.new_opportunities} 条待审机会`);
      setTab('pending_review');
      await loadAll('pending_review');
    } catch (err) {
      if (err instanceof ApiUnauthorizedError) {
        onUnauthorized();
        return;
      }
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setScanning(false);
    }
  };

  const openPromotePreview = (opp: WechatOpportunity) => {
    setPromotingId(opp.id);
    setPromoteRequestId(crypto.randomUUID());
    setPromoteName(opp.title);
    setPromoteDate(beijingTime(opp.event_date).replace(' ', 'T'));
    setPromoteLocation(opp.location ?? '');
    setPromoteNotes(formatOpportunityCampaignNotes(opp));
    setSelectedCustomerIds((opp.matched_customers ?? []).map((c) => c.id));
    // Client-first calendar rule (insurance-ops-spec v1.6.3 / D-034):
    // Client activities NEVER default to adding an empty calendar event on discovery.
    // Only mandatory internal trainings default to syncCalendar=true when Google Calendar write is enabled.
    setSyncCalendar(opp.category === 'training' && Boolean(status?.google_calendar_enabled && opp.event_date));
  };

  const toggleCustomer = (id: string) => {
    setSelectedCustomerIds((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id],
    );
  };

  const handlePromote = async (opp: WechatOpportunity) => {
    if (submittingId || !promoteName.trim()) return;
    let eventDateIso: string | null = null;
    try {
      eventDateIso = dateFromForm(promoteDate);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      return;
    }

    setSubmittingId(opp.id);
    setError('');
    try {
      const res = await api.promoteWechatOpportunity(opp.id, {
        request_id: promoteRequestId,
        name: promoteName.trim(),
        event_date: eventDateIso,
        location: promoteLocation.trim() || null,
        notes: promoteNotes.trim() || null,
        customer_ids: selectedCustomerIds,
        sync_google_calendar: syncCalendar,
      });
      setPromotingId(null);
      const msg = res.calendar_warning
        ? `已建场「${res.campaign_name}」（${res.members_added} 位初筛客户）。${res.calendar_warning}`
        : `已建场「${res.campaign_name}」，加入 ${res.members_added} 位初筛客户${res.calendar_sync_status === 'synced' ? '，并同步 Google 工作日历' : ''}。`;
      onToast(msg);
      await loadAll(tab);
      onPromoted?.(res.campaign_id);
    } catch (err) {
      if (err instanceof ApiUnauthorizedError) {
        onUnauthorized();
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
      onToast(`已忽略：${opp.title}`);
      await loadAll(tab);
    } catch (err) {
      if (err instanceof ApiUnauthorizedError) {
        onUnauthorized();
        return;
      }
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmittingId(null);
    }
  };

  const isHealthy = Boolean(status?.configured && status.doctor.ok);

  return (
    <div className="space-y-4">
      <section className={`${cardCls} space-y-3`} aria-label="微信群活动发现控制台">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2 text-[13px]">
            <span
              className="inline-block h-2.5 w-2.5 rounded-full"
              style={{ backgroundColor: isHealthy ? 'var(--success, #16a34a)' : 'var(--warning, #d97706)' }}
              aria-hidden
            />
            <span className="font-medium">
              {status ? (isHealthy ? '微信运行时在线（只读）' : status.configured ? '微信运行时异常' : '未连接微信运行时') : '正在检查连接…'}
            </span>
            {status && (
              <span className={mutedCls}>
                · 已监听 {status.watched_group_count} 个业务群 · 待审核 {status.pending_opportunity_count} 条
              </span>
            )}
          </div>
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
            <button type="button" className={btn} onClick={() => setShowGroups((v) => !v)}>
              <Settings2 size={14} aria-hidden /> 管理监听群
            </button>
            <button
              type="button"
              className={btnPrimary}
              disabled={scanning || !isHealthy || (status?.watched_group_count ?? 0) === 0}
              onClick={() => void handleScan()}
            >
              <Sparkles size={14} aria-hidden /> {scanning ? '扫描分析中…' : '立即扫描微信群'}
            </button>
          </div>
        </div>

        <p className={mutedCls}>
          筛选与日历规范：仅只读扫描白名单业务群，自动跨群去重并按六项硬指标审查；客户活动默认仅在 CRM 建场、<strong>不自动加日历</strong>（等首位客户已邀约/确认后再同步），占位报名永不写日历。
        </p>

        {showGroups && (
          <div className="space-y-2 rounded-lg border border-[var(--card-border)] bg-[var(--secondary)] p-3">
            <div className="flex items-center justify-between gap-2">
              <strong className="text-[13px]">监听群白名单（仅允许群聊 @chatroom）</strong>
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
              <ul className="grid gap-1.5 sm:grid-cols-2">
                {groups.map((g) => (
                  <li
                    key={g.chat_username}
                    className="flex items-center justify-between gap-2 rounded-md border border-[var(--card-border)] bg-[var(--card)] px-3 py-2 text-[13px]"
                  >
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
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}

        {scanSummary && (
          <p role="status" className="rounded-md border border-[var(--card-border)] bg-[var(--secondary)] px-3 py-2 text-[13px]">
            {scanSummary}
          </p>
        )}
        {error && (
          <p role="alert" className="rounded-md border border-[var(--error-border)] bg-[var(--error-bg)] px-3 py-2 text-[13px] text-[color:var(--error)]">
            {error}
          </p>
        )}
      </section>

      <div className="flex flex-wrap items-center gap-2" role="tablist" aria-label="活动机会状态筛选">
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
        <button type="button" className={btnGhost} onClick={() => void loadAll(tab)} disabled={loading}>
          <RefreshCw size={14} aria-hidden /> 刷新
        </button>
      </div>

      {loading ? (
        <p role="status" className={mutedCls}>正在读取微信活动机会…</p>
      ) : opportunities.length === 0 ? (
        <div className={`${cardCls} ${mutedCls}`}>
          {tab === 'pending_review'
            ? (status?.watched_group_count ?? 0) === 0
              ? '尚未启用监听群。点击上方「管理监听群」勾选公司/业务群后，即可扫描发现活动机会。'
              : '暂无待审核的活动机会。可点击「立即扫描微信群」拉取最新群通知。'
            : '当前分类暂无记录。'}
        </div>
      ) : (
        <div className="space-y-3">
          {opportunities.map((opp) => {
            const isPromoting = promotingId === opp.id;
            const matched = opp.matched_customers ?? [];
            const checklist = computeSixCriteriaChecklist(opp);
            const sourceGroupNames =
              opp.source_groups.length > 0
                ? [...new Set(opp.source_groups.map((g) => g.chat_name))].join('、')
                : opp.chat_name;
            const isChangeAlert = opp.update_kind !== 'new_event';
            return (
              <article key={opp.id} className={`${cardCls} space-y-3`}>
                <header className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className={badgeCls()}>{WECHAT_TRIAGE_LABELS[opp.triage_tier]}</span>
                      <span className={badgeCls()}>{WECHAT_CATEGORY_LABELS[opp.category]}</span>
                      <span className={badgeCls()}>{WECHAT_REGISTRATION_TYPE_LABELS[opp.registration_type]}</span>
                      <span className={badgeCls()}>
                        <UsersRound size={12} aria-hidden /> 匹配 {opp.matched_customer_count} 位客户
                      </span>
                      {isChangeAlert && (
                        <span className="inline-flex items-center gap-1 rounded-md border border-red-400/50 bg-red-50 px-2 py-0.5 text-[12px] font-medium text-red-800 dark:bg-red-950/40 dark:text-red-200">
                          <AlertTriangle size={12} aria-hidden /> {WECHAT_UPDATE_KIND_LABELS[opp.update_kind]}
                        </span>
                      )}
                      {opp.has_key_image && (
                        <span className="inline-flex items-center gap-1 rounded-md border border-amber-400/50 bg-amber-50 px-2 py-0.5 text-[12px] font-medium text-amber-800 dark:bg-amber-950/40 dark:text-amber-200">
                          <AlertTriangle size={12} aria-hidden /> ⚠️ 含关键配图（请发原图给 Muse OCR/解码核对）
                        </span>
                      )}
                    </div>
                    <h3 className="text-[15px] font-semibold">{opp.title}</h3>
                    <p className={mutedCls}>
                      <MessageSquare size={12} className="mr-1 inline" aria-hidden />
                      {sourceGroupNames}
                      {opp.checkin_time ? ` · 签到 ${opp.checkin_time}` : ''}
                      {opp.event_date ? ` · 活动时间 ${beijingTime(opp.event_date)}` : ''}
                      {opp.registration_deadline ? ` · 截止 ${beijingTime(opp.registration_deadline)}` : ''}
                    </p>
                  </div>
                  <div className="flex shrink-0 flex-wrap items-center gap-2">
                    {isChangeAlert && opp.related_campaign_id && onOpenCampaign && (
                      <button
                        type="button"
                        className={btn}
                        onClick={() => onOpenCampaign(opp.related_campaign_id!)}
                      >
                        <ExternalLink size={14} aria-hidden /> 打开关联原场次
                      </button>
                    )}
                    {opp.status === 'pending_review' && (
                      <>
                        <button
                          type="button"
                          className={btnPrimary}
                          onClick={() => (isPromoting ? setPromotingId(null) : openPromotePreview(opp))}
                          disabled={Boolean(submittingId)}
                        >
                          {isPromoting ? '收起预览' : '预览并建场'}
                        </button>
                        <button
                          type="button"
                          className={btn}
                          onClick={() => void handleDismiss(opp)}
                          disabled={Boolean(submittingId)}
                        >
                          <XCircle size={14} aria-hidden /> 忽略
                        </button>
                      </>
                    )}
                    {opp.status === 'promoted' && opp.promoted_campaign_id && onOpenCampaign && (
                      <button
                        type="button"
                        className={btn}
                        onClick={() => onOpenCampaign(opp.promoted_campaign_id!)}
                      >
                        <ExternalLink size={14} aria-hidden /> 查看已建平台会
                      </button>
                    )}
                  </div>
                </header>

                <p className="text-[13.5px] leading-relaxed">{opp.summary}</p>

                <div className="flex flex-wrap gap-1.5" aria-label="六项硬指标审查">
                  {checklist.map((item) => (
                    <span
                      key={item.key}
                      className={`rounded-md border px-2 py-0.5 text-[11.5px] ${
                        item.status === 'ok'
                          ? 'border-emerald-300/60 bg-emerald-50 text-emerald-900 dark:bg-emerald-950/30 dark:text-emerald-200'
                          : item.status === 'warn'
                            ? 'border-amber-300/70 bg-amber-50 text-amber-900 dark:bg-amber-950/30 dark:text-amber-200'
                            : 'border-[var(--card-border)] bg-[var(--secondary)] text-[color:var(--muted-foreground)]'
                      }`}
                    >
                      {item.label}：{item.detail}
                    </span>
                  ))}
                </div>

                <dl className="grid gap-1.5 text-[12.5px] sm:grid-cols-2">
                  {opp.location && (
                    <div><dt className="inline font-medium">地点：</dt><dd className="inline">{opp.location}</dd></div>
                  )}
                  {opp.audience_criteria && (
                    <div><dt className="inline font-medium">适用客群：</dt><dd className="inline">{opp.audience_criteria}</dd></div>
                  )}
                  {opp.fee_or_ticket && (
                    <div><dt className="inline font-medium">费用/购票：</dt><dd className="inline">{opp.fee_or_ticket}</dd></div>
                  )}
                  {opp.quota_note && (
                    <div><dt className="inline font-medium">名额：</dt><dd className="inline">{opp.quota_note}</dd></div>
                  )}
                  {opp.required_materials && (
                    <div><dt className="inline font-medium">携带材料：</dt><dd className="inline">{opp.required_materials}</dd></div>
                  )}
                </dl>

                {opp.action_steps.length > 0 && (
                  <ul className="list-disc space-y-0.5 pl-5 text-[12.5px]">
                    {opp.action_steps.map((step, i) => <li key={i}>{step}</li>)}
                  </ul>
                )}

                {matched.length > 0 && !isPromoting && (
                  <div className="space-y-1">
                    <div className="text-[12px] font-medium text-[color:var(--muted-foreground)]">
                      客观匹配候选客户（基于保费、资产、客户等级与资料关键词）：
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {matched.slice(0, 8).map((c) => (
                        <span
                          key={c.id}
                          className="rounded-md border border-[var(--card-border)] bg-[var(--secondary)] px-2 py-0.5 text-[12px]"
                          title={c.match_reasons.join(' · ')}
                        >
                          {c.name} · {c.match_reasons.slice(0, 2).join(' / ')}
                        </span>
                      ))}
                      {opp.matched_customer_count > 8 && (
                        <span className={mutedCls}>等共 {opp.matched_customer_count} 位</span>
                      )}
                    </div>
                  </div>
                )}

                {opp.source_excerpt && (
                  <details className="text-[12px] text-[color:var(--muted-foreground)]">
                    <summary className="cursor-pointer">查看来源群消息摘录</summary>
                    <p className="mt-1 whitespace-pre-wrap rounded bg-[var(--secondary)] p-2">{opp.source_excerpt}</p>
                  </details>
                )}

                {isPromoting && (
                  <div className="space-y-3 rounded-lg border border-[var(--card-border)] bg-[var(--secondary)] p-3">
                    <h4 className="text-[13.5px] font-semibold">建场预览确认（不会自动向客户发消息）</h4>
                    <div className="grid gap-2 sm:grid-cols-2">
                      <label className="grid gap-1 text-[12.5px] font-medium">
                        平台会名称
                        <input className={inputCls} value={promoteName} onChange={(e) => setPromoteName(e.target.value)} />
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
                      <label className="grid gap-1 text-[12.5px] font-medium sm:col-span-2">
                        活动地点
                        <input className={inputCls} value={promoteLocation} onChange={(e) => setPromoteLocation(e.target.value)} />
                      </label>
                      <label className="grid gap-1 text-[12.5px] font-medium sm:col-span-2">
                        活动备注（结构化活动信息）
                        <textarea
                          className={`${inputCls} h-auto min-h-24 resize-y py-2`}
                          value={promoteNotes}
                          onChange={(e) => setPromoteNotes(e.target.value)}
                        />
                      </label>
                    </div>

                    {matched.length > 0 && (
                      <div className="space-y-1.5">
                        <div className="text-[12.5px] font-medium">勾选纳入「初筛入选」名单的客户（{selectedCustomerIds.length}/{matched.length}）：</div>
                        <div className="grid max-h-40 gap-1 overflow-auto sm:grid-cols-2">
                          {matched.map((c) => (
                            <label
                              key={c.id}
                              className="flex items-center gap-2 rounded border border-[var(--card-border)] bg-[var(--card)] px-2.5 py-1.5 text-[12px]"
                            >
                              <input
                                type="checkbox"
                                checked={selectedCustomerIds.includes(c.id)}
                                onChange={() => toggleCustomer(c.id)}
                              />
                              <span className="truncate font-medium">{c.name}</span>
                              <span className="truncate text-[color:var(--muted-foreground)]">{c.match_reasons.join('、')}</span>
                            </label>
                          ))}
                        </div>
                      </div>
                    )}

                    {opp.category !== 'training' ? (
                      <div className="space-y-1 text-[12.5px]">
                        <p className={mutedCls}>
                          按「客户不去本人不去」规则，客户活动默认仅在 CRM 建场、<strong>暂不写入日历</strong>；等出现首位已邀约（📨）或已确认（✅）客户后再经预览同步日历。
                        </p>
                        {status?.google_calendar_enabled && (
                          <label className="flex items-center gap-2">
                            <input
                              type="checkbox"
                              checked={syncCalendar}
                              onChange={(e) => setSyncCalendar(e.target.checked)}
                            />
                            例外：本次我主动提前建 Google「工作 💼」空场排期板：<code>{formatEmptyGroupEventTitle(promoteName || opp.title)}</code>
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
                          内部培训/必参会议：同时写入 Google「工作 💼」日历（不套客户状态 Emoji）
                        </label>
                      )
                    )}

                    <div className="flex flex-wrap gap-2">
                      <button
                        type="button"
                        className={btnPrimary}
                        disabled={submittingId === opp.id || !promoteName.trim()}
                        onClick={() => void handlePromote(opp)}
                      >
                        <CheckCircle2 size={14} aria-hidden />
                        {submittingId === opp.id ? '建场中…' : '确认建场'}
                      </button>
                      <button type="button" className={btn} onClick={() => setPromotingId(null)}>
                        取消
                      </button>
                    </div>
                  </div>
                )}
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
}
