import { MotionConfig } from 'motion/react';
import {
  ArrowLeft,
  Asterisk,
  BellRing,
  Inbox,
  NotebookText,
  PanelTop,
  CalendarDays,
  CalendarRange,
  ContactRound,
  Globe,
  ListChecks,
  LogOut,
  MessageSquare,
  Mic,
  PanelLeft,
  RefreshCw,
  Search,
  Settings,
  SlidersHorizontal,
  Sparkles,
  UsersRound,
} from 'lucide-react';
import type { TodayResult, WechatTouchScenario } from '@insurance-crm/shared';
import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  ApiUnauthorizedError,
  type DashboardResponse,
  type SyncStatusResponse,
  api, req,
  clearBearerToken,
  getBearerToken,
  setBearerToken,
  SESSION_ENDED_EVENT,
  TOKEN_STORAGE_KEY,
  ApiRequestError,
} from './api.js';
import { ClassicWorkspace } from './components/ClassicWorkspace.js';
import { BottomToastHost } from './components/BottomToastHost.js';
const KjgxCapsule = lazy(async()=>({default:(await import('./components/KjgxPanel.js')).KjgxCapsule}));
const KjgxPanel = lazy(async()=>({default:(await import('./components/KjgxPanel.js')).KjgxPanel}));
import type { InboxPosition } from './components/ReviewInbox.js';
import type { ProfileDraft } from './components/CustomerDrawer.js';
import type { IntakeStart } from './components/IntakePanel.js';
import { clearDialSession, hasCallDraftContent, readLastDesk } from './lib/call-queue.js';
import { useCallQueue } from './lib/useCallQueue.js';
import { useKjgxConnection } from './lib/kjgx.js';
import { hasTodayCache } from './lib/today-cache.js';
import cpicLogo from './assets/cpic-logo.png';
import './shell.css';
import { pushToast } from './lib/toast-bus.js';
import { btnPrimary, inputCls } from './lib/ui.js';
import { todayScreeningToDeskFilters } from './lib/desk-filters.js';
import { useTodayQuery } from './lib/useTodayQuery.js';
import { useAssistantSession } from './lib/assistant.js';
import { readAnchor, readAnchorPosition } from './lib/desk-progress.js';
import { useWorkspaceNavigation, workspaceBackLabel, type DeskLocation, type TodayLocation } from './lib/workspace-navigation.js';

import { WorkspaceSearch, type SearchTarget } from './components/WorkspaceSearch.js';
import { TodayAgent } from './components/TodayAgent.js';
const DeskPage = lazy(async () => ({default:(await import('./components/DeskPage.js')).DeskPage}));
const CampaignsPage = lazy(async () => ({default:(await import('./components/CampaignsPage.js')).CampaignsPage}));
const TodayPage = lazy(async () => ({default:(await import('./components/TodayPage.js')).TodayPage}));
const CallRecorder = lazy(async () => ({default:(await import('./components/CallRecorder.js')).CallRecorder}));
const SyncPage = lazy(async () => ({default:(await import('./components/SyncPage.js')).SyncPage}));
const ConnectionDetails = lazy(async () => ({default:(await import('./components/ConnectionDetails.js')).ConnectionDetails}));
const IntakePanel = lazy(async () => ({default:(await import('./components/IntakePanel.js')).IntakePanel}));
const ReviewInbox = lazy(async () => ({default:(await import('./components/ReviewInbox.js')).ReviewInbox}));
const TaskPanel = lazy(async () => ({default:(await import('./components/TaskPanel.js')).TaskPanel}));
const QuickAgentOverlay = lazy(async () => ({default:(await import('./components/QuickAgentOverlay.js')).QuickAgentOverlay}));
const AssistantWorkspace = lazy(async()=>({default:(await import('./components/AssistantWorkspace.js')).AssistantWorkspace}));
const AssistantConnectionsPanel = lazy(async()=>({default:(await import('./components/AssistantConnections.js')).AssistantConnectionsPanel}));
const CallRecordingModal = lazy(async()=>({default:(await import('./components/CallRecordingModal.js')).CallRecordingModal}));
const WechatTouchDialog = lazy(async()=>({default:(await import('./components/WechatTouchDialog.js')).WechatTouchDialog}));
import type { WechatTouchTarget } from './components/WechatTouchDialog.js';

