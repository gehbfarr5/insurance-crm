import type { KjgxWritebackJob } from '@insurance-crm/shared';
import { ChevronLeft, ChevronRight, RefreshCw } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ContactPreview, previewKey, reminderSummary } from '../lib/contact-preview.js';
import { beijingTime } from '../lib/campaign-workflow.js';
import { type IcloudPreviewItem, type SyncStatusResponse, api } from '../api.js';
import { btn, btnPrimary, chipCls, inputCls } from '../lib/ui.js';

const APPROVAL_LABEL: Record<string, string> = {
  draft: '草稿',
  pending_review: '待审核',
  approved: '已批准',
  auto_approved: '已批准',
  rejected: '已驳回',
};
const EXEC_LABEL: Record<string, string> = {
  queued: '待执行',
  claimed: '执行中',
  running: '执行中',
  readback_verifying: '回读校验中',
  succeeded: '已完成',
  failed: '失败',
  blocked_ota: '已熔断',
  cancelled: '已取消',
};
const JOB_TYPE_LABEL: Record<string, string> = {
  create_customer: '新建客户',
  update_profile: '更新资料',
  log_visit: '拜访记录',
  sync_tags: '同步标签',
};

function Section({ title, aside, children }: { title: string; aside?: React.ReactNode; children: React.ReactNode }) {
  return (
    <section className="crm-settings-group">
      <header className="crm-settings-group-head">
        <h2>{title}</h2>
        {aside}
      </header>
      <div className="crm-settings-row">{children}</div>
    </section>
  );
}

