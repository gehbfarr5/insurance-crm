import {
  allowsWechat,
  buildWechatTouchDraft,
  businessDay,
  defaultWechatScenario,
  phoneRestriction,
  WECHAT_TOUCH_LABELS,
  WECHAT_TOUCH_SCENARIOS,
  wechatTitle,
  type CampaignListItem,
  type Customer,
  type Followup,
  type WechatTouchScenario,
} from '@insurance-crm/shared';
import { Check, Copy, X } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { api, ApiRequestError, req, type Customer360Response } from '../api.js';
import { useDialogControl } from '../lib/dialog.js';
import { copyText } from '../lib/format.js';
import { plannedTime } from '../lib/task-workflow.js';
import { btn, btnPrimary, inputCls, selectCls } from '../lib/ui.js';

export interface WechatTouchTarget {
  id: string;
  name: string;
  gender?: Customer['gender'];
  tags?: string[];
  status?: Customer['status'];
  primary_phone?: string | null;
  consecutive_no_answer?: number;
  last_call_outcome?: string | null;
}

function addDaysBeijing(days: number): string {
  const today = businessDay(new Date());
  const dt = new Date(`${today}T00:00:00Z`);
  dt.setUTCDate(dt.getUTCDate() + days);
  return dt.toISOString().slice(0, 10);
}

