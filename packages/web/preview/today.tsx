import { useRef, useState, type MouseEvent } from 'react';
import { createRoot } from 'react-dom/client';
import { CalendarDays, ChevronRight, ListChecks } from 'lucide-react';
import type { CalendarEntry, TodayQueryResult } from '@insurance-crm/shared';
import { TodayAgent } from '../src/components/TodayAgent.js';
import { FilterBar } from '../src/components/FilterBar.js';
import { DEFAULT_FILTERS } from '../src/lib/desk-filters.js';
import { btn, btnGhost, btnPrimary } from '../src/lib/ui.js';
import { TodayDetail } from '../src/components/TodayDetail.js';
import { TaskCheck } from '../src/components/TaskCheck.js';
import { useTodayQuery, type TodayQuery } from '../src/lib/useTodayQuery.js';
import '../src/index.css';
import '../src/workbench.css';
import '../src/components/today-workspace.css';

const sampleEvent: CalendarEntry = {
  id: 'preview-original', uid: 'preview-original', calendar_id: 'preview-work', etag: '"preview"',
  title: '保单整理面谈', description: '提前确认见面时间和地点。', start: '2026-12-05T01:30:00Z',
  end: '2026-12-05T02:00:00Z', all_day: false, location: '', status: 'confirmed', editable: false,
};
const states = [
  ['idle', '默认'], ['loading', '查询中'], ['ready', '有结果'], ['empty', '无结果'], ['error', '读取失败'],
] as const;
type State = typeof states[number][0];
const sampleRequest = { text: '看看接下来的工作安排', provider:'antigravity', mode:'route' } as const;

