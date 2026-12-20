import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { motion } from 'motion/react';
import { CalendarDays, ChevronLeft, ChevronRight } from 'lucide-react';
import { dayKey, dayOffset } from '../lib/today-date.js';
import './calendar.css';

const DOWS = ['一', '二', '三', '四', '五', '六', '日'];
const GLIDE_SPRING = { type: 'spring' as const, stiffness: 460, damping: 36, mass: 0.7 };
const SLIDE_EASE = [0.16, 1, 0.3, 1] as const;

function parseYmd(ymd: string): { year: number; month: number; day: number } {
  const m = ymd.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) {
    const today = dayKey(new Date());
    const t = today.split('-').map(Number);
    return { year: t[0], month: t[1], day: t[2] };
  }
  return { year: Number(m[1]), month: Number(m[2]), day: Number(m[3]) };
}

function formatYmd(year: number, month: number, day: number): string {
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

export interface DatePopoverRect { left: number; top: number; right: number; bottom: number; }
export interface DatePopoverViewport { left: number; top: number; width: number; height: number; }
export interface DatePopoverPlacement {
  left: number;
  width: number;
  top?: number;
  bottom?: number;
  maxHeight: number;
  flipped: boolean;
}

/** Keep the calendar inside the visual viewport while preserving the trigger edge. */
export function datePopoverPlacement(
  anchor: DatePopoverRect,
  panel: { width: number; height: number },
  viewport: DatePopoverViewport,
  margin = 8,
  gap = 6,
): DatePopoverPlacement {
  const width = Math.min(panel.width, Math.max(0, viewport.width - margin * 2));
  const minLeft = viewport.left + margin;
  const maxLeft = viewport.left + viewport.width - margin - width;
  const x = Math.min(Math.max(anchor.left, minLeft), Math.max(minLeft, maxLeft));
  const below = viewport.top + viewport.height - anchor.bottom - margin - gap;
  const above = anchor.top - viewport.top - margin - gap;
  const flipped = panel.height > below && above > below;
  const available = flipped ? above : below;
  return {
    left: x,
    width,
    ...(flipped ? { bottom: viewport.top + viewport.height - anchor.top + gap } : { top: anchor.bottom + gap }),
    maxHeight: Math.max(72, available),
    flipped,
  };
}

function buildMonthCells(year: number, month: number): Array<{ key: string; day: number; outside: boolean }> {
  const firstDow = (new Date(Date.UTC(year, month - 1, 1)).getUTCDay() + 6) % 7;
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const prevMonthDays = new Date(Date.UTC(year, month - 1, 0)).getUTCDate();
  const prevYear = month === 1 ? year - 1 : year;
  const prevMonth = month === 1 ? 12 : month - 1;
  const nextYear = month === 12 ? year + 1 : year;
  const nextMonth = month === 12 ? 1 : month + 1;

  const cells: Array<{ key: string; day: number; outside: boolean }> = [];
  for (let i = firstDow - 1; i >= 0; i -= 1) {
    const d = prevMonthDays - i;
    cells.push({ key: formatYmd(prevYear, prevMonth, d), day: d, outside: true });
  }
  for (let d = 1; d <= daysInMonth; d += 1) {
    cells.push({ key: formatYmd(year, month, d), day: d, outside: false });
  }
  const rem = cells.length % 7 === 0 ? 0 : 7 - (cells.length % 7);
  for (let d = 1; d <= rem; d += 1) {
    cells.push({ key: formatYmd(nextYear, nextMonth, d), day: d, outside: true });
  }
  return cells;
}

export function MiniMonthCalendar({
  selected,
  today,
  scheduledDays,
  onSelect,
}: {
  selected: string;
  today: string;
  scheduledDays?: Set<string>;
  onSelect: (date: string) => void;
}) {
  const glideId = useId();
  const parsed = parseYmd(selected || today);
  const [view, setView] = useState({ year: parsed.year, month: parsed.month, dir: 0 });

  useEffect(() => {
    const p = parseYmd(selected || today);
    setView((prev) => (prev.year === p.year && prev.month === p.month ? prev : { year: p.year, month: p.month, dir: 0 }));
  }, [selected, today]);

  const cells = buildMonthCells(view.year, view.month);
  const monthKey = `${view.year}-${view.month}`;
  const shiftMonth = (delta: number) => {
    setView((prev) => {
      const d = new Date(Date.UTC(prev.year, prev.month - 1 + delta, 1));
      return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, dir: delta };
    });
  };

  return (
    <div className="ac-mini-cal">
      <div className="ac-mini-head">
        <span className="ac-slide-title tnum">
          <motion.span
            key={monthKey}
            initial={view.dir ? { opacity: 0, y: view.dir * 7 } : false}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.18, ease: SLIDE_EASE }}
          >
            {view.year} 年 {view.month} 月
          </motion.span>
        </span>
        <div className="ac-mini-nav">
          <button type="button" className="ac-cal-nav-btn" aria-label="上个月" onClick={() => shiftMonth(-1)}>
            <ChevronLeft size={13} strokeWidth={2} />
          </button>
          <button type="button" className="ac-cal-nav-btn" aria-label="下个月" onClick={() => shiftMonth(1)}>
            <ChevronRight size={13} strokeWidth={2} />
          </button>
        </div>
      </div>
      <div className="ac-mini-dow-row">
        {DOWS.map((d) => <div key={d} className="ac-cal-dow">{d}</div>)}
      </div>
      <motion.div
        key={monthKey}
        className="ac-mini-grid tnum"
        initial={view.dir ? { opacity: 0, x: view.dir * 14 } : false}
        animate={{ opacity: 1, x: 0 }}
        transition={{ duration: 0.22, ease: SLIDE_EASE }}
      >
        {cells.map((c) => {
          const isToday = c.key === today;
          const isSel = c.key === selected;
          const hasEv = scheduledDays?.has(c.key);
          return (
            <div key={c.key} className="ac-mini-cell">
              <button
                type="button"
                className="ac-cal-day"
                data-outside={c.outside || undefined}
                data-today={isToday || undefined}
                data-selected={isSel || undefined}
                aria-label={c.key}
                aria-pressed={isSel}
                aria-current={isToday ? 'date' : undefined}
                onClick={() => onSelect(c.key)}
              >
                {isSel && <motion.span layoutId={`mini-glide-${glideId}`} className="ac-cal-day-pill" transition={GLIDE_SPRING} />}
                <span className="ac-cal-day-txt">{c.day}</span>
                {hasEv && <i className="ac-cal-day-dot" aria-hidden="true" />}
              </button>
            </div>
          );
        })}
      </motion.div>
    </div>
  );
}

