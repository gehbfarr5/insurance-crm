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
  AtSign,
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
  IntakePreview,
  IntakeReceipt,
  TodayQueryResult,
  TodayScreeningFilters,
} from '@insurance-crm/shared';
import { api, req } from '../api.js';
import { clock, dayKey, dayLabel, eventDay, eventKey, eventTime } from '../lib/today-date.js';
import type { TodayQuery } from '../lib/useTodayQuery.js';
import { AgentSendButton } from './AgentSendButton.js';
import { destLabels } from './IntakePanel.js';
import { chosenProvider, providerKey, type Provider } from './ProviderChoice.js';

const monthDay = (day: string) => dayLabel(day, { month: 'long', day: 'numeric' });
const readTime = (time: string) => monthDay(dayKey(time)) + ' ' + clock(time) + ' 读回';
const calls = {
  never_called: '从未外呼',
  exclude_7d: '排除近 7 天已外呼',
  exclude_rejected: '排除曾拒绝',
  invited: '曾应邀',
};

const PROVIDER_OPTIONS: ReadonlyArray<{ id: Provider; label: string }> = [
  { id: 'manual', label: '手动整理' },
  { id: 'deepseek', label: 'DeepSeek' },
  { id: 'antigravity', label: 'Antigravity CLI' },
  { id: 'custom', label: '自定义 API' },
];

const ROTATING_EXAMPLES = [
  '明天下午 3 点约张伟做保单检视，提醒我带方案书…',
  '筛朝阳区年缴 5 万以上、近 7 天没外呼的客户…',
  '查一下这周还有哪些已约日程…',
  '记一条工作备忘：陈建国月底前确认续期账户…',
];

const SKILL_TEMPLATES = [
  { title: '约客户面谈 + 日程提醒', prompt: '明天下午 3 点约张伟做保单检视，提醒我带方案书' },
  { title: '写工作备忘', prompt: '记一条工作备忘：客户关注子女教育金，月底前准备对比表' },
  { title: '筛选高净值名单', prompt: '筛 40-55 岁、保费 10 万以上且从未外呼的客户' },
  { title: '查近期日程', prompt: '帮我查明后两天有哪些日程安排' },
];

const WRITE_INTENT_RE =
  /^(记|记录|帮我记|约|预约|建|新建|创建|添加|提醒|待办|备忘|写|登记|安排|改期|取消|拜访|刚打完|刚联系|明天|后天|下周|周[一二三四五六日天]).*(约|见面|面谈|检视|提醒|回访|备忘|记录|待办|安排|发|寄|补|改到|取消|通话|联系)/;
const WRITE_VERB_START_RE = /^(记一笔|记录|帮我记|新建|创建|添加|提醒我|安排|登记|写备忘|写跟进|建待办|建日程)/;

function looksLikeWriteIntent(input: string): boolean {
  const s = input.trim();
  if (!s) return false;
  if (/^(查|找|搜|看|筛|列出|有哪些|有没有|多少)/.test(s)) return false;
  return WRITE_VERB_START_RE.test(s) || WRITE_INTENT_RE.test(s);
}

function fmtSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function fmtIsoShort(value?: string | null): string {
  if (!value) return '';
  const d = new Date(value);
  if (Number.isNaN(d.valueOf())) return value;
  return d.toLocaleString('zh-CN', {
    timeZone: 'Asia/Shanghai',
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

function screeningLabels(f: TodayScreeningFilters) {
  const age = f.min_age !== undefined && f.max_age !== undefined ? f.min_age + '–' + f.max_age + ' 岁'
    : f.min_age !== undefined ? '至少 ' + f.min_age + ' 岁' : f.max_age !== undefined ? '至多 ' + f.max_age + ' 岁' : '';
  const premium = f.min_premium !== undefined && f.max_premium !== undefined ? f.min_premium + '–' + f.max_premium + ' 元保费'
    : f.min_premium !== undefined ? '保费至少 ' + f.min_premium + ' 元' : f.max_premium !== undefined ? '保费至多 ' + f.max_premium + ' 元' : '';
  return [f.address_query && '住宅地址含「' + f.address_query + '」', f.gender, age, premium, f.call_filter && calls[f.call_filter]].filter(Boolean);
}

type AttachedFile = {
  id: string;
  name: string;
  size: number;
  kind: 'image' | 'text' | 'file';
  thumbUrl?: string;
  textExcerpt?: string;
};

type MentionedCustomer = {
  id: string;
  name: string;
  meta: string;
};

type PopoverKind = null | 'plus' | 'mention' | 'skills' | 'model';

type Props = {
  query: TodayQuery;
  disabled: boolean;
  prefill?: { seq: number; text: string } | null;
  onEvent: (event: CalendarEntry, trigger: MouseEvent<HTMLButtonElement>) => void;
  onCustomer: (id: string) => void;
  onScreening: (filters: TodayScreeningFilters, selectionKey?: string) => void;
  onCalendar: (date: string) => void;
  onSaved?: () => void;
};

function QueryContent({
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
              <span><strong>{event.title}</strong><small>{monthDay(eventDay(event))} · {eventTime(event)}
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

export function TodayAgent({ query, disabled, prefill, onSaved, ...actions }: Props) {
  const heading = useId();
  const prompt = useId();
  const resultTitle = useId();
  const field = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const toolbarRef = useRef<HTMLDivElement>(null);
  const { state, text, setText, run, dismiss } = query;

  useEffect(() => {
    if (!prefill || !prefill.text) return;
    setText(prefill.text);
    field.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    field.current?.focus({ preventScroll: true });
  }, [prefill, setText]);

  // Rotating placeholder example
  const [exIdx, setExIdx] = useState(0);
  useEffect(() => {
    if (text.trim()) return;
    const id = window.setInterval(() => setExIdx((i) => (i + 1) % ROTATING_EXAMPLES.length), 4400);
    return () => window.clearInterval(id);
  }, [text]);

  // Toolbar popovers
  const [openPop, setOpenPop] = useState<PopoverKind>(null);
  const [provider, setProvider] = useState<Provider>(chosenProvider);
  useEffect(() => {
    if (!openPop) return;
    const onDocClick = (e: globalThis.MouseEvent) => {
      if (!toolbarRef.current?.contains(e.target as Node)) setOpenPop(null);
    };
    const onEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpenPop(null);
    };
    document.addEventListener('mousedown', onDocClick);
    window.addEventListener('keydown', onEsc);
    return () => {
      document.removeEventListener('mousedown', onDocClick);
      window.removeEventListener('keydown', onEsc);
    };
  }, [openPop]);

  // @ Mention customer search
  const [mentionQuery, setMentionQuery] = useState('');
  const [mentionResults, setMentionResults] = useState<Customer[]>([]);
  const [mentionLoading, setMentionLoading] = useState(false);
  const [mentions, setMentions] = useState<MentionedCustomer[]>([]);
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

  // Attachments (drag/drop, paste, file picker)
  const [files, setFiles] = useState<AttachedFile[]>([]);
  const [dragOver, setDragOver] = useState(false);
  const filesRef = useRef(files);
  filesRef.current = files;
  useEffect(() => () => {
    for (const f of filesRef.current) if (f.thumbUrl) URL.revokeObjectURL(f.thumbUrl);
  }, []);

  const addFileList = useCallback((list: FileList | File[]) => {
    const incoming = Array.from(list).slice(0, 6);
    for (const file of incoming) {
      const id = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      const isImg = file.type.startsWith('image/');
      const isText = file.type.startsWith('text/') || /\.(txt|csv|md)$/i.test(file.name);
      if (isImg) {
        const thumbUrl = URL.createObjectURL(file);
        setFiles((prev) => [...prev, { id, name: file.name, size: file.size, kind: 'image', thumbUrl }]);
      } else if (isText) {
        void file.text().then((raw) => {
          setFiles((prev) => [
            ...prev,
            { id, name: file.name, size: file.size, kind: 'text', textExcerpt: raw.slice(0, 800) },
          ]);
        }).catch(() => {
          setFiles((prev) => [...prev, { id, name: file.name, size: file.size, kind: 'file' }]);
        });
      } else {
        setFiles((prev) => [...prev, { id, name: file.name, size: file.size, kind: 'file' }]);
      }
    }
  }, []);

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

  // In-place write preview & confirm (zero-preselection routing)
  const [writePreview, setWritePreview] = useState<IntakePreview | null>(null);
  const [writeReceipt, setWriteReceipt] = useState<IntakeReceipt[] | null>(null);
  const [writeBusy, setWriteBusy] = useState(false);
  const [writeConfirming, setWriteConfirming] = useState(false);
  const [writeError, setWriteError] = useState('');
  const [flashTick, setFlashTick] = useState(0);
  const [attachmentNotice, setAttachmentNotice] = useState('');

  const composePayloadText = useCallback((rawText: string) => {
    const parts: string[] = [];
    if (mentions.length > 0) {
      parts.push(`关联客户：${mentions.map((m) => m.name).join('、')}`);
    }
    if (rawText.trim()) parts.push(rawText.trim());
    const textFiles = files.filter((f) => f.textExcerpt);
    for (const tf of textFiles) {
      parts.push(`附件《${tf.name}》内容：\n${tf.textExcerpt}`);
    }
    return parts.join('\n');
  }, [mentions, files]);

  const runWritePreview = useCallback(async (rawText: string) => {
    const payloadText = composePayloadText(rawText);
    if (!payloadText || disabled) return;
    dismiss();
    setWriteBusy(true);
    setWriteError('');
    setWriteReceipt(null);
    const hasBinary = files.some((f) => f.kind === 'image' || f.kind === 'file');
    setAttachmentNotice(hasBinary ? '已附带图片/PDF 预览（当前后端仅解析文字与文本类附件，多模态识图后续接入）。' : '');
    try {
      const res = await req<IntakePreview>('api/v1/intake/preview', {
        method: 'POST',
        body: JSON.stringify({
          text: payloadText,
          provider,
          ...(writePreview ? { draft_id: writePreview.draft_id, revision: writePreview.revision } : {}),
        }),
      });
      setWritePreview(res);
      setFlashTick((n) => n + 1);
    } catch (err) {
      setWriteError(err instanceof Error ? err.message : String(err));
    } finally {
      setWriteBusy(false);
    }
  }, [composePayloadText, disabled, dismiss, files, provider, writePreview]);

  const confirmWrite = async () => {
    if (!writePreview || writeConfirming) return;
    const itemIds = writePreview.items.map((it) => it.id);
    if (itemIds.length === 0) return;
    setWriteConfirming(true);
    setWriteError('');
    try {
      const res = await req<{ receipts: IntakeReceipt[] }>('api/v1/intake/confirm', {
        method: 'POST',
        body: JSON.stringify({
          draft_id: writePreview.draft_id,
          revision: writePreview.revision,
          confirmed: true,
          item_ids: itemIds,
        }),
      });
      setWriteReceipt(res.receipts);
      setWritePreview(null);
      setText('');
      onSaved?.();
    } catch (err) {
      setWriteError(err instanceof Error ? err.message : String(err));
    } finally {
      setWriteConfirming(false);
    }
  };

  const clearWrite = () => {
    setWritePreview(null);
    setWriteReceipt(null);
    setWriteError('');
    setAttachmentNotice('');
  };

  const handleSubmit = (raw = text) => {
    const trimmed = raw.trim();
    if (disabled || (!trimmed && files.length === 0)) return;
    setOpenPop(null);
    const hasBinary = files.some((f) => f.kind === 'image' || f.kind === 'file');
    if (writePreview || looksLikeWriteIntent(trimmed) || files.some((f) => f.kind === 'text')) {
      void runWritePreview(trimmed);
      return;
    }
    clearWrite();
    setAttachmentNotice(hasBinary ? '已附带图片/PDF 预览（查筛仅按文字条件执行）。' : '');
    void run({ text: composePayloadText(trimmed) });
  };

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
  const showWriteCard = writeBusy || Boolean(writePreview) || Boolean(writeReceipt) || Boolean(writeError);
  const activeProviderLabel = PROVIDER_OPTIONS.find((p) => p.id === provider)?.label ?? '手动整理';
  const canSend = !disabled && (Boolean(text.trim()) || files.length > 0);

  return (
    <section className="today-agent" aria-labelledby={heading}>
      <h1 id={heading} className="sr-only">AI 助手</h1>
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
                  <span className="today-ctx-chip-sub">{f.kind === 'image' ? '图片' : f.kind === 'text' ? '文本已读入' : '文件'} · {fmtSize(f.size)}</span>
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
              <kbd className="today-tab-hint">Tab</kbd>
            </div>
          )}
          <label htmlFor={prompt} className="sr-only">自然语言指令：记日程、写跟进、查日程或筛客户</label>
          <textarea
            id={prompt}
            ref={field}
            rows={2}
            maxLength={1200}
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
              if (event.key === 'Tab' && !text.trim()) {
                event.preventDefault();
                setText(ROTATING_EXAMPLES[exIdx].replace(/…$/, ''));
                return;
              }
              if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && event.keyCode !== 229) {
                event.preventDefault();
                handleSubmit();
              }
            }}
          />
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
          <div ref={toolbarRef} className="today-composer-bar">
            <div className="today-bar-left">
              {/* + Add Attachment / Quick Action */}
              <div className="today-pop-anchor">
                <button
                  type="button"
                  className="today-tool-btn today-tool-btn--icon"
                  data-open={openPop === 'plus' ? 'true' : undefined}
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
                  disabled={disabled}
                  title="提及客户 (@)"
                  aria-label="提及客户"
                  onClick={() => setOpenPop((v) => (v === 'mention' ? null : 'mention'))}
                >
                  <AtSign size={15} strokeWidth={2} aria-hidden="true" />
                </button>
                {openPop === 'mention' && (
                  <div className="today-popover today-popover--wide" role="menu">
                    <input
                      type="search"
                      autoFocus
                      value={mentionQuery}
                      onChange={(e) => setMentionQuery(e.target.value)}
                      placeholder="搜索客户姓名…"
                      className="today-pop-search"
                    />
                    <div className="today-pop-label">关联客户上下文</div>
                    {mentionLoading && <p className="today-pop-empty">正在搜索…</p>}
                    {!mentionLoading && mentionResults.length === 0 && <p className="today-pop-empty">未找到匹配客户</p>}
                    {!mentionLoading && mentionResults.map((c) => {
                      const meta = [c.address?.slice(0, 10), c.gender !== '未知' ? c.gender : '']
                        .filter(Boolean)
                        .join(' · ');
                      return (
                        <button
                          key={c.id}
                          type="button"
                          className="today-pop-item"
                          onClick={() => {
                            setMentions((prev) => (prev.some((x) => x.id === c.id) ? prev : [...prev, { id: c.id, name: c.name, meta }]));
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
                        onClick={() => {
                          setProvider(opt.id);
                          localStorage.setItem(providerKey, opt.id);
                          setOpenPop(null);
                        }}
                      >
                        <span>{opt.label}</span>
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
                ready={canSend}
                busy={writeBusy || state.status === 'loading'}
                disabled={!canSend}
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

      {/* 4 Accordee Quick-Action Pills */}
      <div className="today-quick-pills" role="group" aria-label="常用快捷指令">
        <button
          type="button"
          className="today-quick-pill"
          disabled={disabled}
          onClick={() => {
            setText('记一笔跟进：刚与客户通话，沟通家庭保障方案，下周再回访');
            field.current?.focus({ preventScroll: true });
          }}
        >
          <NotebookPen size={13} strokeWidth={2} aria-hidden="true" />
          <span>记一笔跟进</span>
        </button>
        <button
          type="button"
          className="today-quick-pill"
          disabled={disabled}
          onClick={() => {
            setText('明天下午 3 点约客户做保单检视，提醒我带方案对比表');
            field.current?.focus({ preventScroll: true });
          }}
        >
          <CalendarDays size={13} strokeWidth={2} aria-hidden="true" />
          <span>约客户面谈</span>
        </button>
        <button
          type="button"
          className="today-quick-pill"
          disabled={disabled}
          onClick={() => {
            const p = '筛保费 10 万以上、近 7 天没外呼的客户';
            setText(p);
            handleSubmit(p);
          }}
        >
          <Filter size={13} strokeWidth={2} aria-hidden="true" />
          <span>筛高保费未回访</span>
        </button>
        <button
          type="button"
          className="today-quick-pill"
          disabled={disabled}
          onClick={() => {
            const p = '查一下这周还有哪些已约日程';
            setText(p);
            handleSubmit(p);
          }}
        >
          <FileText size={13} strokeWidth={2} aria-hidden="true" />
          <span>查本周日程</span>
        </button>
      </div>

      {disabled && <p className="today-meta today-query-offline">联网后可使用 AI 查询日程、筛选客户或整理写入。</p>}
      {attachmentNotice && <p className="today-meta today-query-offline">{attachmentNotice}</p>}
      <p className="sr-only" role="status">{state.status === 'idle' ? '' : queryTitle}</p>

      {/* In-Place Write Preview / Receipt Card */}
      {showWriteCard && (
        <section className="today-query-result" aria-busy={writeBusy || writeConfirming}>
          <header>
            <h2>
              <span className={`today-status-dot ${writeBusy || writeConfirming ? 'today-status-dot--pulse' : 'today-status-dot--done'}`} aria-hidden="true" />
              {writeBusy
                ? '已识别为写入意图，正在生成结构化预览…'
                : writeReceipt
                  ? '写入完成'
                  : writeError
                    ? '写入预览暂未完成'
                    : '智能写入预览 · 确认后才会写入'}
            </h2>
            <button
              type="button"
              className="crm-control crm-control--ghost crm-control--icon"
              aria-label="收起写入预览"
              onClick={() => {
                clearWrite();
                field.current?.focus({ preventScroll: true });
              }}
            >
              <X size={16} strokeWidth={2} aria-hidden="true" />
            </button>
          </header>

          {writeError && (
            <div className="today-query-error">
              <p className="today-query-message" role="alert">{writeError}</p>
              <div className="today-query-actions">
                <button type="button" className="crm-control" onClick={() => void runWritePreview(text)}>重试预览</button>
                <button
                  type="button"
                  className="crm-control crm-control--ghost"
                  onClick={() => {
                    clearWrite();
                    if (text.trim()) void run({ text: composePayloadText(text) });
                  }}
                >
                  改按查筛执行
                </button>
              </div>
            </div>
          )}

          {writeReceipt && (
            <div className="space-y-2">
              <p className="today-query-message">
                已成功写入 {writeReceipt.filter((i) => i.status === 'verified' || i.status === 'queued').length} 项记录，工作台已同步刷新。
              </p>
            </div>
          )}

          {writePreview && !writeBusy && (
            <div key={flashTick} className="space-y-2 ac-flash-row">
              {writePreview.items.length === 0 ? (
                <p className="today-query-message">未识别到可写入条目，可补充更具体的时间、客户或事项后再回车。</p>
              ) : (
                <ul className="today-rows">
                  {writePreview.items.map((item) => (
                    <li key={item.id} className="today-preview-item">
                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
                          <span className="today-tag">{destLabels[item.destination] ?? item.destination}</span>
                          <strong className="truncate text-[13px] font-[440] text-[color:var(--foreground)]">{item.title}</strong>
                        </div>
                        {(item.body || item.start || item.due_at) && (
                          <p className="today-meta mt-0.5 truncate">
                            {[item.start ? fmtIsoShort(item.start) : item.due_at ? `到期 ${fmtIsoShort(item.due_at)}` : '', item.body]
                              .filter(Boolean)
                              .join(' · ')}
                          </p>
                        )}
                      </div>
                    </li>
                  ))}
                </ul>
              )}
              <div className="today-query-actions">
                <button
                  type="button"
                  className="crm-control crm-control--primary"
                  disabled={writeConfirming || writePreview.items.length === 0}
                  onClick={() => void confirmWrite()}
                >
                  {writeConfirming ? '写入中…' : `确认写入（${writePreview.items.length} 项）`}
                </button>
                <button
                  type="button"
                  className="crm-control crm-control--ghost"
                  onClick={() => {
                    clearWrite();
                    if (text.trim()) void run({ text: composePayloadText(text) });
                  }}
                >
                  改按查筛执行
                </button>
              </div>
            </div>
          )}
        </section>
      )}

      {/* Query Result Card */}
      {!showWriteCard && state.status !== 'idle' && (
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
              <button type="button" className="crm-control" disabled={disabled} onClick={() => void run(state.request)}>重试查询</button>
            </div>
          )}
          {state.status === 'success' && (
            <QueryContent
              result={state.result}
              onRetry={() => void run(state.request)}
              onSwitchToWrite={() => void runWritePreview(text)}
              disabled={disabled}
              {...actions}
            />
          )}
        </section>
      )}
    </section>
  );
}
