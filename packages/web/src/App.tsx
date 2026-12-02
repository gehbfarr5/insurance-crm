import { MotionConfig, motion } from 'motion/react';
import { CalendarDays, Settings, UsersRound } from 'lucide-react';
import type { TodayResult } from '@insurance-crm/shared';
import { LogOut } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ApiUnauthorizedError,
  type DashboardResponse,
  type SyncStatusResponse,
  api,
  clearBearerToken,
  getBearerToken,
  setBearerToken,
  SESSION_ENDED_EVENT,
  TOKEN_STORAGE_KEY,
  ApiRequestError,
} from './api.js';
import { BottomToastHost } from './components/BottomToastHost.js';
import { CampaignsPage } from './components/CampaignsPage.js';
import { DeskPage } from './components/DeskPage.js';
import { KjgxCapsule, KjgxPanel } from './components/KjgxPanel.js';
import { TodayPage, type TodayView } from './components/TodayPage.js';
import { IntakePanel, type IntakeStart } from './components/IntakePanel.js';
import {
  CallRecorder,
  callStorageKey,
  newCall,
  readCall,
  type CallDraft,
  type CallOutcome,
} from './components/CallRecorder.js';
import type { PersonRef } from './components/CustomerPicker.js';
import { ConnectionDetails } from './components/ConnectionDetails.js';
import { SyncPage } from './components/SyncPage.js';
import { useKjgxConnection } from './lib/kjgx.js';
import { hasTodayCache } from './lib/today-cache.js';
import { ConnectionStatusBar, useGoogleConnection } from './components/ConnectionStatusBar.js';
import './shell.css';
import { pushToast } from './lib/toast-bus.js';
import { btnPrimary, inputCls } from './lib/ui.js';

type Page = 'today' | 'desk' | 'campaigns' | 'sync';

export function App() {
  const [session, setSession] = useState({version: 0, message: ''});
  useEffect(() => {
    const reset = (event: Event) => {
      sessionStorage.removeItem(callStorageKey);
      sessionStorage.removeItem('crm.v1.intake');
      sessionStorage.removeItem('crm.v1.composer');
      setSession(old => ({version: old.version + 1, message: (event as CustomEvent<string>).detail || ''}));
    };
    const storage = (event: StorageEvent) => {
      if (event.storageArea === localStorage && (event.key === TOKEN_STORAGE_KEY || event.key === null)) reset(event);
    };
    window.addEventListener(SESSION_ENDED_EVENT, reset);
    window.addEventListener('storage', storage);
    return () => {
      window.removeEventListener(SESSION_ENDED_EVENT, reset);
      window.removeEventListener('storage', storage);
    };
  }, []);
  return <Workspace key={session.version} initialMessage={session.message} />;
}

