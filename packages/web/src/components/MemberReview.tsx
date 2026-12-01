import { useEffect, useRef, useState } from 'react';
import type { CampaignListItem, Followup } from '@insurance-crm/shared';
import { api } from '../api.js';
import { btn, btnPrimary, inputCls } from '../lib/ui.js';

export function MemberReview({
  campaignId,
  member,
  reload,
  close,
}: {
  campaignId: string;
  member: CampaignListItem['members'][number];
  reload: () => Promise<void>;
  close: () => void;
}) {
  const [quote, setQuote] = useState('');
  const [judgment, setJudgment] = useState('');
  const [stage, setStage] = useState<'' | 'round2_qualified' | 'nurture' | 'closed'>('');
  const [followup, setFollowup] = useState('');
  const [tasks, setTasks] = useState<Followup[]>([]);
  const [loadError, setLoadError] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [reviewVersion] = useState(member.updated_at);
  const [requestId] = useState(() => crypto.randomUUID());
  const lock = useRef(false);
  const [submitted, setSubmitted] = useState(false);
  useEffect(() => {
    let current = true;
    api
      .getCustomer360(member.customer_id)
      .then((d) => {
        if (current) setTasks(d.followups);
      })
      .catch((e: Error) => {
        if (current) setLoadError(e.message);
      });
    return () => {
      current = false;
    };
  }, [member.customer_id]);
  async function save() {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setError('');
    setSubmitted(true);
    try {
      const res = await api.reviewMember(campaignId, member.customer_id, {
        request_id: requestId,
        expected_updated_at: reviewVersion,
        ...(stage ? { stage } : {}),
        ...(quote.trim() ? { quote: quote.trim() } : {}),
        ...(judgment.trim() ? { judgment: judgment.trim() } : {}),
        ...(followup ? { followup_id: followup } : {}),
      });
      const detail = await api.getCustomer360(member.customer_id);
      if (!detail.interactions.some((i) => i.id === res.interaction_id))
        throw new Error('会后沟通尚未在原客户时间轴读回，请用原编号重试。');
      await reload();
      close();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  return (
    <form
      className="crm-review"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <h3>{member.customer_name} · 会后沟通</h3>
      {member.round2_notes && <p>上次判断 · {member.round2_notes}</p>}
      <fieldset className="crm-fields" disabled={submitted}>
        <label>
          客户原话
          <textarea value={quote} onChange={(e) => setQuote(e.target.value)} className={inputCls} />
        </label>
        <label>
          顾问判断
          <textarea value={judgment} onChange={(e) => setJudgment(e.target.value)} className={inputCls} />
        </label>
        <label>
          本场后续安排
          <select className={inputCls} value={stage} onChange={(e) => setStage(e.target.value as typeof stage)}>
            <option value="">保留当前阶段</option>
            <option value="round2_qualified">进入二轮</option>
            <option value="nurture">继续维护</option>
            <option value="closed">结束本次机会</option>
          </select>
        </label>
        <label>
          沿用已有待办
          <select className={inputCls} value={followup} onChange={(e) => setFollowup(e.target.value)}>
            <option value="">仅记录本次接触</option>
            {tasks.map((t) => (
              <option key={t.id} value={t.id}>
                {t.title} · {t.status === 'done' ? '已完成' : (t.due_at?.slice(0, 10) ?? '未定日期')}
              </option>
            ))}
          </select>
        </label>
      </fieldset>
      {loadError && <p role="alert">待办未能读取 · {loadError}</p>}
      {error && (
        <p role="alert" className="crm-error">
          {error}
        </p>
      )}
      <div className="crm-actions">
        <button type="button" className={btn} disabled={busy} onClick={close}>
          返回
        </button>
        <button className={btnPrimary} disabled={busy || (!quote.trim() && !judgment.trim() && !followup && !stage)}>
          {busy ? '正在核对…' : submitted ? '用原编号重试' : '保存会后沟通'}
        </button>
      </div>
    </form>
  );
}