export function DatePickerPopover({
  value,
  onChange,
  disabled = false,
  ariaLabel = '选择日期',
  placeholder = '选择日期',
  showPresets = true,
  revealOnOpen = false,
}: {
  value: string;
  onChange: (date: string) => void;
  disabled?: boolean;
  ariaLabel?: string;
  placeholder?: string;
  showPresets?: boolean;
  revealOnOpen?: boolean;
}) {
  const glideId = useId();
  const today = dayKey(new Date());
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState(value || today);
  const parsed = parseYmd(draft || today);
  const [view, setView] = useState({ year: parsed.year, month: parsed.month, dir: 0 });
  const wrapRef = useRef<HTMLDivElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const moveFocus = useRef(false);
  const dismiss = () => {
    setOpen(false);
    trigger.current?.focus();
  };

  useEffect(() => {
    if (!open) return;
    const initial = value || today;
    setDraft(initial);
    const p = parseYmd(initial);
    setView({ year: p.year, month: p.month, dir: 0 });
  }, [open, value, today]);

  useEffect(() => {
    if (!open) return;
    const onDoc = (e: Event) => {
      if (!wrapRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const onBack = (event: Event) => {
      const wrap = wrapRef.current;
      if (event.defaultPrevented || !wrap?.getClientRects().length ||
          !wrap.contains(document.activeElement)) return;
      event.preventDefault();
      dismiss();
    };
    document.addEventListener('mousedown', onDoc);
    document.addEventListener('focusin', onDoc);
    window.addEventListener('crm:back', onBack);
    return () => {
      document.removeEventListener('mousedown', onDoc);
      document.removeEventListener('focusin', onDoc);
      window.removeEventListener('crm:back', onBack);
    };
  }, [open]);

  // In a scrolling detail sheet, an in-flow picker can extend below the
  // visible actions. Keep the opener and calendar together below its header.
  useLayoutEffect(() => {
    if (!open || !revealOnOpen) return;
    const reveal=()=>wrapRef.current?.scrollIntoView({block:'nearest',inline:'nearest'});
    reveal();
    window.addEventListener('resize',reveal);
    return ()=>window.removeEventListener('resize',reveal);
  }, [open, revealOnOpen]);

  useLayoutEffect(() => {
    if (!open) return;
    const focusSelected = () => {
      const active = document.activeElement;
      if (moveFocus.current || active === trigger.current || !wrapRef.current?.contains(active)) {
        moveFocus.current = false;
        wrapRef.current?.querySelector<HTMLButtonElement>('.ac-dp-grid button[aria-pressed=true]')?.focus({ preventScroll: true });
      }
    };
    const frame = window.requestAnimationFrame(focusSelected);
    return () => window.cancelAnimationFrame(frame);
  }, [draft, open]);

  useLayoutEffect(() => {
    if (!open) return;
    const position = () => {
      const wrap = wrapRef.current;
      const panel = popoverRef.current;
      if (!wrap || !panel) return;
      const anchor = wrap.getBoundingClientRect();
      const visual = window.visualViewport;
      const viewport: DatePopoverViewport = {
        left: visual?.offsetLeft ?? 0,
        top: visual?.offsetTop ?? 0,
        width: visual?.width ?? window.innerWidth,
        height: visual?.height ?? window.innerHeight,
      };
      const placement = datePopoverPlacement(anchor, { width: panel.offsetWidth || 296, height: panel.offsetHeight || 360 }, viewport);
      panel.style.position = 'fixed';
      panel.style.left = `${placement.left}px`;
      panel.style.width = `${placement.width}px`;
      panel.style.right = 'auto';
      panel.style.top = placement.top === undefined ? 'auto' : `${placement.top}px`;
      panel.style.bottom = placement.bottom === undefined ? 'auto' : `${placement.bottom}px`;
      panel.style.maxHeight = `${placement.maxHeight}px`;
    };
    position();
    const visual = window.visualViewport;
    visual?.addEventListener('resize', position);
    visual?.addEventListener('scroll', position);
    window.addEventListener('resize', position);
    window.addEventListener('scroll', position, true);
    return () => {
      visual?.removeEventListener('resize', position);
      visual?.removeEventListener('scroll', position);
      window.removeEventListener('resize', position);
      window.removeEventListener('scroll', position, true);
    };
  }, [open, view.year, view.month, draft]);

  const cells = buildMonthCells(view.year, view.month);
  const monthKey = `${view.year}-${view.month}`;
  const shiftMonth = (delta: number) => {
    setView((prev) => {
      const d = new Date(Date.UTC(prev.year, prev.month - 1 + delta, 1));
      return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, dir: delta };
    });
  };
  const firstInMonth = cells.find(cell => !cell.outside)!.key;
  const tabStop = cells.some(cell => cell.key === draft) ? draft : firstInMonth;

  return (
    <div ref={wrapRef} className="ac-dp-wrap" onKeyDown={e => {
      if (!open || e.key !== 'Escape' || e.nativeEvent.isComposing) return;
      e.preventDefault();
      e.stopPropagation();
      dismiss();
    }}>
      <button
        ref={trigger}
        type="button"
        disabled={disabled}
        aria-label={ariaLabel}
        aria-haspopup="dialog"
        aria-expanded={open}
        className="crm-control ac-dp-trigger tnum"
        onClick={event => {
          event.currentTarget.focus({ preventScroll:true });
          setOpen(v => !v);
        }}
      >
        <CalendarDays size={14} strokeWidth={2} aria-hidden="true" />
        <span>{value || placeholder}</span>
      </button>

      {open && (
        <div ref={popoverRef} className="ac-dp-popover" role="dialog" aria-label={ariaLabel}>
          <div className="ac-dp-head">
            <button type="button" className="ac-cal-nav-btn" aria-label="上个月" onClick={() => shiftMonth(-1)}>
              <ChevronLeft size={14} strokeWidth={2} />
            </button>
            <span className="ac-dp-month ac-slide-title tnum">
              <motion.span
                key={monthKey}
                initial={view.dir ? { opacity: 0, y: view.dir * 7 } : false}
                animate={{ opacity: 1, y: 0 }}
                transition={{ duration: 0.18, ease: SLIDE_EASE }}
              >
                {view.year} 年 {view.month} 月
              </motion.span>
            </span>
            <button type="button" className="ac-cal-nav-btn" aria-label="下个月" onClick={() => shiftMonth(1)}>
              <ChevronRight size={14} strokeWidth={2} />
            </button>
          </div>

          {showPresets && (
            <div className="ac-dp-presets">
              {([
                ['今天', today],
                ['明天', dayOffset(today, 1)],
                ['+3 天', dayOffset(today, 3)],
                ['+7 天', dayOffset(today, 7)],
              ] as const).map(([label, target]) => (
                <button
                  key={label}
                  type="button"
                  className="ac-dp-preset"
                  data-active={draft === target || undefined}
                  onClick={() => {
                    setDraft(target);
                    const p = parseYmd(target);
                    setView({ year: p.year, month: p.month, dir: 0 });
                  }}
                >
                  {label}
                </button>
              ))}
            </div>
          )}

          <div className="ac-mini-dow-row">
            {DOWS.map((d) => <div key={d} className="ac-cal-dow">{d}</div>)}
          </div>
          <motion.div
            key={monthKey}
            className="ac-dp-grid tnum"
            initial={view.dir ? { opacity: 0, x: view.dir * 14 } : false}
            animate={{ opacity: 1, x: 0 }}
            transition={{ duration: 0.22, ease: SLIDE_EASE }}
          >
            {cells.map((c) => {
              const isSel = c.key === draft;
              return (
                <div key={c.key} className="ac-dp-cell">
                  <button
                    type="button"
                    className="ac-cal-day ac-cal-day--picker"
                    data-outside={c.outside || undefined}
                    data-today={c.key === today || undefined}
                    data-selected={isSel || undefined}
                    aria-label={c.key}
                    aria-pressed={isSel}
                    aria-current={c.key === today ? 'date' : undefined}
                    tabIndex={c.key === tabStop ? 0 : -1}
                    onKeyDown={e => {
                      if (e.nativeEvent.isComposing || e.metaKey || e.ctrlKey || e.altKey) return;
                      const delta = {ArrowLeft:-1, ArrowRight:1, ArrowUp:-7, ArrowDown:7}[e.key];
                      if (!delta) return;
                      e.preventDefault();
                      const next = dayOffset(c.key, delta);
                      const {year, month} = parseYmd(next);
                      moveFocus.current = true;
                      setView({year, month, dir: 0});
                      setDraft(next);
                    }}
                    onClick={() => setDraft(c.key)}
                  >
                    {isSel && <motion.span layoutId={`dp-glide-${glideId}`} className="ac-cal-day-pill" transition={GLIDE_SPRING} />}
                    <span className="ac-cal-day-txt">{c.day}</span>
                  </button>
                </div>
              );
            })}
          </motion.div>

          <div className="ac-dp-foot">
            <span className="ac-dp-val tnum">{draft}</span>
            <button type="button" className="crm-control crm-control--primary" onClick={() => { onChange(draft); dismiss(); }}>
              确定
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