function Workspace({initialMessage}: {initialMessage: string}) {
  const [auth, setAuth] = useState<'checking' | 'cached' | 'ok' | 'required'>('checking');
  const [page, setPage] = useState<Page>(() => (readCall() ? 'desk' : 'today'));
  const [view, setView] = useState<TodayView>('home');
  const [cameFromDesk, setCameFromDesk] = useState(false);
  const [focus, setFocus] = useState<{ id: string; sequence: number } | null>(null);
  const [campaignFocus, setCampaignFocus] = useState<{ id: string; sequence: number } | null>(null);
  const [source, setSource] = useState<TodayResult | null>(null);
  const [revision, setRevision] = useState(0);
  const [screeningFocus, setScreeningFocus] = useState<{id:string;name:string} | null>(null);
  const [intake, setIntake] = useState<IntakeStart | null>(null);
  const [call, setCall] = useState<CallDraft | null>(readCall);
  const [showCall, setShowCall] = useState(() => Boolean(readCall()));
  const [authFailure, setAuthFailure] = useState('');
  const callRef = useRef<CallDraft | null>(call);
  function saveCall(d: CallDraft) {
    sessionStorage.setItem(callStorageKey, JSON.stringify(d));
    callRef.current = d;
    setCall(d);
  }
  function closeCall() {
    if (callRef.current?.pending) return;
    sessionStorage.removeItem(callStorageKey);
    callRef.current = null;
    setCall(null);
    setShowCall(false);
  }
  function startCall(c: PersonRef | null, outcome: CallOutcome | '' = '') {
    if (callRef.current) {
      setShowCall(true);
      return;
    }
    saveCall(newCall(c, outcome));
    setShowCall(true);
  }
  const pendingDial = useRef(false);
  function dial(c: PersonRef) {
    if (callRef.current) {
      setShowCall(true);
      return false;
    }
    saveCall(newCall(c));
    pendingDial.current = true;
    return true;
  }
  useEffect(() => {
    const returned = () => {
      if (document.visibilityState === 'visible' && pendingDial.current && callRef.current) {
        pendingDial.current = false;
        setShowCall(true);
      }
    };
    document.addEventListener('visibilitychange', returned);
    window.addEventListener('focus', returned);
    window.addEventListener('pageshow', returned);
    return () => {
      document.removeEventListener('visibilitychange', returned);
      window.removeEventListener('focus', returned);
      window.removeEventListener('pageshow', returned);
    };
  }, []);
  const changed = useCallback(() => setRevision((n) => n + 1), []);
  function customer(id: string) {
    setPage('desk');
    setFocus({ id, sequence: Date.now() });
  }
  function activity(id?: string) {
    setCampaignFocus(id ? { id, sequence: Date.now() } : null);
    goto('campaigns');
  }
  function openCalendar() {
    setCameFromDesk(true);
    setView('calendar');
    setPage('today');
  }

  const [campaignsMounted, setCampaignsMounted] = useState(false);
  const [syncMounted, setSyncMounted] = useState(false);
  const [stats, setStats] = useState<DashboardResponse['stats'] | null>(null);
  const [syncStatus, setSyncStatus] = useState<SyncStatusResponse | null>(null);
  const [kjgxOpen, setKjgxOpen] = useState(false);
  const [loginToken, setLoginToken] = useState('');
  const [loginError, setLoginError] = useState<string | null>(initialMessage || null);

  const toast = useCallback((text: string) => {
    pushToast({ text, durationMs: 3200 });
  }, []);
  const onUnauthorized = useCallback(() => setAuth('required'), []);

  const verifySequence = useRef(0);
  const refreshMeta = useCallback(async () => {
    const seq = ++verifySequence.current;
    const token = getBearerToken();
    const current = () => seq === verifySequence.current && token === getBearerToken();
    if (token) {
      void hasTodayCache(token).then(found => {
        if (found && current()) setAuth(old => old === 'checking' ? 'cached' : old);
      }).catch(() => { /* Online authentication remains available if device storage is unavailable. */ });
    }
    try {
      const dashboard = await api.getDashboard();
      if (!current()) return;
      setStats(dashboard.stats);
      setAuthFailure('');
      setAuth('ok');
    } catch (err) {
      if (!current()) return;
      if (err instanceof ApiUnauthorizedError || (err instanceof ApiRequestError && err.status === 403)) {
        if (token && err instanceof ApiRequestError) clearBearerToken('当前身份无法访问 CRM');
        setAuth('required');
        return;
      }
      setAuthFailure(err instanceof Error ? err.message : String(err));
      const available = token && await hasTodayCache(token).catch(() => false);
      if (current()) setAuth(available ? 'cached' : 'checking');
    }
  }, []);

  useEffect(() => {
    void refreshMeta();
    const check = () => void refreshMeta();
    const timer = window.setInterval(check, 60_000);
    window.addEventListener('online', check);
    window.addEventListener('offline', check);
    return () => {
      ++verifySequence.current;
      window.clearInterval(timer);
      window.removeEventListener('online', check);
      window.removeEventListener('offline', check);
    };
  }, [refreshMeta]);

  // Sync diagnostics may contact Apple. Keep them off the login and Today critical path.
  const needsSyncDetails = auth === 'ok' && (page === 'sync' || page === 'desk');
  const refreshSync = useCallback(async () => {
    const token = getBearerToken();
    try {
      const status = await api.getSyncStatus();
      if (getBearerToken() === token) setSyncStatus(status);
    } catch {
      if (getBearerToken() === token) setSyncStatus(null);
    }
  }, []);
  useEffect(() => {
    if (needsSyncDetails) void refreshSync();
  }, [needsSyncDetails, refreshSync]);

  const kjgx = useKjgxConnection(auth === 'ok');
  const google = useGoogleConnection(auth === 'ok');

  const goto = (p: Page) => {
    setPage(p);
    if (p === 'campaigns') setCampaignsMounted(true);
    if (p === 'sync') setSyncMounted(true);
  };

  if (auth === 'required') {
    return (
      <main className="grid min-h-dvh place-items-center bg-[var(--background)] p-4">
        <form
          className="w-full max-w-sm space-y-4 rounded-xl border border-[var(--card-border)] bg-[var(--card)] p-6"
          onSubmit={async (e) => {
            e.preventDefault();
            setBearerToken(loginToken);
            try {
              await api.getDashboard();
              setLoginToken('');
              setLoginError(null);
              setAuth('ok');
              void refreshMeta();
            } catch (err) {
              if (getBearerToken()) clearBearerToken(err instanceof Error ? err.message : '登录失败');
              setLoginError(err instanceof Error ? err.message : '认证失败，请核对密钥');
            }
          }}
        >
          <div>
            <h1 className="text-[16px] font-semibold">CRM</h1>
            <p className="text-[13px] text-[color:var(--muted-foreground)]">输入访问密钥，仅保存在当前浏览器</p>
          </div>
          {loginError && (
            <div role="alert" className="text-[color:var(--error)]">
              {loginError}
            </div>
          )}
          <label className="block space-y-1">
            <span className="text-[13px] text-[color:var(--muted-foreground)]">访问密钥</span>
            <input
              type="password"
              required
              autoFocus
              autoComplete="current-password"
              value={loginToken}
              onChange={(e) => setLoginToken(e.target.value)}
              className={`${inputCls} w-full`}
            />
          </label>
          <button type="submit" className={`${btnPrimary} w-full`}>
            进入
          </button>
        </form>
      </main>
    );
  }

  if (auth === 'checking')
    return (
      <main className="crm-today" role="status">
        {authFailure ? '无法连接 CRM · ' + authFailure : '正在连接 CRM…'}{' '}
        {authFailure && (
          <button className="crm-link" onClick={() => void refreshMeta()}>
            重新连接
          </button>
        )}
      </main>
    );
  const NAV = [
    { id: 'today' as const, label: 'Today', icon: CalendarDays },
    { id: 'desk' as const, label: '客户', icon: UsersRound },
  ];
  const cachedOnly = auth === 'cached';
  const currentPage = cachedOnly ? 'today' : page;
  const primary = currentPage === 'campaigns' ? 'today' : currentPage;
  function navigate(p: 'today' | 'desk') {
    setCameFromDesk(false);
    if (p === 'today') setView('home');
    goto(p);
  }
  return (
    <MotionConfig reducedMotion="user">
      <header className="crm-bar">
        <span className="crm-brand">CRM</span>
        <nav aria-label="主导航" className="crm-main-nav">
          {NAV.map((n) => (
            <button key={n.id} onClick={() => navigate(n.id)} disabled={cachedOnly && n.id !== 'today'} aria-current={primary === n.id ? 'page' : undefined}>
              {primary === n.id && <motion.span aria-hidden="true" className="crm-nav-selection" layoutId="primary-selection" transition={{type:'spring',stiffness:440,damping:38}} />}
              <n.icon size={18} />
              {n.label}
            </button>
          ))}
        </nav>
        <div className="crm-bar-tools">
          <button
            disabled={cachedOnly}
            aria-label="设置 · 连接与同步"
            aria-current={page === 'sync' ? 'page' : undefined}
            onClick={() => goto('sync')}
          >
            <Settings size={18} />
            <span>设置</span>
          </button>
          {getBearerToken() && (
            <button
              aria-label="退出登录"
              onClick={() => clearBearerToken()}
            >
              <LogOut size={17} />
            </button>
          )}
        </div>
      </header>
      <ConnectionStatusBar awayFromToday={currentPage !== 'today'} access={cachedOnly ? (authFailure ? 'unreachable' : 'checking') : 'ready'} kjgx={kjgx} source={cachedOnly ? null : source} google={google} />
      {cachedOnly && <div className="crm-offline-notice" role="status">
        {authFailure ? 'CRM 暂未连通，正在查看设备上次保存的安排。' : '正在核对连接，先显示上次保存的安排。'}
        {authFailure && <button className="crm-link" onClick={() => void refreshMeta()}>重新连接</button>}
      </div>}
      <main className="crm-content">
        {currentPage === 'today' && (
          <TodayPage
            view={view}
            onView={setView}
            onScreening={(id,name) => { setScreeningFocus({id,name}); setPage('desk'); }}
            readOnly={cachedOnly}
            onIntake={v => { if (!cachedOnly) setIntake(v); }}
            onCampaign={id => { if (!cachedOnly) activity(id); }}
            onCustomer={id => { if (!cachedOnly) customer(id); }}
            onSource={setSource}
            revision={revision}
            onBack={
              cameFromDesk
                ? () => {
                    setCameFromDesk(false);
                    setPage('desk');
                  }
                : undefined
            }
          />
        )}
        {!cachedOnly && <div hidden={page !== 'desk'}>
          <DeskPage
            screeningFocus={screeningFocus}
            active={page === 'desk'}
            focus={focus}
            revision={revision}
            onOpenMemo={(person) => setIntake({ person })}
            onCalendar={openCalendar}
            onCampaign={activity}
            onCall={startCall}
            onDial={dial}
            syncStatus={syncStatus}
            onToast={toast}
            onUnauthorized={onUnauthorized}
          />
        </div>}
        {!cachedOnly && campaignsMounted && (
          <div hidden={page !== 'campaigns'}>
            <div className="crm-subnav">
              <button
                className="crm-link"
                onClick={() => {
                  setPage('today');
                  setView('calendar');
                }}
              >
                ← 返回工作日历
              </button>
            </div>
            <CampaignsPage
              focus={campaignFocus}
              onCustomer={customer}
              onToast={toast}
              onUnauthorized={onUnauthorized}
            />
          </div>
        )}
        {!cachedOnly && syncMounted && (
          <div hidden={page !== 'sync'}>
            <div className="crm-desk-header">
              <div>
                <p className="crm-eyebrow">设置</p>
                <h1>连接与同步</h1>
              </div>
              <KjgxCapsule state={kjgx.state} status={kjgx.status} onClick={() => setKjgxOpen(true)} />
            </div>
            {stats && (
              <p className="crm-subnav">
                {stats.pending_kjgx_jobs} 项待回写 · {stats.open_conflicts} 项待核对
              </p>
            )}
            <ConnectionDetails google={google} />
            <SyncPage sync={syncStatus} onToast={toast} onChanged={() => { void refreshMeta(); void refreshSync(); }} />
          </div>
        )}
      </main>
      {!cachedOnly && showCall && call && <CallRecorder draft={call} onChange={saveCall} onClose={closeCall} onSaved={changed} />}
      {!cachedOnly && intake && (
        <IntakePanel
          start={intake}
          source={source}
          onClose={() => setIntake(null)}
          onSaved={changed}
          onCustomer={(id) => {
            setIntake(null);
            customer(id);
          }}
        />
      )}
      <KjgxPanel
        open={!cachedOnly && kjgxOpen}
        onClose={() => setKjgxOpen(false)}
        state={kjgx.state}
        status={kjgx.status}
        check={kjgx.check}
        onToast={toast}
      />

      <BottomToastHost />
    </MotionConfig>
  );
}
