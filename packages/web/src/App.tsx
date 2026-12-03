import { MotionConfig } from 'motion/react';
import { CalendarDays, ChevronLeft, LogOut, Settings, UsersRound } from 'lucide-react';
import type { TodayResult } from '@insurance-crm/shared';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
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
import { TodayPage } from './components/TodayPage.js';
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
import './shell.css';
import { pushToast } from './lib/toast-bus.js';
import { btn, btnPrimary, inputCls } from './lib/ui.js';
import { loadFilters, todayScreeningToDeskFilters } from './lib/desk-filters.js';
import { dayKey, dayLabel } from './lib/today-date.js';
import { useTodayQuery } from './lib/useTodayQuery.js';
import { useWorkspaceNavigation, workspaceBackLabel, type DeskLocation, type TodayLocation } from './lib/workspace-navigation.js';

const todayHome = { page: 'today', location: { view: 'home' } } as const;
const workCalendar = { page: 'today', location: { view: 'calendar' } } as const;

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
  const [call, setCall] = useState<CallDraft | null>(readCall);
  const [initialDesk] = useState<DeskLocation>(() => ({ filters: loadFilters(), offset: 0, screening: null }));
  const { route, entryId, list, previous, onListReady, open, replace, back } = useWorkspaceNavigation(
    call ? { page: 'desk', list: initialDesk, customerId: null } : todayHome,
  );
  const { page } = route;
  const cachedOnly = auth === 'cached';
  const currentPage = cachedOnly && page !== 'sync' ? 'today' : page;
  const todayActive = currentPage === 'today';
  const [todayVisited, setTodayVisited] = useState(false);
  const lastToday = useRef<TodayLocation>(todayHome.location);
  const todayQuery = useTodayQuery();
  useEffect(() => {
    if (todayActive) setTodayVisited(true);
  }, [todayActive]);
  const lastDesk = useRef(initialDesk);
  const lastLiveDesk = useRef(initialDesk);
  const listLocation = route.page === 'desk' ? route.list : lastDesk.current;
  useLayoutEffect(() => {
    if (route.page === 'today') lastToday.current = route.location;
    if (route.page !== 'desk') return;
    lastDesk.current = route.list;
    if (!route.list.screening && !route.list.fromTodayQuery) lastLiveDesk.current = route.list;
  }, [route]);
  const backLabel = workspaceBackLabel(previous);
  const [source, setSource] = useState<TodayResult | null>(null);
  const [revision, setRevision] = useState(0);
  const [intake, setIntake] = useState<IntakeStart | null>(null);
  const [showCall, setShowCall] = useState(() => Boolean(call));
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
    if (route.page === 'desk' && route.customerId === id) return;
    open({ page: 'desk', list: listLocation, customerId: id });
  }
  function activity(id?: string) {
    if (route.page === 'campaigns' && route.activityId === (id ?? null)) return;
    setCampaignsMounted(true);
    open({ page: 'campaigns', activityId: id ?? null });
  }
  function openCalendar() {
    open(workCalendar);
  }
  function screeningList(screening: NonNullable<DeskLocation['screening']>) {
    open({ page: 'desk', list: { ...listLocation, screening, offset: 0 }, customerId: null });
  }
  function liveList() {
    const live = { page: 'desk', list: lastLiveDesk.current, customerId: null } as const;
    if (previous?.page === 'desk' && !previous.customerId && !previous.list.screening) {
      back(live);
    } else {
      open(live);
    }
  }

  const [campaignsMounted, setCampaignsMounted] = useState(false);
  const [syncMounted, setSyncMounted] = useState(false);
  const [stats, setStats] = useState<DashboardResponse['stats'] | null>(null);
  const [syncStatus, setSyncStatus] = useState<SyncStatusResponse | null>(null);
  const [kjgxOpen, setKjgxOpen] = useState(false);
  useEffect(() => {
    if (page !== 'sync') setKjgxOpen(false);
  }, [page]);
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

  const kjgx = useKjgxConnection(auth === 'ok' &&
    (page === 'sync' || (route.page === 'desk' && route.customerId !== null)));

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
  const primary = currentPage === 'campaigns' ? 'today' : currentPage;
  const displayedToday = route.page === 'today' ? route.location : cachedOnly ? todayHome.location : lastToday.current;
  const homeDay = todayActive && displayedToday.view === 'home' ? dayKey(new Date()) : undefined;
  const workspace = todayActive ? 'today' : undefined;
  function navigate(p: 'today' | 'desk') {
    if (p === 'today' && (route.page !== 'today' || route.location.view !== 'home')) open(todayHome);
    if (p === 'desk' && (route.page !== 'desk' || route.customerId)) {
      const list = route.page !== 'desk' && listLocation.fromTodayQuery ? lastLiveDesk.current : listLocation;
      open({ page: 'desk', list, customerId: null });
    }
  }
  return (
    <MotionConfig reducedMotion="user">
      <div className="ac-app-frame">
        <div className="ac-app-main">
          <header className="crm-bar" data-today-home={homeDay ? true : undefined}>
            <span className="crm-brand">CRM</span>
            <nav aria-label="主导航" className="crm-main-nav">
              {NAV.map((n) => (
                <button key={n.id} className="crm-control crm-control--ghost" onClick={() => navigate(n.id)} disabled={cachedOnly && n.id !== 'today'} aria-current={primary === n.id ? 'page' : undefined}>
                  <n.icon size={15} absoluteStrokeWidth aria-hidden="true" />
                  {n.label}
                </button>
              ))}
            </nav>
            <div className="crm-bar-tools">
              {homeDay && <time className="crm-bar-date" dateTime={homeDay}>
                {dayLabel(homeDay, { month: 'long', day: 'numeric', weekday: 'long' })}
              </time>}
              <button
                className="crm-control crm-control--ghost"
                aria-label="设置 · 连接与同步"
                aria-current={currentPage === 'sync' ? 'page' : undefined}
                onClick={() => {
                  if (route.page === 'sync') return;
                  setSyncMounted(true);
                  open({ page: 'sync' });
                }}
              >
                <Settings size={15} absoluteStrokeWidth aria-hidden="true" />
                <span>设置</span>
              </button>
            </div>
          </header>
      {cachedOnly && <div className="crm-offline-notice" role="status">
        {authFailure ? 'CRM 暂未连通，正在查看设备上次保存的安排。' : '正在核对连接，先显示上次保存的安排。'}
        {authFailure && <button className="crm-link" onClick={() => void refreshMeta()}>重新连接</button>}
      </div>}
      <main className="crm-content" data-workspace={workspace}>
        {(todayActive || todayVisited) && <div hidden={!todayActive}>
          <TodayPage
            location={displayedToday}
            onView={location => open({ page: 'today', location })}
            onViewChange={location => {
              if (route.page === 'today') replace({ page: 'today', location });
            }}
            onScreening={(id, name) => screeningList({ id, name })}
            onQueryScreening={(filters, selectionKey) => open({
              page: 'desk', customerId: null,
              list: { filters: todayScreeningToDeskFilters(filters), offset: 0, screening: null, fromTodayQuery: { selectionKey } },
            })}
            query={todayQuery}
            active={todayActive}
            readOnly={cachedOnly}
            onIntake={v => { if (!cachedOnly) setIntake(v); }}
            onCampaign={id => { if (!cachedOnly) activity(id); }}
            onCustomer={id => { if (!cachedOnly) customer(id); }}
            onSource={setSource}
            revision={revision}
            backLabel={previous ? backLabel : '返回 Today'}
            onBack={() => back(todayHome)}
          />
        </div>}
        {!cachedOnly && <div hidden={page !== 'desk'}>
          <DeskPage
            location={listLocation}
            listRef={list}
            onListReady={onListReady}
            active={page === 'desk'}
            customerId={route.page === 'desk' ? route.customerId : null}
            backLabel={previous ? backLabel : '返回客户列表'}
            canReturn={!!previous}
            onReturn={() => back(todayHome)}
            onCloseCustomer={() => {
              if (route.page === 'desk' && route.customerId) {
                back({ page: 'desk', list: listLocation, customerId: null });
              }
            }}
            onCustomer={customer}
            onListChange={list => {
              if (route.page === 'desk') replace({ ...route, list });
            }}
            onScreening={screening => { if (screening) screeningList(screening); else liveList(); }}
            revision={revision}
            onOpenMemo={(person) => setIntake({ person })}
            onCalendar={openCalendar}
            onCampaign={activity}
            onCall={startCall}
            onDial={dial}
            syncStatus={syncStatus}
            kjgxState={kjgx.state}
            onToast={toast}
            onUnauthorized={onUnauthorized}
          />
        </div>}
        {!cachedOnly && campaignsMounted && (
          <div hidden={page !== 'campaigns'}>
            <div className="crm-subnav">
              <button className={btn} onClick={() => back(workCalendar)}>
                <ChevronLeft size={16} aria-hidden="true" /> {previous ? backLabel : '返回工作日历'}
              </button>
            </div>
            <CampaignsPage
              selectedId={route.page === 'campaigns' ? route.activityId : null}
              onSelect={activityId => replace({ page: 'campaigns', activityId }, entryId)}
              onCustomer={customer}
              onToast={toast}
              onUnauthorized={onUnauthorized}
            />
          </div>
        )}
        {syncMounted && (
          <div className="crm-settings" hidden={page !== 'sync'}>
            <div className="crm-desk-header crm-settings-head">
              <div>
                <button className={btn} onClick={() => back(todayHome)}>
                  <ChevronLeft size={16} aria-hidden="true" /> {!cachedOnly && previous ? backLabel : '返回 Today'}
                </button>
                <h1>连接与同步</h1>
              </div>
              <div className="crm-actions flex-wrap">
                {!cachedOnly && <KjgxCapsule state={kjgx.state} status={kjgx.status} onClick={() => setKjgxOpen(true)} />}
                {getBearerToken() && <button type="button" className={btn} onClick={() => clearBearerToken()}>
                  <LogOut size={16} absoluteStrokeWidth aria-hidden="true" />退出登录
                </button>}
              </div>
            </div>
            {!cachedOnly && <div className="crm-settings-groups">
              {stats && (
                <p className="crm-settings-meta">
                  {stats.pending_kjgx_jobs} 项待回写 · {stats.open_conflicts} 项待核对
                </p>
              )}
              <ConnectionDetails active={page === 'sync'} />
              <SyncPage sync={syncStatus} onToast={toast} onChanged={() => { void refreshMeta(); void refreshSync(); }} />
            </div>}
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
        open={!cachedOnly && page === 'sync' && kjgxOpen}
        onClose={() => setKjgxOpen(false)}
        state={kjgx.state}
        status={kjgx.status}
        check={kjgx.check}
        onToast={toast}
      />

      <BottomToastHost />
        </div>
      </div>
    </MotionConfig>
  );
}