function ComponentPreview() {
  const composer = useTodayQuery();
  const [filters, setFilters] = useState(DEFAULT_FILTERS);
  const searchRef = useRef<HTMLInputElement>(null);
  const [feedback, setFeedback] = useState('');
  const [state, setState] = useState<State>('idle');
  const [theme, setTheme] = useState('light dark');
  const [paused, setPaused] = useState(false);
  const [screening, setScreening] = useState(false);
  const [day, setDay] = useState(3);
  const [done, setDone] = useState(false);
  const [detail, setDetail] = useState<{
    title: string; body: string; trigger: HTMLElement | null; pointer: boolean;
  } | null>(null);
  const open = (item: CalendarEntry, event: MouseEvent<HTMLButtonElement>) => {
    setDetail({ title: item.title, body: item.description, trigger: event.currentTarget, pointer: event.detail > 0 });
  };
  const openCustomerSample = (title: string) => setDetail({
    title, body: '演示中的条件为住宅地址在白云区。',
    trigger: document.activeElement instanceof HTMLElement ? document.activeElement : null, pointer: false,
  });
  const result: TodayQueryResult = screening
    ? { kind: 'screening', filters: { address_query: '白云' }, total: state === 'ready' ? 1 : 0,
      read_at: '2026-12-03T01:00:00Z',
      items: state === 'ready' ? [{ id: 'preview-customer', name: '合成客户 A', gender: '女', age: 51, last_call_at: null }] : [] }
    : { kind: 'calendar', from: '2026-12-03', through: '2026-12-16',
      calendar: { status: 'ready', last_success_at: '2026-12-03T01:00:00Z', items: state === 'ready' ? [sampleEvent] : [] } };
  const query: TodayQuery = {
    ...composer, dismiss: () => setState('idle'),
    run: request => {
      composer.setText(request.text);
      setScreening(/筛客|筛选/.test(request.text));
      setState('ready');
      return undefined;
    },
    state: state === 'idle' ? { status: 'idle' }
      : state === 'loading' ? { status: 'loading', request: sampleRequest }
        : state === 'error' ? { status: 'error', message: '工作日历暂未读到，请稍后重试。', request: sampleRequest }
          : { status: 'success', request: sampleRequest, result },
  };
  return <div style={{ colorScheme: theme, background: 'var(--background)', minHeight: '100dvh' }}>
    <main className="today-workspace">
      <header className="today-page-head">
        <div className="today-page-title"><h1>Today 组件对照</h1><span className="today-tag">合成样例</span></div>
        <div className="today-head-actions">
          <select className="crm-field" aria-label="主题预览" value={theme} onChange={event => setTheme(event.target.value)}>
            <option value="light dark">跟随系统</option><option value="light">浅色</option><option value="dark">深色</option>
          </select>
          <select className="crm-field" aria-label="查询反馈" value={state} onChange={event => {
            const selected = states.find(([id]) => id === event.target.value);
            if (selected) setState(selected[0]);
          }}>
            {states.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
          </select>
          <label className="crm-control"><input type="checkbox" checked={paused} onChange={event => setPaused(event.target.checked)} />离线</label>
        </div>
      </header>
      <section className="today-card" aria-label="共用控件">
        <header className="today-card-head"><h2>共用控件状态</h2></header>
        <div className="today-head-actions">
          <button type="button" className={btnPrimary} onClick={() => setFeedback('主操作已触发')}>主操作</button>
          <button type="button" className={btn} onClick={() => setFeedback('次操作已触发')}>次操作</button>
          <button type="button" className={btnGhost} onClick={() => setFeedback('轻量操作已触发')}>轻量操作</button>
          <button type="button" className={btn} disabled>不可用</button>
          <p role="status" className="today-meta">{feedback}</p>
        </div>
        <FilterBar active searchRef={searchRef} filters={filters} total={0} onChange={patch => setFilters(previous => ({ ...previous, ...patch }))}
          onReset={() => setFilters(DEFAULT_FILTERS)} />
      </section>
      <TodayAgent query={query} disabled={paused} onEvent={open}
        onCalendar={() => setDay(5)} onScreening={() => openCustomerSample('筛客名单样例')} onCustomer={() => openCustomerSample('合成客户 A')} />
      <div className="today-overview">
        <section className="today-card" aria-label="日期、列表和详情">
          <header className="today-card-head"><h2><span className="today-card-icon">
            <CalendarDays size={18} absoluteStrokeWidth aria-hidden="true" /></span>工作日程</h2></header>
          <div className="today-date-grid" role="group" aria-label="选择样例日期">
            {['四', '五', '六', '日', '一', '二', '三'].map((week, index) => <button type="button" key={week}
              aria-label={'12 月 ' + (index + 3) + ' 日'} aria-pressed={day === index + 3} onClick={() => setDay(index + 3)}>
              <small>{week}</small><strong>{index + 3}</strong><i aria-hidden="true" data-scheduled={index === 2 || undefined} />
            </button>)}
          </div>
          <ul className="today-rows"><li><button className="today-result-row today-agenda-row" onClick={event => open(sampleEvent, event)}>
            <time dateTime={sampleEvent.start}>09:30</time><span><strong>保单整理面谈</strong><small>12 月 5 日 · 合成记录</small></span>
            <ChevronRight size={16} absoluteStrokeWidth aria-hidden="true" />
          </button></li></ul>
        </section>
        <section className="today-card" aria-label="完成、禁用与标签">
          <header className="today-card-head"><h2><span className="today-card-icon">
            <ListChecks size={18} absoluteStrokeWidth aria-hidden="true" /></span>待跟进</h2>
            <button className="crm-control crm-control--ghost" onClick={() => setDone(false)} disabled={!done}>重置样例</button>
          </header>
          <ul className="today-rows"><li className="today-task-row">
            <TaskCheck done={done} disabled={paused} label="确认周末见面时间" onToggle={() => setDone(previous => !previous)} />
            <button className="today-result-row" onClick={event => open(sampleEvent, event)}>
              <span><strong>确认周末见面时间</strong><small>CRM 待办</small></span>
              <span className="today-tag" data-tone={done ? undefined : 'amber'}>{done ? '已完成' : '逾期'}</span>
            </button>
          </li></ul>
        </section>
      </div>
      {detail && <TodayDetail title={detail.title} onClose={() => setDetail(null)} trigger={detail.trigger} pointer={detail.pointer}>
        <p className="today-meta">合成记录</p>
        <p className="today-detail-text">{detail.body}</p>
      </TodayDetail>}
    </main>
  </div>;
}

createRoot(document.getElementById('root')!).render(<ComponentPreview />);