function JobsSection({ onToast, onChanged }: { onToast: (m: string) => void; onChanged: () => void }) {
  const [jobs, setJobs] = useState<KjgxWritebackJob[]>([]);
  const [busy, setBusy] = useState('');
  const [h5, setH5] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setJobs(await api.getKjgxJobs());
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err));
    }
  }, [onToast]);

  useEffect(() => {
    void load();
  }, [load]);

  const run = async (key: string, fn: () => Promise<string>) => {
    setBusy(key);
    try {
      onToast(await fn());
      await load();
      onChanged();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy('');
    }
  };

  const open = jobs.filter((j) => j.execution_status !== 'succeeded' && j.execution_status !== 'cancelled');
  const done = jobs.filter((j) => j.execution_status === 'succeeded');

  return (
    <Section
      title="科技个险回写队列"
      aside={
        <div className="flex items-center gap-2">
          {h5 && <span className="text-[13px] text-[color:var(--muted-foreground)]">{h5}</span>}
          <button
            type="button"
            className={btn}
            disabled={busy === 'h5'}
            onClick={() =>
              void run('h5', async () => {
                const r = await api.checkKjgxH5Gate();
                const txt = `前端指纹 ${r.prefix}${r.armed ? (r.matched ? ' · 与基线一致' : ' · 与基线不一致，已熔断') : ' · 未设基线'}`;
                setH5(txt);
                return txt;
              })
            }
          >
            检查前端指纹
          </button>
        </div>
      }
    >
      {open.length === 0 && <p className="text-[color:var(--muted-foreground)]">没有待处理的回写任务</p>}
      <ul className="divide-y divide-[var(--card-border)]">
        {open.map((j) => (
          <li key={j.id} className="space-y-2.5 py-3.5 first:pt-0 last:pb-0">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-medium">
                {j.customer_name ?? j.customer_id} · {JOB_TYPE_LABEL[j.job_type] ?? j.job_type}
              </span>
              <span className="text-[13px] text-[color:var(--muted-foreground)]">
                {APPROVAL_LABEL[j.approval_status] ?? j.approval_status} · {EXEC_LABEL[j.execution_status] ?? j.execution_status}
              </span>
            </div>
            <div className="space-y-0.5 rounded-md bg-[var(--secondary)] px-3 py-2">
              {j.field_diff.map((d, i) => (
                <div key={i} className="break-words">
                  <span className="text-[color:var(--muted-foreground)]">{d.field}：</span>
                  <span className="text-[color:var(--muted-foreground)] line-through">{d.before}</span> → <strong>{d.after}</strong>
                </div>
              ))}
            </div>
            <div className="flex flex-wrap gap-2">
              {j.approval_status === 'pending_review' && (
                <>
                  <button
                    type="button"
                    className={btnPrimary}
                    disabled={busy === j.id}
                    onClick={() =>
                      void run(j.id, async () => {
                        await api.approveKjgxJob(j.id);
                        return '已批准回写任务';
                      })
                    }
                  >
                    批准
                  </button>
                  <button
                    type="button"
                    className={btn}
                    disabled={busy === j.id}
                    onClick={() =>
                      void run(j.id, async () => {
                        await api.rejectKjgxJob(j.id);
                        return '已驳回回写任务';
                      })
                    }
                  >
                    驳回
                  </button>
                </>
              )}
              {(j.approval_status === 'approved' || j.approval_status === 'auto_approved') &&
                j.execution_status === 'queued' && (
                  <>
                    <button
                      type="button"
                      className={btn}
                      disabled={busy === j.id}
                      onClick={() =>
                        void run(j.id, async () => {
                          const r = await api.executeKjgxJob(j.id, true);
                          return r.ok ? '演练通过：写入内容校验正常' : '演练未通过，请检查任务';
                        })
                      }
                    >
                      演练
                    </button>
                    <button
                      type="button"
                      className={btnPrimary}
                      disabled={busy === j.id}
                      onClick={() =>
                        void run(j.id, async () => {
                          const r = await api.executeKjgxJob(j.id, false);
                          return r.ok ? '已写入科技个险，回读校验通过' : `回写失败：${r.job.receipt?.route_result ?? ''}`;
                        })
                      }
                    >
                      {busy === j.id ? '写入中…' : '立即回写'}
                    </button>
                  </>
                )}
            </div>
          </li>
        ))}
      </ul>
      {done.length > 0 && (
        <details className="mt-4">
          <summary className="cursor-pointer text-[12.5px] text-[color:var(--muted-foreground)]">已完成 {done.length} 项</summary>
          <ul className="mt-2 divide-y divide-[var(--card-border)] rounded-lg border border-[var(--card-border)]">
            {done.map((j) => (
              <li key={j.id} className="flex items-center justify-between gap-3 px-3 py-2">
                <span>
                  {j.customer_name ?? j.customer_id} · {JOB_TYPE_LABEL[j.job_type] ?? j.job_type}
                </span>
                <span className="text-[12px] text-[color:var(--success)]">已回读校验</span>
              </li>
            ))}
          </ul>
        </details>
      )}
    </Section>
  );
}

type Preset = 'hnw' | 'summary' | 'phone' | 'all';
const PRESETS: ReadonlyArray<{ value: Preset; label: string }> = [
  { value: 'hnw', label: '高净值 ≥10万' },
  { value: 'summary', label: '有备注' },
  { value: 'phone', label: '有手机号' },
  { value: 'all', label: '全部' },
];
const PREVIEW_PAGE = 10;
const fields: Record<string,string> = { fullName:'姓名',phones:'电话',address:'地址',birthday:'生日',company:'单位' };
const linkLabels: Record<string,string> = { linked:'已关联',unlinked:'未关联',matched_by_phone:'按号码匹配',pending_push:'待写入',conflict:'待核对',error:'连接异常' };
function showField(value: unknown) {
  if (Array.isArray(value)) return value.join(' / ') || '空';
  return value == null || value === '' ? '空' : String(value);
}

