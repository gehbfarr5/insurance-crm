import { useEffect, useState } from 'react';
import { api, req } from '../api.js';
import { googleReading, probeIntervalMs, stateLabel, type GoogleStatus } from '../lib/connection-status.js';
import { btn, btnPrimary, inputCls } from '../lib/ui.js';
import { ProviderChoice } from './ProviderChoice.js';
import { WechatSettingsPanel } from './WechatOpportunitiesPanel.js';
import './settings.css';

const timeFormat = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false,
});

const MATCH_LABEL: Record<string, string> = {
  linked: '已关联',
  phone_unique: '号码唯一匹配',
  phone_ambiguous: '号码重号，停止盲写',
  new: '将新建联系人',
  offline_preview: '离线预览',
};

function useGoogleConnection(active: boolean) {
  const [result, setResult] = useState<{ data: GoogleStatus | null; lastSuccess: number | null; failed: boolean }>({
    data: null, lastSuccess: null, failed: false,
  });
  const [reloadNonce, setReloadNonce] = useState(0);
  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    let due = 0;
    let pending = false;
    async function read() {
      if (pending || due > Date.now() || document.visibilityState === 'hidden' || !navigator.onLine) return;
      pending = true;
      try {
        const data = await req<GoogleStatus>('api/v1/google/status', { signal: controller.signal });
        if (controller.signal.aborted) return;
        const success = data.live_check?.ok ? Date.now() : null;
        setResult(old => ({ data, lastSuccess: success ?? old.lastSuccess, failed: false }));
      } catch {
        if (!controller.signal.aborted) setResult(old => ({ ...old, failed: true }));
      } finally {
        pending = false;
        due = Date.now() + probeIntervalMs;
      }
    }
    const refresh = () => { void read(); };
    const reconnect = () => { due = 0; refresh(); };
    const initial = window.setTimeout(refresh, 0);
    const interval = window.setInterval(refresh, 45_000);
    window.addEventListener('online', reconnect);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      controller.abort();
      window.clearTimeout(initial);
      window.clearInterval(interval);
      window.removeEventListener('online', reconnect);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [active, reloadNonce]);
  return { ...result, refreshNow: () => setReloadNonce(n => n + 1) };
}

