import { identityHint } from '../lib/customer-identity.js';
import { useEffect, useRef, useState } from 'react';
import {AppleLogButton} from './AppleLogDialog.js';
import type { IntakeContactFields, IntakeItemInput, IntakePreview, IntakeReceipt, TodayResult } from '@insurance-crm/shared';
import { req } from '../api.js';
import { matchesReminderPreview, plannedTime, type ReminderAction } from '../lib/task-workflow.js';
import { persistDraft, storedDrafts } from '../lib/intake-session.js';
import { useDialogControl } from '../lib/dialog.js';
import { btn, btnPrimary, inputCls } from '../lib/ui.js';
import { cleanItem as clean, confirmedReceipts, confirmIds, draftFields, isFinalOrOutstanding, readyIds, receiptCounts } from '../lib/intake-draft.js';
import { AgentStatus, useAgentProvider, type Provider } from './ProviderChoice.js';
import { CustomerPicker, type PersonRef } from './CustomerPicker.js';
export type IntakeStart = {
  person?: PersonRef; people?: PersonRef[]; text?: string; item?: IntakeItemInput;
  provider?: Provider; preview?: IntakePreview; resume?: boolean | string;
  reminderAction?: ReminderAction;
  memoOwnerId?: string;
};
export const destLabels: Record<IntakeItemInput['destination'], string> = {
  crm_timeline: 'CRM · 客户时间轴',
  crm_work_memo: 'CRM · 工作备忘',
  icloud_reminder: 'iCloud · 工作待办',
  icloud_calendar: 'iCloud · 工作日历',
  contact_note: '联系人 · 备注',
  contact_fields: 'iCloud · 联系人资料',
  apple_note: 'Apple · 备忘录',
};
const beforeLabels: Record<string, string> = {
  title: '标题',
  body: '正文',
  due_at: '到期',
  start: '开始',
  end: '结束',
  status: '状态',
};
const fieldLabels={fullName:'姓名',phones:'完整电话列表（以逗号分隔）',birthday:'生日',address:'地址',company:'单位'} as const;
type Editable = IntakeItemInput & { id: string };
const usesSelectedCustomer = (dest: Editable['destination']) =>
  dest === 'crm_timeline' || dest === 'contact_note' || dest === 'contact_fields' || dest === 'icloud_reminder';
const initialOperation = (dest: Editable['destination']) =>
  dest === 'contact_note' || dest === 'contact_fields' || dest === 'icloud_calendar' ? 'update' : 'create';
export function intakeDraftSummaries() {
  return storedDrafts().map(row=>({
    id:row.localId,
    title:row.reminderAction?.owner || row.reminderAction?.original.title || (row.person && row.person.name+' · '+identityHint(row.person.id,row.person.phone)) || (row.people?.length ? row.people.length+' 位客户' :
      row.items.length ? destLabels[row.items[0].destination] : '未选目的地'),
    status:row.uncertain?'待核对':row.receipts.length?receiptCounts(row.receipts, row.dirty?[]:row.draft?.items.filter(item=>!item.ready).map(item=>item.id)):'待编辑',
  }));
}

function timeInput(value: string | undefined) {
  if (!value) return '';
  const date = new Date(value);
  if (!Number.isFinite(date.valueOf())) return '';
  return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}
