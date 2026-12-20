import { taskListUrl } from './task-workflow.js';
import { useCallback, useEffect, useState } from 'react';
import type { CampaignListItem, RecentWork, TodayResult, TodaySource } from '@insurance-crm/shared';
import { ApiRequestError, ApiUnauthorizedError, getBearerToken, req } from '../api.js';
import {
  openTodayCache,
  readTodayCache,
  saveTodayPart,
  todayInvalidated,
  type SavedPart,
  type SavedToday,
  type TodayData,
  type TodayPart,
} from './today-cache.js';

export interface PartFreshness {
  state: 'loading' | 'live' | 'cached' | 'unavailable';
  updatedAt: string | null;
  partial?: boolean;
  updating: boolean;
}
type View = {
  scope: string;
  cacheVersion: string | null;
  entries: SavedToday;
  live: Partial<Record<TodayPart, boolean>>;
  settled: boolean;
  errors: Record<string, string>;
  liveSource: TodayResult | null;
};
function blank(scope: string, cacheVersion: string | null = null): View {
  return { scope, cacheVersion, entries: {}, live: {}, settled: false, errors: {}, liveSource: null };
}
const labels: Record<TodayPart, string> = {
  calendar: 'iCloud 日历',
  reminders: 'iCloud 提醒',
  tasks: 'CRM 待办',
  memos: 'CRM 备忘',
  recentWork: '近期工作',
  appleNotes: 'iCloud 备忘录',
  campaigns: '活动记录',
};
const pending = new Map<string, Promise<unknown>>();
function queryOnce<T>(key: string, fetcher: () => Promise<T>): Promise<T> {
  const previous = pending.get(key);
  if (previous) return previous as Promise<T>;
  const work = fetcher().finally(() => pending.delete(key));
  pending.set(key, work);
  return work;
}
function displaySource<T>(
  entry: { items: T[]; updatedAt: string; partial?: boolean } | undefined,
  live: boolean | undefined,
  message?: string,
): TodaySource<T> {
  return {
    status: live ? 'ready' : 'unavailable',
    items: entry?.items ?? [],
    last_success_at: entry?.updatedAt ?? null,
    message:
      message || (entry && !live ? (entry.partial ? '仅已缓存的日期' : '显示上次读取的内容') : undefined),
  };
}
const formatError = (err: unknown) => (err instanceof Error ? err.message : String(err));

