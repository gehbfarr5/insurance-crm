import { businessDay, type CallFilter, type DeskSortField, type FollowupView } from '@insurance-crm/shared';
import { ArrowDown, ArrowUp, RotateCcw, Search, SlidersHorizontal, X } from 'lucide-react';
import { useEffect, useLayoutEffect, useId, useRef, useState, type RefObject } from 'react';
import { ADDRESS_PRESETS, AGE_PRESETS, type DeskFilters, PREMIUM_PRESETS } from '../lib/desk-filters.js';
import { useDialogControl } from '../lib/dialog.js';
import { btn, btnGhost, btnPrimary, chipCls, inputCls, selectCls } from '../lib/ui.js';
import { Segmented } from './Motion.js';
import './desk.css';

const GENDER_OPTIONS = [
  { value: '', label: '全部' },
  { value: '女', label: '女' },
  { value: '男', label: '男' },
] as const;

const CALL_OPTIONS: ReadonlyArray<{ value: CallFilter; label: string }> = [
  { value: 'all', label: '全部' },
  { value: 'never_called', label: '无电话记录' },
  { value: 'no_answer_2plus', label: '连续未接 ≥ 2 次' },
  { value: 'wechat_only', label: '仅微信客户' },
  { value: 'exclude_7d', label: '排除近 7 天有记录' },
  { value: 'exclude_rejected', label: '排除有过拒绝记录' },
  { value: 'invited', label: '已邀约' },
];

const SORT_OPTIONS: ReadonlyArray<{ value: DeskSortField; label: string }> = [
  { value: 'premium', label: '总保费' },
  { value: 'age', label: '年龄' },
  { value: 'call_count', label: '电话次数' },
  { value: 'last_call_at', label: '上次电话' },
];

const CALL_LABELS: Record<CallFilter, string> = {
  all: '全部',
  never_called: '无电话记录',
  no_answer_2plus: '连续未接 ≥ 2 次',
  wechat_only: '仅微信客户',
  exclude_7d: '排除近 7 天有记录',
  exclude_rejected: '排除有过拒绝记录',
  invited: '已邀约',
};

