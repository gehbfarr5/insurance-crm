import {
  CAMPAIGN_REGISTRATION_STATUS_LABELS,
  type CampaignListItem,
  type CampaignRegistrationStatus,
  type CampaignWechatLinkage,
  formatV14GroupEventDescription,
  formatV14GroupEventTitle,
  stripGroupEventTitlePrefix,
} from '@insurance-crm/shared';
import { useEffect, useState } from 'react';
import { api } from '../api.js';
import { beijingTime } from '../lib/campaign-workflow.js';
import { btn, btnPrimary, inputCls, selectCls } from '../lib/ui.js';
import type { IntakeStart } from './IntakePanel.js';

export function CampaignLinkageCard({
  campaign,
  onToast,
  onOpenIntake,
  onChanged,
}: {
  campaign: CampaignListItem;
  onToast: (message: string) => void;
  onOpenIntake?: (start: IntakeStart) => void;
  onChanged?: () => void;
}) {
  const [linkage, setLinkage] = useState<CampaignWechatLinkage | null>(null);
  const [url, setUrl] = useState('');
  const [regStatus, setRegStatus] = useState<CampaignRegistrationStatus>('not_registered');
  const [note, setNote] = useState('');
  const [saving, setSaving] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [googlePreviewOpen, setGooglePreviewOpen] = useState(false);
  const [syncLocation, setSyncLocation] = useState('');
  const [syncRequestId, setSyncRequestId] = useState('');
  const [syncingGoogle, setSyncingGoogle] = useState(false);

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

  const activeMembers = campaign.members.filter(
    (m) => m.invite_reply === 'invited' || m.invite_reply === 'accepted',
  );
  const activeClientCount = activeMembers.length;
  const hasVerifiedCalendar = Boolean(campaign.event_binding?.verified_at || linkage?.calendar_event_id);

  const activityTitle = stripGroupEventTitlePrefix(campaign.name) || campaign.name;
  const attendeeItems = activeMembers.map((m) => ({
    name: m.customer_name,
    status: (m.invite_reply === 'accepted' ? 'confirmed' : 'invited') as 'confirmed' | 'invited',
  }));
  const previewTitle = formatV14GroupEventTitle(
    activityTitle,
    false,
    attendeeItems.map((a) => a.status),
  );
  const previewDescription = formatV14GroupEventDescription({
    activityName: activityTitle,
    attendees: attendeeItems,
  });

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

  const handleOpenGooglePreview = () => {
    if (googlePreviewOpen) {
      setGooglePreviewOpen(false);
      return;
    }
    setSyncRequestId(crypto.randomUUID());
    setGooglePreviewOpen(true);
  };

  const handleConfirmGoogleSync = async () => {
    if (syncingGoogle || !campaign.event_date) return;
    setSyncingGoogle(true);
    try {
      const res = await api.syncCampaignWechatCalendar(campaign.id, {
        request_id: syncRequestId || crypto.randomUUID(),
        location: syncLocation.trim() || null,
      });
      setLinkage(res.linkage);
      setGooglePreviewOpen(false);
      onToast(`已同步至 Google「工作 💼」日历（${res.attendee_count} 位客户）`);
      onChanged?.();
    } catch (err) {
      onToast('Google 日历同步失败：' + (err instanceof Error ? err.message : String(err)));
    } finally {
      setSyncingGoogle(false);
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
          <div className="space-y-2 rounded-md border border-emerald-300/60 bg-emerald-50 px-2.5 py-2 text-emerald-900 dark:bg-emerald-950/30 dark:text-emerald-200">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p>
                本场已有 {activeClientCount} 位已邀约/已确认客户，可按预览确认同步写入 iCloud 主日历与 Google 备用日历。
              </p>
              {campaign.event_date ? (
                <div className="flex flex-wrap items-center gap-1.5">
                  {onOpenIntake && (
                    <button
                      type="button"
                      className={btnPrimary}
                      onClick={() =>
                        onOpenIntake({
                          provider: 'manual',
                          text: `写入 iCloud 工作日历：${previewTitle}`,
                          item: {
                            destination: 'icloud_calendar',
                            operation: 'create',
                            title: previewTitle,
                            body: previewDescription,
                            start: campaign.event_date!,
                            end: new Date(Date.parse(campaign.event_date!) + 2 * 3600_000).toISOString(),
                          },
                        })
                      }
                    >
                      预览写入 iCloud 日历
                    </button>
                  )}
                  <button type="button" className={btn} onClick={handleOpenGooglePreview}>
                    {googlePreviewOpen ? '收起 Google 预览' : '预览同步 Google 日历'}
                  </button>
                </div>
              ) : (
                <span className="text-[12px] opacity-80">请先在上方「编辑活动」补全活动时间后再写入日历。</span>
              )}
            </div>

            {googlePreviewOpen && campaign.event_date && (
              <div className="space-y-2 rounded-md border border-emerald-300/50 bg-[var(--card)] p-2.5 text-[var(--foreground)]">
                <p className="font-medium">Google「工作 💼」日历预览</p>
                <p className="text-[12px]">
                  标题：<strong>{previewTitle}</strong> · 时间：{beijingTime(campaign.event_date)}（北京时间，默认 2 小时）
                </p>
                <p className="text-[12px] text-[color:var(--muted-foreground)]">
                  客户：{activeMembers.map((m) => `${m.customer_name}（${m.invite_reply === 'accepted' ? '已确认' : '已邀约'}）`).join('、')}
                </p>
                <label className="grid gap-1 text-[12px] font-medium">
                  地点（可选）
                  <input
                    className={inputCls}
                    placeholder="填写活动地点"
                    value={syncLocation}
                    onChange={(e) => setSyncLocation(e.target.value)}
                  />
                </label>
                <div className="flex flex-wrap justify-end gap-1.5">
                  <button type="button" className={btn} disabled={syncingGoogle} onClick={() => setGooglePreviewOpen(false)}>
                    取消
                  </button>
                  <button type="button" className={btnPrimary} disabled={syncingGoogle} onClick={() => void handleConfirmGoogleSync()}>
                    {syncingGoogle ? '写入中…' : '确认写入 Google「工作 💼」日历'}
                  </button>
                </div>
              </div>
            )}
          </div>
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