export function WechatTouchDialog({
  customer,
  detail: initialDetail,
  initialScenario,
  onClose,
  onSaved,
}: {
  customer: WechatTouchTarget;
  detail?: Customer360Response | null;
  initialScenario?: WechatTouchScenario;
  onClose: () => void;
  onSaved: (message: string) => void;
}) {
  const { ref, close } = useDialogControl(true, onClose);
  const [detail, setDetail] = useState<Customer360Response | null>(initialDetail ?? null);
  const [campaigns, setCampaigns] = useState<CampaignListItem[]>([]);
  const [selectedCampaignId, setSelectedCampaignId] = useState('');
  const [scenario, setScenario] = useState<WechatTouchScenario>(
    initialScenario ??
      defaultWechatScenario({
        consecutiveNoAnswer: customer.consecutive_no_answer,
        lastCallOutcome: customer.last_call_outcome,
      }),
  );
  const [editedText, setEditedText] = useState('');
  const [edited, setEdited] = useState(false);
  const [copied, setCopied] = useState(false);
  const [replied, setReplied] = useState(false);
  const [addFollowup, setAddFollowup] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [uncertainRequestId, setUncertainRequestId] = useState<string | null>(null);
  const followupReqId = useRef<string | null>(null);

  useEffect(() => {
    let active = true;
    if (!initialDetail) {
      api.getCustomer360(customer.id).then((d) => {
        if (active && d.customer.id === customer.id) setDetail(d);
      }).catch(() => {/* dialog still works with partial target info */});
    } else {
      setDetail(initialDetail);
    }
    api.getCampaigns().then((rows) => {
      if (!active) return;
      const live = rows.filter((c) => c.status === 'active');
      setCampaigns(live);
      if (live[0]) setSelectedCampaignId((curr) => curr || live[0]!.id);
    }).catch(() => {/* campaign list is optional */});
    return () => { active = false; };
  }, [customer.id, initialDetail]);

  const effectiveContact = detail?.customer ?? {
    status: customer.status ?? 'active',
    tags: customer.tags ?? [],
    primary_phone: customer.primary_phone ?? null,
    gender: customer.gender ?? '未知',
    name: customer.name,
  };
  const restriction = phoneRestriction(effectiveContact);
  const canWechat = allowsWechat(restriction);
  const isOrphan = Boolean(detail?.policies?.some((p) => p.is_orphan_policy));
  const openTask = useMemo(
    () => detail?.followups?.find((f) => f.status === 'open'),
    [detail?.followups],
  );
  const selectedCampaign = useMemo(
    () => campaigns.find((c) => c.id === selectedCampaignId) ?? null,
    [campaigns, selectedCampaignId],
  );

  const generated = useMemo(
    () =>
      buildWechatTouchDraft({
        name: effectiveContact.name,
        gender: effectiveContact.gender,
        scenario,
        consecutiveNoAnswer: customer.consecutive_no_answer,
        isOrphan,
        campaign: selectedCampaign
          ? {
              name: selectedCampaign.name,
              event_date: selectedCampaign.event_date,
              location: null,
            }
          : null,
        followupTitle: openTask?.title ?? null,
        followupDue: openTask?.due_at ? plannedTime(openTask.due_at) : null,
      }),
    [effectiveContact.name, effectiveContact.gender, scenario, customer.consecutive_no_answer, isOrphan, selectedCampaign, openTask],
  );

  const text = edited ? editedText : generated;

  async function handleCopy() {
    if (!text.trim()) return;
    const ok = await copyText(text.trim());
    setCopied(ok);
    if (!ok) setError('复制失败，请手动全选复制。');
    else setError('');
  }

  async function handleLog() {
    if (busy || !canWechat || !text.trim()) return;
    setBusy(true);
    setError('');
    const requestId = uncertainRequestId ?? crypto.randomUUID();
    const outcome = replied
      ? 'followed_up'
      : scenario === 'campaign_invite'
        ? 'invited'
        : 'messaged';
    const label = WECHAT_TOUCH_LABELS[scenario];
    const summary = `[${label}] ${text.trim()}`;
    let committedInteractionId: string | null = null;
    try {
      const res = await api.logInteraction(customer.id, {
        request_id: requestId,
        crm_only: true,
        channel: 'wechat',
        outcome,
        summary,
        campaign_id: scenario === 'campaign_invite' && selectedCampaign ? selectedCampaign.id : null,
      });
      committedInteractionId = res.interaction.id;
      const verified = await api.getCustomer360(customer.id, committedInteractionId);
      if (
        verified.customer.id !== customer.id ||
        !verified.interactions.some((it) => it.id === committedInteractionId && it.channel === 'wechat')
      ) {
        throw new Error('微信留痕尚未在档案中读回，请用原编号重试。');
      }

      if (addFollowup) {
        const fReqId = followupReqId.current ?? crypto.randomUUID();
        followupReqId.current = fReqId;
        const fTitle = wechatTitle(
          scenario === 'campaign_invite' && selectedCampaign
            ? `确认${selectedCampaign.name}`
            : label,
        );
        const fDue = addDaysBeijing(3);
        const savedTask = await req<Followup>('api/v1/followups', {
          method: 'POST',
          body: JSON.stringify({
            request_id: fReqId,
            crm_only: true,
            customer_id: customer.id,
            interaction_id: committedInteractionId,
            title: fTitle,
            action_type: 'other',
            due_at: fDue,
          }),
        });
        const verifyTask = await api.getCustomer360(customer.id, committedInteractionId);
        if (!verifyTask.followups.some((f) => f.id === savedTask.id)) {
          throw new Error('微信留痕已写入，但 3 天后跟进待办尚未读回，请核对待办清单。');
        }
      }

      setUncertainRequestId(null);
      followupReqId.current = null;
      onSaved(
        replied
          ? `已记录 ${customer.name} 微信沟通（计入有效联络）`
          : outcome === 'invited'
            ? `已记录 ${customer.name} 微信活动邀约`
            : `已记录 ${customer.name} 微信留言（不误计为双向联络）`,
      );
      close();
    } catch (err) {
      const rejected =
        !committedInteractionId &&
        err instanceof ApiRequestError &&
        err.status >= 400 &&
        err.status < 500 &&
        err.status !== 408;
      if (!rejected) setUncertainRequestId(requestId);
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <dialog ref={ref} className="crm-modal v2-wechat-touch" aria-label={`微信轻触达 ${customer.name}`}>
      <div className="crm-modal-inner">
        <div className="flex items-center justify-between gap-3">
          <div>
            <h2>微信轻触达 · {customer.name}</h2>
            {restriction && <small className="text-[color:var(--muted-foreground)]">{restriction}</small>}
          </div>
          <button type="button" className={btn} aria-label="关闭" onClick={close}>
            <X size={15} />
          </button>
        </div>

        {!canWechat ? (
          <p className="crm-error" role="alert">
            该客户当前已停用或暂停全部联系，不建议发送微信。
          </p>
        ) : (
          <div className="space-y-3">
            <div className="crm-wechat-scenarios" role="group" aria-label="选择触达场景">
              {WECHAT_TOUCH_SCENARIOS.map((key) => (
                <button
                  key={key}
                  type="button"
                  disabled={busy || Boolean(uncertainRequestId)}
                  aria-pressed={scenario === key}
                  className={scenario === key ? btnPrimary : btn}
                  onClick={() => {
                    setScenario(key);
                    setEdited(false);
                    setCopied(false);
                  }}
                >
                  {WECHAT_TOUCH_LABELS[key]}
                </button>
              ))}
            </div>

            {scenario === 'campaign_invite' && (
              <div className="flex items-center gap-2">
                <select
                  aria-label="选择关联活动"
                  className={`${selectCls} min-w-0 flex-1`}
                  disabled={busy || Boolean(uncertainRequestId)}
                  value={selectedCampaignId}
                  onChange={(e) => {
                    setSelectedCampaignId(e.target.value);
                    setEdited(false);
                    setCopied(false);
                  }}
                >
                  {campaigns.length === 0 && <option value="">暂无线下进行中活动（使用通用话术）</option>}
                  {campaigns.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
                </select>
                {edited && (
                  <button
                    type="button"
                    className={btn}
                    onClick={() => {
                      setEdited(false);
                      setEditedText('');
                    }}
                  >
                    重填
                  </button>
                )}
              </div>
            )}

            <label className="block space-y-1">
              <span className="text-[12px] text-[color:var(--muted-foreground)]">
                消息草稿（可按需微调，不含任何敏感证件或金额信息）
              </span>
              <textarea
                rows={4}
                className={`${inputCls} !h-auto w-full resize-none py-2 leading-relaxed`}
                disabled={busy || Boolean(uncertainRequestId)}
                value={text}
                onChange={(e) => {
                  setEditedText(e.target.value);
                  setEdited(true);
                  setCopied(false);
                }}
              />
            </label>

            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="留痕口径">
                <button
                  type="button"
                  disabled={busy || Boolean(uncertainRequestId)}
                  aria-pressed={!replied}
                  className={!replied ? btnPrimary : btn}
                  onClick={() => setReplied(false)}
                >
                  单向已发留言
                </button>
                <button
                  type="button"
                  disabled={busy || Boolean(uncertainRequestId)}
                  aria-pressed={replied}
                  className={replied ? btnPrimary : btn}
                  onClick={() => setReplied(true)}
                >
                  客户已回复（有效联络）
                </button>
              </div>
            </div>

            <label className="flex items-center gap-2 text-[12.5px] text-[color:var(--foreground)]">
              <input
                type="checkbox"
                checked={addFollowup}
                disabled={busy || Boolean(uncertainRequestId)}
                onChange={(e) => setAddFollowup(e.target.checked)}
              />
              <span>顺手建 3 天后「微信跟进」待办（{addDaysBeijing(3)}）</span>
            </label>

            {copied && (
              <p role="status" className="text-[12px] text-[color:var(--link)]">
                已复制到剪贴板，请切到微信粘贴发出；发完后再点「已发微信，留痕」。未发可直接关闭。
              </p>
            )}
            {error && (
              <p role="alert" className="crm-error">
                {error}
              </p>
            )}
          </div>
        )}

        <small className="text-[color:var(--muted-foreground)]">
          仅复制话术并在确认后写入 CRM，不会自动发送微信或写日历。
        </small>

        <div className="crm-actions flex-wrap justify-end gap-2">
          <button type="button" className={btn} onClick={close}>
            不发，关闭
          </button>
          {canWechat && (
            <>
              <button type="button" className={copied ? btn : btnPrimary} disabled={busy || !text.trim()} onClick={() => void handleCopy()}>
                {copied ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
                <span>{copied ? '已复制话术' : '1. 复制话术'}</span>
              </button>
              <button
                type="button"
                className={copied ? btnPrimary : btn}
                disabled={busy || !text.trim()}
                onClick={() => void handleLog()}
              >
                <span>{busy ? '写入核对中…' : uncertainRequestId ? '用原编号重试留痕' : '2. 已发微信，留痕'}</span>
              </button>
            </>
          )}
        </div>
      </div>
    </dialog>
  );
}