export function FilterBar({
  active,
  filters,
  searchRef,
  total,
  viewCounts,
  onFocusFirst,
  onChange,
  onReset,
}: {
  active: boolean;
  filters: DeskFilters;
  searchRef: RefObject<HTMLInputElement | null>;
  /** Only a completed query can have a count, including zero. */
  total: number | 'loading' | 'error';
  viewCounts?: Record<FollowupView, number>;
  onFocusFirst?: () => void;
  onChange: (patch: Partial<DeskFilters>) => void;
  onReset: () => void;
}) {
  // Native dialogs can keep painting during their exit. Keep the last layout and
  // anchor until the next open so a desktop popover never turns into a sheet.
  const [panel, setPanel] = useState({ open: false, desktop: false, pointer: false });
  const triggerRef = useRef<HTMLButtonElement>(null);
  const { ref, close } = useDialogControl(
    active && panel.open,
    () => setPanel(previous => ({ ...previous, open: false })),
    false,
    true,
  );
  const sheetTitleId = useId();
  const panelId = useId();
  function clearSearch() {
    searchRef.current?.focus({ preventScroll: true });
    onChange({ query: '' });
  }
  function resetFromToolbar() {
    triggerRef.current?.focus({ preventScroll: true });
    onReset();
  }

  useEffect(() => {
    if (!panel.open) return;
    if (!active) {
      setPanel(previous => ({ ...previous, open: false }));
      return;
    }
    const layout = window.matchMedia('(min-width: 48rem)');
    const dismissOutside = (event: PointerEvent) => {
      if (event.target instanceof Node && !ref.current?.contains(event.target) && !triggerRef.current?.contains(event.target)) close();
    };
    layout.addEventListener('change', close);
    if (panel.desktop) document.addEventListener('pointerdown', dismissOutside, true);
    return () => {
      layout.removeEventListener('change', close);
      document.removeEventListener('pointerdown', dismissOutside, true);
    };
  }, [active, panel, close, ref]);

  useLayoutEffect(() => {
    const dialog = ref.current;
    const toolbar = dialog?.parentElement;
    if (!dialog || !toolbar || !panel.open) return;
    if (!panel.desktop) {
      dialog.style.removeProperty('--filter-panel-space');
      dialog.style.left=dialog.style.top=dialog.style.bottom='';
      return;
    }
    const fitViewport = () => {
      const anchor=triggerRef.current?.getBoundingClientRect();
      if(!anchor)return;
      const roomBelow=window.innerHeight-anchor.bottom-14,roomAbove=anchor.top-14;
      const above=roomBelow<280&&roomAbove>roomBelow;
      dialog.style.setProperty('--filter-panel-space',Math.max(140,above?roomAbove:roomBelow)+'px');
      dialog.style.left=Math.max(8,Math.min(anchor.right-340,window.innerWidth-348))+'px';
      dialog.style.top=above?'auto':(anchor.bottom+6)+'px';
      dialog.style.bottom=above?(window.innerHeight-anchor.top+6)+'px':'auto';
    };
    const observer = new ResizeObserver(fitViewport);
    observer.observe(toolbar);
    window.addEventListener('resize', fitViewport);
    window.addEventListener('scroll',fitViewport,true);
    fitViewport();
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', fitViewport);
      window.removeEventListener('scroll',fitViewport,true);
    };
  }, [panel, ref]);

  const customContact = filters.view === 'contacted' && !!(filters.contactFrom || filters.contactThrough);
  const today = businessDay(new Date());
  const monday = new Date(today);
  monday.setUTCDate(monday.getUTCDate() - (monday.getUTCDay()+6)%7);
  const contactFrom = customContact ? filters.contactFrom ?? '' : monday.toISOString().slice(0,10);
  const contactThrough = customContact ? filters.contactThrough ?? '' : today;
  const viewOptions: ReadonlyArray<{ value: FollowupView; label: string; count?: number }> = [
    { value: 'all', label: '全部', count: viewCounts?.all },
    { value: 'today', label: '今日待跟进', count: viewCounts?.today },
    { value: 'overdue', label: '已逾期', count: viewCounts?.overdue },
    { value: 'next_week', label: '下周联系', count:viewCounts?.next_week },
    { value: 'contacted', label: customContact ? '已联系 · 自选日期' : '已联系 · 本周', count:viewCounts?.contacted },
    { value: 'priority', label: '重点跟进', count: viewCounts?.priority },
    { value: 'orphan',label:'孤儿单', count:viewCounts?.orphan },
    { value: 'never_contacted',label:'从未有效联系',count:viewCounts?.never_contacted },
    { value: 'contacted_7d',label:'近 7 天已联系',count:viewCounts?.contacted_7d },
    { value: 'no_contact_30d',label:'30 天未回访',count:viewCounts?.no_contact_30d },
    { value: 'vip_dormant',label:'重点超期',count:viewCounts?.vip_dormant },
  ];

  const activeChips: Array<{ key: string; label: string; clear: () => void }> = [];
  if (filters.gender) activeChips.push({ key: 'gender', label: filters.gender, clear: () => onChange({ gender: '' }) });
  if (filters.minAge || filters.maxAge) {
    activeChips.push({
      key: 'age',
      label: `${filters.minAge || '0'}–${filters.maxAge || '不限'}岁`,
      clear: () => onChange({ minAge: '', maxAge: '' }),
    });
  }
  if (filters.minWan || filters.maxWan) {
    activeChips.push({
      key: 'prem',
      label: `${filters.minWan || '0'}–${filters.maxWan || '不限'}万`,
      clear: () => onChange({ minWan: '', maxWan: '' }),
    });
  }
  if (filters.address.trim()) {
    activeChips.push({ key: 'addr', label: filters.address.trim(), clear: () => onChange({ address: '' }) });
  }
  if (filters.callFilter !== 'all') {
    activeChips.push({
      key: 'call',
      label: CALL_LABELS[filters.callFilter],
      clear: () => onChange({ callFilter: 'all' }),
    });
  }

  return (
    <div className="crm-desk-filters">
      <div className="crm-desk-filter-toolbar">
        <select aria-label="跟进视图" className={selectCls} value={filters.view} onChange={e=>onChange({view:e.target.value as FollowupView,contactFrom:undefined,contactThrough:undefined})}>
          {viewOptions.map(v=><option key={v.value} value={v.value}>{v.label}{v.count===undefined?'':' · '+v.count}</option>)}
        </select>
        <div className="crm-desk-filter-tools">
          <div className="crm-desk-search relative min-w-0 flex-1">
            <Search aria-hidden="true" className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-[color:var(--muted-foreground)]" />
            <input ref={searchRef} type="search" enterKeyHint="search" autoComplete="off" autoCorrect="off" spellCheck={false} aria-label="搜索姓名、手机或地址" value={filters.query}
              aria-keyshortcuts={onFocusFirst ? 'ArrowDown' : undefined}
              title={onFocusFirst ? '按 ↓ 移到首位客户' : undefined}
              onChange={event => onChange({ query: event.target.value })}
              onKeyDown={event => {
                if (event.defaultPrevented || event.nativeEvent.isComposing || event.keyCode === 229) return;
                if (event.key === 'Escape' && filters.query) {
                  event.preventDefault();
                  clearSearch();
                }
                if (event.key === 'ArrowDown' && onFocusFirst &&
                    !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
                  event.preventDefault();
                  onFocusFirst();
                }
              }}
              placeholder="姓名 / 手机 / 地址" className={`${inputCls} w-full pl-8`} />
            {filters.query && <button type="button" className="crm-desk-search-clear" aria-label="清空搜索"
              onClick={clearSearch}><X size={15} aria-hidden="true" /></button>}
          </div>
          <button type="button" ref={triggerRef} aria-haspopup="dialog" aria-controls={panelId}
            aria-label={activeChips.length ? `筛选，已选 ${activeChips.length} 项` : '筛选'}
            aria-expanded={panel.open} data-selected={panel.open || activeChips.length > 0 || undefined}
            onClick={event => {
              if (panel.open) close();
              else {
                // Give the native dialog a return target even on WebKit pointer clicks.
                // Restoring again on a later frame would steal the user's next Tab.
                event.currentTarget.focus({ preventScroll: true });
                setPanel({ open: true, desktop: window.matchMedia('(min-width: 48rem)').matches, pointer: event.detail > 0 });
              }
            }} className={btn}>
            {activeChips.length
              ? <span className="crm-desk-filter-count tnum" aria-hidden="true">{activeChips.length}</span>
              : <SlidersHorizontal size={16} aria-hidden="true" />}
            <span>筛选</span>
          </button>
          {filters.view !== 'all' && (
            <button type="button" className={`${btnGhost} crm-control--icon`} onClick={resetFromToolbar}
              aria-label="重置筛选" title="重置筛选"><RotateCcw size={16} aria-hidden="true" /></button>
          )}
        </div>
      </div>
      {filters.view === 'contacted' && (
        <div className="crm-desk-filter-chips flex-wrap" role="group" aria-label="有效联系日期">
          <input type="date" aria-label="联系开始日期" value={contactFrom} max={today} className={inputCls}
            onChange={e => {
              const value = e.target.value;
              onChange({contactFrom:value, contactThrough:contactThrough && value > contactThrough ? value : contactThrough});
            }} />
          <span aria-hidden="true">至</span>
          <input type="date" aria-label="联系结束日期" value={contactThrough} max={today} className={inputCls}
            onChange={e => {
              const value = e.target.value;
              onChange({contactFrom:value && value < contactFrom ? value : contactFrom, contactThrough:value});
            }} />
          {customContact && <button type="button" className={btnGhost} onClick={() => {
            triggerRef.current?.focus({ preventScroll: true });
            onChange({ contactFrom:undefined,contactThrough:undefined });
          }}>回到本周</button>}
        </div>
      )}
      {activeChips.length > 0 && (
        <div className="crm-desk-filter-chips" aria-label="已选筛选条件">
          {activeChips.map((chip, index) => <button key={chip.key} type="button" onClick={event => {
            const next = index + 1 < activeChips.length
              ? event.currentTarget.nextElementSibling : event.currentTarget.previousElementSibling;
            (next instanceof HTMLButtonElement ? next : triggerRef.current)?.focus({ preventScroll: true });
            chip.clear();
          }}
            className={chipCls(true)} aria-label={`移除筛选条件 ${chip.label}`}>
            <span className="truncate">{chip.label}</span><X size={13} className="shrink-0" aria-hidden="true" />
          </button>)}
          {filters.view === 'all' && <button type="button" className={btnGhost} onClick={resetFromToolbar}>重置筛选</button>}
        </div>
      )}

      <dialog ref={ref} id={panelId} className={panel.desktop ? 'crm-filter-popover' : 'bottom-sheet crm-filter-sheet'}
        data-pointer={panel.pointer || undefined} aria-labelledby={sheetTitleId}>
        <div className="flex flex-col">
          <header className="sticky top-0 z-10 flex items-center justify-between border-b border-[var(--card-border)] bg-[var(--surface-elevated)] px-4 py-3">
            <h2 id={sheetTitleId} className="text-[16px] font-semibold">
              筛选与排序
            </h2>
            <div className="flex items-center gap-2">
              <button type="button" onClick={onReset} className={btn}>
                <RotateCcw className="size-3.5" />
                重置
              </button>
              <button
                type="button"
                onClick={close}
                aria-label="关闭筛选"
                className={`${btnGhost} crm-control--icon`}
                title="关闭筛选"
              >
                <X className="size-4" />
              </button>
            </div>
          </header>

          <div className="crm-filter-fields">
            <div className="space-y-1.5">
              <div className="text-[13px] font-medium text-[color:var(--muted-foreground)]">性别</div>
              <Segmented
                label="性别"
                value={filters.gender}
                options={GENDER_OPTIONS}
                onChange={(v) => onChange({ gender: v })}
              />
            </div>

            <div className="space-y-1.5">
              <div className="text-[13px] font-medium text-[color:var(--muted-foreground)]">年龄（周岁）</div>
              <div className="flex items-center gap-2">
                <input
                  aria-label="最小年龄"
                  inputMode="numeric"
                  value={filters.minAge}
                  onChange={(e) => onChange({ minAge: e.target.value.replace(/\D/g, '') })}
                  placeholder="最小"
                  className={`${inputCls} tnum h-9 w-24 text-center text-[14px]`}
                />
                <span className="text-[color:var(--muted-foreground)]">–</span>
                <input
                  aria-label="最大年龄"
                  inputMode="numeric"
                  value={filters.maxAge}
                  onChange={(e) => onChange({ maxAge: e.target.value.replace(/\D/g, '') })}
                  placeholder="最大"
                  className={`${inputCls} tnum h-9 w-24 text-center text-[14px]`}
                />
              </div>
              <div className="flex flex-wrap gap-1.5 pt-1">
                {AGE_PRESETS.map((p) => {
                  const active = filters.minAge === p.min && filters.maxAge === p.max;
                  return (
                    <button
                      key={p.label}
                      type="button"
                      onClick={() => (active ? onChange({ minAge: '', maxAge: '' }) : onChange({ minAge: p.min, maxAge: p.max }))}
                      aria-pressed={active}
                    className={chipCls(active)}
                    >
                      {p.label}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="space-y-1.5">
              <div className="text-[13px] font-medium text-[color:var(--muted-foreground)]">总保费（万元）</div>
              <div className="flex items-center gap-2">
                <input
                  aria-label="最低保费（万）"
                  inputMode="decimal"
                  value={filters.minWan}
                  onChange={(e) => onChange({ minWan: e.target.value.replace(/[^\d.]/g, '') })}
                  placeholder="最低"
                  className={`${inputCls} tnum h-9 w-24 text-center text-[14px]`}
                />
                <span className="text-[color:var(--muted-foreground)]">–</span>
                <input
                  aria-label="最高保费（万）"
                  inputMode="decimal"
                  value={filters.maxWan}
                  onChange={(e) => onChange({ maxWan: e.target.value.replace(/[^\d.]/g, '') })}
                  placeholder="最高"
                  className={`${inputCls} tnum h-9 w-24 text-center text-[14px]`}
                />
              </div>
              <div className="flex flex-wrap gap-1.5 pt-1">
                {PREMIUM_PRESETS.map((p) => {
                  const active = filters.minWan === p.min && filters.maxWan === p.max;
                  return (
                    <button
                      key={p.label}
                      type="button"
                      onClick={() => (active ? onChange({ minWan: '', maxWan: '' }) : onChange({ minWan: p.min, maxWan: p.max }))}
                      aria-pressed={active}
                    className={chipCls(active)}
                    >
                      {p.label}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="space-y-1.5">
              <div className="text-[13px] font-medium text-[color:var(--muted-foreground)]">居住地址</div>
              <input
                aria-label="居住地址关键词"
                value={filters.address}
                onChange={(e) => onChange({ address: e.target.value })}
                placeholder="输入区/小区/街道关键词"
                className={`${inputCls} h-9 w-full text-[14px]`}
              />
              <div className="flex flex-wrap gap-1.5 pt-1">
                {ADDRESS_PRESETS.map((a) => (
                  <button
                    key={a}
                    type="button"
                    onClick={() => onChange({ address: filters.address === a ? '' : a })}
                    aria-pressed={filters.address === a}
                    className={chipCls(filters.address === a)}
                  >
                    {a}
                  </button>
                ))}
              </div>
            </div>

            <div className="space-y-1.5">
              <div className="text-[13px] font-medium text-[color:var(--muted-foreground)]">电话记录筛选</div>
              <div className="flex flex-wrap gap-1.5">
                {CALL_OPTIONS.map((o) => (
                  <button
                    key={o.value}
                    type="button"
                    onClick={() => onChange({ callFilter: o.value })}
                    aria-pressed={filters.callFilter === o.value}
                    className={chipCls(filters.callFilter === o.value)}
                  >
                    {o.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="space-y-1.5">
              <div className="text-[13px] font-medium text-[color:var(--muted-foreground)]">排序方式</div>
              <div className="flex items-center gap-2">
                <select
                  aria-label="排序字段"
                  value={filters.sortBy}
                  onChange={(e) => onChange({ sortBy: e.target.value as DeskSortField })}
                  className={`${selectCls} h-9 flex-1 text-[14px]`}
                >
                  {SORT_OPTIONS.map((o) => (
                    <option key={o.value} value={o.value}>
                      {o.label}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  onClick={() => onChange({ sortDir: filters.sortDir === 'desc' ? 'asc' : 'desc' })}
                  className={`${btn} h-9 px-3`}
                >
                  {filters.sortDir === 'desc' ? <ArrowDown className="size-3.5" /> : <ArrowUp className="size-3.5" />}
                  {filters.sortDir === 'desc' ? '降序' : '升序'}
                </button>
              </div>
            </div>
          </div>

          <footer className="sticky bottom-0 border-t border-[var(--card-border)] bg-[var(--surface-elevated)] px-4 pb-[calc(0.75rem+env(safe-area-inset-bottom))] pt-3">
            <button type="button" onClick={close} className={`${btnPrimary} h-10 w-full text-[14px]`}>
              <span className="tnum w-full" role="status">{total === 'loading' ? '正在筛选…' : total === 'error' ? '加载失败，返回重试' : `查看结果（${total} 位）`}</span>
            </button>
          </footer>
        </div>
      </dialog>
    </div>
  );
}
