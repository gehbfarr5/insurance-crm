import { useEffect, useRef, useState } from 'react';
import { CalendarDays, ChevronLeft, ChevronRight } from 'lucide-react';
import { dayKey, dayOffset } from '../lib/today-date.js';
import './calendar.css';

const DOWS = ['一', '二', '三', '四', '五', '六', '日'];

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

function buildMonthCells(year: number, month: number): Array<{ key: string; day: number; outside: boolean }> {
  const firstDow = (new Date(Date.UTC(year, month - 1, 1)).getUTCDay() + 6) % 7; // Mon=0..Sun=6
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
  const parsed = parseYmd(selected || today);
  const [view, setView] = useState({ year: parsed.year, month: parsed.month });

  useEffect(() => {
    const p = parseYmd(selected || today);
    setView({ year: p.year, month: p.month });
  }, [selected, today]);

  const cells = buildMonthCells(view.year, view.month);
  const shiftMonth = (delta: number) => {
    setView((prev) => {
      const d = new Date(Date.UTC(prev.year, prev.month - 1 + delta, 1));
      return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1 };
    });
  };

  return (
    <div className="ac-mini-cal">
      <div className="ac-mini-head">
        <span className="tnum">{view.year} 年 {view.month} 月</span>
        <div className="ac-mini-nav">
          <button type="button" className="ac-cal-nav-btn" aria-label="上个月" onClick={() => shiftMonth(-1)}>
            <ChevronLeft size={13} strokeWidth={2} />
          </button>
          <button type="button" className="ac-cal-nav-btn" aria-label="下个月" onClick={() => shiftMonth(1)}>
            <ChevronRight size={13} strokeWidth={2} />
          </button>
        </div>
      </div>
      <div className="ac-mini-grid tnum">
        {DOWS.map((d) => <div key={d} className="ac-cal-dow">{d}</div>)}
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
                onClick={() => onSelect(c.key)}
              >
                {c.day}
                {hasEv && <i className="ac-cal-day-dot" aria-hidden="true" />}
              </button>
            </div>
          );
        })}
      </div>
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
}: {
  value: string;
  onChange: (date: string) => void;
  disabled?: boolean;
  ariaLabel?: string;
  placeholder?: string;
  showPresets?: boolean;
}) {
  const today = dayKey(new Date());
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState(value || today);
  const parsed = parseYmd(draft || today);
  const [view, setView] = useState({ year: parsed.year, month: parsed.month });
  const wrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const initial = value || today;
    setDraft(initial);
    const p = parseYmd(initial);
    setView({ year: p.year, month: p.month });
  }, [open, value, today]);

  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      if (!wrapRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onDoc);
    window.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDoc);
      window.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const cells = buildMonthCells(view.year, view.month);
  const shiftMonth = (delta: number) => {
    setView((prev) => {
      const d = new Date(Date.UTC(prev.year, prev.month - 1 + delta, 1));
      return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1 };
    });
  };
  const commit = (next: string) => {
    onChange(next);
    setOpen(false);
  };

  return (
    <div ref={wrapRef} className="ac-dp-wrap">
      <button
        type="button"
        disabled={disabled}
        aria-label={ariaLabel}
        aria-expanded={open}
        className="crm-control ac-dp-trigger tnum"
        onClick={() => setOpen((v) => !v)}
      >
        <CalendarDays size={14} strokeWidth={2} aria-hidden="true" />
        <span>{value || placeholder}</span>
      </button>

      {open && (
        <div className="ac-dp-popover" role="dialog" aria-label={ariaLabel}>
          <div className="ac-dp-head">
            <button type="button" className="ac-cal-nav-btn" aria-label="上个月" onClick={() => shiftMonth(-1)}>
              <ChevronLeft size={14} strokeWidth={2} />
            </button>
            <span className="ac-dp-month tnum">{view.year} 年 {view.month} 月</span>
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
                    setView({ year: p.year, month: p.month });
                  }}
                >
                  {label}
                </button>
              ))}
            </div>
          )}

          <div className="ac-dp-grid tnum">
            {DOWS.map((d) => <div key={d} className="ac-cal-dow">{d}</div>)}
            {cells.map((c) => (
              <div key={c.key} className="ac-dp-cell">
                <button
                  type="button"
                  className="ac-cal-day ac-cal-day--picker"
                  data-outside={c.outside || undefined}
                  data-today={c.key === today || undefined}
                  data-selected={c.key === draft || undefined}
                  onClick={() => setDraft(c.key)}
                >
                  {c.day}
                </button>
              </div>
            ))}
          </div>

          <div className="ac-dp-foot">
            <span className="ac-dp-val tnum">{draft}</span>
            <button type="button" className="crm-control crm-control--primary" onClick={() => commit(draft)}>
              确定
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
