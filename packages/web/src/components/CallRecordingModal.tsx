import { parseHuaweiRecordingFilename } from '@insurance-crm/shared';
import { CheckCircle2, FileAudio, FileText, Mic, Search, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { api } from '../api.js';
import { btn, btnPrimary, inputCls } from '../lib/ui.js';

type AnalyzeResponse = Awaited<ReturnType<typeof api.analyzeCallRecording>>;
type CommitResponse = Awaited<ReturnType<typeof api.commitCallRecording>>;
type StatusResponse = Awaited<ReturnType<typeof api.getCallRecordingStatus>>;

const OUTCOME_OPTIONS: Array<{ value: 'connected' | 'invited' | 'rejected' | 'no_answer'; label: string }> = [
  { value: 'connected', label: '已接通沟通' },
  { value: 'invited', label: '已发出活动邀约' },
  { value: 'rejected', label: '客户明确拒绝' },
  { value: 'no_answer', label: '未接/未有效沟通' },
];

const ACTION_OPTIONS: Array<{ value: 'call' | 'invite' | 'visit' | 'policy_review' | 'birthday' | 'other'; label: string }> = [
  { value: 'call', label: '回电沟通' },
  { value: 'invite', label: '活动邀约' },
  { value: 'visit', label: '线下拜访' },
  { value: 'policy_review', label: '保单检视' },
  { value: 'birthday', label: '生日关怀' },
  { value: 'other', label: '其他跟进' },
];

const REPLY_OPTIONS: Array<{ value: 'invited' | 'accepted' | 'tentative' | 'declined' | 'withdrawn'; label: string }> = [
  { value: 'invited', label: '已邀约' },
  { value: 'accepted', label: '已答应参加' },
  { value: 'tentative', label: '待定/商量' },
  { value: 'declined', label: '拒绝参加' },
  { value: 'withdrawn', label: '已取消改约' },
];

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('无法读取音频文件'));
    reader.onload = () => {
      const str = typeof reader.result === 'string' ? reader.result : '';
      resolve(str.includes(',') ? str.slice(str.indexOf(',') + 1) : str);
    };
    reader.readAsDataURL(file);
  });
}

