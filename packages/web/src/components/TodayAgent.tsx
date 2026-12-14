import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ClipboardEvent,
  type DragEvent,
  type MouseEvent,
} from 'react';
import {
  Asterisk,
  AtSign,
  CheckSquare,
  History,
  CalendarDays,
  Check,
  ChevronRight,
  FileText,
  Filter,
  Mic,
  NotebookPen,
  Paperclip,
  Plus,
  SquareCode,
  UserRound,
  X,
} from 'lucide-react';
import type {
  CalendarEntry,
  Customer,
  TodayQueryResult,
  TodayScreeningFilters,
} from '@insurance-crm/shared';
import { FOLLOWUP_VIEW_LABELS } from '@insurance-crm/shared/desk';
import { api } from '../api.js';
import { clock, dayKey, dayLabel, eventDay, eventKey, eventTime } from '../lib/today-date.js';
import type { AttachedFile, TodayQuery } from '../lib/useTodayQuery.js';
import { AgentSendButton } from './AgentSendButton.js';
import { IntakePanel, intakeDraftSummaries, type IntakeStart } from './IntakePanel.js';
import { composeText, looksLikeWriteIntent, TEXT_LIMIT } from '../lib/intake-draft.js';
import { useAgentDraft } from '../lib/useAgentDraft.js';
import { assistantIntent, type AssistantSession } from '../lib/assistant.js';
import { AssistantActions, CommitmentLinks } from './AssistantActions.js';
import './today-workspace.css';
import { chosenProvider, providerKey, useProviderAvailability, type Provider } from './ProviderChoice.js';

const monthDay = (day: string) => dayLabel(day, { month: 'long', day: 'numeric' });
const readTime = (time: string) => monthDay(dayKey(time)) + ' ' + clock(time) + ' 读回';
const calls = {
  never_called: '从未外呼',
  exclude_7d: '排除近 7 天已外呼',
  exclude_rejected: '排除曾拒绝',
  invited: '已发出邀约',
};

const PROVIDER_OPTIONS: ReadonlyArray<{ id: Provider; label: string }> = [
  { id: 'manual', label: '手动整理' },
  { id: 'deepseek', label: 'DeepSeek' },
  { id: 'antigravity', label: 'Antigravity CLI' },
  { id: 'custom', label: '自定义 API' },
];

const ROTATING_EXAMPLES = [
  '明天下午 3 点约张伟做保单检视，提醒我带方案书…',
  '筛白云区总保费 5 万以上、近 7 天没外呼的客户…',
  '查一下这周还有哪些已约日程…',
  '记一条工作备忘：陈建国月底前确认续期账户…',
];

const SKILL_TEMPLATES = [
  { title: '约客户面谈 + 日程提醒', prompt: '明天下午 3 点约张伟做保单检视，提醒我带方案书' },
  { title: '写工作备忘', prompt: '记一条工作备忘：客户关注子女教育金，月底前准备对比表' },
  { title: '筛选高净值名单', prompt: '筛 40-55 岁、保费 10 万以上且从未外呼的客户' },
  { title: '查近期日程', prompt: '帮我查明后两天有哪些日程安排' },
];

function fmtSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function screeningLabels(f: TodayScreeningFilters) {
  const age = f.min_age !== undefined && f.max_age !== undefined ? f.min_age + '–' + f.max_age + ' 岁'
    : f.min_age !== undefined ? '至少 ' + f.min_age + ' 岁' : f.max_age !== undefined ? '至多 ' + f.max_age + ' 岁' : '';
  const premium = f.min_premium !== undefined && f.max_premium !== undefined ? f.min_premium + '–' + f.max_premium + ' 元保费'
    : f.min_premium !== undefined ? '保费至少 ' + f.min_premium + ' 元' : f.max_premium !== undefined ? '保费至多 ' + f.max_premium + ' 元' : '';
  return [f.view && FOLLOWUP_VIEW_LABELS[f.view], f.address_query && '住宅地址含「' + f.address_query + '」', f.gender, age, premium, f.call_filter && calls[f.call_filter]].filter(Boolean);
}

type PopoverKind = null | 'plus' | 'mention' | 'skills' | 'model';

type Props = {
  query: TodayQuery;
  session?: AssistantSession;
  continueLabel?:string;
  disabled: boolean;
  onEvent: (event: CalendarEntry, trigger: MouseEvent<HTMLButtonElement>) => void;
  onCustomer: (id: string) => void;
  onScreening: (filters: TodayScreeningFilters, selectionKey?: string) => void;
  onCalendar: (date: string) => void;
  onSaved?: () => void;
  onToday?: () => void;
  onDesk?: () => void;
  onContinue?: () => void;
  onNewTask?: () => void;
  onOpenIntake?: (start:IntakeStart) => void;
  onPending?: () => void;
  pendingCount?: number;
};