type NavId = Extract<SearchTarget,{kind:'page'}>['page'];
const assistant = { page: 'assistant' } as const;
const groups: Array<{name:string;items:[NavId,string,typeof Inbox][]}> = [
  {name:'工作台',items:[['assistant','助手',Asterisk],['today','今日',PanelTop],['inbox','待核对',Inbox]]},
  {name:'客户经营',items:[['desk','客户',UsersRound],['campaigns','平台会',CalendarRange]]},
  {name:'日常工作',items:[['calendar','工作日历',CalendarDays],['tasks','待办',ListChecks],['notes','工作备忘',NotebookText]]},
];
const workspaceStats=()=>req<Pick<DashboardResponse,'stats'>>('api/v1/workspace/stats');
const todayHome = { page: 'today', location: { view: 'home' } } as const;
const workCalendar = { page: 'today', location: { view: 'calendar' } } as const;

export function App() {
  const [session, setSession] = useState({version: 0, message: ''});
  useEffect(() => {
    const reset = (event: Event) => {
      clearDialSession();
      for (const key of ['crm.classic.pendingCall', 'crm.classic.intake', 'crm.classic.composer']) sessionStorage.removeItem(key);
      localStorage.removeItem('crm_desk_filters_classic');
      sessionStorage.removeItem('crm.v1.intake');
      sessionStorage.removeItem('crm.v2.task-drafts');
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
  const { call, callDrafts, progress:callProgress, consumeProgress, resumeCall, startCall, dial, cancelDial, saveCall, closeCall, dismissDraft, discardCustomerDrafts, showCall } = useCallQueue();
  const actionableDrafts = callDrafts.filter(d => !d.fromDial || hasCallDraftContent(d));
  const [initialDesk] = useState<DeskLocation>(() => call?.origin ?? readLastDesk());
  const { route, entryId, list, previous, fromAction, onListReady, open, replace, back } = useWorkspaceNavigation(
    (showCall && call) ? { page: 'desk', list: initialDesk, customerId: null } : assistant, cancelDial,
  );
  const { page } = route;
  const cachedOnly = auth === 'cached';
  const currentPage = cachedOnly && page !== 'sync' ? 'today' : page;
  const todayActive = currentPage === 'today';
  const [todayVisited, setTodayVisited] = useState(false);
  const [deskVisited, setDeskVisited] = useState(page==='desk');
  const inboxPositions = useRef(new Map<string, InboxPosition>());
  const [linkedProposal,setLinkedProposal]=useState<string>();
  const [linkedWechat,setLinkedWechat]=useState(false);
  const [wechatTouch, setWechatTouch] = useState<{ target: WechatTouchTarget; scenario?: WechatTouchScenario } | null>(null);
  // A link identifies a suggestion only. Resolve it in the signed-in advisor's inbox.
  useEffect(()=>{
    if(auth!=='ok' || showCall)return;
    function openLink(){
      const match=/^#inbox\/proposal\/([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})$/i.exec(window.location.hash);
      if(!match)return;
      window.history.replaceState(window.history.state,'',window.location.pathname+window.location.search);
      setLinkedProposal(match[1].toLowerCase());
      open({page:'inbox'});
    }
    openLink();
    window.addEventListener('hashchange',openLink);
    return ()=>window.removeEventListener('hashchange',openLink);
  },[auth,showCall,open]);
  const profileDrafts = useRef(new Map<string, ProfileDraft>());
  const [taskOpen, setTaskOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const menuButton = useRef<HTMLButtonElement>(null);
  const fromMenu = useRef(false);
  function closeSearch() {
    setSearchOpen(false);
    if (!fromMenu.current) return;
    fromMenu.current = false;
    // A mobile sidebar becomes inert before search opens, so its original
    // search control cannot receive focus when the dialog closes.
    requestAnimationFrame(() => {
      if (window.history.state?.crmWorkspaceEntry === entryId && !document.querySelector('dialog[open]')) {
        menuButton.current?.focus({preventScroll:true});
      }
    });
  }
  useEffect(()=>{if(page==='desk')setDeskVisited(true)},[page]);
  const lastToday = useRef<TodayLocation>(todayHome.location);
  const todayQuery = useTodayQuery();
  const session=useAssistantSession();
  useEffect(() => {
    if (todayActive) setTodayVisited(true);
  }, [todayActive]);
  const lastDesk = useRef(initialDesk);
  const lastLiveDesk = useRef<DeskLocation>(initialDesk.screening ? {...initialDesk,screening:null,offset:0,fromTodayQuery:undefined}:initialDesk);
  const listLocation = route.page === 'desk' ? route.list : lastDesk.current;
  const lastAnchor=page==='assistant'?readAnchor(listLocation):null;
  const lastPosition=lastAnchor?readAnchorPosition(listLocation,lastAnchor):undefined;
  useLayoutEffect(() => {
    if (route.page === 'today') lastToday.current = route.location;
    if (route.page !== 'desk') return;
    lastDesk.current = route.list;
    if (!route.list.screening && !route.list.fromTodayQuery) lastLiveDesk.current = route.list;
  }, [route]);
  const standalone = route.page === 'desk' && !!route.customerId && !!route.standalone;
  const backToLive = route.page === 'desk' && !!route.list.screening && !route.customerId &&
    previous?.page === 'desk' && !previous.customerId && !previous.list.screening;
  const backLabel = backToLive ? '返回实时筛选' : workspaceBackLabel(previous);
  const [source, setSource] = useState<TodayResult | null>(null);
  const [revision, setRevision] = useState(0);
  const [intake, setIntake] = useState<IntakeStart | null>(null);
  const [recordingOpen, setRecordingOpen] = useState(false);
  const [authFailure, setAuthFailure] = useState('');
  const openTask=(id:string)=>open({page:'today',location:{view:'tasks',detail:{kind:'task',id:'crm:'+id}}});
  const changed = useCallback(() => setRevision((n) => n + 1), []);
  function customer(id: string, fromRow = false, targetList?: DeskLocation) {
    if (route.page === 'desk' && route.customerId === id) return;
    open({ page: 'desk', list: targetList ?? listLocation, customerId: id, standalone: !fromRow });
  }
  function activity(id?: string) {
    if (route.page === 'campaigns' && route.activityId === (id ?? null)) return;
    setCampaignsMounted(true);
    open({ page: 'campaigns', activityId: id ?? null });
  }
  function openCalendar() {
    open(route.page==='desk' && route.customerId
      ? { page:'today',location:{view:'calendar',customerId:route.customerId} } : workCalendar);
  }
  function screeningList(screening: NonNullable<DeskLocation['screening']>) {
    if (route.page === 'desk' && !route.customerId && route.list.screening?.id === screening.id) return;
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
  const [mobile,setMobile]=useState(()=>window.matchMedia('(max-width: 767px)').matches);
  const [sidebarOpen,setSidebarOpen]=useState(()=>!mobile&&localStorage.getItem('crm.v2.sidebar')!=='collapsed');
  useEffect(()=>{
    const mq=window.matchMedia('(max-width: 767px)');
    const resize=()=>{setMobile(mq.matches);setSidebarOpen(!mq.matches&&localStorage.getItem('crm.v2.sidebar')!=='collapsed')};
    mq.addEventListener('change',resize);
    return ()=>mq.removeEventListener('change',resize);
  },[]);
  useEffect(()=>{
    if(!mobile) localStorage.setItem('crm.v2.sidebar',sidebarOpen?'open':'collapsed');
    if(!mobile||!sidebarOpen)return;
    const origin=document.activeElement;
    const prior=document.body.style.overflow;
    document.body.style.overflow='hidden';
    document.querySelector<HTMLButtonElement>('.ac-sidebar-collapse')?.focus({preventScroll:true});
    const esc=(event:KeyboardEvent)=>{
      if(event.key==='Escape' && !event.isComposing && event.keyCode!==229 && !document.querySelector('dialog[open]')){
        setSidebarOpen(false);
        event.preventDefault();
        event.stopPropagation();
      }
    };
    window.addEventListener('keydown',esc,true);
    return ()=>{document.body.style.overflow=prior;window.removeEventListener('keydown',esc,true);if(origin instanceof HTMLElement&&origin.isConnected)origin.focus({preventScroll:true})};
  },[sidebarOpen,mobile]);
  const [aiOpen, setAiOpen] = useState(false);
  const [chatVisited,setChatVisited]=useState(false);
  useLayoutEffect(()=>{
    if(auth!=='ok'||aiOpen||searchOpen||taskOpen||intake)cancelDial();
  },[auth,aiOpen,searchOpen,taskOpen,intake,cancelDial]);
  useEffect(()=>{if(aiOpen)setChatVisited(true)},[aiOpen]);
  const [stats, setStats] = useState<DashboardResponse['stats'] | null>(null);
  const [syncStatus, setSyncStatus] = useState<SyncStatusResponse | null>(null);
  const [kjgxOpen, setKjgxOpen] = useState(false);
  const [settingsSection, setSettingsSection] = useState<'all' | 'ai' | 'agents' | 'kjgx' | 'contacts' | 'reminders' | 'google' | 'wechat'>('all');
  const [settingsSearch, setSettingsSearch] = useState('');
  const [appearance,setAppearance]=useState(()=>localStorage.getItem('crm.appearance')??'system');
  useLayoutEffect(()=>{
    document.documentElement.style.colorScheme=appearance==='light'||appearance==='dark'?appearance:'light dark';
    localStorage.setItem('crm.appearance',appearance);
  },[appearance]);
  const settingsSearchRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (page !== 'sync') setKjgxOpen(false);
  }, [page]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.defaultPrevented || auth!=='ok') return;
      if (document.querySelector('dialog[open]:modal:not(.v2-command)')) return;
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        if (searchOpen) closeSearch();
        else {
          fromMenu.current = mobile && sidebarOpen;
          if (mobile) setSidebarOpen(false);
          setSearchOpen(true);
        }
        return;
      }
      const tag = (e.target as HTMLElement | null)?.tagName;
      const typing = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (e.target as HTMLElement | null)?.isContentEditable;
      if (e.key === '/' && !e.metaKey && !e.ctrlKey && !e.altKey && !typing && settingsSearchRef.current) {
        e.preventDefault();
        settingsSearchRef.current.focus();
        return;
      }
      if (e.key === '[' && !e.metaKey && !e.ctrlKey && !e.altKey && !typing && page !== 'sync' && !searchOpen) {
        cancelDial();
        e.preventDefault();
        setSidebarOpen((v) => !v);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [auth,mobile,page,searchOpen,cancelDial,sidebarOpen,entryId]);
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
      const dashboard = await workspaceStats();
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
              await workspaceStats();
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
  const previousIsList = (route.page === 'desk' && previous?.page === 'desk' && !previous.customerId) ||
    (route.page === 'campaigns' && previous?.page === 'campaigns' && !previous.activityId);
  function navigateTo(target: NavId, via: 'action' | 'sidebar' = 'action') {
    closeMobileSidebar();
    if (target === 'sync') {
      if (route.page === 'sync') return;
      setSyncMounted(true);
      open({ page: 'sync' });
      return;
    }
    if (target === 'assistant' || target === 'inbox') {
      if (route.page !== target) open({ page: target }, via);
      return;
    }
    if (target === 'desk' || target === 'campaigns') {
      if (route.page === target) {
        const detail = route.page === 'desk' ? route.customerId : route.activityId;
        if (!detail) return;
        // The parent link means the actual list, even on direct search hits.
        if (previousIsList) {
          back(todayHome);
        } else {
          replace(route.page === 'desk'
            ? { page: 'desk', list: listLocation, customerId: null }
            : { page: 'campaigns', activityId: null });
        }
      } else if (target === 'desk') {
        const nextList = listLocation.fromTodayQuery ? lastLiveDesk.current : listLocation;
        open({ page: 'desk', list: nextList, customerId: null }, via);
      } else {
        setCampaignsMounted(true);
        open({ page: 'campaigns', activityId: null }, via);
      }
      return;
    }
    const view = target === 'today' ? 'home' : target;
    if (route.page !== 'today' || route.location.view !== view) {
      open({ page: 'today', location: { view } }, via);
    }
  }
  const activeNav:NavId=currentPage==='today' ? (displayedToday.view==='home'?'today':displayedToday.view) : currentPage;
  function choose(target:SearchTarget){
    closeMobileSidebar();
    if(target.kind==='page')navigateTo(target.page);
    if(target.kind==='person')customer(target.id);
    if(target.kind==='campaign')activity(target.id);
    if(target.kind==='screening')screeningList({id:target.id,name:target.name});
    if(target.kind==='task')openTask(target.id);
  }
  const isSubpage =
    (currentPage === 'desk' && route.page === 'desk' && Boolean(route.customerId)) ||
    (route.page==='campaigns' && Boolean(route.activityId));
  const showReturn = !cachedOnly && (isSubpage || (fromAction && !!previous)) &&
    !(route.page === 'today' && route.location.detail);
  const handleTopBack = () => {
    if (route.page === 'desk' && route.customerId) {
      back({ page: 'desk', list: listLocation, customerId: null });
    } else if (route.page === 'campaigns' && route.activityId) {
      back({page:'campaigns',activityId:null});
    } else {
      back(todayHome);
    }
  };
  const breadcrumb: { parent?: string; current: string; icon: typeof CalendarDays } =
    currentPage === 'sync' ? { current: '设置', icon: Settings }
      : currentPage === 'assistant' ? {current:'助手',icon:Asterisk}
      : currentPage === 'inbox' ? {current:'待核对',icon:Inbox}
      : currentPage === 'campaigns' ? (isSubpage?{parent:'平台会',current:'活动详情',icon:CalendarRange}:{current:'平台会',icon:CalendarRange})
      : activeNav === 'notes' ? {current:'工作备忘',icon:NotebookText}
        : currentPage === 'desk'
          ? (route.page === 'desk' && route.customerId
            ? { parent: '客户', current: '客户档案', icon: UsersRound }
            : { current: '客户', icon: UsersRound })
          : displayedToday.view === 'calendar' ? { current: '工作日历', icon: CalendarRange }
            : displayedToday.view === 'tasks' ? { current: '全部待办', icon: ListChecks }
              : { current: '今日', icon: PanelTop };
  const BreadcrumbIcon = breadcrumb.icon;

  const settingsNavGroups: ReadonlyArray<{
    label: string;
    items: ReadonlyArray<{
      id: 'all' | 'ai' | 'agents' | 'kjgx' | 'contacts' | 'reminders' | 'google' | 'wechat';
      label: string;
      keywords: string;
      icon: typeof Settings;
    }>;
  }> = [
    {
      label: '常规与连接',
      items: [
        { id: 'all', label: '连接与同步', keywords: '全部 概览 常规 外观 工作区 版本 经典版 旧版 1.8.2 general', icon: SlidersHorizontal },
        { id: 'ai', label: '自然语言整理', keywords: 'ai 模型 llm provider', icon: Sparkles },
        { id: 'agents', label: '外部助手', keywords: 'agent mcp muse codex claude chatgpt gemini openclaw 百炼 dify antigravity', icon: Asterisk },
        { id: 'kjgx', label: '科技个险回写', keywords: 'kjgx 回写 队列 指纹', icon: RefreshCw },
      ],
    },
    {
      label: '同步集成',
      items: [
        { id: 'contacts', label: 'iPhone 通讯录', keywords: 'icloud 通讯录 联系人 contacts', icon: ContactRound },
        { id: 'reminders', label: 'iPhone 提醒事项', keywords: 'icloud 提醒 待办 reminders', icon: BellRing },
        { id: 'google', label: 'Google Workspace', keywords: 'google workspace 备用 日历 联系人 待办', icon: Globe },
        { id: 'wechat', label: '微信群发现', keywords: 'wechat 微信 群 活动 监听 白名单 扫描', icon: MessageSquare },
      ],
    },
  ];
  const openWechatInbox = () => {
    setLinkedWechat(true);
    navigateTo('inbox');
  };
  const openWechatSettings = () => {
    setSettingsSection('wechat');
    navigateTo('sync');
  };
  const hasDrafts = () => Boolean(profileDrafts.current.size || Object.keys(session.drafts).length || callDrafts.length || todayQuery.text.trim() || todayQuery.mentions.length || todayQuery.files.length ||
    ['crm.v1.composer', 'crm.v2.task-drafts', 'crm.classic.pendingCall', 'crm.classic.composer']
      .some(key => sessionStorage.getItem(key)));
  const sq = settingsSearch.trim().toLowerCase();
  const settingsResults = settingsNavGroups.map(group => ({
    ...group,
    items: group.items.filter(it => (it.label + ' ' + it.keywords).toLowerCase().includes(sq)),
  })).filter(group => group.items.length);
  const activeSettingsTitle =
    settingsNavGroups.flatMap((g) => g.items).find((i) => i.id === settingsSection)?.label ?? '连接与同步';

  return (
    <MotionConfig reducedMotion="user">
      <Suspense fallback={<div className="v2-loading" role="status">正在打开工作区…</div>}>
      {syncMounted && currentPage === 'sync' && (
        <div className="ac-settings-shell">
          <aside className="ac-settings-sidebar" aria-label="设置导航">
            <div className="ac-settings-sidebar-top">
              <button
                type="button"
                className="ac-back-link ac-settings-back"
                onClick={() => back(todayHome)}
              >
                <ArrowLeft size={14} strokeWidth={2} aria-hidden="true" />
                <span>{previous ? backLabel : '返回应用'}</span>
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
              {!settingsResults.length && <div className="crm-actions px-2 text-[13px]" role="status">
                未找到相关设置
                <button type="button" className="crm-link" onClick={() => {
                  setSettingsSearch('');
                  settingsSearchRef.current?.focus();
                }}>清空搜索</button>
              </div>}
              {settingsResults.map((group) => {
                return (
                  <div key={group.label} className="ac-settings-nav-group">
                    <div className="ac-settings-nav-label">{group.label}</div>
                    {group.items.map((item) => {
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
                  onClick={() => {
                    if(!hasDrafts()||window.confirm('退出登录会清除此设备上的待补录和未提交草稿。确定退出？'))clearBearerToken();
                  }}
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
                   {settingsSection==='all'&&<label className="v2-appearance">外观
                    <select aria-label="外观" value={appearance} onChange={e=>setAppearance(e.target.value)}>
                      <option value="system">跟随系统</option><option value="light">浅色</option><option value="dark">深色</option>
                    </select>
                  </label>}
                  {settingsSection === 'all' && <ClassicWorkspace hasDrafts={hasDrafts()} />}
                  {settingsSection==='agents'?<AssistantConnectionsPanel/>:<>
                  <ConnectionDetails
                    active={page === 'sync'}
                    section={settingsSection}
                    onToast={toast}
                    onUnauthorized={onUnauthorized}
                    onOpenWechatInbox={openWechatInbox}
                  />
                  <SyncPage
                    sync={syncStatus}
                    section={settingsSection}
                    onToast={toast}
                    onChanged={() => { changed(); void refreshMeta(); void refreshSync(); }}
                  />
                  </>}
                </div>
              )}
            </div>
          </main>
        </div>
      )}

      <div className="ac-app-frame" data-workspace={currentPage} hidden={currentPage === 'sync'}>
        {sidebarOpen && <div className="ac-sidebar-backdrop" onClick={() => setSidebarOpen(false)} />}
        <aside inert={mobile&&!sidebarOpen} className="ac-sidebar" data-collapsed={!sidebarOpen} aria-label="侧边导航">
          <div className="ac-sidebar-head">
            <button type="button" className="ac-sidebar-workspace" aria-label="太平洋保险 · 返回助手" onClick={() => navigateTo(cachedOnly?'today':'assistant', 'sidebar')}>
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
              <button type="button" className="ac-sidebar-item" aria-label="全局搜索" aria-keyshortcuts="Meta+k Control+k"
                disabled={cachedOnly} onClick={e=>{fromMenu.current=mobile;e.currentTarget.focus({preventScroll:true});closeMobileSidebar();setSearchOpen(true)}}>
                <Search size={16}/><span className="ac-sidebar-label">搜索</span>
                <kbd className="v2-hint">⌘ K</kbd><span className="ac-rail-tip" role="tooltip">搜索　⌘ K</span>
              </button>
              <button type="button" className="ac-sidebar-item" aria-label="华为通话录音复盘"
                disabled={cachedOnly} onClick={()=>{closeMobileSidebar();setRecordingOpen(true)}}>
                <Mic size={16} aria-hidden="true"/><span className="ac-sidebar-label">录音复盘</span>
                <span className="ac-rail-tip" role="tooltip">华为通话录音复盘</span>
              </button>
              {groups.map(g=><div className="ac-sidebar-group" key={g.name}>
                <div className="ac-sidebar-group-label">{g.name}</div>
                <nav aria-label={g.name} className="ac-sidebar-nav">
                  {g.items.map(([key,title,Icon])=><button key={key} type="button" aria-label={title} className="ac-sidebar-item"
                    disabled={cachedOnly&&['assistant','desk','inbox','campaigns'].includes(key)}
                    aria-current={activeNav===key?'page':undefined} onClick={()=>navigateTo(key,'sidebar')}>
                    <Icon size={16} aria-hidden="true"/><span className="ac-sidebar-label truncate">{title}</span>
                    {key==='inbox'&&actionableDrafts.length>0&&<span className="v2-hint" title="本机通话和预约草稿">{actionableDrafts.length} 待处理</span>}
                    <span className="ac-rail-tip" role="tooltip">{title}</span>
                  </button>)}
                </nav>
              </div>)}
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

        <div className="ac-app-main" inert={mobile&&sidebarOpen}>
          <header className="crm-bar" data-subpage={isSubpage ? 'true' : undefined}>
            <div className="crm-bar-left">
              <button type="button" ref={menuButton} className="ac-bar-icon-btn ac-mobile-sidebar-toggle"
                aria-label="展开侧栏" aria-expanded={mobile && sidebarOpen} onClick={() => setSidebarOpen(true)}>
                <PanelLeft size={16} strokeWidth={2} aria-hidden="true" />
              </button>
              {showReturn && <>
                <button type="button" className="ac-back-link" onClick={handleTopBack}>
                  <ArrowLeft size={14} strokeWidth={2} aria-hidden="true" />
                  {backLabel}
                </button>
                <span className="ac-bar-divider" aria-hidden="true" />
              </>}
              <nav aria-label="当前位置" className="ac-bar-breadcrumb">
                <BreadcrumbIcon size={16} strokeWidth={2} aria-hidden="true" />
                {breadcrumb.parent && !previousIsList && (
                  <span className="ac-bar-parent">
                    <button type="button" onClick={() => navigateTo(route.page === 'desk' ? 'desk' : 'campaigns')}>
                      {breadcrumb.parent}
                    </button>
                    <span className="ac-bar-sep" aria-hidden="true">/</span>
                  </span>
                )}
                <span className="ac-bar-current" aria-current="page">{breadcrumb.current}</span>
              </nav>
            </div>

            <div className="crm-bar-tools">
              <button type="button" aria-label="搜索" title="搜索 (⌘K)" className="ac-bar-icon-btn" disabled={cachedOnly}
                onClick={e=>{e.currentTarget.focus({preventScroll:true});setSearchOpen(true)}}><Search size={16}/></button>
              <button
                type="button"
                className="ac-ai-trigger" aria-label="快捷聊天"
                disabled={cachedOnly}
                aria-expanded={aiOpen}
                onClick={e=>{e.currentTarget.focus({preventScroll:true});setAiOpen(v=>!v)}}
              >
                <Asterisk size={14} strokeWidth={2} aria-hidden="true" />
                <span>快捷聊天</span>
              </button>
            </div>
          </header>
      {cachedOnly && <div className="crm-offline-notice" role="status">
        {authFailure ? 'CRM 暂未连通，正在查看设备上次保存的安排。' : '正在核对连接，先显示上次保存的安排。'}
        {authFailure && <button className="crm-link" onClick={() => void refreshMeta()}>重新连接</button>}
      </div>}
      <main className="crm-content" data-workspace={workspace}>
        {currentPage==='assistant'&&<div className="today-workspace v2-assistant">
          <TodayAgent query={todayQuery} disabled={cachedOnly} session={session}
            continueLabel={' · '+(listLocation.screening?.name??'实时筛选')+(lastPosition?' · 第 '+lastPosition+' 位':'')}
            onEvent={(event)=>open({page:'today',location:{view:'home',detail:{kind:'event',event}}})}
            onCustomer={customer} onCalendar={date=>open({page:'today',location:{view:'calendar',date}})}
            onScreening={(filters,selectionKey)=>open({page:'desk',customerId:null,
              list:{filters:todayScreeningToDeskFilters(filters),offset:0,screening:null,fromTodayQuery:{selectionKey}}})}
            onContinue={sessionStorage.getItem('crm.v2.lastDesk') || listLocation.screening || deskVisited ?
              ()=>open({page:'desk',list:lastDesk.current,customerId:null}):undefined}
            onToday={()=>navigateTo('today')}
            onDesk={()=>open({page:'desk', list:lastLiveDesk.current, customerId:null})}
            onNewTask={()=>setTaskOpen(true)}
            onPending={()=>navigateTo('inbox')} pendingCount={actionableDrafts.length} onOpenIntake={setIntake} onSaved={changed}/>
        </div>}
        {currentPage==='inbox'&&<ReviewInbox linkedProposal={linkedProposal} clearLink={setLinkedProposal} linkedWechat={linkedWechat} clearWechatLink={()=>setLinkedWechat(false)} entryId={entryId} positions={inboxPositions.current} callDrafts={callDrafts} onResume={resumeCall} onDismissDraft={dismissDraft} onChanged={()=>{changed();void refreshMeta()}}
          onToast={toast} onSettings={()=>navigateTo('sync')} onWechatSettings={openWechatSettings} onOpenCampaign={activity} onUnauthorized={onUnauthorized} onCustomer={customer}/>}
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
            onAgent={(text,person)=>{
              if(!todayQuery.prefill(text,person)) toast('已保留助手草稿，请先处理后再添加新内容');
              navigateTo('assistant');
            }}
            onWechatInbox={openWechatInbox}
            active={todayActive}
            readOnly={cachedOnly}
            onIntake={v => { if (!cachedOnly) setIntake(v); }}
            onCampaign={id => { if (!cachedOnly) activity(id); }}
            onCustomer={id => { if (!cachedOnly) customer(id); }}
            onSource={setSource}
            onSaved={changed}
            revision={revision}
            onBack={() => back(todayHome)}
          />
        </div>}
        {!cachedOnly && (deskVisited || page==='desk') && <div hidden={page !== 'desk'}>
          <DeskPage
            entryId={entryId}
            location={listLocation}
            listRef={list}
            onListReady={onListReady}
            active={page === 'desk'}
            customerId={route.page === 'desk' ? route.customerId : null}
            standalone={standalone}
            profileDrafts={profileDrafts.current}
            backToLive={backToLive}
            onCloseCustomer={handleTopBack}
            onCustomer={customer}
            onListChange={list => {
              if (route.page === 'desk') replace({ ...route, list });
            }}
            onScreening={screening => { if (screening) screeningList(screening); else liveList(); }}
            revision={revision}
            onOpenMemo={(person) => setIntake({ person })}
            onCalendar={openCalendar}
            onOpenTask={openTask}
            onCampaign={activity}
            callDrafts={callDrafts} onResume={resumeCall} onDismissDraft={dismissDraft} onDiscardCustomerDrafts={discardCustomerDrafts} progress={callProgress} onProgressHandled={consumeProgress}
            onStepCustomer={(id,nextList)=>{if(route.page==='desk') replace({...route,...(nextList?{list:nextList}:{}),customerId:id});}}
            onCall={(c,o,cursor)=>startCall(c,o,cursor ? listLocation : undefined,cursor)}
            onDial={(c,cursor)=>dial(c,cursor ? listLocation : undefined,cursor)} onCancelDial={cancelDial}
            onWechatTouch={(c,scenario)=>setWechatTouch({target:c,scenario})}
            syncStatus={syncStatus}
            kjgxState={kjgx.state}
            onToast={toast}
            onUnauthorized={onUnauthorized}
          />
        </div>}
        {!cachedOnly && campaignsMounted && (
          <div hidden={page !== 'campaigns'}>
            <CampaignsPage active={page==='campaigns'} revision={revision} onChanged={changed}
              selectedId={route.page === 'campaigns' ? route.activityId : null}
              onSelect={activityId => {
                if (route.page !== 'campaigns' || route.activityId === activityId) return;
                const next = { page: 'campaigns', activityId } as const;
                if (route.activityId) replace(next, entryId);
                else open(next, 'action', entryId);
              }}
              onCustomer={customer}
              onToast={toast}
              onUnauthorized={onUnauthorized}
              onOpenWechatInbox={openWechatInbox}
              onIntake={(start) => { if (!cachedOnly) setIntake(start); }}
            />
          </div>
        )}
      </main>
      {!cachedOnly && taskOpen && <TaskPanel onOpenTask={openTask} onChanged={changed} onClose={()=>setTaskOpen(false)}
        onSaved={msg=>{changed();toast(msg)}} onStandalone={(text,item)=>{setTaskOpen(false);setIntake({text,item,provider:"manual"})}}/>}
      {!cachedOnly && showCall && call && <CallRecorder key={call.id} draft={call} onChange={saveCall}
        onWechatTouch={(person, scenario) => setWechatTouch({ target: { id: person.id, name: person.name, primary_phone: person.phone }, scenario })}
        onClose={(draft,next,skipped,silentDiscard)=>{
        if(!closeCall(draft,next,skipped,silentDiscard, (person) => setWechatTouch({ target: { id: person.id, name: person.name, primary_phone: person.phone }, scenario: 'missed_call' })) || !next || !draft.origin || !draft.person)return;
        if (standalone && previous?.page === 'desk' && !previous.customerId && previous.list === draft.origin) {
          back(previous);
        } else if (standalone || route.page!=='desk' || route.list!==draft.origin || (route.customerId && route.customerId!==draft.person.id)){
          open({page:'desk',list:draft.origin,customerId:null});
        }
      }} onSaved={changed} />}
      {!cachedOnly && wechatTouch && (
        <Suspense fallback={null}>
          <WechatTouchDialog
            customer={wechatTouch.target}
            initialScenario={wechatTouch.scenario}
            onClose={() => setWechatTouch(null)}
            onSaved={(msg) => {
              toast(msg);
              changed();
            }}
          />
        </Suspense>
      )}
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

      {kjgxOpen && <KjgxPanel
        open={!cachedOnly && page === 'sync' && kjgxOpen}
        onClose={() => setKjgxOpen(false)}
        state={kjgx.state}
        status={kjgx.status}
        check={kjgx.check}
        onToast={toast}
      />}

      <Suspense fallback={null}>
      {!cachedOnly && (aiOpen||chatVisited) && <QuickAgentOverlay
        open={aiOpen}
        session={session} currentId={route.page==='desk'?route.customerId??undefined:undefined}
        onExpand={()=>navigateTo('assistant')} onStartIntake={setIntake}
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
      />}

      </Suspense>
      {!cachedOnly && session.launch && <Suspense fallback={null}>
        <AssistantWorkspace query={todayQuery} session={session} onChanged={()=>{changed();void refreshMeta()}}
          onCustomer={id=>{session.close();setAiOpen(false);customer(id)}}/>
      </Suspense>}
      <WorkspaceSearch open={searchOpen&&!cachedOnly} onClose={closeSearch} onPick={choose}/>
      {!cachedOnly && recordingOpen && (
        <CallRecordingModal
          open={recordingOpen}
          onClose={() => setRecordingOpen(false)}
          onCommitted={(cid) => {
            changed();
            void refreshMeta();
            if (route.page !== 'desk' || route.customerId !== cid) customer(cid);
          }}
          onToast={toast}
        />
      )}
      </Suspense>
      <BottomToastHost />
    </MotionConfig>
  );
}