function toLocalDatetimeValue(iso: string | null | undefined): string {
  if (!iso) return '';
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})/.exec(iso);
  if (m) return `${m[1]}T${m[2]}`;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const bj = new Date(d.getTime() + 8 * 3600_000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${bj.getUTCFullYear()}-${pad(bj.getUTCMonth() + 1)}-${pad(bj.getUTCDate())}T${pad(bj.getUTCHours())}:${pad(bj.getUTCMinutes())}`;
}

function fromLocalDatetimeValue(val: string): string | null {
  const trimmed = val.trim();
  if (!trimmed) return null;
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(trimmed)) return `${trimmed}:00+08:00`;
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(trimmed)) return `${trimmed}+08:00`;
  return null;
}

export function CallRecordingModal({
  open,
  presetCustomer,
  onClose,
  onCommitted,
  onToast,
}: {
  open: boolean;
  presetCustomer?: { id: string; name: string; primary_phone?: string | null } | null;
  onClose: () => void;
  onCommitted: (customerId: string) => void;
  onToast: (msg: string) => void;
}) {
  const [status, setStatus] = useState<StatusResponse | null>(null);
  const [mode, setMode] = useState<'audio' | 'text'>('audio');
  const [file, setFile] = useState<File | null>(null);
  const [pastedText, setPastedText] = useState('');
  const [provider, setProvider] = useState('');
  const [analyzing, setAnalyzing] = useState(false);
  const [error, setError] = useState('');
  const [analyzed, setAnalyzed] = useState<AnalyzeResponse | null>(null);

  // Editable review state
  const [selectedCustomer, setSelectedCustomer] = useState<{ id: string; name: string; primary_phone: string | null } | null>(null);
  const [customerSearch, setCustomerSearch] = useState('');
  const [searchResults, setSearchResults] = useState<Array<{ id: string; name: string; primary_phone: string | null }>>([]);
  const [occurredAtLocal, setOccurredAtLocal] = useState('');
  const [outcome, setOutcome] = useState<'connected' | 'invited' | 'rejected' | 'no_answer'>('connected');
  const [summary, setSummary] = useState('');
  const [policyCluesText, setPolicyCluesText] = useState('');
  const [factsText, setFactsText] = useState('');
  const [includeFollowup, setIncludeFollowup] = useState(false);
  const [followupTitle, setFollowupTitle] = useState('');
  const [followupAction, setFollowupAction] = useState<'call' | 'invite' | 'visit' | 'policy_review' | 'birthday' | 'other'>('call');
  const [followupDueLocal, setFollowupDueLocal] = useState('');
  const [campaignReplies, setCampaignReplies] = useState<Array<{
    campaign_id: string;
    campaign_name: string;
    expected_updated_at: string | null;
    reply: 'invited' | 'accepted' | 'tentative' | 'declined' | 'withdrawn';
    enabled: boolean;
  }>>([]);
  const [syncGoogleContact, setSyncGoogleContact] = useState(true);
  const [syncGoogleTask, setSyncGoogleTask] = useState(true);
  const [committing, setCommitting] = useState(false);
  const [commitResult, setCommitResult] = useState<CommitResponse | null>(null);
  const requestIdRef = useRef<string>('');

  useEffect(() => {
    if (!open) return;
    setError('');
    setCommitResult(null);
    void api.getCallRecordingStatus().then((s) => {
      setStatus(s);
      if (s.default_provider) setProvider(s.default_provider);
      if (!s.asr_enabled) setMode('text');
      setSyncGoogleContact(s.google_contacts_enabled);
      setSyncGoogleTask(s.google_tasks_enabled);
    }).catch((err) => {
      setError(err instanceof Error ? err.message : '无法读取录音复盘服务状态');
    });
  }, [open]);

  useEffect(() => {
    if (!open) return;
    if (presetCustomer) {
      setSelectedCustomer({
        id: presetCustomer.id,
        name: presetCustomer.name,
        primary_phone: presetCustomer.primary_phone ?? null,
      });
    } else if (!analyzed) {
      setSelectedCustomer(null);
    }
  }, [open, presetCustomer, analyzed]);

  if (!open) return null;

  const parsedFilePreview = file ? parseHuaweiRecordingFilename(file.name, file.lastModified) : null;

  const resetForNext = () => {
    setFile(null);
    setPastedText('');
    setAnalyzed(null);
    setCommitResult(null);
    setError('');
    requestIdRef.current = '';
    if (!presetCustomer) setSelectedCustomer(null);
  };

  const runAnalyze = async () => {
    setError('');
    setCommitResult(null);
    if (mode === 'audio' && !file) {
      setError('请先选择一个华为通话录音文件。');
      return;
    }
    if (mode === 'text' && !pastedText.trim()) {
      setError('请先粘贴通话转写文字。');
      return;
    }
    setAnalyzing(true);
    try {
      const audio_base64 = mode === 'audio' && file ? await fileToBase64(file) : undefined;
      const res = await api.analyzeCallRecording({
        filename: file?.name,
        file_last_modified_ms: file?.lastModified,
        audio_base64,
        transcript: mode === 'text' ? pastedText.trim() : undefined,
        customer_id: presetCustomer?.id ?? selectedCustomer?.id,
        provider: provider || undefined,
      });
      setAnalyzed(res);
      requestIdRef.current = crypto.randomUUID();
      if (res.matched_customer) {
        setSelectedCustomer(res.matched_customer);
      } else if (!presetCustomer) {
        setSelectedCustomer(null);
        setSearchResults(res.candidate_customers);
      }
      setOccurredAtLocal(toLocalDatetimeValue(res.parsed_meta.occurred_at));
      setOutcome(res.draft.outcome);
      setSummary(res.draft.summary);
      setPolicyCluesText(res.draft.policy_clues.join('\n'));
      setFactsText(res.draft.objections_or_facts.join('\n'));
      if (res.draft.suggested_followup) {
        setIncludeFollowup(true);
        setFollowupTitle(res.draft.suggested_followup.title);
        setFollowupAction(res.draft.suggested_followup.action_type);
        setFollowupDueLocal(toLocalDatetimeValue(res.draft.suggested_followup.due_at));
      } else {
        setIncludeFollowup(false);
        setFollowupTitle('');
        setFollowupAction('call');
        setFollowupDueLocal('');
      }
      const campaignMap = new Map(res.active_campaigns.map((c) => [c.id, c]));
      setCampaignReplies(
        res.draft.campaign_replies.map((r) => {
          const camp = campaignMap.get(r.campaign_id);
          return {
            campaign_id: r.campaign_id,
            campaign_name: camp?.name ?? r.campaign_name ?? r.campaign_id,
            expected_updated_at: camp?.updated_at ?? null,
            reply: r.reply,
            enabled: true,
          };
        }),
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : '录音分析失败，请重试');
    } finally {
      setAnalyzing(false);
    }
  };

  const runCustomerSearch = async () => {
    const q = customerSearch.trim();
    if (!q) return;
    try {
      const res = await api.searchCustomers({ query: q, limit: 10 });
      setSearchResults(res.customers.map((c) => ({ id: c.id, name: c.name, primary_phone: c.primary_phone })));
    } catch (err) {
      setError(err instanceof Error ? err.message : '搜索客户失败');
    }
  };

  const runCommit = async () => {
    if (!analyzed) return;
    if (!selectedCustomer) {
      setError('请先选择或匹配一位 CRM 客户后再确认落库。');
      return;
    }
    const occurredAtIso = fromLocalDatetimeValue(occurredAtLocal) ?? analyzed.parsed_meta.occurred_at;
    if (!summary.trim()) {
      setError('沟通摘要不能为空。');
      return;
    }
    setError('');
    setCommitting(true);
    try {
      const res = await api.commitCallRecording({
        request_id: requestIdRef.current || crypto.randomUUID(),
        customer_id: selectedCustomer.id,
        source_call_id: analyzed.source_call_id,
        occurred_at: occurredAtIso,
        outcome,
        summary: summary.trim(),
        policy_clues: policyCluesText.split('\n').map((s) => s.trim()).filter(Boolean),
        objections_or_facts: factsText.split('\n').map((s) => s.trim()).filter(Boolean),
        members: campaignReplies
          .filter((m) => m.enabled)
          .map((m) => ({
            campaign_id: m.campaign_id,
            expected_updated_at: m.expected_updated_at,
            reply: m.reply,
          })),
        next: includeFollowup && followupTitle.trim()
          ? {
              kind: 'new',
              title: followupTitle.trim(),
              action_type: followupAction,
              due_at: fromLocalDatetimeValue(followupDueLocal),
            }
          : null,
        sync_google_contact: Boolean(status?.google_contacts_enabled && syncGoogleContact),
        sync_google_task: Boolean(status?.google_tasks_enabled && includeFollowup && syncGoogleTask),
      });
      setCommitResult(res);
      onToast(`${selectedCustomer.name} 通话复盘已确认落库`);
      onCommitted(selectedCustomer.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : '确认落库失败，请检查后重试（安全幂等）');
    } finally {
      setCommitting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-3 sm:p-5"
      role="dialog"
      aria-modal="true"
      aria-labelledby="call-recording-title"
    >
      <div className="flex max-h-[92vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-[var(--border)] bg-[var(--background)] shadow-2xl">
        <header className="flex items-center justify-between border-b border-[var(--border)] px-4 py-3">
          <div className="flex items-center gap-2">
            <Mic className="size-4 text-[color:var(--primary)]" aria-hidden="true" />
            <h2 id="call-recording-title" className="text-[15px] font-semibold">
              华为通话录音复盘
              {presetCustomer ? ` · ${presetCustomer.name}` : ''}
            </h2>
          </div>
          <button type="button" onClick={onClose} aria-label="关闭录音复盘" className="crm-control crm-control--ghost crm-control--icon">
            <X size={16} />
          </button>
        </header>

        <div className="flex-1 space-y-4 overflow-y-auto px-4 py-4 text-[13px]">
          {error && (
            <div role="alert" className="rounded-lg border border-[var(--error)]/40 bg-[var(--error-bg)] px-3 py-2 text-[color:var(--error)]">
              {error}
            </div>
          )}

          {commitResult ? (
            <div className="space-y-3 rounded-xl border border-[var(--border)] bg-[var(--secondary)]/40 p-4">
              <div className="flex items-center gap-2 text-[14px] font-semibold text-[color:var(--success)]">
                <CheckCircle2 className="size-4" />
                已确认落库{commitResult.replayed ? '（幂等复用原回执）' : ''}
              </div>
              <ul className="space-y-1 text-[12.5px] text-[color:var(--muted-foreground)]">
                <li>CRM 沟通记录：{commitResult.interaction_id}</li>
                {commitResult.followup_id && <li>CRM 下步待办：{commitResult.followup_id}</li>}
                {commitResult.google_contact && (
                  <li>
                    Google 通讯录：
                    {commitResult.google_contact.ok
                      ? `已${commitResult.google_contact.action === 'created' ? '新建' : '更新'}并完成三项回读`
                      : `未同步（${commitResult.google_contact.error}）`}
                  </li>
                )}
                {commitResult.google_task && (
                  <li>
                    Google 待办：
                    {commitResult.google_task.ok
                      ? `已同步 ${commitResult.google_task.pushed ?? 1} 项`
                      : `未同步（${commitResult.google_task.error}）`}
                  </li>
                )}
              </ul>
              <div className="flex flex-wrap gap-2 pt-1">
                <button type="button" className={btnPrimary} onClick={resetForNext}>
                  继续处理下一条录音
                </button>
                <button type="button" className={btn} onClick={onClose}>
                  完成关闭
                </button>
              </div>
            </div>
          ) : !analyzed ? (
            <div className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="inline-flex rounded-lg border border-[var(--border)] p-0.5">
                  <button
                    type="button"
                    className={`flex items-center gap-1.5 rounded-md px-3 py-1.5 text-[12.5px] ${mode === 'audio' ? 'bg-[var(--primary)] text-white' : 'text-[color:var(--muted-foreground)]'}`}
                    onClick={() => setMode('audio')}
                  >
                    <FileAudio className="size-3.5" />
                    上传华为录音
                  </button>
                  <button
                    type="button"
                    className={`flex items-center gap-1.5 rounded-md px-3 py-1.5 text-[12.5px] ${mode === 'text' ? 'bg-[var(--primary)] text-white' : 'text-[color:var(--muted-foreground)]'}`}
                    onClick={() => setMode('text')}
                  >
                    <FileText className="size-3.5" />
                    粘贴转写文字
                  </button>
                </div>

                {status && status.providers.length > 0 && (
                  <label className="flex items-center gap-1.5 text-[12px] text-[color:var(--muted-foreground)]">
                    整理模型
                    <select
                      value={provider}
                      onChange={(e) => setProvider(e.target.value)}
                      className={`${inputCls} h-8 py-0 text-[12px]`}
                    >
                      {status.providers.map((p) => (
                        <option key={p.id} value={p.id}>{p.label}</option>
                      ))}
                    </select>
                  </label>
                )}
              </div>

              {mode === 'audio' ? (
                <div className="space-y-2.5">
                  <label className="flex cursor-pointer flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-[var(--border)] bg-[var(--secondary)]/30 px-4 py-7 text-center hover:bg-[var(--secondary)]/60">
                    <FileAudio className="size-7 text-[color:var(--primary)]" />
                    <span className="font-medium">
                      {file ? file.name : '点击选择华为通话录音文件（.m4a / .amr / .mp3 / .wav）'}
                    </span>
                    <span className="text-[12px] text-[color:var(--muted-foreground)]">
                      首尔私有 SenseVoiceSmall 本地转写，转写完成后立即销毁音频文件，不上传第三方云
                    </span>
                    <input
                      type="file"
                      accept="audio/*,.m4a,.amr,.mp3,.wav,.aac,.ogg"
                      className="sr-only"
                      onChange={(e) => setFile(e.target.files?.[0] ?? null)}
                    />
                  </label>

                  {status && !status.asr_enabled && (
                    <p className="text-[12px] text-[color:var(--warning)]">
                      首尔语音转写服务暂未就绪：{status.asr_error ?? '可先切到「粘贴转写文字」直接使用华为录音机自带转写'}
                    </p>
                  )}

                  {parsedFilePreview && (
                    <div className="rounded-lg bg-[var(--secondary)]/50 px-3 py-2 text-[12px] text-[color:var(--muted-foreground)]">
                      文件名自动解析：
                      {parsedFilePreview.contact_name ? ` 姓名「${parsedFilePreview.contact_name}」` : ''}
                      {parsedFilePreview.phone ? ` · 手机 ${parsedFilePreview.phone}` : ''}
                      {` · 通话时间 ${parsedFilePreview.occurred_at.slice(0, 16).replace('T', ' ')}`}
                    </div>
                  )}
                </div>
              ) : (
                <div className="space-y-1.5">
                  <label htmlFor="pasted-transcript" className="block font-medium">
                    粘贴华为录音机转写文本（或通话要点）
                  </label>
                  <textarea
                    id="pasted-transcript"
                    rows={7}
                    value={pastedText}
                    onChange={(e) => setPastedText(e.target.value)}
                    placeholder="直接粘贴华为 Pura X 通话录音转写的逐字稿，保顾 Agent 会自动提炼沟通摘要、保单线索、活动答复和下步待办…"
                    className={`${inputCls} w-full resize-y py-2`}
                  />
                </div>
              )}

              <div className="flex justify-end gap-2 pt-1">
                <button type="button" className={btn} onClick={onClose} disabled={analyzing}>
                  取消
                </button>
                <button
                  type="button"
                  className={btnPrimary}
                  disabled={analyzing || (mode === 'audio' && (!file || !status?.asr_enabled)) || (mode === 'text' && !pastedText.trim())}
                  onClick={() => void runAnalyze()}
                >
                  {analyzing ? (mode === 'audio' ? '正在转写并提取草稿…' : '保顾 Agent 整理中…') : '开始识别并生成草稿'}
                </button>
              </div>
            </div>
          ) : (
            <div className="space-y-4">
              {/* Customer match */}
              <div className="space-y-2 rounded-xl border border-[var(--border)] p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-medium">关联客户</span>
                  {selectedCustomer ? (
                    <span className="text-[12.5px] font-medium text-[color:var(--primary)]">
                      {selectedCustomer.name} {selectedCustomer.primary_phone ? `· ${selectedCustomer.primary_phone}` : ''}
                      {!presetCustomer && (
                        <button
                          type="button"
                          className="ml-2 text-[12px] text-[color:var(--muted-foreground)] underline"
                          onClick={() => setSelectedCustomer(null)}
                        >
                          更换
                        </button>
                      )}
                    </span>
                  ) : (
                    <span className="text-[12px] text-[color:var(--warning)]">尚未唯一匹配，请搜索选择客户</span>
                  )}
                </div>
                {!selectedCustomer && (
                  <div className="space-y-2">
                    <div className="flex gap-2">
                      <input
                        value={customerSearch}
                        onChange={(e) => setCustomerSearch(e.target.value)}
                        onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); void runCustomerSearch(); } }}
                        placeholder="输入客户姓名或手机号搜索"
                        className={`${inputCls} flex-1`}
                      />
                      <button type="button" className={btn} onClick={() => void runCustomerSearch()}>
                        <Search className="size-3.5" />
                        查找
                      </button>
                    </div>
                    {searchResults.length > 0 && (
                      <div className="flex flex-wrap gap-1.5">
                        {searchResults.map((c) => (
                          <button
                            key={c.id}
                            type="button"
                            className={btn}
                            onClick={() => setSelectedCustomer(c)}
                          >
                            {c.name} {c.primary_phone ? `(${c.primary_phone.slice(-4)})` : ''}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>

              {/* Raw transcript collapsible */}
              <details className="rounded-xl border border-[var(--border)] bg-[var(--secondary)]/30 p-3">
                <summary className="cursor-pointer font-medium">
                  查看原始转写逐字稿
                  {analyzed.duration_sec ? `（时长 ${Math.round(analyzed.duration_sec)} 秒 · ${analyzed.asr_engine}）` : ''}
                </summary>
                <pre className="mt-2 max-h-44 overflow-auto whitespace-pre-wrap break-words text-[12px] text-[color:var(--muted-foreground)]">
                  {analyzed.transcript}
                </pre>
              </details>

              {analyzed.draft.questions.length > 0 && (
                <div className="rounded-lg border border-[var(--warning)]/40 bg-[var(--secondary)]/50 px-3 py-2 text-[12px]">
                  <div className="font-medium">建议核对：</div>
                  <ul className="list-disc pl-4">
                    {analyzed.draft.questions.map((q, i) => <li key={i}>{q}</li>)}
                  </ul>
                </div>
              )}

              {/* Structured editable form */}
              <div className="grid gap-3 sm:grid-cols-2">
                <label className="space-y-1">
                  <span className="block text-[12px] text-[color:var(--muted-foreground)]">通话时间（北京时间）</span>
                  <input
                    type="datetime-local"
                    value={occurredAtLocal}
                    onChange={(e) => setOccurredAtLocal(e.target.value)}
                    className={`${inputCls} w-full`}
                  />
                </label>
                <label className="space-y-1">
                  <span className="block text-[12px] text-[color:var(--muted-foreground)]">通话结果</span>
                  <select
                    value={outcome}
                    onChange={(e) => setOutcome(e.target.value as typeof outcome)}
                    className={`${inputCls} w-full`}
                  >
                    {OUTCOME_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                  </select>
                </label>
              </div>

              <label className="block space-y-1">
                <span className="block text-[12px] text-[color:var(--muted-foreground)]">客观沟通摘要（确认后写入 CRM 时间轴）</span>
                <textarea
                  rows={3}
                  value={summary}
                  onChange={(e) => setSummary(e.target.value)}
                  className={`${inputCls} w-full resize-y py-1.5`}
                />
              </label>

              <div className="grid gap-3 sm:grid-cols-2">
                <label className="block space-y-1">
                  <span className="block text-[12px] text-[color:var(--muted-foreground)]">保单 / 保障线索（一行一条，无则留空）</span>
                  <textarea
                    rows={3}
                    value={policyCluesText}
                    onChange={(e) => setPolicyCluesText(e.target.value)}
                    placeholder="例如：现有两份重疾险；关注养老储蓄"
                    className={`${inputCls} w-full resize-y py-1.5`}
                  />
                </label>
                <label className="block space-y-1">
                  <span className="block text-[12px] text-[color:var(--muted-foreground)]">客户事实 / 异议（一行一条，无则留空）</span>
                  <textarea
                    rows={3}
                    value={factsText}
                    onChange={(e) => setFactsText(e.target.value)}
                    placeholder="例如：工作日白天不方便接听；需与家人商量"
                    className={`${inputCls} w-full resize-y py-1.5`}
                  />
                </label>
              </div>

              {campaignReplies.length > 0 && (
                <div className="space-y-2 rounded-xl border border-[var(--border)] p-3">
                  <div className="font-medium">识别到的活动场次答复</div>
                  {campaignReplies.map((m, idx) => (
                    <div key={m.campaign_id} className="flex flex-wrap items-center justify-between gap-2 text-[12.5px]">
                      <label className="flex items-center gap-2">
                        <input
                          type="checkbox"
                          checked={m.enabled}
                          onChange={(e) => setCampaignReplies((old) => old.map((x, i) => i === idx ? { ...x, enabled: e.target.checked } : x))}
                        />
                        <span>{m.campaign_name}</span>
                      </label>
                      <select
                        value={m.reply}
                        onChange={(e) => setCampaignReplies((old) => old.map((x, i) => i === idx ? { ...x, reply: e.target.value as typeof m.reply } : x))}
                        className={`${inputCls} h-8 py-0 text-[12px]`}
                      >
                        {REPLY_OPTIONS.map((opt) => <option key={opt.value} value={opt.value}>{opt.label}</option>)}
                      </select>
                    </div>
                  ))}
                </div>
              )}

              {/* Optional followup */}
              <div className="space-y-2 rounded-xl border border-[var(--border)] p-3">
                <label className="flex items-center gap-2 font-medium">
                  <input
                    type="checkbox"
                    checked={includeFollowup}
                    onChange={(e) => setIncludeFollowup(e.target.checked)}
                  />
                  同时创建下步跟进待办
                </label>
                {includeFollowup && (
                  <div className="grid gap-2 pt-1 sm:grid-cols-2">
                    <input
                      value={followupTitle}
                      onChange={(e) => setFollowupTitle(e.target.value)}
                      placeholder="待办标题（锁屏安全，不含金额/证件号）"
                      className={`${inputCls} sm:col-span-2`}
                    />
                    <select
                      value={followupAction}
                      onChange={(e) => setFollowupAction(e.target.value as typeof followupAction)}
                      className={inputCls}
                    >
                      {ACTION_OPTIONS.map((a) => <option key={a.value} value={a.value}>{a.label}</option>)}
                    </select>
                    <input
                      type="datetime-local"
                      value={followupDueLocal}
                      onChange={(e) => setFollowupDueLocal(e.target.value)}
                      className={inputCls}
                    />
                  </div>
                )}
              </div>

              {/* Google Workspace dual-track sync options */}
              {(status?.google_contacts_enabled || status?.google_tasks_enabled) && (
                <div className="flex flex-wrap gap-4 rounded-lg bg-[var(--secondary)]/40 px-3 py-2 text-[12.5px]">
                  {status.google_contacts_enabled && (
                    <label className="flex items-center gap-1.5">
                      <input
                        type="checkbox"
                        checked={syncGoogleContact}
                        onChange={(e) => setSyncGoogleContact(e.target.checked)}
                      />
                      同步更新 Google 通讯录备注
                    </label>
                  )}
                  {status.google_tasks_enabled && includeFollowup && (
                    <label className="flex items-center gap-1.5">
                      <input
                        type="checkbox"
                        checked={syncGoogleTask}
                        onChange={(e) => setSyncGoogleTask(e.target.checked)}
                      />
                      同步待办至 Google Tasks
                    </label>
                  )}
                </div>
              )}

              <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                <button type="button" className={btn} onClick={resetForNext} disabled={committing}>
                  重新选择录音
                </button>
                <div className="flex gap-2">
                  <button type="button" className={btn} onClick={onClose} disabled={committing}>
                    取消
                  </button>
                  <button
                    type="button"
                    className={btnPrimary}
                    disabled={committing || !selectedCustomer || !summary.trim()}
                    onClick={() => void runCommit()}
                  >
                    {committing ? '正在写入并回读…' : '确认写入 CRM'}
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