export function QueryContent({
  result,
  onRetry,
  onSwitchToWrite,
  ...actions
}: Pick<Props, 'onCalendar' | 'onCustomer' | 'onEvent' | 'onScreening' | 'disabled'> & {
  result: TodayQueryResult;
  onRetry: () => void;
  onSwitchToWrite: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  if (result.kind === 'clarify') {
    return (
      <div className="space-y-2">
        <p className="today-query-message">{result.question}</p>
        <div className="today-query-actions">
          <button type="button" className="crm-control" disabled={actions.disabled} onClick={onSwitchToWrite}>
            改按写入预览处理
          </button>
        </div>
      </div>
    );
  }
  if (result.kind === 'calendar') {
    const { calendar } = result;
    const items = expanded ? calendar.items : calendar.items.slice(0, 5);
    return <>
      <p className="today-meta">{monthDay(result.from)} 至 {monthDay(result.through)} · 北京时间 · iCloud 工作日历
        {calendar.status === 'ready' && ' · ' + calendar.items.length + ' 项'}</p>
      {calendar.last_success_at && <p className="today-meta">{readTime(calendar.last_success_at)}</p>}
      {calendar.status !== 'ready' ? <p className="today-query-message" role="alert">{calendar.message ?? '工作日历暂未读到。'}</p>
        : items.length === 0 ? <p className="today-query-message">这段时间没有已约日程。</p>
          : <ul className="today-rows">{items.map(event => <li key={eventKey(event)}>
            <button className="today-result-row" onClick={trigger => actions.onEvent(event, trigger)}>
              <span><strong>{event.title || '未命名日程'}</strong><small>{monthDay(eventDay(event))} · {eventTime(event)}
                {event.status === 'cancelled' && ' · 已取消'}</small></span>
              <ChevronRight size={16} absoluteStrokeWidth aria-hidden="true" />
            </button>
          </li>)}</ul>}
      <div className="today-query-actions">
        {calendar.status !== 'ready' && <button type="button" className="crm-control" disabled={actions.disabled} onClick={onRetry}>重试查询</button>}
        {calendar.items.length > 5 && <button type="button" className="crm-control" aria-expanded={expanded} onClick={() => setExpanded(value => !value)}>
          {expanded ? '收起多余日程' : '查看其余 ' + (calendar.items.length - 5) + ' 项'}
        </button>}
        <button type="button" className="crm-control" onClick={() => actions.onCalendar(result.from)}>打开工作日历</button>
        <button type="button" className="crm-control crm-control--ghost" disabled={actions.disabled} onClick={onSwitchToWrite}>改按写入预览</button>
      </div>
    </>;
  }
  return <>
    <p className="today-meta">{screeningLabels(result.filters).join(' · ')} · {result.total} 位</p>
    <p className="today-meta">CRM 客户档案 · {readTime(result.read_at)}</p>
    {result.items.length === 0 ? <p className="today-query-message">没有符合当前条件的客户。</p>
      : <ul className="today-rows">{result.items.map(customer => <li key={customer.id}>
        <button className="today-result-row" disabled={actions.disabled} onClick={() => actions.onCustomer(customer.id)}>
          <span><strong>{customer.name}</strong>
            <small>{[customer.gender, customer.age != null && customer.age + ' 岁',
              customer.last_call_at ? '上次外呼 ' + monthDay(dayKey(customer.last_call_at)) : '暂无外呼记录'].filter(Boolean).join(' · ')}</small>
          </span>
          <ChevronRight size={16} absoluteStrokeWidth aria-hidden="true" />
        </button>
      </li>)}</ul>}
    <div className="today-query-actions">
      <button type="button" className="crm-control" disabled={actions.disabled} onClick={() => actions.onScreening(result.filters, result.selection_key)}>
        在客户中查看{result.total > result.items.length ? '全部 ' + result.total + ' 位' : '筛选结果'}
      </button>
      <button type="button" className="crm-control crm-control--ghost" disabled={actions.disabled} onClick={onSwitchToWrite}>改按写入预览</button>
    </div>
  </>;
}

export function TodayAgent({ query, disabled, onSaved, ...actions }: Props) {
  const heading = useId();
  const prompt = useId();
  const resultTitle = useId();
  const field = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const toolbarRef = useRef<HTMLDivElement>(null);
  const { state, text, setText, run, dismiss, mentions, setMentions, files, setFiles,
    filesRef, clearComposer, focusComposer } = query;

  useEffect(() => {
    if (!focusComposer.current) return;
    focusComposer.current = false;
    field.current?.focus({ preventScroll: true });
  }, [focusComposer]);

  // Rotating placeholder example
  const [exIdx, setExIdx] = useState(0);
  useEffect(() => {
    if (text) return;
    const media=window.matchMedia('(prefers-reduced-motion: reduce)');
    let timer:number|undefined;
    const schedule=()=>{
      window.clearInterval(timer);
      if (!media.matches && !document.hidden) timer=window.setInterval(()=>{
        if (!field.current?.parentElement?.matches(':focus-within, :hover')) setExIdx(i=>(i+1)%ROTATING_EXAMPLES.length);
      },4400);
    };
    schedule();
    media.addEventListener('change',schedule);
    document.addEventListener('visibilitychange',schedule);
    return ()=>{window.clearInterval(timer);media.removeEventListener('change',schedule);document.removeEventListener('visibilitychange',schedule);};
  }, [text]);

  // Toolbar popovers
  const [openPop, setOpenPop] = useState<PopoverKind>(null);
  const [provider, setProvider] = useState<Provider>(chosenProvider);
  const availability=useProviderAvailability(!disabled && (openPop==='model' || provider!=='manual'));
  const unavailable=availability(provider).unavailable;
  useEffect(() => {
    if (!openPop) return;
    const onOutside = (e: Event) => {
      const anchor = toolbarRef.current?.querySelector('[data-open="true"]')?.parentElement;
      if (!anchor?.contains(e.target as Node)) setOpenPop(null);
    };
    const trigger=toolbarRef.current?.querySelector<HTMLButtonElement>('[data-open="true"]');
    const closePopover = (e: Event) => {
      if (e.defaultPrevented || !trigger?.getClientRects().length ||
          document.querySelector('dialog[open]:modal') || trigger.closest('[inert]')) return;
      e.preventDefault();
      e.stopPropagation();
      setOpenPop(null);
      trigger.focus({preventScroll:true});
    };
    const onEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.isComposing) closePopover(e);
    };
    document.addEventListener('mousedown', onOutside);
    document.addEventListener('focusin', onOutside);
    window.addEventListener('keydown', onEsc);
    window.addEventListener('crm:back', closePopover);
    return () => {
      document.removeEventListener('mousedown', onOutside);
      document.removeEventListener('focusin', onOutside);
      window.removeEventListener('keydown', onEsc);
      window.removeEventListener('crm:back', closePopover);
    };
  }, [openPop]);

  // @ Mention customer search
  const [mentionQuery, setMentionQuery] = useState('');
  const [mentionResults, setMentionResults] = useState<Customer[]>([]);
  const [mentionLoading, setMentionLoading] = useState(false);
  useEffect(() => {
    if (openPop !== 'mention' || disabled) return;
    let active = true;
    setMentionLoading(true);
    const timer = window.setTimeout(() => {
      api.searchCustomers({ query: mentionQuery.trim() || undefined, limit: 6 })
        .then((res) => { if (active) setMentionResults(res.customers); })
        .catch(() => { if (active) setMentionResults([]); })
        .finally(() => { if (active) setMentionLoading(false); });
    }, 140);
    return () => { active = false; window.clearTimeout(timer); };
  }, [openPop, mentionQuery, disabled]);

  useLayoutEffect(()=>{
    const panel=toolbarRef.current?.querySelector<HTMLElement>('.today-popover');
    const anchor=panel?.parentElement;
    if(!panel || !anchor)return;
    const position=()=>{
      const a=anchor.getBoundingClientRect(), vv=window.visualViewport;
      const top=vv?.offsetTop??0, left=vv?.offsetLeft??0, h=vv?.height??window.innerHeight, w=vv?.width??window.innerWidth;
      const below=top+h-a.bottom-16, above=a.top-top-16;
      const flip=below<panel.scrollHeight && above>below;
      panel.style.top=flip?'auto':'calc(100% + 6px)';
      panel.style.bottom=flip?'calc(100% + 6px)':'auto';
      panel.style.maxHeight=Math.max(72,flip?above:below)+'px';
      panel.style.left=Math.max(left+10-a.left,Math.min(0,left+w-10-a.left-panel.offsetWidth))+'px';
      panel.style.transformOrigin=flip?'bottom left':'top left';
    };
    position();
    const viewport=window.visualViewport;
    viewport?.addEventListener('resize',position);
    window.addEventListener('resize',position);
    window.addEventListener('scroll',position,true);
    return ()=>{window.removeEventListener('resize',position);window.removeEventListener('scroll',position,true);viewport?.removeEventListener('resize',position);};
  },[openPop,mentionResults,mentionLoading]);

  // Attachments (drag/drop, paste, file picker)
  const [overflow,setOverflow]=useState(0);
  const [dragOver, setDragOver] = useState(false);
  const addFileList = useCallback((list: FileList | File[]) => {
    const incoming = Array.from(list).slice(0, Math.max(0,6-filesRef.current.length));
    setOverflow(list.length-incoming.length);
    for (const file of incoming) {
      const id = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      const isImg = file.type.startsWith('image/');
      const isText = file.type.startsWith('text/') || /\.(txt|csv|md)$/i.test(file.name);
      if (isImg) {
        const thumbUrl = URL.createObjectURL(file);
        setFiles((prev) => [...prev, { id, name: file.name, size: file.size, kind: 'image', thumbUrl }]);
      } else if (isText) {
        const entry:AttachedFile={id,name:file.name,size:file.size,kind:'text',reading:true};
        setFiles(prev=>[...prev,entry]);
        const finish=(patch:Partial<AttachedFile>)=>setFiles(prev=>prev.map(f=>f.id===id?{...f,reading:false,...patch}:f));
        if(file.size>TEXT_LIMIT*4)finish({error:'文本过长，请拆分'});
        else void file.text().then(raw=>{
          if(!raw.trim())return finish({error:'文本为空'});
          finish(raw.length>TEXT_LIMIT ? {error:'超过 16,000 字，请拆分'} : {textExcerpt:raw});
        }).catch(()=>finish({error:'读取失败，请移除后重选'}));
      } else {
        setFiles((prev) => [...prev, { id, name: file.name, size: file.size, kind: 'file' }]);
      }
    }
  }, [filesRef, setFiles]);

  const removeFile = (id: string) => {
    setFiles((prev) => {
      const target = prev.find((f) => f.id === id);
      if (target?.thumbUrl) URL.revokeObjectURL(target.thumbUrl);
      return prev.filter((f) => f.id !== id);
    });
  };

  // Web Speech API dictation (shown only when browser supports it)
  const speechCtor = typeof window !== 'undefined'
    ? ((window as unknown as { SpeechRecognition?: new () => unknown; webkitSpeechRecognition?: new () => unknown }).SpeechRecognition
      ?? (window as unknown as { webkitSpeechRecognition?: new () => unknown }).webkitSpeechRecognition)
    : undefined;
  const [dictating, setDictating] = useState(false);
  const [dictateSec, setDictateSec] = useState(0);
  const dictateBuf = useRef('');
  const recognitionRef = useRef<{ stop?: () => void; abort?: () => void } | null>(null);
  useEffect(() => {
    if (!dictating) return;
    const t = window.setInterval(() => setDictateSec((s) => s + 1), 1000);
    return () => window.clearInterval(t);
  }, [dictating]);

  const startDictate = () => {
    if (!speechCtor || disabled) return;
    setOpenPop(null);
    dictateBuf.current = '';
    setDictateSec(0);
    setDictating(true);
    try {
      const rec = new speechCtor() as {
        lang: string;
        continuous: boolean;
        interimResults: boolean;
        onresult: ((e: { results: ArrayLike<{ 0: { transcript: string } }> }) => void) | null;
        onerror: (() => void) | null;
        onend: (() => void) | null;
        start: () => void;
        stop: () => void;
        abort: () => void;
      };
      rec.lang = 'zh-CN';
      rec.continuous = true;
      rec.interimResults = true;
      rec.onresult = (e) => {
        let joined = '';
        for (let i = 0; i < e.results.length; i += 1) joined += e.results[i][0].transcript;
        dictateBuf.current = joined;
      };
      rec.onerror = () => setDictating(false);
      rec.onend = () => setDictating(false);
      recognitionRef.current = rec;
      rec.start();
    } catch {
      setDictating(false);
    }
  };
  const finishDictate = (commit: boolean) => {
    try {
      if (commit) recognitionRef.current?.stop?.();
      else recognitionRef.current?.abort?.();
    } catch { /* ignore */ }
    setDictating(false);
    if (commit && dictateBuf.current.trim()) {
      setText(text ? `${text} ${dictateBuf.current.trim()}` : dictateBuf.current.trim());
      field.current?.focus({ preventScroll: true });
    }
  };

  const personIds=mentions.map(m=>m.id).join(',');
  const fileIds=files.map(f=>f.id).join(',');
  const editor=useAgentDraft(JSON.stringify([text,provider,personIds,fileIds,disabled]),actions.onOpenIntake);
  const hasBinary=files.some(f=>f.kind!=='text');
  const reading=files.some(f=>f.reading);
  const fileError=files.some(f=>f.error);
  const occupied=!!text || !!mentions.length || !!files.length;
  const hasText=Boolean(text.trim() || files.some(f=>f.textExcerpt));
  const payload=composeText(text,files,mentions.map(m=>m.name));
  const queryLimit=!files.some(f=>f.textExcerpt) && !looksLikeWriteIntent(text) && payload.length>600;
  const canSend=!queryLimit && !disabled && !dictating && !editor.busy && hasText && !reading && !fileError && payload.length<=TEXT_LIMIT;
  function resetContext() {
    clearComposer();
    setMentionResults([]);
    setMentionQuery('');
    setOverflow(0);
  }
  function runWritePreview(manual=false) {
    if(!canSend || (unavailable && !manual))return;
    dismiss();
    void editor.begin(payload,manual?'manual':provider,mentions.map(({id,name,phone})=>({id,name,phone})),resetContext);
  }
  function handleSubmit() {
    if (!canSend || unavailable || state.status==='loading') return;
    setOpenPop(null);
    const intent=!files.length&&assistantIntent(text,mentions.length>1?undefined:mentions[0]?.id??actions.session?.selected?.customer_id);
    if(intent&&actions.session){dismiss();actions.session.start(intent);return;}
    if (looksLikeWriteIntent(text) || files.some(f=>f.textExcerpt)) runWritePreview();
    else void run({text:payload,provider});
  }
  const [drafts,setDrafts]=useState(intakeDraftSummaries);
  useEffect(()=>{
    const refresh=()=>setDrafts(intakeDraftSummaries());
    window.addEventListener('crm:intake-draft-changed',refresh);
    return ()=>window.removeEventListener('crm:intake-draft-changed',refresh);
  },[]);
  useEffect(()=>{
    const sync=()=>setProvider(chosenProvider());
    window.addEventListener('crm:provider-changed',sync);
    window.addEventListener('storage',sync);
    return ()=>{window.removeEventListener('crm:provider-changed',sync);window.removeEventListener('storage',sync);};
  },[]);
  useEffect(()=>()=>recognitionRef.current?.abort?.(),[]);
  useLayoutEffect(() => {
    const el = field.current;
    if (!el) return;
    el.style.height = '';
    if (el.scrollHeight > el.clientHeight) el.style.height = el.scrollHeight + 'px';
  }, [text]);

  const result = state.status === 'success' ? state.result : undefined;
  const queryTitle = state.status === 'loading' ? '正在理解意图并读取记录…'
    : state.status === 'error' ? '查询暂未完成'
      : result?.kind === 'calendar' ? '日程查询结果'
        : result?.kind === 'screening' ? '客户筛选结果' : '需要补充条件';
  const activeProviderLabel = PROVIDER_OPTIONS.find((p) => p.id === provider)?.label ?? '手动整理';


  return (
    <section className="today-agent" aria-labelledby={heading}>
      <header className="assistant-greeting">
        <span className="assistant-mark" aria-hidden="true"><Asterisk size={34} strokeWidth={2.6}/></span>
        <h1 id={heading}>今天想做点什么？</h1>
      </header>
      <form
        className={`today-composer ${dragOver ? 'today-composer--drag' : ''}`}
        onSubmit={(event) => {
          event.preventDefault();
          handleSubmit();
        }}
        onDragOver={(e: DragEvent) => { e.preventDefault(); if (!disabled) setDragOver(true); }}
        onDragLeave={() => setDragOver(false)}
        onDrop={(e: DragEvent) => {
          e.preventDefault();
          setDragOver(false);
          if (!disabled && e.dataTransfer.files.length > 0) addFileList(e.dataTransfer.files);
        }}
      >
        {/* Attached files & @mentioned customer chips */}
        {(files.length > 0 || mentions.length > 0) && (
          <div className="today-chips-bar">
            {mentions.map((m) => (
              <span key={m.id} className="today-ctx-chip">
                <UserRound size={12} strokeWidth={2} aria-hidden="true" />
                <span className="today-ctx-chip-name">@{m.name}</span>
                {m.meta && <span className="today-ctx-chip-sub">{m.meta}</span>}
                <button
                  type="button"
                  className="today-ctx-chip-rm"
                  aria-label={`移除 ${m.name}`}
                  onClick={() => setMentions((prev) => prev.filter((x) => x.id !== m.id))}
                >
                  <X size={12} strokeWidth={2} />
                </button>
              </span>
            ))}
            {files.map((f) => (
              <span key={f.id} className="today-ctx-chip today-ctx-chip--file">
                {f.thumbUrl ? (
                  <img src={f.thumbUrl} alt="" className="today-ctx-thumb" />
                ) : (
                  <span className="today-ctx-file-icon"><FileText size={14} strokeWidth={2} /></span>
                )}
                <span className="today-ctx-chip-meta">
                  <span className="today-ctx-chip-name">{f.name}</span>
                  <span className="today-ctx-chip-sub">{f.reading?'正在读取':f.error??(f.kind==='text'?'全文 '+f.textExcerpt?.length+' 字':'仅预览，不识别')} · {fmtSize(f.size)}</span>
                </span>
                <button
                  type="button"
                  className="today-ctx-chip-rm"
                  aria-label={`移除 ${f.name}`}
                  onClick={() => removeFile(f.id)}
                >
                  <X size={12} strokeWidth={2} />
                </button>
              </span>
            ))}
          </div>
        )}

        {/* Input + Animated Rotating Placeholder */}
        <div className="today-input-wrap">
          {!text && (
            <div className="today-placeholder-layer" aria-hidden="true">
              <span key={exIdx} className="today-placeholder-text">{ROTATING_EXAMPLES[exIdx]}</span>
            </div>
          )}
          <label htmlFor={prompt} className="sr-only">自然语言指令：记日程、写跟进、查日程或筛客户</label>
          <textarea
            id={prompt}
            ref={field}
            rows={2}
            maxLength={TEXT_LIMIT}
            spellCheck={false}
            disabled={disabled}
            value={text}
            onChange={(event) => setText(event.target.value)}
            onPaste={(event: ClipboardEvent<HTMLTextAreaElement>) => {
              const items = Array.from(event.clipboardData?.items ?? []);
              const pastedFiles = items
                .filter((it) => it.kind === 'file')
                .map((it) => it.getAsFile())
                .filter((f): f is File => Boolean(f));
              if (pastedFiles.length > 0) addFileList(pastedFiles);
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && event.keyCode !== 229) {
                event.preventDefault();
                handleSubmit();
              }
            }}
          />
          {!occupied && !disabled && (
            <button type="button" className="today-example" onClick={() => {
              setText(ROTATING_EXAMPLES[exIdx].replace(/…$/, ''));
              field.current?.focus({ preventScroll: true });
            }}>填入示例</button>
          )}
        </div>

        {/* Bottom Toolbar (Accordee Exact: +, @, |, 指令, 模型 —— Mic, Send) */}
        {dictating ? (
          <div className="today-dictate-bar">
            <div className="today-dictate-left">
              <span className="today-dictate-dot" aria-hidden="true" />
              <span>正在听写…</span>
              <span className="today-dictate-wave" aria-hidden="true"><i /><i /><i /><i /><i /></span>
              <span className="tnum text-[12px] text-[color:var(--muted-foreground)]">
                0:{String(dictateSec).padStart(2, '0')}
              </span>
            </div>
            <div className="flex items-center gap-1.5">
              <button type="button" className="crm-control" onClick={() => finishDictate(false)}>取消</button>
              <button type="button" className="crm-control crm-control--primary" onClick={() => finishDictate(true)}>完成</button>
            </div>
          </div>
        ) : (
          <div ref={toolbarRef} className="today-composer-bar" onKeyDown={event => {
            if (!openPop || event.nativeEvent.isComposing || event.altKey || event.ctrlKey || event.metaKey ||
                !['ArrowUp','ArrowDown'].includes(event.key)) return;
            const items = event.currentTarget.querySelectorAll<HTMLButtonElement>('.today-pop-item:enabled');
            if (!items.length) return;
            event.preventDefault();
            const index = Array.from(items).findIndex(item => item === document.activeElement);
            const up = event.key === 'ArrowUp';
            const next = index === -1 ? (up ? items.length - 1 : 0) : (index + (up ? -1 : 1) + items.length) % items.length;
            items[next].focus();
          }}>
            <div className="today-bar-left">
              {/* + Add Attachment / Quick Action */}
              <div className="today-pop-anchor">
                <button
                  type="button"
                  className="today-tool-btn today-tool-btn--icon"
                  data-open={openPop === 'plus' ? 'true' : undefined}
                  aria-expanded={openPop === 'plus'}
                  aria-haspopup="menu"
                  disabled={disabled}
                  title="添加附件或快捷内容"
                  aria-label="添加附件或快捷内容"
                  onClick={() => setOpenPop((v) => (v === 'plus' ? null : 'plus'))}
                >
                  <Plus size={15} strokeWidth={2} aria-hidden="true" />
                </button>
                {openPop === 'plus' && (
                  <div className="today-popover" role="menu">
                    <div className="today-pop-label">添加到当前指令</div>
                    <button
                      type="button"
                      className="today-pop-item"
                      role="menuitem"
                      onClick={() => {
                        setOpenPop(null);
                        fileInputRef.current?.click();
                      }}
                    >
                      <span className="today-pop-item-l">
                        <Paperclip size={14} strokeWidth={2} aria-hidden="true" />
                        <span>上传文件或图片</span>
                      </span>
                      <span className="today-pop-hint">图片 / PDF / CSV</span>
                    </button>
                    <button
                      type="button"
                      className="today-pop-item"
                      role="menuitem"
                      onClick={() => setOpenPop('mention')}
                    >
                      <span className="today-pop-item-l">
                        <UserRound size={14} strokeWidth={2} aria-hidden="true" />
                        <span>关联一位客户</span>
                      </span>
                      <span className="today-pop-hint">@</span>
                    </button>
                    <div className="today-pop-sep" />
                    <div className="today-pop-label">常用快捷动作</div>
                    <button
                      type="button"
                      className="today-pop-item"
                      role="menuitem"
                      disabled={occupied}
                      onClick={() => {
                        setOpenPop(null);
                        setText('查一下这周还有哪些已约日程');
                        field.current?.focus({ preventScroll: true });
                      }}
                    >
                      <span>查本周日程</span>
                    </button>
                    <button
                      type="button"
                      className="today-pop-item"
                      role="menuitem"
                      disabled={occupied}
                      onClick={() => {
                        setOpenPop(null);
                        setText('筛保费 5 万以上、近 7 天没外呼的客户');
                        field.current?.focus({ preventScroll: true });
                      }}
                    >
                      <span>筛高保费未外呼客户</span>
                    </button>
                  </div>
                )}
              </div>

              {/* @ Mention Customer */}
              <div className="today-pop-anchor">
                <button
                  type="button"
                  className="today-tool-btn today-tool-btn--icon"
                  data-open={openPop === 'mention' ? 'true' : undefined}
                  aria-expanded={openPop === 'mention'}
                  disabled={disabled}
                  title="提及客户 (@)"
                  aria-label="提及客户"
                  onClick={() => setOpenPop((v) => (v === 'mention' ? null : 'mention'))}
                >
                  <AtSign size={15} strokeWidth={2} aria-hidden="true" />
                </button>
                {openPop === 'mention' && (
                  <div className="today-popover today-popover--wide" role="group" aria-label="关联客户上下文">
                    <input
                      type="search"
                      autoFocus
                      value={mentionQuery}
                      onChange={(e) => {setMentionResults([]);setMentionQuery(e.target.value);}}
                      onKeyDown={e=>{
                        if (e.key!=='Enter' || e.nativeEvent.isComposing || e.keyCode===229) return;
                        e.preventDefault();
                        e.currentTarget.parentElement?.querySelector<HTMLButtonElement>('.today-pop-item')?.focus();
                      }}
                      aria-label="搜索客户姓名"
                      placeholder="搜索客户姓名…"
                      className="today-pop-search"
                    />
                    <div className="today-pop-label">关联客户上下文</div>
                    {mentionLoading && <p className="today-pop-empty">正在搜索…</p>}
                    {!mentionLoading && mentionResults.length === 0 && <p className="today-pop-empty">未找到匹配客户</p>}
                    {!mentionLoading && mentionResults.map((c) => {
                      const meta = [c.primary_phone?'尾号 '+c.primary_phone.slice(-4):'编号 '+c.id.slice(-6), c.address?.slice(0, 4)]
                        .filter(Boolean)
                        .join(' · ');
                      return (
                        <button
                          key={c.id}
                          type="button"
                          className="today-pop-item"
                          onClick={() => {
                            setMentions((prev) => (prev.some((x) => x.id === c.id) ? prev : [...prev, { id: c.id, name: c.name, phone:c.primary_phone??undefined, meta }]));
                            setOpenPop(null);
                            setMentionQuery('');
                            field.current?.focus({ preventScroll: true });
                          }}
                        >
                          <span className="truncate font-[440]">@{c.name}</span>
                          {meta && <span className="today-pop-hint">{meta}</span>}
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>

              <span className="today-bar-sep" aria-hidden="true" />

              {/* 指令 (Skills) */}
              <div className="today-pop-anchor">
                <button
                  type="button"
                  className="today-tool-btn"
                  data-open={openPop === 'skills' ? 'true' : undefined}
                  aria-expanded={openPop === 'skills'}
                  aria-haspopup="menu"
                  disabled={disabled}
                  title="常用指令模板"
                  onClick={() => setOpenPop((v) => (v === 'skills' ? null : 'skills'))}
                >
                  <SquareCode size={15} strokeWidth={2} aria-hidden="true" />
                  <span>指令</span>
                </button>
                {openPop === 'skills' && (
                  <div className="today-popover today-popover--wide" role="menu">
                    <div className="today-pop-label">保险顾问常用指令</div>
                    {SKILL_TEMPLATES.map((tpl) => (
                      <button
                        key={tpl.title}
                        type="button"
                        className="today-pop-item"
                        role="menuitem"
                        disabled={occupied}
                        onClick={() => {
                          setOpenPop(null);
                          setText(tpl.prompt);
                          field.current?.focus({ preventScroll: true });
                        }}
                      >
                        <span>{tpl.title}</span>
                      </button>
                    ))}
                  </div>
                )}
              </div>

              {/* 模型 (Synced with Settings ProviderChoice) */}
              <div className="today-pop-anchor">
                <button
                  type="button"
                  className="today-tool-btn"
                  data-open={openPop === 'model' ? 'true' : undefined}
                  aria-expanded={openPop === 'model'}
                  aria-haspopup="menu"
                  disabled={disabled}
                  title="自然语言整理模型"
                  onClick={() => setOpenPop((v) => (v === 'model' ? null : 'model'))}
                >
                  <span className="today-model-dot" aria-hidden="true" />
                  <span>{activeProviderLabel}</span>
                </button>
                {openPop === 'model' && (
                  <div className="today-popover" role="menu">
                    <div className="today-pop-label">自然语言整理方式</div>
                    {PROVIDER_OPTIONS.map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        className="today-pop-item"
                        role="menuitem"
                        disabled={availability(opt.id).unavailable}
                        onClick={() => {
                          setProvider(opt.id);
                          localStorage.setItem(providerKey, opt.id);
                          window.dispatchEvent(new Event('crm:provider-changed'));
                          toolbarRef.current?.querySelector<HTMLButtonElement>('[data-open="true"]')?.focus({preventScroll:true});
                          setOpenPop(null);
                        }}
                      >
                        <span>{opt.label}{availability(opt.id).message && <small> · {availability(opt.id).message}</small>}</span>
                        {provider === opt.id && <Check size={14} strokeWidth={2} />}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            </div>

            <div className="today-bar-right">
              {speechCtor && (
                <button
                  type="button"
                  className="today-tool-btn today-tool-btn--icon"
                  disabled={disabled}
                  title="语音听写"
                  aria-label="语音听写"
                  onClick={startDictate}
                >
                  <Mic size={15} strokeWidth={2} aria-hidden="true" />
                </button>
              )}
              <AgentSendButton
                variant="hero"
                ready={canSend && !unavailable}
                busy={editor.busy || state.status === 'loading'}
                disabled={!canSend || unavailable}
              />
            </div>
          </div>
        )}

        <input
          ref={fileInputRef}
          type="file"
          multiple
          accept="image/*,.pdf,.csv,.txt,.md"
          hidden
          onChange={(e) => {
            if (e.target.files?.length) addFileList(e.target.files);
            e.target.value = '';
          }}
        />
      </form>

      <div className="today-quick-pills" role="group" aria-label="快捷操作">
        <button className="today-quick-pill" disabled={disabled || editor.busy || reading || fileError || payload.length>TEXT_LIMIT || (hasBinary && !hasText) || (hasText && unavailable)} onClick={()=>{
          if(hasText)runWritePreview();
          else if(actions.onOpenIntake){actions.onOpenIntake({person:mentions.length===1?mentions[0]:undefined,people:mentions.length>1?mentions:undefined});resetContext();}
          else {setText('记一笔跟进');field.current?.focus();}
        }}><NotebookPen size={14}/>记一笔</button>
        <button className="today-quick-pill" disabled={disabled} onClick={()=>actions.onDesk?actions.onDesk():actions.onScreening({})}><Filter size={14}/>筛客户</button>
        <button className="today-quick-pill" disabled={disabled} onClick={()=>actions.onCalendar(dayKey(new Date()))}><CalendarDays size={14}/>查日程</button>
        {actions.onNewTask && <button className="today-quick-pill" disabled={disabled} onClick={actions.onNewTask}><CheckSquare size={14}/>建待办</button>}
      </div>
      <AssistantActions query={query} session={actions.session} disabled={disabled||editor.busy||dictating||state.status==='loading'}/>
      {disabled && <p className="today-meta today-query-offline">联网后可查询和整理记录。</p>}
      {unavailable && <p className="crm-error" role="alert">{activeProviderLabel} · {availability(provider).message}。请切换整理方式或选用手动整理。</p>}
      {overflow>0 && <p className="crm-error" role="alert">每次最多附 6 个文件，另有 {overflow} 个文件未添加。</p>}
      {hasBinary && <p className="today-meta today-query-offline">图片与 PDF 仅供本页预览，不发送或识别。请补充文字。</p>}
      {files.length>0 && <p className="today-meta today-query-offline">可附 6 个文件。{reading?'正在读取…':fileError?'请先移除未读入的附件。':'将整理 '+payload.length.toLocaleString('zh-CN')+' / 16,000 字。'}</p>}
      {queryLimit && <p className="crm-error" role="alert">查询请缩短至 600 字以内。</p>}
      {payload.length>TEXT_LIMIT && <p className="crm-error" role="alert">文字总数超过 16,000 字，请拆分后提交。</p>}
      {editor.busy && <p className="today-meta today-query-offline" role="status">正在整理，核对原文后再写入…</p>}
      {editor.error && <div className="today-query-result" role="alert">{editor.error}
        <button type="button" className="crm-link" onClick={()=>runWritePreview(true)}>改用手动整理</button></div>}
      {editor.fallback && <IntakePanel start={editor.fallback} source={null} onClose={editor.close}
        onSaved={()=>onSaved?.()} onCustomer={id=>{editor.close();actions.onCustomer(id);}} />}
      <p className="sr-only" role="status">{state.status === 'idle' ? '' : queryTitle}</p>

      {/* Query Result Card */}
      {!editor.busy && state.status !== 'idle' && (
        <section className="today-query-result" aria-labelledby={resultTitle} aria-busy={state.status === 'loading'}>
          <header>
            <h2 id={resultTitle}>
              <span className={`today-status-dot ${state.status === 'loading' ? 'today-status-dot--pulse' : 'today-status-dot--done'}`} aria-hidden="true" />
              {queryTitle}
            </h2>
            <button
              type="button"
              className="crm-control crm-control--ghost crm-control--icon"
              aria-label="收起查询结果"
              onClick={() => {
                dismiss();
                field.current?.focus({ preventScroll: true });
              }}
            >
              <X size={16} strokeWidth={2} aria-hidden="true" />
            </button>
          </header>
          {state.status === 'loading' && <p className="today-query-message">正在读取符合条件的日程与客户记录…</p>}
          {state.status === 'error' && (
            <div className="today-query-error">
              <p className="today-query-message" role="alert">{state.message}</p>
              <button type="button" className="crm-control" disabled={disabled} onClick={() => void run({...state.request,provider})}>重试查询</button>
            </div>
          )}
          {state.status === 'success' && (
            <QueryContent
              result={state.result}
              onRetry={() => void run({...state.request,provider})}
              onSwitchToWrite={() => runWritePreview()}
              disabled={disabled}
              {...actions}
            />
          )}
        </section>
      )}
      {(actions.onContinue || actions.onToday || drafts.length>0) && (
        <section className="assistant-recent">
          <h2>继续工作</h2>
          {actions.onContinue && <button disabled={disabled} onClick={actions.onContinue}><History size={16}/><span className="truncate">继续上次名单{actions.continueLabel}</span><ChevronRight size={15}/></button>}
          {actions.onPending && !!actions.pendingCount && <button disabled={disabled} onClick={actions.onPending}><NotebookPen size={16}/>通话待补录 · {actions.pendingCount}<ChevronRight size={15}/></button>}
          {actions.onOpenIntake && drafts.map(d=><button key={d.id} disabled={disabled} onClick={()=>actions.onOpenIntake?.({resume:d.id})}>
            <FileText size={16}/><span className="truncate">继续草稿 · {d.title} · {d.status}</span><ChevronRight size={15}/>
          </button>)}
          {actions.onToday && <button onClick={actions.onToday}><CalendarDays size={16}/>今日安排与回电<ChevronRight size={15}/></button>}
          {/* Async reminders must not move the work the advisor is about to resume. */}
          {!disabled&&actions.session&&<CommitmentLinks session={actions.session}/>}
        </section>
      )}
    </section>
  );
}