export function IntakePanel({
  start,
  source,
  onClose,
  onSaved,
  onCustomer,
}: {
  start: IntakeStart;
  source: TodayResult | null;
  onClose: () => void;
  onSaved: () => void;
  onCustomer: (id: string) => void;
}) {
  const requestedOrigin = start.item
    ? JSON.stringify([start.item.destination, start.item.operation, start.item.target_id, start.item.etag])
    : (start.person?.id ?? 'today');
  const [initial] = useState(() => {
    if(start.preview || start.text || start.people?.length)return null;
    const drafts=storedDrafts();
    if(typeof start.resume==='string')return drafts.find(d=>d.localId===start.resume);
    if(start.resume)return drafts[0];
    // A new instruction never inherits the last unbound customer's pending actions.
    return start.person||start.item ? drafts.find(d=>d.origin===requestedOrigin && (!start.person || d.person?.id===start.person.id)) : null;
  });
  const [localId]=useState(()=>initial?.localId??crypto.randomUUID());
  const [cacheError,setCacheError]=useState(false);
  const [people]=useState(()=>start.people ?? initial?.people ?? []);
  const incoming=start.preview ?? initial?.draft ?? null;
  const multi=people.length>1;
  const needsOwner=(i:Editable)=>multi && usesSelectedCustomer(i.destination) &&
    !people.some(p=>p.id===i.customer_id);
  const { ref } = useDialogControl(true, onClose);
  const [person, setPerson] = useState<PersonRef | null>(initial?.person ?? start.person ?? null);
  const origin=start.item ? requestedOrigin : initial?.origin ?? person?.id ?? (multi ? 'multi' : 'today');
  const [provider, setProvider] = useState(() => start.provider ?? initial?.provider);
  const [phone, setPhone] = useState(initial?.phone ?? start.person?.phone ?? '');
  const [occurred, setOccurred] = useState(initial?.occurred ?? '');
  const [savedId, setSavedId] = useState(() => incoming?.draft_id ?? sessionStorage.getItem('crm.v1.intake'));
  const [text, setText] = useState(initial?.text ?? start.text ?? '');
  const [items, setItems] = useState<Editable[]>(
    () => initial?.items ?? start.preview?.items.map(clean) ?? (start.item ? [{ ...start.item, id: crypto.randomUUID() }] : []),
  );
  const [draft, setDraft] = useState<IntakePreview | null>(incoming);
  const [dirty, setDirty] = useState(initial?.dirty ?? !start.preview);
  const [receipts, setReceipts] = useState<IntakeReceipt[]>(initial?.receipts ?? []);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [uncertain, setUncertain] = useState(initial?.uncertain ?? false);
  const locked = useRef(false);
  // A structured edit or a restored receipt must never be sent to an Agent as raw text.
  const explicit = !!start.item || !!receipts.length || !!initial?.items.length && initial.provider==='manual';
  const changedSource = !explicit && !!provider && provider!=='manual' && !!draft && !!items.length && text.trim()!==draft.text;
  const needsAgent = !explicit && (!items.length || changedSource);
  const agent = useAgentProvider(needsAgent);
  const [selected, setSelected] = useState<string[]>(initial?.selected ?? (incoming ? readyIds(incoming,[]) : []));
  const receiptRevision=useRef(0);
  const action=start.reminderAction ?? initial?.reminderAction;
  const memoOwnerId=start.memoOwnerId ?? initial?.memoOwnerId;
  const previewItem=draft?.items[0];
  const memoMismatch=!!(memoOwnerId && (person?.id!==memoOwnerId || (draft && (draft.items.length!==1 ||
    previewItem?.customer_id!==memoOwnerId || previewItem.destination!=='crm_timeline' ||
    previewItem.operation!=='create' || previewItem.outcome))));
  const mismatch=memoMismatch || !!(action && previewItem?.ready && !matchesReminderPreview(action,previewItem));
  const submission=draft ? confirmIds(draft,selected,receipts).filter(id=>{
    const item=items.find(row=>row.id===id);
    return !mismatch && !!item && !needsOwner(item);
  }) : [];
  useEffect(()=>{
    if(start.preview)sessionStorage.setItem('crm.v1.intake',start.preview.draft_id);
  },[start.preview]);
  useEffect(() => {
    const done=items.length>0 && items.every(i=>receipts.some(r=>r.id===i.id && r.status==='verified'));
    try{
      // A one-click preview is not a new editable note. Keep only pending writes for recovery.
      const previewOnly=action && !uncertain && !receipts.some(r=>r.status!=='blocked');
      persistDraft(localId,done || previewOnly || (!text && !items.length) ? undefined :
        {localId, origin, person, people, provider, text, items, phone, occurred, draft, receipts, dirty, selected, uncertain,reminderAction:action,memoOwnerId});
      setCacheError(false);
    } catch {setCacheError(true);}
  }, [localId,origin,person,people,provider,text,items,phone,occurred,draft,receipts,dirty,selected,uncertain,action,memoOwnerId]);
  const update = (id: string, patch: Partial<Editable>) => {
    setItems((rows) => rows.map((i) => (i.id === id ? { ...i, ...patch } : i)));
    setDirty(true);
  };
  const resultFor = (id: string) => receipts.find((i) => i.id === id);
  const finished = (id: string) => isFinalOrOutstanding(receipts,id);
  async function preview() {
    if (locked.current || uncertain || !text.trim()) return;
    const service = needsAgent ? agent.provider : 'manual';
    if (!service || (needsAgent ? !agent.ready : !items.length)) return;
    locked.current = true;
    setBusy(true);
    setError('');
    try {
      const result = await req<IntakePreview>('api/v1/intake/preview', {
        method: 'POST',
        body: JSON.stringify({
          text,
          ...(items.some((i) => i.outcome)
            ? { phone, occurred_at: occurred ? new Date(occurred).toISOString() : undefined }
            : {}),
          ...(person ? { customer_id: person.id } : {}),
          ...(draft ? { draft_id: draft.draft_id, revision: draft.revision } : {}),
          ...draftFields(service,needsAgent ? [] : items.map((i) => ({
            ...i,
            ...(!i.customer_id && person && usesSelectedCustomer(i.destination) ? { customer_id: person.id } : {}),
          }))),
        }),
      });
      if(needsAgent)setProvider(service);
      sessionStorage.setItem('crm.v1.intake', result.draft_id);
      setSavedId(result.draft_id);
      setDraft(result);
      setItems(result.items.map(clean));
      setSelected(readyIds(result,receipts.filter(row=>row.status!=='blocked')).filter(id=>!needsOwner(result.items.find(i=>i.id===id)!)));
      setReceipts(old=>old.filter(row=>row.status!=='blocked'));
      setDirty(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      locked.current = false;
      setBusy(false);
    }
  }
  async function confirm(deliveryMode:'direct'|'background'='direct') {
    if (!draft || dirty || uncertain || !submission.length || locked.current) return;
    ++receiptRevision.current;
    locked.current = true;
    setBusy(true);
    setError('');
    try {
      setUncertain(true);
      const result = await req<{ items: IntakeReceipt[] }>('api/v1/intake/confirm', {
        method: 'POST',
        body: JSON.stringify({
          draft_id: draft.draft_id,
          revision: draft.revision,
          item_ids: submission,
          confirmed: true,
          delivery_mode:deliveryMode,
        }),
      });
      setReceipts(confirmedReceipts(submission,receipts,result));
      setSelected([]);
      setUncertain(false);
      onSaved();
    } catch (e) {
      setUncertain(true);
      setError('未取得执行回执，请用原编号核对。' + (e instanceof Error ? e.message : String(e)));
    } finally {
      locked.current = false;
      setBusy(false);
    }
  }
  useEffect(() => {
    if (!initial && start.item && start.text) void preview();
  }, []); // A calendar/task action starts with an explicit path.
  const hasQueued=receipts.some(r=>r.status==='queued' || r.status==='running');
  const draftId=draft?.draft_id;
  useEffect(()=>{
    if(!action || !draftId) return;
    const sync=(e:Event)=>{
      const result=(e as CustomEvent<{groupId:string;items:IntakeReceipt[]}>).detail;
      if(result.groupId!==draftId || locked.current || !result.items.length) return;
      ++receiptRevision.current;
      setReceipts(result.items);
      setSelected([]);
      setUncertain(false);
      onSaved();
    };
    window.addEventListener('crm:reminder-reconciled',sync);
    return ()=>window.removeEventListener('crm:reminder-reconciled',sync);
  },[action,draftId,onSaved]);
  useEffect(()=>{
    if (!hasQueued || !draftId) return;
    let active=true,loading=false;
    const refresh=async()=>{
      if (loading || locked.current || !navigator.onLine) return;
      const version=receiptRevision.current;
      loading=true;
      try {
        const result=await req<{receipts:IntakeReceipt[]}>('api/v1/intake/'+draftId);
        if (!active || locked.current || receiptRevision.current!==version) return;
        setReceipts(result.receipts);
        setError('');
        if (!result.receipts.some(r=>r.status==='queued' || r.status==='running')) onSaved();
      } catch (e) {
        if(active) setError(e instanceof Error?e.message:'暂未取得后台回执');
      } finally {loading=false;}
    };
    const timer=window.setInterval(()=>{void refresh();},10000);
    void refresh();
    return ()=>{active=false;window.clearInterval(timer);};
  },[hasQueued,draftId,onSaved]);
  async function restore() {
    if (!savedId || busy || locked.current) return;
    locked.current=true;
    setBusy(true);
    setError('');
    try {
      const data = await req<
        IntakePreview & {
          context?: { customer_id?: string; phone?: string; occurred_at?: string };
          receipts: IntakeReceipt[];
        }
      >('api/v1/intake/' + savedId);
      if (start.person && data.context?.customer_id !== start.person.id) throw new Error('原预览关联的是其他客户，请从助手恢复。');
      const target=data.context?.customer_id ?
        (await req<{customer:PersonRef}>('api/v1/customers/'+data.context.customer_id)).customer : null;
      setDraft(data);
      setText(data.text);
      setPerson(target?{id:target.id,name:target.name}:null);
      setItems(data.items.map(clean));
      setReceipts(data.receipts);
      setSelected([]);
      setDirty(false);
      setPhone(data.context?.phone ?? '');
      setOccurred(timeInput(data.context?.occurred_at));

    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      locked.current=false;
      setBusy(false);
    }
  }
  async function reconcile() {
    if (!draft || locked.current) return;
    ++receiptRevision.current;
    locked.current = true;
    setBusy(true);
    setError('');
    try {
      await req('api/v1/intake/' + draft.draft_id + '/reconcile', { method: 'POST', body: '{}' });
      const read = await req<IntakePreview & { receipts: IntakeReceipt[] }>('api/v1/intake/' + draft.draft_id);
      setReceipts(read.receipts);
      setSelected([]);
      setUncertain(false);
      onSaved();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      locked.current = false;
      setBusy(false);
    }
  }
  const opts = Object.entries(destLabels);
  const frozen = busy || uncertain;
  const customerLocked=items.some(item=>finished(item.id) && (item.customer_id || usesSelectedCustomer(item.destination)));
  const blockedInPreview=dirty ? [] : draft?.items.filter(item=>!item.ready || needsOwner(item)).map(item=>item.id);
  const title=action?'核对原提醒':memoOwnerId?'核对客户备忘':'记一笔';
  return (
    <dialog aria-label={title} ref={ref} className="crm-modal crm-intake">
      <div className="crm-modal-inner">
        <header className="crm-section-head">
          <h2>{title}</h2>
          <button className={btn} onClick={onClose} disabled={busy}>
            收起
          </button>
        </header>
        {cacheError && <p role="alert" className="crm-error">当前设备无法暂存，请在关闭前完成核对。</p>}
        {savedId && !draft && !text && !items.length && !start.item && !start.person && !multi && (
          <button className="crm-link" disabled={busy} onClick={() => void restore()}>
            恢复上次预览和回执
          </button>
        )}
        {needsAgent && <AgentStatus agent={agent}/>}
        {memoOwnerId && person && <div className="workflow-summary">
          <strong>{person.name} · {identityHint(person.id,person.phone)}</strong>
          <p>仅保存到这位客户的时间轴，不计作联络。其他客户请另写备忘。</p>
        </div>}
        {memoMismatch && <p role="alert" className="crm-error">客户或保存位置与原稿不一致，请收起后重新核对。</p>}
        {!action && !memoOwnerId && <>
        <label>
          原始输入
          <textarea
            autoFocus
            className={inputCls}
            rows={3}
            disabled={frozen || receipts.length > 0}
            placeholder="例如：这段话只记到客户时间轴；周五回电写进 iCloud 工作待办。"
            value={text}
            onChange={(e) => {
              setText(e.target.value);
              setDirty(true);
            }}
          />
        </label>
        {multi ? <p className="crm-status">已提及 {people.length} 位客户，请逐项选择归属。不同客户的电话请分别登记。</p> :
        <fieldset disabled={frozen || customerLocked}>
          <legend>关联客户（可选）</legend>
          <CustomerPicker
            person={person}
            onChange={(p) => {
              if (p?.id === person?.id) return;
              setPerson(p);
              if (!receipts.length) setPhone(p?.phone ?? '');
              setItems((rows) =>
                rows.map((x) => {
                  if (finished(x.id) || !usesSelectedCustomer(x.destination)) return x;
                  if ((x.destination === 'contact_fields' || x.destination === 'contact_note') && x.target_id) {
                    return { ...x, customer_id: p?.id, target_id: undefined, etag: undefined, body: '' };
                  }
                  return { ...x, customer_id: p?.id };
                }),
              );
              setDirty(true);
            }}
          />
        </fieldset>}
        </>}
        {items.some((i) => i.outcome) && (
          <fieldset disabled={frozen} className="crm-pair">
            <label>
              本次通话实际号码
              <input
                className={inputCls}
                value={phone}
                onChange={(e) => {
                  setPhone(e.target.value);
                  setDirty(true);
                }}
              />
            </label>
            <label>
              本次通话实际时间
              <input
                type="datetime-local"
                className={inputCls}
                value={occurred}
                onChange={(e) => {
                  setOccurred(e.target.value);
                  setDirty(true);
                }}
              />
            </label>
          </fieldset>
        )}
        {!!receipts.length && <p className="crm-status" role="status">{receiptCounts(receipts,blockedInPreview)}</p>}
        {explicit && !items.length && <p className="crm-status">没有可预览的事项。请收起后重新选择要处理的记录。</p>}
        {changedSource ? <p className="crm-status">原始输入已修改。重新整理会替换下方草稿，确认前请核对新内容。</p> :
          dirty && draft && <p className="crm-status">内容已调整，请核对各项最终原文并重新预览。</p>}
        {!dirty && draft?.model_status!=='unavailable' && draft?.question && <p className="crm-status">{draft.question}</p>}
        {!dirty && draft && (draft.model_status==='unavailable' || (needsAgent && !draft.question)) && (
          <p className="crm-error" role="alert">Agent 暂未返回有效草稿。原文已保留，请稍后重试。</p>
        )}
        {items.map((item, index) => {
          const checked = draft?.items.find((i) => i.id === item.id);
          const receipt = resultFor(item.id);
          const immutable = finished(item.id);
          const targetEntries =
            item.destination === 'icloud_calendar'
              ? source?.calendar.items.filter((e) => e.editable)
              : item.destination === 'icloud_reminder'
                ? source?.reminders.items
                : undefined;
          return (
            <section key={item.id} className="crm-intake-item">
              <div className="crm-section-head">
                <h3>
                  {index + 1}. {destLabels[item.destination]}
                </h3>
                {!action && !memoOwnerId && !immutable && (
                  <button
                    className="crm-link"
                    disabled={frozen}
                    onClick={() => {
                      setItems((rows) => rows.filter((x) => x.id !== item.id));
                      setDirty(true);
                    }}
                  >
                    移除此项
                  </button>
                )}
              </div>
              {action ? <div className="workflow-summary">
                <strong>{action.original.title}</strong>
                {action.owner && <p>{action.owner}</p>}
                <p>原计划 {plannedTime(action.original.due_at,true)} · {action.original.completed?'已完成':'未完成'}</p>
                {item.due_at!==undefined ? <p><strong>新计划 {plannedTime(item.due_at,true)}</strong> · 不修改完成状态</p> :
                  <p><strong>{item.status==='done'?'标记完成':'恢复为未完成'}</strong> · 不修改计划时间</p>}
                {action.original.notes && <details><summary>原提醒备注</summary><p className="whitespace-pre-wrap">{action.original.notes}</p></details>}
                {mismatch && !receipt && <p className="crm-error" role="alert">原提醒或关联待办已变化，请收起后刷新核对。本次未写入。</p>}
              </div> : <fieldset className="crm-fields" disabled={frozen || immutable}>
                {multi && usesSelectedCustomer(item.destination) &&
                  <label>此项关联客户
                    <select className={inputCls} value={item.customer_id ?? ''} onChange={event=>{
                      const customer_id=event.target.value || undefined;
                      const isContact=item.destination==='contact_note' || item.destination==='contact_fields';
                      update(item.id,{customer_id,...(isContact?{target_id:undefined,etag:undefined,...(item.target_id?{body:''}:{})}:{})});
                    }}>
                      <option value="">请选择此项所属客户</option>
                      {people.map(p=><option key={p.id} value={p.id}>{p.name} · {identityHint(p.id,p.phone,people.map(x=>x.id))}</option>)}
                    </select>
                  </label>}
                {!memoOwnerId && <div className="crm-pair">
                  <label>
                    写入路径
                    <select
                      value={item.destination}
                      className={inputCls}
                      onChange={(e) => {
                        const dest = e.target.value as Editable['destination'];
                        update(item.id, {
                          destination: dest,
                          contact_fields:undefined,
                          ...(dest==='contact_fields'?{body:undefined,title:undefined}:{}),
                          operation: initialOperation(dest),
                          target_id: undefined,
                          etag: undefined,
                          customer_id: usesSelectedCustomer(dest) ? person?.id : undefined,
                          ...(item.destination === 'contact_note' && item.target_id ? {body: ''} : {}),
                        });
                      }}
                    >
                      {opts.map(([k, v]) => (
                        <option value={k} key={k}>
                          {v}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label>
                    操作
                    <select
                      className={inputCls}
                      value={item.operation}
                      disabled={item.destination === 'contact_fields' || item.destination === 'contact_note'}
                      onChange={(e) =>
                        update(item.id, {
                          operation: e.target.value as Editable['operation'],
                          target_id: undefined,
                          etag: undefined,
                        })
                      }
                    >
                      <option value="create">新建</option>
                      <option value="update">更新原记录</option>
                      {item.destination === 'apple_note' && <option value="delete">移至最近删除</option>}
                    </select>
                  </label>
                </div>}
                {item.operation !== 'create' && item.destination !== 'contact_note' && item.destination !== 'contact_fields' &&
                  (targetEntries ? (
                    <label>
                      原对象
                      <select
                        className={inputCls}
                        value={item.target_id ?? ''}
                        onChange={(e) => {
                          const target = targetEntries.find((x) => x.id === e.target.value);
                          update(item.id, {
                            target_id: target?.id,
                            etag: target && 'etag' in target ? (target.etag ?? undefined) : undefined,
                          });
                        }}
                      >
                        <option value="">选择原对象</option>
                        {item.target_id && !targetEntries.some((x) => x.id === item.target_id) && (
                          <option value={item.target_id}>{checked?.target_label ?? item.target_id}</option>
                        )}
                        {targetEntries.map((x) => (
                          <option key={x.id} value={x.id}>
                            {x.title} · {'start' in x ? x.start : plannedTime(x.due_at)}
                          </option>
                        ))}
                      </select>
                    </label>
                  ) : (
                    <label>
                      原对象编号
                      <input
                        className={inputCls}
                        value={item.target_id ?? ''}
                        onChange={(e) => update(item.id, { target_id: e.target.value || undefined })}
                      />
                    </label>
                  ))}
                {!memoOwnerId && item.destination === 'crm_timeline' && (
                  <label>
                    沟通类型
                    <select
                      className={inputCls}
                      value={item.outcome ?? ''}
                      onChange={(e) =>
                        update(item.id, { outcome: (e.target.value || undefined) as Editable['outcome'] })
                      }
                    >
                      <option value="">普通客户备注</option>
                      <option value="connected">电话 · 已接通</option>
                      <option value="no_answer">电话 · 未接</option>
                      <option value="invited">电话 · 已发出邀约</option>
                      <option value="rejected">电话 · 拒绝本次</option>
                    </select>
                  </label>
                )}
                {checked?.before && (
                  <details>
                    <summary>原对象写前内容</summary>
                    {Object.entries(checked.before).map(([k, v]) => (
                      <p className="crm-note-line" key={k}>
                        {beforeLabels[k] ?? k} · {k==='due_at'?plannedTime(v,true):k==='status' && v==='open'?'未完成':k==='status' && v==='done'?'已完成':v ?? '—'}
                      </p>
                    ))}
                  </details>
                )}
                {(item.destination !== 'crm_timeline' || !item.outcome) && item.destination !== 'contact_note' && item.destination !== 'contact_fields' && (
                  <label>
                    {item.operation === 'delete' ? '待删除的标题' : '最终标题'}
                    <input
                      className={inputCls}
                      readOnly={item.operation === 'delete'}
                      maxLength={memoOwnerId ? 300 : undefined}
                      value={item.title ?? ''}
                      placeholder={item.destination === 'icloud_reminder' ? (person ? person.name + ' 具体动作' : '具体动作，有明确对象时以人名开头') : undefined}
                      onChange={(e) => update(item.id, { title: e.target.value })}
                    />
                  </label>
                )}
                {item.destination === 'icloud_calendar' && item.status === 'cancelled' && (
                  <small>在原描述首段补充取消原因和决定来源，保留之前的联络历史。</small>
                )}
                {item.destination==='contact_fields' && (<>
                  <small>按已关联的 iCloud 原卡修改。只填写本次要改的字段，填写电话时请核对完整列表。</small>
                  {(Object.keys(fieldLabels) as (keyof IntakeContactFields)[]).map(k=>(
                    <label key={k}>{fieldLabels[k]}
                      <input className={inputCls} type={k==='birthday'?'date':'text'} value={k==='phones' ? item.contact_fields?.phones?.join('，')??'' : item.contact_fields?.[k]??''}
                        onChange={e=>{
                          const fields={...item.contact_fields};
                          if(!e.target.value) delete fields[k];
                          else if(k==='phones') fields.phones=e.target.value.split(/[,，]/);
                          else fields[k]=e.target.value;
                          update(item.id,{contact_fields:fields});
                        }}/>
                      {checked?.before_contact_fields && k in checked.before_contact_fields && <small>原值 · {String(checked.before_contact_fields[k]??'空')}</small>}
                    </label>))}
                </>)}
                {item.destination!=='contact_fields' && (                <label>
                  {item.operation === 'delete' ? '待删除的正文' : '最终正文'}
                  <textarea
                    rows={memoOwnerId?8:3}
                    maxLength={memoOwnerId?16000:undefined}
                    className={inputCls}
                    placeholder={item.destination === 'contact_note' ? 'YYYY-MM-DD 交流事实，每行一条' :
                      item.destination === 'icloud_reminder' ? '填写这项待办的实际来源或背景' : undefined}
                    readOnly={item.operation === 'delete'}
                    value={item.body ?? ''}
                    onChange={(e) => update(item.id, { body: e.target.value })}
                  />
                </label>
                )}
                {item.destination === 'icloud_reminder' && (
                  <label>
                    到期日期或时刻
                    <input
                      className={inputCls}
                      placeholder="YYYY-MM-DD 或带时区的 ISO 时间"
                      value={item.due_at ?? ''}
                      onChange={(e) => update(item.id, { due_at: e.target.value || null })}
                    />
                  </label>
                )}
                {item.destination === 'icloud_calendar' && (
                  <div className="crm-pair">
                    {(['start', 'end'] as const).map((k) => (
                      <label key={k}>
                        {k === 'start' ? '开始' : '结束'}
                        <input
                          type="datetime-local"
                          className={inputCls}
                          value={timeInput(item[k])}
                          onChange={(e) =>
                            update(item.id, {
                              [k]: e.target.value ? new Date(e.target.value).toISOString() : undefined,
                            })
                          }
                        />
                      </label>
                    ))}
                  </div>
                )}
                {(item.destination === 'icloud_reminder' || item.destination === 'icloud_calendar') && (
                  <label>
                    状态
                    <select
                      className={inputCls}
                      value={item.status ?? ''}
                      onChange={(e) => update(item.id, { status: (e.target.value || undefined) as Editable['status'] })}
                    >
                      <option value="">沿用</option>
                      {item.destination === 'icloud_reminder' && <option value="open">进行中</option>}
                      {item.destination === 'icloud_reminder' && <option value="done">已完成</option>}
                      {item.destination === 'icloud_calendar' && <option value="cancelled">取消原场次</option>}
                    </select>
                  </label>
                )}
              </fieldset>}
              {item.destination==='icloud_reminder' && !receipt && !mismatch && <>
                {!action && item.due_at!==undefined && <small>计划 {plannedTime(item.due_at,true)}</small>}
                {checked?.ready && !dirty && <p className="workflow-sub">
                  {checked.linked_followup && (item.status!==undefined || item.due_at!==undefined)
                    ? '将修改 iCloud 原提醒，读回核实后更新同一条 CRM 待办的'+(item.status===undefined?'计划时间':item.due_at===undefined?'完成状态':'完成状态和计划时间')+'。'
                    : '仅修改 iCloud 提醒事项。'}
                </p>}
              </>}
              {checked && !dirty && (
                <label className="crm-check">
                  <input
                    type="checkbox"
                    disabled={mismatch || !checked.ready || !!receipt || frozen || needsOwner(item)}
                    checked={submission.includes(item.id)}
                    onChange={(e) =>
                      setSelected((ids) => (e.target.checked ? [...ids, item.id] : ids.filter((x) => x !== item.id)))
                    }
                  />
                  {mismatch?'请重新核对':receipt?.status==='blocked'?(action?'未写入，请返回核对':'修改后重新预览'):immutable?'已提交':needsOwner(item)?'需选择客户':checked.ready ? '确认此项' : action?'暂不可写':'保留草稿'} · {checked.target_label ?? destLabels[item.destination]}
                  {checked.customer_id && checked.destination==='crm_timeline' &&
                    ' · '+identityHint(checked.customer_id,[person,...people].find(p=>p?.id===checked.customer_id)?.phone)}{' '}
                  {checked.message}
                </label>
              )}
              {receipt && (
                <div role="status" className="crm-receipt">
                  {receipt.status === 'verified'
                    ? '已写入并读回'
                    : receipt.status === 'queued' ? '已确认，等待后台写入'
                    : receipt.status === 'running' ? '正在写入'
                    : receipt.status === 'needs_review'
                      ? '需要核对'
                      : '未执行'}{' '}
                  · {receipt.message || receipt.record_id}
                  {item.destination!=='crm_work_memo' && item.destination!=='crm_timeline' && <AppleLogButton id={item.id} label="本次写入记录"/>}
                  {receipt.status === 'verified' && item.customer_id && (
                    <button className="crm-link" onClick={() => onCustomer(item.customer_id!)}>
                      查看原客户
                    </button>
                  )}
                </div>
              )}
            </section>
          );
        })}
        {error && (
          <p className="crm-error" role="alert">
            {error}
          </p>
        )}
        {(uncertain || receipts.some((r) => r.status === 'needs_review')) && (
          <button className={btn} disabled={busy} onClick={() => void reconcile()}>
            核对原编号执行状态
          </button>
        )}
        <div className="crm-actions crm-modal-footer">
          {!dirty && draft && submission.some(id=>items.some(i=>i.id===id && i.destination!=='crm_work_memo' && i.destination!=='crm_timeline')) && <>
            {submission.some(id=>items.some(i=>i.id===id && (i.destination==='crm_work_memo' || i.destination==='crm_timeline'))) &&
              <small>CRM 事项确认后立即保存，iCloud 事项可交给首尔后台执行。</small>}
            <button className={btn} disabled={busy || uncertain} onClick={()=>void confirm('background')}>确认，后台写入 iCloud</button></>}
          {action && !dirty && draft && submission.length===0 && (uncertain || receipts.length>0) ? (
            <button className={btnPrimary} disabled={busy} onClick={onClose}>收起回执</button>
          ) : dirty || !draft || needsAgent ? (
            <button
              className={btnPrimary}
              disabled={frozen || !text.trim() || (needsAgent ? !agent.ready : !items.length)}
              onClick={() => void preview()}
            >
              {busy ? '正在整理…' : needsAgent ? '交给 Agent 整理' : '预览最终原文'}
            </button>
          ) : (
            <button
              className={btnPrimary}
              disabled={frozen || !submission.length}
              onClick={() => void confirm()}
            >
              {busy
                ? '核对中…'
                : uncertain
                  ? '用原编号核对'
                  : submission.length
                    ? '确认写入所选 ' + submission.length + ' 项'
                    : '无待确认事项'}
            </button>
          )}
        </div>
      </div>
    </dialog>
  );
}