function ContactsSection({
  sync,
  onToast,
  onChanged,
}: {
  sync: SyncStatusResponse | null;
  onToast: (m: string) => void;
  onChanged: () => void;
}) {
  const [preset, setPreset] = useState<Preset>('hnw');
  const [query, setQuery] = useState('');
  const [offset, setOffset] = useState(0);
  const [items, setItems] = useState<IcloudPreviewItem[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [writing, setWriting] = useState('');
  const [preview] = useState(() => new ContactPreview());
  const [selected, select] = useState<string[]>([]);
  const [feedback, setFeedback] = useState('');
  const submitting = useRef(false);
  const enabled = Boolean(sync?.contacts?.contacts_write_enabled && sync.contacts.transport_mode !== 'dry_snapshot');
  useEffect(() => {
    preview.start();
    setItems(null);
    select([]);
    setLoading(false);
    return () => { preview.start(); };
  }, [preview, enabled]);

  const load = async (next?: { offset?: number; preset?: Preset }) => {
    if (submitting.current) return;
    const p = next?.preset ?? preset;
    const o = next?.offset ?? offset;
    const request = preview.start();
    setLoading(true);
    setItems(null);
    setFeedback('');
    select([]);
    setOffset(o);
    try {
      const res = await api.previewIcloudSync({
        query: query.trim() || undefined,
        min_premium: p === 'hnw' ? 100000 : undefined,
        has_manual_summary: p === 'summary' ? true : undefined,
        only_with_phone: p === 'phone' ? true : undefined,
        limit: PREVIEW_PAGE,
        offset: o,
      });
      if (preview.accept(request, previewKey(p,query,o), res)) setItems(res);
    } catch (err) {
      if (preview.current(request)) setFeedback(err instanceof Error ? err.message : String(err));
    } finally {
      if (preview.current(request)) setLoading(false);
    }
  };

  const write = async (ids: string[], label: string) => {
    if (!enabled || submitting.current || loading) return;
    const approved = preview.consume(previewKey(preset, query, offset),ids);
    if (!approved) {
      setFeedback('名单已变化，请重新预览。');
      return;
    }
    submitting.current = true;
    setWriting(label);
    setFeedback('');
    try {
      const res = await api.applyIcloudSync({ customer_ids: ids, create_missing: true, limit: ids.length,
        approved_previews:approved });
      const created = new Set(res.created_customers ?? []);
      const updatedCount = res.pushed_customers.filter((id) => !created.has(id)).length;
      const missing = (res as typeof res & {unlinked_customers?:string[]}).unlinked_customers?.length ?? 0;
      const held = (res.skipped_unmatched?.length ?? 0) + missing;
      const conflicts = Math.max(res.created_conflicts.length,
        (items ?? []).filter(i=>ids.includes(i.customer_id)).reduce((n,i)=>n+i.diff.conflicts.length,0));
      const info = res.mode === 'dry_snapshot' ? '仅预览，未执行通讯录写入。'
        : `新建 ${created.size}，更新 ${updatedCount}，回拉 ${res.pulled_customers.length}。待核对字段 ${conflicts}，跳过或失联 ${held}。`;
      setFeedback(info);
      onToast(info);
      onChanged();
    } catch (err) {
      const info = '提交未全部核实，请检查原件和写入日志，勿直接重发。' + (err instanceof Error ? err.message : String(err));
      setFeedback(info);
      onToast(info);
    } finally {
      setItems(null);
      select([]);
      setWriting('');
      submitting.current = false;
    }
  };

  return (
    <Section
      title="iPhone 通讯录"
      aside={
        <span className="text-[12px] text-[color:var(--muted-foreground)]">
          {enabled ? '写入已开启 · 保留原有手写备注' : '写入闸门未开启，仅可预览'}
        </span>
      }
    >
      <form
        className="mb-4 flex flex-wrap items-center gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          void load({ offset: 0 });
        }}
      >
        <input
          aria-label="按姓名、手机或地址筛选"
          value={query}
          disabled={Boolean(writing)}
          onChange={(e) => {
            preview.start();
            setItems(null);
            select([]);
            setOffset(0);
            setLoading(false);
            setFeedback('');
            setQuery(e.target.value);
          }}
          placeholder="姓名 / 手机 / 地址"
          className={`${inputCls} w-56`}
        />
        {PRESETS.map((p) => (
          <button
            key={p.value}
            type="button"
            disabled={Boolean(writing)}
            aria-pressed={preset === p.value}
            className={chipCls(preset === p.value)}
            onClick={() => {
              setPreset(p.value);
              void load({ preset: p.value, offset: 0 });
            }}
          >
            {p.label}
          </button>
        ))}
        <button type="submit" className={btnPrimary} disabled={loading || Boolean(writing)}>
          {loading ? '生成中…' : '生成预览'}
        </button>
        {enabled && items && items.length > 0 && (
          <button
            type="button"
            className={btn}
            disabled={loading || Boolean(writing) || !selected.length}
            onClick={() => void write(selected, 'batch')}
          >
            {writing === 'batch' ? '正在核对…' : `确认写入选中 ${selected.length} 位`}
          </button>
        )}
      </form>

      {feedback && <p role="status" className="mb-2 break-words">{feedback}</p>}
      {!feedback && !loading && !writing && items === null && <p className="text-[color:var(--muted-foreground)]">选择筛选条件后生成预览，确认后再写入。</p>}
      {items && items.length === 0 && <p className="text-[color:var(--muted-foreground)]">没有匹配的客户</p>}
      <ul className="grid gap-3 md:grid-cols-2">
        {items?.map((it) => {
          const diff =
            Object.keys(it.diff.toPushToRemote).length + Object.keys(it.diff.toPullToCrm).length + it.diff.conflicts.length;
          return (
            <li key={it.customer_id} className="space-y-2 rounded-lg border border-[var(--card-border)] p-3.5">
              <div className="flex items-center justify-between gap-2">
                <label className="flex items-center gap-2 font-medium">
                  {enabled && <input type="checkbox" checked={selected.includes(it.customer_id)}
                    disabled={Boolean(writing) || loading || it.write_gate_status !== 'enabled'}
                    onChange={e => select(e.target.checked ? [...selected,it.customer_id] : selected.filter(id => id !== it.customer_id))}/>}
                  {it.customer_name}
                </label>
                <span className="text-[12px] text-[color:var(--muted-foreground)]">
                  {linkLabels[it.contact_link_status] ?? it.contact_link_status} · 差异 {diff}
                </span>
              </div>
              <div className="tnum space-y-0.5 text-[12.5px] text-[color:var(--muted-foreground)]">
                <div>手机：{it.sanitized_payload.phones.join(' / ') || '—'}</div>
                <div>地址：{it.sanitized_payload.address ?? '—'}</div>

              </div>
              {diff > 0 && <details className="break-words text-[12.5px]">
                <summary className="cursor-pointer">{it.diff.conflicts.length ? '双方均有改动，先核对冲突' : '查看写入方向和内容'}</summary>
                {it.diff.conflicts.map(c => <p key={c.field}>{fields[c.field] ?? c.field}　原值 {showField(c.baseValue)}，
                  CRM {showField(c.crmValue)}，手机 {showField(c.remoteValue)}</p>)}
                {Object.entries(it.diff.toPushToRemote).map(([field,value]) =>
                  <p key={field}>CRM → 手机 · {fields[field] ?? field}　{showField(value)}</p>)}
                {Object.entries(it.diff.toPullToCrm).map(([field,value]) =>
                  <p key={field}>手机 → CRM · {fields[field] ?? field}　{showField(value)}</p>)}
              </details>}
              {it.planned_followup_note && (
                <details>
                  <summary className="cursor-pointer text-[12px] text-[color:var(--muted-foreground)]">将写入的备注</summary>
                  <pre className="mt-1 max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-md bg-[var(--secondary)] p-2 text-[11.5px]">
                    {it.planned_followup_note}
                  </pre>
                </details>
              )}
              {enabled && (
                <button
                  type="button"
                  className={btn}
                  disabled={Boolean(writing) || loading || it.write_gate_status !== 'enabled'}
                  onClick={() => void write([it.customer_id], it.customer_id)}
                >
                  {writing === it.customer_id ? '核对中…' : it.diff.conflicts.length ? '登记冲突，暂不写入' : '写入此客户'}
                </button>
              )}
            </li>
          );
        })}
      </ul>
      {items && (
        <div className="mt-4 flex items-center justify-end gap-1.5">
          <button
            type="button"
            className={`${btn} w-8 px-0`}
            aria-label="上一页"
            disabled={loading || Boolean(writing) || offset === 0}
            onClick={() => void load({ offset: Math.max(0, offset - PREVIEW_PAGE) })}
          >
            <ChevronLeft className="size-4" />
          </button>
          <button
            type="button"
            className={`${btn} w-8 px-0`}
            aria-label="下一页"
            disabled={loading || Boolean(writing) || items.length < PREVIEW_PAGE}
            onClick={() => void load({ offset: offset + PREVIEW_PAGE })}
          >
            <ChevronRight className="size-4" />
          </button>
        </div>
      )}
    </Section>
  );
}

