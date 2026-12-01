import { useState } from 'react';
import type { Campaign, CalendarEntry, TodayResult } from '@insurance-crm/shared';
import { api, req } from '../api.js';
import { btn, btnPrimary, inputCls } from '../lib/ui.js';
export function CampaignBinding({ campaign, onChanged }: { campaign: Campaign; onChanged: () => Promise<void> }) {
  const [day, setDay] = useState(campaign.event_date?.slice(0, 10) ?? '');
  const [choices, setChoices] = useState<CalendarEntry[]>([]);
  const [id, setId] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [verifiedAt, setVerifiedAt] = useState<string | null>(null);
  async function lookup() {
    if (!day || busy) return;
    setBusy(true);
    setMessage('');
    setChoices([]);
    setId('');
    try {
      const from = new Date(day + 'T00:00:00+08:00');
      const to = new Date(+from + 86400000);
      const params = new URLSearchParams({ from: from.toISOString(), to: to.toISOString() });
      const { calendar } = await req<TodayResult>('api/v1/today?' + params);
      if (calendar.status !== 'ready') throw new Error(calendar.message || '工作日历尚未读取');
      setChoices(calendar.items);
      setVerifiedAt(calendar.last_success_at);
      if (!calendar.items.length) setMessage('当天工作日历中未找到日程。');
    } catch (e) {
      setMessage(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }
  async function bind() {
    const original = choices.find((e) => e.id === id);
    if (!original || busy) return;
    setBusy(true);
    setMessage('');
    try {
      const saved = await api.updateCampaign(campaign.id, {
        expected_updated_at: campaign.updated_at,
        event_binding: {
          calendar_id: original.calendar_id,
          event_uid: original.uid,
          recurrence_id: original.recurrence_id ?? null,
          etag: original.etag,
          verified_at: verifiedAt,
        },
      });
      const row = (await api.getCampaigns()).find((i) => i.id === saved.id);
      if (
        row?.event_binding?.event_uid !== original.uid ||
        row.event_binding?.calendar_id !== original.calendar_id ||
        (row.event_binding?.recurrence_id ?? null) !== (original.recurrence_id ?? null)
      )
        throw new Error('关联尚未读回，请刷新活动核对。');
      setChoices([]);
      setId('');
      setMessage('已核对日历关联。');
      await onChanged();
    } catch (e) {
      setMessage(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <details>
      <summary className="crm-link">{campaign.event_binding ? '已关联工作日历 · 查看' : '关联已有工作日程'}</summary>
      {campaign.event_binding && (
        <p className="crm-note-line">
          原事件 · {campaign.event_binding.event_uid}
          {campaign.event_binding.recurrence_id ? ' · ' + campaign.event_binding.recurrence_id : ''}
        </p>
      )}
      <div className="crm-actions">
        <input
          aria-label="原日程日期"
          className={inputCls}
          type="date"
          value={day}
          onChange={(e) => {
            setDay(e.target.value);
            setChoices([]);
            setId('');
          }}
        />
        <button className={btn} disabled={!day || busy} onClick={() => void lookup()}>
          查找原日程
        </button>
      </div>
      {choices.length > 0 && (
        <div className="crm-actions">
          <select className={inputCls} aria-label="选择原日程" value={id} onChange={(e) => setId(e.target.value)}>
            <option value="">选择原日程</option>
            {choices.map((c) => (
              <option key={c.id} value={c.id}>
                {c.title} · {c.start} · {c.uid.slice(-8)}
              </option>
            ))}
          </select>
          <button className={btnPrimary} disabled={!id || busy} onClick={() => void bind()}>
            确认关联
          </button>
        </div>
      )}
      {message && <p role="status">{message}</p>}
    </details>
  );
}