export function useTodayData({
  begin,
  end,
  revision,
  readOnly = false,
  active: visible = true,
}: {
  begin: string;
  end: string;
  revision: number;
  readOnly?: boolean;
  active?: boolean;
}) {
  const token = getBearerToken();
  const scope = JSON.stringify([token, begin, end]);
  const [view, setView] = useState<View>(() => blank(scope));
  const [tick, setTick] = useState(0);
  const refresh = useCallback(() => setTick((n) => n + 1), []);
  useEffect(() => {
    if (!visible) return;
    const onStorage = (event: StorageEvent) => {
      if (event.key === todayInvalidated) refresh();
    };
    window.addEventListener(todayInvalidated, refresh);
    window.addEventListener('online', refresh);
    window.addEventListener('offline', refresh);
    window.addEventListener('storage', onStorage);
    let lastVisible = Date.now();
    const onVisible = () => {
      if (document.visibilityState === 'visible' && Date.now() - lastVisible >= 60_000) {
        lastVisible = Date.now();
        refresh();
      }
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.removeEventListener(todayInvalidated, refresh);
      window.removeEventListener('online', refresh);
      window.removeEventListener('offline', refresh);
      window.removeEventListener('storage', onStorage);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [visible, refresh]);

  useEffect(() => {
    if (!visible) return;
    let current = true;
    const active = () => current && token === getBearerToken();
    const patch = (fn: (old: View) => View) => {
      if (active()) setView((old) => (old.scope === scope ? fn(old) : old));
    };
    const cacheVersion = localStorage.getItem(todayInvalidated);
    const denied = new Set<TodayPart>();
    setView((old) => {
      const next = blank(scope, cacheVersion);
      if (old.scope === scope && old.cacheVersion === cacheVersion) next.entries = old.entries;
      return next;
    });
    const error = (name: string, message: string) =>
      patch((old) => ({ ...old, errors: { ...old.errors, [name]: message } }));
    // Display stays usable when the browser disables device storage. Expose that condition explicitly.
    const cached = token
      ? openTodayCache(token, () => token === getBearerToken()).catch(() => {
          error('设备缓存', '浏览器设备缓存不可用');
          return null;
        })
      : Promise.resolve(null);
    const restore = cached.then(async (ticket) => {
      if (!ticket || !active()) return;
      try {
        const data = await readTodayCache(ticket, begin, end);
        patch((old) => {
          const entries = { ...data, ...old.entries };
          for (const part of denied) delete entries[part];
          return { ...old, entries };
        });
      } catch {
        error('设备缓存', '未能读取设备上的快照');
      }
    });

    if (readOnly || !navigator.onLine) {
      void restore.then(() => patch((old) => ({ ...old, settled: true })));
      return () => {
        current = false;
      };
    }
    const queryId = JSON.stringify([token, revision, tick, cacheVersion]);
    const save = <K extends TodayPart>(part: K, value: SavedPart<K>) => {
      patch((old) => ({
        ...old,
        entries: { ...old.entries, [part]: value },
        live: { ...old.live, [part]: true },
      }));
      void cached
        .then((ticket) => ticket && saveTodayPart(ticket, part, value, begin, end))
        .catch(() => error('设备缓存', '此设备未能保存最新快照'));
    };
    const unavailable = (name: TodayPart, problem: unknown) => {
      if (
        problem instanceof ApiUnauthorizedError ||
        (problem instanceof ApiRequestError && problem.status === 403)
      ) {
        denied.add(name);
        patch((old) => {
          const entries = { ...old.entries };
          delete entries[name];
          return {
            ...old,
            entries,
            live: { ...old.live, [name]: false },
            errors: { ...old.errors, [labels[name]]: formatError(problem) },
          };
        });
        return;
      }
      patch((old) => ({
        ...old,
        live: { ...old.live, [name]: false },
        errors: { ...old.errors, [labels[name]]: formatError(problem) },
      }));
    };
    const getList = async <K extends 'tasks' | 'memos' | 'appleNotes' | 'campaigns' | 'recentWork'>(
      part: K,
      fetcher: () => Promise<TodayData[K]>,
    ) => {
      try {
        const items = await queryOnce(queryId + part, fetcher);
        save(part, { items, updatedAt: new Date().toISOString() });
      } catch (e) {
        unavailable(part, e);
      }
    };
    const getApple = async () => {
      const params = new URLSearchParams({
        from: new Date(begin + 'T00:00:00+08:00').toISOString(),
        to: new Date(end + 'T00:00:00+08:00').toISOString(),
      });
      try {
        const result = await queryOnce(queryId + params, () => req<TodayResult>('api/v1/today?' + params));
        patch((old) => ({ ...old, liveSource: result }));
        if (result.calendar.status === 'ready')
          save('calendar', {
            items: result.calendar.items,
            updatedAt: result.calendar.last_success_at ?? new Date().toISOString(),
          });
        else unavailable('calendar', result.calendar.message || '未能更新');
        if (result.reminders.status === 'ready')
          save('reminders', {
            items: result.reminders.items,
            updatedAt: result.reminders.last_success_at ?? new Date().toISOString(),
          });
        else unavailable('reminders', result.reminders.message || '未能更新');
      } catch (e) {
        unavailable('calendar', e);
        unavailable('reminders', e);
        patch((old) => ({
          ...old,
          liveSource: {
            calendar: { status: 'unavailable', last_success_at: null, items: [] },
            reminders: { status: 'unavailable', last_success_at: null, items: [] },
          },
        }));
      }
    };
    let loadingNetwork = true;
    const timer = window.setInterval(() => {
      if (!loadingNetwork && document.visibilityState === 'visible' && navigator.onLine) refresh();
    }, 5 * 60_000);
    void Promise.all([
      restore,
      getApple(),
      getList('tasks', () => req(taskListUrl)),
      getList('memos', () => req('api/v1/memos')),
      getList('appleNotes', async () => (await req<{items: TodayData['appleNotes']}>('api/v1/apple-notes')).items),
      getList('recentWork', async () => [await req<RecentWork>('api/v1/recent-work')]),
      getList('campaigns', async () =>
        (await req<CampaignListItem[]>('api/v1/campaigns/summary')).map(({ id, event_binding }: CampaignListItem) => ({ id, event_binding })),
      ),
    ]).then(() => {
      loadingNetwork = false;
      patch((old) => ({ ...old, settled: true }));
    });
    return () => {
      current = false;
      window.clearInterval(timer);
    };
  }, [scope, begin, end, revision, tick, token, readOnly, visible, refresh]);

  const current = view.scope === scope ? view : blank(scope);
  const refreshing = !current.settled && !readOnly && navigator.onLine;
  const freshness = (part: TodayPart): PartFreshness => {
    const entry = current.entries[part];
    const state = current.live[part]
      ? 'live'
      : entry
        ? 'cached'
        : current.settled || current.live[part] === false
          ? 'unavailable'
          : 'loading';
    return {
      state, updatedAt: entry?.updatedAt ?? null, partial: entry?.partial,
      updating: refreshing && current.live[part] === undefined,
    };
  };
  const source: TodayResult | null =
    !current.entries.calendar && !current.entries.reminders && !current.liveSource
      ? null
      : {
          calendar: displaySource(
            current.entries.calendar,
            current.live.calendar,
            current.errors[labels.calendar],
          ),
          reminders: displaySource(
            current.entries.reminders,
            current.live.reminders,
            current.errors[labels.reminders],
          ),
        };
  return {
    source,
    liveSource: current.liveSource,
    serverTasks: current.entries.tasks?.items ?? [],
    recentWork: current.entries.recentWork?.items[0],
    memos: current.entries.memos?.items ?? [],
    appleNotes: current.entries.appleNotes?.items ?? [],
    campaigns: current.entries.campaigns?.items ?? [],
    errors: current.errors,
    loading: !current.settled && !Object.keys(current.entries).length,
    refreshing,
    freshness: {
      calendar: freshness('calendar'),
      reminders: freshness('reminders'),
      tasks: freshness('tasks'),
      memos: freshness('memos'),
      recentWork: freshness('recentWork'),
      appleNotes: freshness('appleNotes'),
      campaigns: freshness('campaigns'),
    },
    refresh,
  };
}

/** A separate read for weeks outside the fixed home range. Never replace today's data. */
export function useWeekPreview(begin: string | null, revision: number, active: boolean) {
  const [source, setSource] = useState<{ scope:string; calendar:TodayResult['calendar'] } | null>(null);
  const [tick, setTick] = useState(0);
  const token = getBearerToken();
  const scope = JSON.stringify([token,begin,revision,tick]);
  useEffect(() => {
    if (!begin || !active) return;
    let current = true;
    const from = new Date(begin + 'T00:00:00+08:00');
    const to = new Date(from.getTime() + 7 * 86_400_000);
    const params = new URLSearchParams({from:from.toISOString(),to:to.toISOString()});
    const ready = (calendar: TodayResult['calendar']) => {
      if (current && token === getBearerToken()) setSource({scope,calendar});
    };
    const reset = () => setTick(value => value + 1);
    window.addEventListener('online',reset);
    const timer = window.setTimeout(() => {
      if (!navigator.onLine) { ready({status:'unavailable',items:[],last_success_at:null}); return; }
      void queryOnce('week/'+scope, () => req<TodayResult>('api/v1/today?' + params))
        .then(data => ready(data.calendar)).catch(() => ready({status:'unavailable',items:[],last_success_at:null}));
    },120);
    return () => { current = false; window.clearTimeout(timer); window.removeEventListener('online',reset); };
  },[scope,begin,active,token]);
  return {calendar:active && source?.scope === scope ? source.calendar : null, retry:() => setTick(n => n + 1)};
}
