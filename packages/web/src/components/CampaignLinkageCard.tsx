import {
  CAMPAIGN_REGISTRATION_STATUS_LABELS,
  type CampaignListItem,
  type CampaignRegistrationStatus,
  type CampaignWechatLinkage,
} from '@insurance-crm/shared';
import { useEffect, useState } from 'react';
import { api } from '../api.js';
import { btn, inputCls, selectCls } from '../lib/ui.js';

export function CampaignLinkageCard({
  campaign,
  onToast,
}: {
  campaign: CampaignListItem;
  onToast: (message: string) => void;
}) {
  const [linkage, setLinkage] = useState<CampaignWechatLinkage | null>(null);
  const [url, setUrl] = useState('');
  const [regStatus, setRegStatus] = useState<CampaignRegistrationStatus>('not_registered');
  const [note, setNote] = useState('');
  const [saving, setSaving] = useState(false);
  const [expanded, setExpanded] = useState(false);

  useEffect(() => {
    let cancelled = false;
    api.getCampaignWechatLinkage(campaign.id)
      .then((res) => {
        if (cancelled) return;
        setLinkage(res.linkage);
        setUrl(res.linkage?.poster_or_form_url ?? '');
        setRegStatus(res.linkage?.registration_status ?? 'not_registered');
        setNote(res.linkage?.registration_note ?? '');
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [campaign.id]);

  const activeClientCount = campaign.members.filter(
    (m) => m.invite_reply === 'invited' || m.invite_reply === 'accepted',
  ).length;
  const hasVerifiedCalendar = Boolean(campaign.event_binding?.verified_at || linkage?.calendar_event_id);

  const handleSave = async () => {
    if (saving) return;
    setSaving(true);
    try {
      const res = await api.updateCampaignWechatLinkage(campaign.id, {
        poster_or_form_url: url.trim() || null,
        registration_status: regStatus,
        registration_note: note.trim() || null,
      });
      setLinkage(res.linkage);
      onToast('已保存场次连接与报名回执状态');
    } catch (err) {
      onToast('保存失败：' + (err instanceof Error ? err.message : String(err)));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-2 border-t border-[var(--card-border)] pt-2 text-[12.5px]">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-medium">
            报名回执：{CAMPAIGN_REGISTRATION_STATUS_LABELS[regStatus]}
          </span>
          {linkage && linkage.source_groups.length > 0 && (
            <span className="text-[color:var(--muted-foreground)]">
              · 来源群：{linkage.source_groups.map((g) => g.chat_name).join('、')}
            </span>
          )}
        </div>
        <button type="button" className={btn} onClick={() => setExpanded((v) => !v)}>
          {expanded ? '收起回执' : '编辑连接与回执'}
        </button>
      </div>

      {campaign.status !== 'cancelled' && !hasVerifiedCalendar && (
        activeClientCount > 0 ? (
          <p className="rounded-md border border-emerald-300/60 bg-emerald-50 px-2.5 py-1.5 text-emerald-900 dark:bg-emerald-950/30 dark:text-emerald-200">
            本场已有 {activeClientCount} 位已邀约/已确认客户，可按预览确认同步写入 iCloud 主日历与 Google 备用日历。
          </p>
        ) : (
          <p className="text-[color:var(--muted-foreground)]">
            当前无已邀约/已确认客户，按「客户不去本人不去」原则暂不写入日历（占位报名亦永不写日历）。
          </p>
        )
      )}

      {expanded && (
        <div className="grid gap-2 rounded-lg bg-[var(--secondary)] p-2.5 sm:grid-cols-2">
          <label className="grid gap-1 font-medium">
            报名回执状态
            <select
              className={selectCls}
              value={regStatus}
              onChange={(e) => setRegStatus(e.target.value as CampaignRegistrationStatus)}
            >
              {(Object.entries(CAMPAIGN_REGISTRATION_STATUS_LABELS) as Array<[CampaignRegistrationStatus, string]>).map(
                ([value, label]) => (
                  <option key={value} value={value}>{label}</option>
                ),
              )}
            </select>
          </label>
          <label className="grid gap-1 font-medium">
            海报/报名表单链接
            <input
              className={inputCls}
              placeholder="https://..."
              value={url}
              onChange={(e) => setUrl(e.target.value)}
            />
          </label>
          <label className="grid gap-1 font-medium sm:col-span-2">
            回执备注（如占位记录、提交时间或核实结果）
            <input
              className={inputCls}
              value={note}
              onChange={(e) => setNote(e.target.value)}
            />
          </label>
          <div className="sm:col-span-2">
            <button type="button" className={btn} disabled={saving} onClick={() => void handleSave()}>
              {saving ? '保存中…' : '保存连接与回执'}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
