import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import type { CalendarEntry } from '@insurance-crm/shared';
import type { DeskFilters } from './desk-filters.js';

export const todayTaskFilters = ['未完成', '逾期', '今天', '以后', '未定日期', '已完成', '全部'] as const;
export type TodayDetail =
  | { kind: 'event'; event: CalendarEntry }
  | { kind: 'task'; id: string }
  | { kind: 'note'; source: 'apple' | 'crm'; id: string };
export type TodayLocation = (
  | { view: 'notes' }
  | { view: 'home'; date?: string }
  | { view: 'calendar'; date?: string; mode?: '日' | '周' | '月'; customerId?: string }
  | { view: 'tasks'; filter?: (typeof todayTaskFilters)[number] }
) & { detail?: TodayDetail };
export interface DeskLocation {
  filters: DeskFilters;
  offset: number;
  screening: { id: string; name: string } | null;
  fromTodayQuery?: { selectionKey?: string };
}
export type WorkspaceRoute =
  | { page: 'today'; location: TodayLocation }
  | { page: 'desk'; list: DeskLocation; customerId: string | null; standalone?: boolean }
  | { page: 'campaigns'; activityId: string | null }
  | { page: 'assistant' }
  | { page: 'inbox' }
  | { page: 'sync' };

type Position = { windowTop: number; listTop: number; listLeft: number };
interface Entry {
  id: string;
  route: WorkspaceRoute;
  parent: string | null;
  position: Position;
  // Sidebar changes are history entries but not steps in a workflow.
  fromAction: boolean;
}
const startPosition: Position = { windowTop: 0, listTop: 0, listLeft: 0 };
const historyKey = 'crmWorkspaceEntry';
let entrySequence = 0;

function entryId(): string {
  return `${performance.timeOrigin}-${++entrySequence}`;
}

function readPosition(list: HTMLElement | null): Position {
  return { windowTop: window.scrollY, listTop: list?.scrollTop ?? 0, listLeft: list?.scrollLeft ?? 0 };
}

export function workspaceBackLabel(route: WorkspaceRoute | undefined): string {
  switch (route?.page) {
    case 'desk': {
      if (route.customerId) return '返回客户档案';
      return route.list.screening ? '返回筛客名单' : '返回客户列表';
    }
    case 'today': {
      if (route.location.detail?.kind === 'event') return '返回日程详情';
      if (route.location.detail?.kind === 'task') return '返回待办详情';
      if (route.location.detail?.kind === 'note') return '返回工作备忘';
      if (route.location.view === 'notes') return '返回工作备忘';
      if (route.location.view === 'calendar') return '返回工作日历';
      return route.location.view === 'tasks' ? '返回全部待办' : '返回今日';
    }
    case 'assistant': return '返回助手';
    case 'inbox': return '返回待核对';
    case 'campaigns': return route.activityId ? '返回活动详情' : '返回平台会';
    case 'sync': return '返回设置';
    default: return '返回';
  }
}

function dismissWorkspaceLayer(): boolean {
  if (!window.dispatchEvent(new Event('crm:back', { cancelable: true }))) return true;
  const modals = document.querySelectorAll<HTMLDialogElement>('dialog[open]:modal');
  const modal = document.activeElement?.closest<HTMLDialogElement>('dialog[open]:modal')
    ?? (modals.length === 1 ? modals[0] : null);
  if (modal) {
    if (modal.classList.contains('today-detail')) return false;
    if (modal.dispatchEvent(new Event('cancel', { cancelable: true }))) modal.close();
    return true;
  }
  const collapse = document.querySelector<HTMLButtonElement>('.ac-app-frame:not([hidden]) .ac-sidebar[data-collapsed="false"] .ac-sidebar-collapse');
  if (collapse && window.matchMedia('(max-width: 767px)').matches) {
    collapse.click();
    return true;
  }
  return false;
}

