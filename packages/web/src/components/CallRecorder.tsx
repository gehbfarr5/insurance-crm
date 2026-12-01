import { useEffect, useRef, useState } from 'react';
import { api, req } from '../api.js';
import { useDialogControl } from '../lib/dialog.js';
import { btn, btnPrimary, inputCls } from '../lib/ui.js';
import { CustomerPicker, type PersonRef } from './CustomerPicker.js';

export type CallOutcome = 'connected' | 'no_answer' | 'rejected' | 'invited';
export interface CallDraft {
  id: string;
  occurred: string;
  person: PersonRef | null;
  outcome: CallOutcome | '';
  summary: string;
  pending?: boolean;
  interactionId?: string;
  annotation?: string;
  annotationId?: string;
  annotated?: boolean;
}
export const callStorageKey = 'crm.v1.pendingCall';
export function newCall(person: PersonRef | null, outcome: CallOutcome | '' = ''): CallDraft {
  const phone = person?.phone ?? (person as (PersonRef & { primary_phone?: string }) | null)?.primary_phone;
  return {
    id: crypto.randomUUID(),
    occurred: new Date().toISOString(),
    person: person && { id: person.id, name: person.name, phone },
    outcome,
    summary: '',
  };
}
export function readCall(): CallDraft | null {
  const raw = sessionStorage.getItem(callStorageKey);
  if (!raw) return null;
  try {
    const d = JSON.parse(raw) as CallDraft;
    return typeof d.id === 'string' && !Number.isNaN(Date.parse(d.occurred)) ? d : null;
  } catch {
    return null;
  }
}
const labels = { connected: '已接通', no_answer: '未接', rejected: '拒绝本次', invited: '已发出邀约' };
export function CallRecorder({
  draft,
  onChange,
  onClose,
  onSaved,
}: {
  draft: CallDraft;
  onChange: (d: CallDraft) => void;
  onClose: () => void;
  onSaved: () => void;
}) {
  const { ref } = useDialogControl(true, onClose);
  const [error, setError] = useState('');
  const [candidates, setCandidates] = useState<Array<{ id: string; occurred_at: string; outcome: string }>>([]);
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  const patch = (value: Partial<CallDraft>) => onChange({ ...draft, ...value });
  useEffect(() => setError(''), [draft.id]);
  async function save() {
    if (lock.current || !draft.person || !draft.outcome) return;
    lock.current = true;
    setBusy(true);
    setError('');
    try {
      if (draft.interactionId) {
        if (!draft.annotation?.trim()) return;
        const id = draft.annotationId ?? crypto.randomUUID();
        patch({ annotationId: id, pending: true });
        await api.annotateCall(draft.interactionId, id, draft.annotation.trim());
        const readback = await api.getCustomer360(draft.person.id);
        if (
          !readback.interaction_annotations?.some(
            (a) => a.interaction_id === draft.interactionId && a.text === draft.annotation?.trim(),
          )
        )
          throw new Error('补充内容尚未读回，请核对原通话。');
        patch({ annotationId: id, pending: false, annotated: true });
        onSaved();
      } else {
        const summary = draft.summary.trim() || labels[draft.outcome];
        if (!draft.pending && draft.person.phone) {
          const pre = await req<{
            status: 'ready' | 'already_recorded' | 'needs_review';
            customer?: PersonRef;
            interaction?: { id: string };
            candidates?: Array<{ id: string; occurred_at: string; outcome: string }>;
          }>('api/v1/interactions/call-intake/preview', {
            method: 'POST',
            body: JSON.stringify({
              phone: draft.person.phone,
              occurred_at: draft.occurred,
              time_precision: 'minute',
              source_call_id: draft.id,
            }),
          });
          if (pre.customer?.id !== draft.person.id || pre.status === 'needs_review') {
            setCandidates(pre.customer?.id === draft.person.id ? (pre.candidates ?? []) : []);
            throw new Error('号码或时间与既有记录需要核对。请选原通话补充，或更正本次客户和时间。');
          }
          if (pre.status === 'already_recorded' && pre.interaction) {
            patch({ interactionId: pre.interaction.id, annotation: draft.summary });
            onSaved();
            return;
          }
        }
        patch({ pending: true });
        const result = await api.logInteraction(draft.person.id, {
          crm_only: true,
          source_call_id: draft.id,
          occurred_at: draft.occurred,
          channel: 'phone',
          outcome: draft.outcome,
          summary,
        });
        const readback = await api.getCustomer360(draft.person.id);
        if (!readback.interactions.some((i) => i.id === result.interaction.id && i.summary === summary))
          throw new Error('提交后尚未核对到原记录，请沿用本次编号重试。');
        patch({ pending: false, interactionId: result.interaction.id });
        onSaved();
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  return (
    <dialog ref={ref} className="crm-modal" aria-label="记录通话">
      <div className="crm-modal-inner">
        <h2>{draft.interactionId ? '已记录这通电话' : '记录通话'}</h2>
        {candidates.map((c) => (
          <button
            key={c.id}
            className={btn}
            onClick={() => {
              setCandidates([]);
              setError('');
              patch({ interactionId: c.id, annotation: draft.summary });
            }}
          >
            补充现有通话 · {new Date(c.occurred_at).toLocaleTimeString('zh-CN')} ·{' '}
            {labels[c.outcome as CallOutcome] ?? c.outcome}
          </button>
        ))}
        <fieldset disabled={busy || draft.pending || Boolean(draft.interactionId)} className="crm-fields">
          <label>客户</label>
          <CustomerPicker person={draft.person} onChange={(person) => patch({ person })} />
          <label>
            实际通话时间
            <input
              type="datetime-local"
              step="1"
              className={inputCls}
              value={new Date(Date.parse(draft.occurred) - new Date(draft.occurred).getTimezoneOffset() * 60000)
                .toISOString()
                .slice(0, 19)}
              onChange={(e) => {
                if (e.target.value) patch({ occurred: new Date(e.target.value).toISOString() });
              }}
            />
          </label>
          <label>
            通话结果
            <select
              className={inputCls}
              value={draft.outcome}
              onChange={(e) => patch({ outcome: e.target.value as CallOutcome })}
            >
              <option value="">请选择实际结果</option>
              {Object.entries(labels).map(([id, v]) => (
                <option key={id} value={id}>
                  {v}
                </option>
              ))}
            </select>
          </label>
          <label>
            沟通摘要
            <textarea
              className={inputCls}
              rows={3}
              value={draft.summary}
              placeholder="可选，记录客户原话或本次邀约。"
              onChange={(e) => patch({ summary: e.target.value })}
            />
          </label>
        </fieldset>
        {draft.interactionId && (
          <label>
            补充同一次通话
            <textarea
              className={inputCls}
              rows={2}
              disabled={draft.pending || draft.annotated}
              value={draft.annotation ?? ''}
              onChange={(e) => patch({ annotation: e.target.value })}
            />
          </label>
        )}
        {draft.annotated && <p role="status">补充已在原记录读回。</p>}
        {error && (
          <p className="crm-error" role="alert">
            {error}
          </p>
        )}
        <div className="crm-actions">
          <button className={btn} disabled={busy || draft.pending} onClick={onClose}>
            {draft.interactionId ? '完成' : '未拨出／跳过'}
          </button>
          {!draft.annotated && (
            <button
              className={btnPrimary}
              disabled={
                busy || !draft.person || !draft.outcome || Boolean(draft.interactionId && !draft.annotation?.trim())
              }
              onClick={() => void save()}
            >
              {busy ? '正在核对…' : draft.pending ? '用原编号重试' : draft.interactionId ? '保存补充' : '确认记录'}
            </button>
          )}
        </div>
      </div>
    </dialog>
  );
}