function RemindersSection({
  sync,
  onToast,
  onChanged,
}: {
  sync: SyncStatusResponse | null;
  onToast: (m: string) => void;
  onChanged: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const auto = sync?.auto_sync;
  const [message, setMessage] = useState('');
  const working = useRef(false);
  const workList = sync?.active_lists?.find((l) => l.title === '工作待办 Work');
  const bridgeError = sync?.ok === false || !sync?.bridge?.authenticated
    ? sync?.error || sync?.bridge?.error || ''
    : '';
  return (
    <Section
      title="iPhone 提醒事项"
      aside={
        <button
          type="button"
          className={btn}
          disabled={busy || !sync?.bridge?.write_enabled || !sync.write_enabled || !sync.bridge.authenticated}
          onClick={async () => {
            if (working.current) return;
            working.current = true;
            setBusy(true);
            setMessage('');
            try {
              const r = await api.syncRemindersNow();
              setMessage(reminderSummary(r));
              onToast(reminderSummary(r));
              onChanged();
            } catch (err) {
              const info = '提醒同步未核实。' + (err instanceof Error ? err.message : String(err));
              setMessage(info);
              onToast(info);
            } finally {
              working.current = false;
              setBusy(false);
            }
          }}
        >
          <RefreshCw className={`size-3.5 ${busy ? 'animate-spin' : ''}`} />
          立即同步
        </button>
      }
    >
      <p className="text-[color:var(--muted-foreground)]">
        {sync?.bridge?.authenticated && sync.ok !== false ? '已连接 iCloud 提醒事项' : '未连接 iCloud 提醒事项'}
        {workList && ` · 工作待办未完成 ${workList.count} 项${workList.count_source === 'metadata_fallback' ? '（元数据回退，待核对）' : ''}`}
        {auto?.enabled && `，每 ${Math.max(1, Math.round(auto.interval_sec / 60))} 分钟自动双向同步`}
        {auto?.last_run_at && `（上次 ${beijingTime(auto.last_run_at)} 北京）`}
      </p>
      {bridgeError && <p role="status" className="mt-2 break-words text-[color:var(--warning)]">提醒桥接异常 · {bridgeError}</p>}
      {message && <p role="status" className="mt-2 break-words">{message}</p>}
      {Boolean(auto?.last_result?.errors?.length) && <details className="mt-2">
        <summary>上次自动同步有 {auto?.last_result?.errors.length} 项待核对</summary>
        {auto?.last_result?.errors.map((error,i) => <p className="break-words" key={i}>{error}</p>)}
      </details>}
    </Section>
  );
}

export function SyncPage({
  sync,
  onToast,
  onChanged,
  section = 'all',
}: {
  sync: SyncStatusResponse | null;
  onToast: (m: string) => void;
  onChanged: () => void;
  section?: 'all' | 'ai' | 'kjgx' | 'contacts' | 'reminders' | 'google' | 'wechat';
}) {
  return (
    <>
      {(section === 'all' || section === 'kjgx') && <JobsSection onToast={onToast} onChanged={onChanged} />}
      {(section === 'all' || section === 'contacts') && <ContactsSection sync={sync} onToast={onToast} onChanged={onChanged} />}
      {(section === 'all' || section === 'reminders') && <RemindersSection sync={sync} onToast={onToast} onChanged={onChanged} />}
    </>
  );
}