function GoogleWorkspacePanel({
  google,
  failed,
  reading,
  onRefreshStatus,
  onToast,
}: {
  google: GoogleStatus | null;
  failed: boolean;
  reading: ReturnType<typeof googleReading>;
  onRefreshStatus: () => void;
  onToast?: (msg: string) => void;
}) {
  const [tasksBusy, setTasksBusy] = useState(false);
  const [tasksMsg, setTasksMsg] = useState('');
  const [query, setQuery] = useState('');
  const [previewBusy, setPreviewBusy] = useState(false);
  const [syncingCustomerId, setSyncingCustomerId] = useState('');
  const [contactsMsg, setContactsMsg] = useState('');
  const [previewItems, setPreviewItems] = useState<Awaited<ReturnType<typeof api.previewGoogleContacts>> | null>(null);
  const [calBusy, setCalBusy] = useState(false);
  const [calMsg, setCalMsg] = useState('');
  const [calEvents, setCalEvents] = useState<Awaited<ReturnType<typeof api.listGoogleCalendarEvents>> | null>(null);

  const isProd = google?.write_mode === 'production';
  const contactsCanWrite = Boolean(google?.enabled && google?.write_gates?.contacts && google.write_guard?.contacts?.status === 'READY');
  const tasksCanWrite = Boolean(google?.enabled && google?.write_gates?.tasks && google.write_guard?.tasks?.status === 'READY');

  const notify = (msg: string) => { onToast?.(msg); };

  const syncTasks = async () => {
    if (!tasksCanWrite || tasksBusy) return;
    setTasksBusy(true);
    setTasksMsg('');
    try {
      const res = await api.syncGoogleTasks();
      const summary = `Google 待办同步完成：推送 ${res.pushed}，恢复 ${res.recovered}，更新 ${res.updated}，回拉完成 ${res.pulled_completed}，跳过已删 ${res.skipped_user_deleted}${res.errors.length ? `，待核对 ${res.errors.length}` : ''}。`;
      setTasksMsg(summary);
      notify(summary);
      onRefreshStatus();
    } catch (err) {
      const msg = 'Google 待办同步未核实：' + (err instanceof Error ? err.message : String(err));
      setTasksMsg(msg);
      notify(msg);
      onRefreshStatus();
    } finally {
      setTasksBusy(false);
    }
  };

  const loadPreview = async () => {
    if (previewBusy) return;
    setPreviewBusy(true);
    setContactsMsg('');
    try {
      const items = await api.previewGoogleContacts({ query: query.trim() || undefined, limit: 10 });
      setPreviewItems(items);
    } catch (err) {
      setContactsMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setPreviewBusy(false);
    }
  };

  const syncContact = async (customerId: string, customerName: string) => {
    if (!contactsCanWrite || syncingCustomerId) return;
    setSyncingCustomerId(customerId);
    setContactsMsg('');
    try {
      const res = await api.syncGoogleContact({ customer_id: customerId, create_missing: true });
      const msg = `${customerName} 已${res.action === 'created' ? '新建并' : '更新并'}同步至 Google「${res.group}」分组（三项回读${res.readback_verified ? '通过' : '异常'}）。`;
      setContactsMsg(msg);
      notify(msg);
      await loadPreview();
      onRefreshStatus();
    } catch (err) {
      const msg = `${customerName} 同步未核实：` + (err instanceof Error ? err.message : String(err));
      setContactsMsg(msg);
      notify(msg);
      onRefreshStatus();
    } finally {
      setSyncingCustomerId('');
    }
  };

  const loadCalendar = async () => {
    if (calBusy) return;
    setCalBusy(true);
    setCalMsg('');
    try {
      const now = new Date();
      const end = new Date(now.getTime() + 14 * 86_400_000);
      const res = await api.listGoogleCalendarEvents({
        calendar: 'work',
        time_min: now.toISOString(),
        time_max: end.toISOString(),
        limit: 20,
      });
      setCalEvents(res);
    } catch (err) {
      setCalMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setCalBusy(false);
    }
  };

  return (
    <section className="crm-settings-group" aria-labelledby="settings-google">
      <h2 id="settings-google">Google Workspace（备用双写 · iCloud 主通道）</h2>
      <div className="crm-settings-row">
        <p role="status">
          {stateLabel[reading.state]} · {reading.detail}
          {google?.write_mode ? `（${isProd ? '生产写入模式' : '受限试点模式'}）` : ''}
        </p>
        {reading.lastSuccess && <p className="crm-settings-meta">最近成功读取 {timeFormat.format(reading.lastSuccess)}</p>}
      </div>
      {google && <dl>
        {Object.entries(google.write_gates).map(([key, enabled]) => (
          <div key={key} className="crm-settings-row crm-settings-status">
            <dt>{{ contacts: '联系人', calendar: '日历', tasks: '待办' }[key]}</dt>
            <dd>{google.write_guard?.[key]?.status === 'HALTED_UNKNOWN'
              ? '已停写，待核对原件 ' + (google.write_guard[key]?.operationId ?? '')
              : failed ? '读取失败，当前开关待核对'
              : !google.enabled || !google.configured || !enabled ? '写入关闭'
              : google.write_guard?.[key]?.status === 'READY'
                ? (isProd ? '生产写入已开启（含写后读回校验）' : '写入开关开启，按已批准范围执行')
                : '写入状态待核对'}</dd>
          </div>
        ))}
      </dl>}

      {google?.enabled && google?.live_check?.ok && (
        <>
          <div className="crm-settings-row space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-medium">Google 待办双向同步</span>
              <button
                type="button"
                className={btnPrimary}
                disabled={!tasksCanWrite || tasksBusy}
                onClick={() => void syncTasks()}
              >
                {tasksBusy ? '同步中…' : '立即同步待办'}
              </button>
            </div>
            {tasksMsg && <p role="status" className="text-[12.5px] break-words">{tasksMsg}</p>}
          </div>

          <div className="crm-settings-row space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-medium">Google 工作日历（近 14 天）</span>
              <button type="button" className={btn} disabled={calBusy} onClick={() => void loadCalendar()}>
                {calBusy ? '读取中…' : '查看近期日程'}
              </button>
            </div>
            {calMsg && <p role="status" className="text-[12.5px] break-words">{calMsg}</p>}
            {calEvents && (
              <div className="space-y-1 text-[12.5px]">
                <p className="text-[color:var(--muted-foreground)]">
                  日历：{calEvents.calendar_name} · 共 {calEvents.events.length} 项
                </p>
                {calEvents.events.length === 0 ? (
                  <p className="text-[color:var(--muted-foreground)]">未来 14 天暂无安排</p>
                ) : (
                  <ul className="divide-y divide-[var(--card-border)] rounded-md border border-[var(--card-border)]">
                    {calEvents.events.map((ev) => (
                      <li key={ev.id} className="px-3 py-2">
                        <div className="font-medium">{ev.summary || '（无标题）'}</div>
                        <div className="text-[color:var(--muted-foreground)]">
                          {ev.start?.dateTime ? timeFormat.format(new Date(ev.start.dateTime)) : ev.start?.date ?? '—'}
                          {ev.location ? ` · ${ev.location}` : ''}
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}
          </div>

          <div className="crm-settings-row space-y-2">
            <div className="font-medium">Google 通讯录预览与同步（v1.6.1 规范 · 原生「客户」分组）</div>
            <form
              className="flex flex-wrap items-center gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                void loadPreview();
              }}
            >
              <input
                aria-label="搜索要同步至 Google 通讯录的客户"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="输入客户姓名或手机号"
                className={`${inputCls} w-56`}
              />
              <button type="submit" className={btnPrimary} disabled={previewBusy}>
                {previewBusy ? '预览中…' : '生成预览'}
              </button>
            </form>
            {contactsMsg && <p role="status" className="text-[12.5px] break-words">{contactsMsg}</p>}
            {previewItems && previewItems.length === 0 && (
              <p className="text-[12.5px] text-[color:var(--muted-foreground)]">未找到匹配客户</p>
            )}
            {previewItems && previewItems.length > 0 && (
              <ul className="grid gap-2 md:grid-cols-2">
                {previewItems.map((item) => (
                  <li key={item.customer_id} className="space-y-1.5 rounded-lg border border-[var(--card-border)] p-3 text-[12.5px]">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-medium">{item.customer_name}</span>
                      <span className="text-[color:var(--muted-foreground)]">
                        {MATCH_LABEL[item.match_status] ?? item.match_status}
                      </span>
                    </div>
                    <div className="text-[color:var(--muted-foreground)]">
                      手机：{item.phone || '—'} · 组：{item.target_group}
                    </div>
                    <details>
                      <summary className="cursor-pointer text-[12px] text-[color:var(--muted-foreground)]">
                        预览规范备注
                      </summary>
                      <pre className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap break-words rounded bg-[var(--secondary)] p-2 text-[11.5px]">
                        {item.planned_v14_note}
                      </pre>
                    </details>
                    {contactsCanWrite && (
                      <button
                        type="button"
                        className={btn}
                        disabled={Boolean(syncingCustomerId) || item.match_status === 'phone_ambiguous'}
                        onClick={() => void syncContact(item.customer_id, item.customer_name)}
                      >
                        {syncingCustomerId === item.customer_id ? '同步并回读中…' : '写入 Google 通讯录'}
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </div>
        </>
      )}
    </section>
  );
}

function WechatRuntimeSummaryCard({ active }: { active: boolean }) {
  const [status, setStatus] = useState<Awaited<ReturnType<typeof api.getWechatStatus>> | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    api.getWechatStatus()
      .then((res) => { if (!cancelled) { setStatus(res); setFailed(false); } })
      .catch(() => { if (!cancelled) setFailed(true); });
    return () => { cancelled = true; };
  }, [active]);

  const healthy = Boolean(status?.configured && status.doctor.ok);
  return (
    <section className="crm-settings-group" aria-labelledby="settings-wechat">
      <h2 id="settings-wechat">微信群活动发现（weixin-runtime · 只读）</h2>
      <div className="crm-settings-row">
        <p role="status">
          {failed
            ? '读取失败'
            : !status
              ? '正在读取状态…'
              : healthy
                ? `在线 · 已监听 ${status.watched_group_count} 个业务群 · 待审核机会 ${status.pending_opportunity_count} 条`
                : status.configured
                  ? `异常 · ${status.doctor.error ?? '请检查微信进程与密钥'}`
                  : '未配置 WEIXIN_MCP_URL / WEIXIN_MCP_TOKEN'}
        </p>
        <p className="crm-settings-meta">仅读取已勾选的白名单业务群，可在「设置 → 微信群发现」管理监听群与手动扫描，在「待核对 → 群活动」快速建场。</p>
      </div>
    </section>
  );
}

export function ConnectionDetails({
  active,
  section = 'all',
  onToast,
  onUnauthorized,
  onOpenWechatInbox,
}: {
  active: boolean;
  section?: 'all' | 'ai' | 'kjgx' | 'contacts' | 'reminders' | 'google' | 'wechat';
  onToast?: (msg: string) => void;
  onUnauthorized?: () => void;
  onOpenWechatInbox?: () => void;
}) {
  const snapshot = useGoogleConnection(active && (section === 'all' || section === 'google'));
  const google = snapshot.data;
  const reading = googleReading(google, snapshot.lastSuccess, snapshot.failed);
  const showAi = section === 'all' || section === 'ai';
  const showGoogle = section === 'all' || section === 'google';
  const showWechatSummary = section === 'all';
  const showWechatPanel = section === 'wechat';
  if (!showAi && !showGoogle && !showWechatSummary && !showWechatPanel) return null;
  return (
    <>
      {showAi && (
        <section className="crm-settings-group" aria-labelledby="settings-provider">
          <h2 id="settings-provider">自然语言整理</h2>
          <div className="crm-settings-row">
            <ProviderChoice />
          </div>
        </section>
      )}
      {showWechatSummary && <WechatRuntimeSummaryCard active={active} />}
      {showWechatPanel && (
        <WechatSettingsPanel
          active={active}
          onToast={onToast}
          onUnauthorized={onUnauthorized}
          onOpenWechatInbox={onOpenWechatInbox}
        />
      )}
      {showGoogle && (
        <GoogleWorkspacePanel
          google={google}
          failed={snapshot.failed}
          reading={reading}
          onRefreshStatus={snapshot.refreshNow}
          onToast={onToast}
        />
      )}
    </>
  );
}
