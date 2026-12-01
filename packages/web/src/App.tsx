import { MotionConfig } from 'motion/react';
import { CalendarDays, Settings, UsersRound } from 'lucide-react';
import type { TodayResult } from '@insurance-crm/shared';
import { LogOut, Moon, Sun } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ApiUnauthorizedError,
  type DashboardResponse,
  type SyncStatusResponse,
  api,
  clearBearerToken,
  getBearerToken,
  setBearerToken,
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
import { useScheme } from './lib/theme.js';
import { pushToast } from './lib/toast-bus.js';
import { btnPrimary, inputCls } from './lib/ui.js';

type Page = 'today' | 'desk' | 'campaigns' | 'sync';

export function App() {
  const { scheme, toggle } = useScheme();
  const [auth, setAuth] = useState<'checking' | 'ok' | 'required'>('checking');
  const [page, setPage] = useState<Page>(() => (readCall() ? 'desk' : 'today'));
  const [view, setView] = useState<TodayView>('home');
  const [cameFromDesk, setCameFromDesk] = useState(false);
  const [focus, setFocus] = useState<{ id: string; sequence: number } | null>(null);
  const [campaignFocus, setCampaignFocus] = useState<{ id: string; sequence: number } | null>(null);
  const [source, setSource] = useState<TodayResult | null>(null);
  const [revision, setRevision] = useState(0);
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
  const [loginError, setLoginError] = useState<string | null>(null);

  const toast = useCallback((text: string) => {
    pushToast({ text, durationMs: 3200 });
  }, []);
  const onUnauthorized = useCallback(() => setAuth('required'), []);

  const refreshMeta = useCallback(async () => {
    try {
      const [d, st] = await Promise.all([api.getDashboard(), api.getSyncStatus().catch(() => null)]);
      setStats(d.stats);
      if (st) setSyncStatus(st);
      setAuthFailure('');
      setAuth('ok');
    } catch (err) {
      if (err instanceof ApiUnauthorizedError) setAuth('required');
      else setAuthFailure(err instanceof Error ? err.message : String(err));
    }
  }, []);

  useEffect(() => {
    void refreshMeta();
    const t = window.setInterval(() => void refreshMeta(), 60_000);
    return () => window.clearInterval(t);
  }, [refreshMeta]);

  const kjgx = useKjgxConnection(auth === 'ok');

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
              clearBearerToken();
              setLoginError(err instanceof Error ? err.message : '认证失败，请核对密钥');
            }
          }}
        >
          <div>
            <h1 className="text-[16px] font-semibold">保顾 CRM</h1>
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
    { id: 'today' as const, label: '今日', icon: CalendarDays },
    { id: 'desk' as const, label: '客户', icon: UsersRound },
  ];
  const primary = page === 'campaigns' ? 'today' : page;
  function navigate(p: 'today' | 'desk') {
    setCameFromDesk(false);
    if (p === 'today') setView('home');
    goto(p);
  }
  return (
    <MotionConfig reducedMotion="user">
      <header className="crm-bar">
        <span className="crm-brand">保顾 CRM</span>
        <nav aria-label="主导航" className="crm-main-nav">
          {NAV.map((n) => (
            <button key={n.id} onClick={() => navigate(n.id)} aria-current={primary === n.id ? 'page' : undefined}>
              <n.icon size={18} />
              {n.label}
            </button>
          ))}
        </nav>
        <div className="crm-bar-tools">
          <button
            aria-label="设置 · 连接与同步"
            aria-current={page === 'sync' ? 'page' : undefined}
            onClick={() => goto('sync')}
          >
            <Settings size={18} />
            <span>设置</span>
          </button>
          <button aria-label={scheme === 'dark' ? '切换到浅色' : '切换到深色'} onClick={toggle}>
            {scheme === 'dark' ? <Sun size={17} /> : <Moon size={17} />}
          </button>
          {getBearerToken() && (
            <button
              aria-label="退出登录"
              onClick={() => {
                clearBearerToken();
                sessionStorage.removeItem(callStorageKey);
                sessionStorage.removeItem('crm.v1.intake');
                sessionStorage.removeItem('crm.v1.composer');
                callRef.current = null;
                setCall(null);
                setShowCall(false);
                setIntake(null);
                setFocus(null);
                setCampaignFocus(null);
                setSource(null);
                setPage('today');
                setView('home');
                setAuth('required');
              }}
            >
              <LogOut size={17} />
            </button>
          )}
        </div>
      </header>
      <main className="crm-content">
        {page === 'today' && (
          <TodayPage
            view={view}
            onView={setView}
            onDesk={() => navigate('desk')}
            onIntake={setIntake}
            onCampaign={activity}
            onCustomer={customer}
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
        <div hidden={page !== 'desk'}>
          <DeskPage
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
        </div>
        {campaignsMounted && (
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
        {syncMounted && (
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
            <ConnectionDetails />
            <SyncPage sync={syncStatus} onToast={toast} onChanged={() => void refreshMeta()} />
          </div>
        )}
      </main>
      {showCall && call && <CallRecorder draft={call} onChange={saveCall} onClose={closeCall} onSaved={changed} />}
      {intake && (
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
        open={kjgxOpen}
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