export function useWorkspaceNavigation(initial: WorkspaceRoute, onLeave: () => void) {
  const [entry, setEntry] = useState<Entry>(() => ({
    id: entryId(), route: initial, parent: null, position: startPosition, fromAction: false,
  }));
  const current = useRef(entry);
  const root = useRef(entry);
  const entries = useRef(new Map([[entry.id, entry]]));
  const returning = useRef(false);
  const list = useRef<HTMLDivElement>(null);
  const restoringList = useRef<string | null>(entry.id);
  const listPositions = useRef(new WeakMap<DeskLocation, Position>());

  const rememberPosition = useCallback(() => {
    const before = current.current;
    if (before.route.page === 'desk' && restoringList.current === before.id) return;
    before.position = readPosition(list.current);
    if (before.route.page === 'desk' && !before.route.customerId) {
      listPositions.current.set(before.route.list, before.position);
    }
  }, []);

  const restorePosition = useCallback((position: Position, showList: boolean) => {
    if (showList && list.current) {
      list.current.scrollTop = position.listTop;
      list.current.scrollLeft = position.listLeft;
    }
    window.scrollTo({ top: position.windowTop, left: 0, behavior: 'instant' });
  }, []);
  const onListReady = useCallback(() => {
    const target = current.current;
    if (target.id !== entry.id || target.route.page !== 'desk' || target.route.customerId || restoringList.current !== target.id) return;
    restoringList.current = null;
    restorePosition(target.position, true);
  }, [entry.id, restorePosition]);

  useLayoutEffect(() => {
    // Keep filters and selected customers in this workspace session, outside the URL and history state.
    const previousRestoration = window.history.scrollRestoration;
    window.history.scrollRestoration = 'manual';
    window.history.replaceState({ ...window.history.state, [historyKey]: current.current.id }, '');
    const pop = (event: PopStateEvent) => {
      const viaControl = returning.current;
      returning.current = false;
      const found = entries.current.get(event.state?.[historyKey]);
      // A page-owned overlay has no route of its own. Native Back first
      // dismisses it through the same cancel handler as Esc (including busy
      // guards). A routed Today detail, in contrast, is itself a history step.
      const backOne = found?.id === current.current.parent;
      const forwardOne = found?.parent === current.current.id;
      if (!viaControl && (backOne || forwardOne) && dismissWorkspaceLayer()) {
        onLeave();
        window.history.go(backOne ? 1 : -1);
        return;
      }
      const target = found ?? root.current;
      if (!found) window.history.replaceState({ ...event.state, [historyKey]: target.id }, '');
      if (target.id === current.current.id) return;
      onLeave();
      rememberPosition();
      current.current = target;
      restoringList.current = target.route.page === 'desk' && !target.route.customerId ? target.id : null;
      setEntry(target);
    };
    window.addEventListener('popstate', pop);
    return () => {
      window.removeEventListener('popstate', pop);
      window.history.scrollRestoration = previousRestoration;
    };
  }, [rememberPosition, onLeave]);

  useLayoutEffect(() => {
    const { position, route } = current.current;
    restorePosition(position, route.page === 'desk' && !route.customerId);
  }, [entry.id, restorePosition]);

  const replace = useCallback((route: WorkspaceRoute, expectedEntry?: string) => {
    if (expectedEntry !== undefined && expectedEntry !== current.current.id) return;
    // replace() keeps the history ID even when the person, filters or batch change.
    onLeave();
    // When stepping through profiles, Back should show the page containing
    // the current person. Never mutate a parent from another workspace/list.
    const before = current.current;
    const parent = before.parent && entries.current.get(before.parent);
    if (parent && parent.route.page === 'desk' && !parent.route.customerId &&
        before.route.page === 'desk' && before.route.customerId && route.page === 'desk' &&
        parent.route.list === before.route.list && route.list !== before.route.list) {
      parent.route = { ...parent.route, list: route.list };
      parent.position = { ...parent.position, listTop: 0, windowTop: 0 };
    }
    const updated = { ...before, route };
    restoringList.current = null;
    entries.current.set(updated.id, updated);
    if (root.current.id === updated.id) root.current = updated;
    current.current = updated;
    setEntry(updated);
  }, [onLeave]);

  const open = useCallback((route: WorkspaceRoute, via: 'action' | 'sidebar' = 'action', expectedEntry?: string) => {
    if (expectedEntry !== undefined && expectedEntry !== current.current.id) return;
    if (returning.current) return;
    onLeave();
    const prior = current.current;
    rememberPosition();
    const keepTodayPosition = route.page === 'today' && route.location.detail &&
      prior.route.page === 'today' && prior.route.location.view === route.location.view;
    const showList = route.page === 'desk' && !route.customerId;
    const position = showList ? listPositions.current.get(route.list) ?? startPosition
      : keepTodayPosition ? prior.position : startPosition;
    const next = { id: entryId(), route, parent: prior.id, position, fromAction: via === 'action' };
    window.history.pushState({ ...window.history.state, [historyKey]: next.id }, '');
    entries.current.set(next.id, next);
    current.current = next;
    restoringList.current = showList ? next.id : null;
    setEntry(next);
  }, [rememberPosition, onLeave]);

  const back = useCallback((fallback: WorkspaceRoute) => {
    if (returning.current) return;
    if (!current.current.parent) {
      replace(fallback);
      return;
    }
    onLeave();
    returning.current = true;
    window.history.back();
  }, [replace, onLeave]);

  const previous = entry.parent ? entries.current.get(entry.parent)?.route : undefined;
  return { route: entry.route, entryId: entry.id, previous, fromAction: entry.fromAction, list, onListReady, open, replace, back };
}
