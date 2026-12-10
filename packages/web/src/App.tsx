import { MotionConfig } from 'motion/react';
import {
  ArrowLeft,
  Asterisk,
  BellRing,
  CalendarDays,
  CalendarRange,
  ChevronLeft,
  ContactRound,
  Globe,
  ListChecks,
  LogOut,
  PanelLeft,
  RefreshCw,
  Search,
  Settings,
  SlidersHorizontal,
  Sparkles,
  UsersRound,
} from 'lucide-react';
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
import { QuickAgentOverlay } from './components/QuickAgentOverlay.js';
import { SyncPage } from './components/SyncPage.js';
import { useKjgxConnection } from './lib/kjgx.js';
import { hasTodayCache } from './lib/today-cache.js';
import cpicLogo from './assets/cpic-logo.png';
import './shell.css';
import { pushToast } from './lib/toast-bus.js';
import { btnPrimary, inputCls } from './lib/ui.js';
import { loadFilters, todayScreeningToDeskFilters } from './lib/desk-filters.js';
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
  const [sidebarOpen, setSidebarOpen] = useState(() => window.matchMedia('(min-width: 768px)').matches);
  const [aiOpen, setAiOpen] = useState(false);
  const [stats, setStats] = useState<DashboardResponse['stats'] | null>(null);
  const [syncStatus, setSyncStatus] = useState<SyncStatusResponse | null>(null);
  const [kjgxOpen, setKjgxOpen] = useState(false);
  const [settingsSection, setSettingsSection] = useState<'all' | 'ai' | 'kjgx' | 'contacts' | 'reminders' | 'google'>('all');
  const [settingsSearch, setSettingsSearch] = useState('');
  const settingsSearchRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (page !== 'sync') setKjgxOpen(false);
  }, [page]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setAiOpen((v) => !v);
        return;
      }
      const tag = (e.target as HTMLElement | null)?.tagName;
      const typing = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (e.target as HTMLElement | null)?.isContentEditable;
      if (e.key === '/' && !e.metaKey && !e.ctrlKey && !e.altKey && !typing && settingsSearchRef.current) {
        e.preventDefault();
        settingsSearchRef.current.focus();
        return;
      }
      if (e.key === '[' && !e.metaKey && !e.ctrlKey && !e.altKey && !typing) {
        e.preventDefault();
        setSidebarOpen((v) => !v);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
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
  const displayedToday = route.page === 'today' ? route.location : cachedOnly ? todayHome.location : lastToday.current;
  const workspace = todayActive ? 'today' : undefined;
  const closeMobileSidebar = () => {
    if (window.matchMedia('(max-width: 767px)').matches) setSidebarOpen(false);
  };
  function navigateTo(target: 'today' | 'desk' | 'calendar' | 'tasks' | 'sync') {
    closeMobileSidebar();
    if (target === 'today') {
      if (route.page !== 'today' || route.location.view !== 'home') open(todayHome);
      return;
    }
    if (target === 'calendar') {
      if (route.page !== 'today' || route.location.view !== 'calendar') open(workCalendar);
      return;
    }
    if (target === 'tasks') {
      if (route.page !== 'today' || route.location.view !== 'tasks') open({ page: 'today', location: { view: 'tasks' } });
      return;
    }
    if (target === 'sync') {
      if (route.page === 'sync') return;
      setSyncMounted(true);
      open({ page: 'sync' });
      return;
    }
    if (route.page !== 'desk' || route.customerId) {
      const nextList = route.page !== 'desk' && listLocation.fromTodayQuery ? lastLiveDesk.current : listLocation;
      open({ page: 'desk', list: nextList, customerId: null });
    }
  }
  const activeNav =
    currentPage === 'sync' ? 'sync'
      : currentPage === 'desk' ? 'desk'
        : currentPage === 'today' && displayedToday.view === 'calendar' ? 'calendar'
          : currentPage === 'today' && displayedToday.view === 'tasks' ? 'tasks'
            : 'today';
  const isSubpage =
    (currentPage === 'desk' && route.page === 'desk' && Boolean(route.customerId)) ||
    currentPage === 'campaigns';
  const handleTopBack = () => {
    if (route.page === 'desk' && route.customerId) {
      back({ page: 'desk', list: listLocation, customerId: null });
    } else if (route.page === 'campaigns') {
      back(workCalendar);
    } else {
      back(todayHome);
    }
  };
  const breadcrumb: { parent?: string; current: string; icon: typeof CalendarDays } =
    currentPage === 'sync' ? { current: '设置', icon: Settings }
      : currentPage === 'campaigns' ? { parent: '工作日历', current: '活动记录', icon: CalendarRange }
        : currentPage === 'desk'
          ? (route.page === 'desk' && route.customerId
            ? { parent: '客户', current: '客户档案', icon: UsersRound }
            : { current: '客户', icon: UsersRound })
          : displayedToday.view === 'calendar' ? { current: '工作日历', icon: CalendarRange }
            : displayedToday.view === 'tasks' ? { current: '全部待办', icon: ListChecks }
              : { current: 'Today', icon: CalendarDays };
  const BreadcrumbIcon = breadcrumb.icon;

  const settingsNavGroups: ReadonlyArray<{
    label: string;
    items: ReadonlyArray<{
      id: 'all' | 'ai' | 'kjgx' | 'contacts' | 'reminders' | 'google';
      label: string;
      keywords: string;
      icon: typeof Settings;
    }>;
  }> = [
    {
      label: '常规与连接',
      items: [
        { id: 'all', label: '连接与同步', keywords: '全部 概览 常规 general', icon: SlidersHorizontal },
        { id: 'ai', label: '自然语言整理', keywords: 'ai 模型 llm provider', icon: Sparkles },
        { id: 'kjgx', label: '科技个险回写', keywords: 'kjgx 回写 队列 指纹', icon: RefreshCw },
      ],
    },
    {
      label: '同步集成',
      items: [
        { id: 'contacts', label: 'iPhone 通讯录', keywords: 'icloud 通讯录 联系人 contacts', icon: ContactRound },
        { id: 'reminders', label: 'iPhone 提醒事项', keywords: 'icloud 提醒 待办 reminders', icon: BellRing },
        { id: 'google', label: 'Google 备用连接', keywords: 'google 备用 日历 联系人', icon: Globe },
      ],
    },
  ];
  const sq = settingsSearch.trim().toLowerCase();
  const activeSettingsTitle =
    settingsNavGroups.flatMap((g) => g.items).find((i) => i.id === settingsSection)?.label ?? '连接与同步';

  return (
    <MotionConfig reducedMotion="user">
      {syncMounted && currentPage === 'sync' && (
        <div className="ac-settings-shell">
          <aside className="ac-settings-sidebar" aria-label="设置导航">
            <div className="ac-settings-sidebar-top">
              <button
                type="button"
                className="ac-settings-back"
                onClick={() => back(todayHome)}
              >
                <ArrowLeft size={14} strokeWidth={2} aria-hidden="true" />
                <span>返回应用</span>
              </button>
              <h2 className="ac-settings-sidebar-title">全部设置</h2>
              <label className="ac-settings-search-wrap">
                <Search size={13} strokeWidth={2} className="ac-settings-search-icon" aria-hidden="true" />
                <input
                  ref={settingsSearchRef}
                  type="search"
                  value={settingsSearch}
                  onChange={(e) => setSettingsSearch(e.target.value)}
                  placeholder="快速搜索"
                  aria-label="快速搜索设置"
                  className="ac-settings-search-input"
                />
                {!settingsSearch && <kbd className="ac-settings-search-kbd" aria-hidden="true">/</kbd>}
              </label>
            </div>

            <nav className="ac-settings-nav-scroll" aria-label="设置分类">
              {settingsNavGroups.map((group) => {
                const visible = sq
                  ? group.items.filter((it) => `${it.label} ${it.keywords}`.toLowerCase().includes(sq))
                  : group.items;
                if (visible.length === 0) return null;
                return (
                  <div key={group.label} className="ac-settings-nav-group">
                    <div className="ac-settings-nav-label">{group.label}</div>
                    {visible.map((item) => {
                      const Icon = item.icon;
                      return (
                        <button
                          key={item.id}
                          type="button"
                          className="ac-settings-nav-item"
                          aria-current={settingsSection === item.id ? 'page' : undefined}
                          onClick={() => setSettingsSection(item.id)}
                        >
                          <Icon size={15} strokeWidth={2} aria-hidden="true" />
                          <span className="truncate">{item.label}</span>
                        </button>
                      );
                    })}
                  </div>
                );
              })}
            </nav>

            {getBearerToken() && (
              <div className="ac-settings-sidebar-footer">
                <button
                  type="button"
                  className="ac-settings-nav-item"
                  onClick={() => clearBearerToken()}
                >
                  <LogOut size={15} strokeWidth={2} aria-hidden="true" />
                  <span>退出登录</span>
                </button>
              </div>
            )}
          </aside>

          <main className="ac-settings-canvas">
            <div className="crm-settings">
              <div className="crm-settings-head">
                <div>
                  <h1>{activeSettingsTitle}</h1>
                  {stats && settingsSection === 'all' && (
                    <p className="crm-settings-meta mt-1">
                      {stats.pending_kjgx_jobs} 项待回写 · {stats.open_conflicts} 项待核对
                    </p>
                  )}
                </div>
                <div className="crm-actions flex-wrap">
                  {!cachedOnly && (settingsSection === 'all' || settingsSection === 'kjgx') && (
                    <KjgxCapsule state={kjgx.state} status={kjgx.status} onClick={() => setKjgxOpen(true)} />
                  )}
                </div>
              </div>
              {!cachedOnly && (
                <div className="crm-settings-groups">
                  <ConnectionDetails active={page === 'sync'} section={settingsSection} />
                  <SyncPage
                    sync={syncStatus}
                    section={settingsSection}
                    onToast={toast}
                    onChanged={() => { void refreshMeta(); void refreshSync(); }}
                  />
                </div>
              )}
            </div>
          </main>
        </div>
      )}

      <div className="ac-app-frame" data-workspace={currentPage} hidden={currentPage === 'sync'}>
        {sidebarOpen && <div className="ac-sidebar-backdrop" onClick={() => setSidebarOpen(false)} />}
        <aside className="ac-sidebar" data-collapsed={!sidebarOpen} aria-label="侧边导航">
          <div className="ac-sidebar-head">
            <button type="button" className="ac-sidebar-workspace" aria-label="太平洋保险 · 返回 Today" onClick={() => navigateTo('today')}>
              <img src={cpicLogo} alt="太平洋保险 CPIC" className="ac-sidebar-logo" />
            </button>
            <button
              type="button"
              className="ac-sidebar-collapse"
              aria-label={sidebarOpen ? '收起侧栏' : '展开侧栏'}
              title={sidebarOpen ? '收起侧栏 ([)' : undefined}
              onClick={() => setSidebarOpen((v) => !v)}
            >
              <PanelLeft size={16} strokeWidth={2} aria-hidden="true" />
              <span className="ac-rail-tip" role="tooltip">展开侧栏 <kbd>[</kbd></span>
            </button>
          </div>

          <div className="ac-sidebar-body">
            <div className="ac-sidebar-groups">
              <div className="ac-sidebar-group">
                <div className="ac-sidebar-group-label">工作台</div>
                <nav aria-label="主导航" className="ac-sidebar-nav">
                  <button
                    type="button"
                    className="ac-sidebar-item"
                    aria-current={activeNav === 'today' ? 'page' : undefined}
                    onClick={() => navigateTo('today')}
                  >
                    <CalendarDays size={16} strokeWidth={2} aria-hidden="true" />
                    <span className="ac-sidebar-label truncate">Today</span>
                    <span className="ac-rail-tip" role="tooltip">Today</span>
                  </button>
                  <button
                    type="button"
                    className="ac-sidebar-item"
                    disabled={cachedOnly}
                    aria-current={activeNav === 'desk' ? 'page' : undefined}
                    onClick={() => navigateTo('desk')}
                  >
                    <UsersRound size={16} strokeWidth={2} aria-hidden="true" />
                    <span className="ac-sidebar-label truncate">客户</span>
                    <span className="ac-rail-tip" role="tooltip">客户</span>
                  </button>
                  <button
                    type="button"
                    className="ac-sidebar-item"
                    aria-current={activeNav === 'calendar' ? 'page' : undefined}
                    onClick={() => navigateTo('calendar')}
                  >
                    <CalendarRange size={16} strokeWidth={2} aria-hidden="true" />
                    <span className="ac-sidebar-label truncate">工作日历</span>
                    <span className="ac-rail-tip" role="tooltip">工作日历</span>
                  </button>
                  <button
                    type="button"
                    className="ac-sidebar-item"
                    aria-current={activeNav === 'tasks' ? 'page' : undefined}
                    onClick={() => navigateTo('tasks')}
                  >
                    <ListChecks size={16} strokeWidth={2} aria-hidden="true" />
                    <span className="ac-sidebar-label truncate">全部待办</span>
                    <span className="ac-rail-tip" role="tooltip">全部待办</span>
                  </button>
                </nav>
              </div>
            </div>

            <div className="ac-sidebar-footer">
              <button
                type="button"
                className="ac-sidebar-item"
                aria-current={activeNav === 'sync' ? 'page' : undefined}
                onClick={() => navigateTo('sync')}
              >
                <Settings size={16} strokeWidth={2} aria-hidden="true" />
                <span className="ac-sidebar-label truncate">设置</span>
                <span className="ac-rail-tip" role="tooltip">设置</span>
              </button>
            </div>
          </div>
        </aside>

        <div className="ac-app-main">
          <header className="crm-bar" data-subpage={isSubpage ? 'true' : undefined}>
            <div className="crm-bar-left">
              {!isSubpage && (
                <button
                  type="button"
                  className="ac-bar-icon-btn ac-mobile-sidebar-toggle"
                  aria-label="展开侧栏"
                  onClick={() => setSidebarOpen(true)}
                >
                  <PanelLeft size={16} strokeWidth={2} aria-hidden="true" />
                </button>
              )}
              {isSubpage && (
                <>
                  <button
                    type="button"
                    className="ac-bar-icon-btn ac-desktop-back"
                    aria-label={previous ? backLabel : '返回'}
                    title={previous ? backLabel : '返回'}
                    onClick={handleTopBack}
                  >
                    <ChevronLeft size={16} strokeWidth={2} aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    className="ac-mobile-back"
                    onClick={handleTopBack}
                  >
                    <ChevronLeft size={16} strokeWidth={2} aria-hidden="true" />
                    返回
                  </button>
                </>
              )}
              <nav aria-label="当前位置" className="ac-bar-breadcrumb">
                <BreadcrumbIcon size={16} strokeWidth={2} aria-hidden="true" />
                {breadcrumb.parent && (
                  <>
                    <button
                      type="button"
                      className="cursor-pointer text-[13px] text-[color:var(--muted-foreground)] transition-colors hover:text-[color:var(--foreground)]"
                      onClick={handleTopBack}
                    >
                      {breadcrumb.parent}
                    </button>
                    <span className="ac-bar-sep" aria-hidden="true">/</span>
                  </>
                )}
                <span className="ac-bar-current">{breadcrumb.current}</span>
              </nav>
            </div>

            <div className="crm-bar-tools">
              <button
                type="button"
                className="ac-ai-trigger"
                disabled={cachedOnly}
                aria-expanded={aiOpen}
                onClick={() => setAiOpen((v) => !v)}
              >
                <Asterisk size={14} strokeWidth={2} aria-hidden="true" />
                <span>AI 助手</span>
                <span className="ac-kbd-pair" aria-hidden="true">
                  <kbd className="ac-kbd-key">⌘</kbd>
                  <kbd className="ac-kbd-key">K</kbd>
                </span>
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
            onSaved={changed}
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
            <CampaignsPage
              selectedId={route.page === 'campaigns' ? route.activityId : null}
              onSelect={activityId => replace({ page: 'campaigns', activityId }, entryId)}
              onCustomer={customer}
              onToast={toast}
              onUnauthorized={onUnauthorized}
            />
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
        </div>
      </div>

      <KjgxPanel
        open={!cachedOnly && page === 'sync' && kjgxOpen}
        onClose={() => setKjgxOpen(false)}
        state={kjgx.state}
        status={kjgx.status}
        check={kjgx.check}
        onToast={toast}
      />

      <QuickAgentOverlay
        open={aiOpen}
        query={todayQuery}
        disabled={cachedOnly}
        onClose={() => setAiOpen(false)}
        onSaved={changed}
        onEvent={(event) => open({ page: 'today', location: { view: 'home', detail: { kind: 'event', event } } })}
        onCustomer={(id) => { if (!cachedOnly) customer(id); }}
        onScreening={(filters, selectionKey) => open({
          page: 'desk',
          customerId: null,
          list: { filters: todayScreeningToDeskFilters(filters), offset: 0, screening: null, fromTodayQuery: { selectionKey } },
        })}
        onCalendar={(date) => open({ page: 'today', location: { view: 'calendar', date } })}
        onNavigate={navigateTo}
        onQuickCall={() => startCall(null)}
        onOpenIntake={(initialText) => { if (!cachedOnly) setIntake(initialText ? { text: initialText } : {}); }}
      />

      <BottomToastHost />
    </MotionConfig>
  );
}
