import { normalizePhone, phoneKind, PHONE_FORMAT_HINT, type PhoneOwner, type SharedPhone } from '@insurance-crm/shared';
import { useEffect, useState } from 'react';
import { req } from '../api.js';
import { customerNumber } from '../lib/customer-identity.js';
import { btn } from '../lib/ui.js';

export async function phoneOwners(phone: string, signal?: AbortSignal) {
  const { owners } = await req<{ owners: PhoneOwner[] }>('api/v1/customers/phone-review',
    { method: 'POST', body: JSON.stringify({ phone }), signal });
  return owners;
}

export function usePhoneReview(raw: string, selectedId?: string, call = false) {
  const phone = normalizePhone(raw);
  const invalid = phoneKind(raw) === 'invalid';
  const [result, setResult] = useState<{ key: string; owners?: PhoneOwner[]; error?: string }>();
  const [attempt, setAttempt] = useState(0);
  const key = JSON.stringify([phone, selectedId, call, attempt]);
  const [accepted, setAccepted] = useState('');
  useEffect(() => {
    setAccepted('');
    setResult(undefined);
    if (!phone || invalid) return;
    const ctrl = new AbortController();
    const timer = setTimeout(() => {
      void phoneOwners(phone, ctrl.signal).then(owners => {
        if (!ctrl.signal.aborted) setResult({ key, owners });
      }).catch(error => {
        if (!ctrl.signal.aborted) setResult({ key, error: error instanceof Error ? error.message : '号码核对失败' });
      });
    }, call ? 0 : 240);
    return () => { clearTimeout(timer); ctrl.abort(); };
  }, [phone, invalid, key, call]);
  const current = result?.key === key ? result : undefined;
  const owners = current?.owners?.filter(c => call || c.id !== selectedId) ?? [];
  const loading = !!phone && !invalid && !current;
  const shared = owners.length > (call ? 1 : 0);
  const error = invalid ? PHONE_FORMAT_HINT : current?.error ||
    (call && current?.owners && !owners.some(c => c.id === selectedId) ? '档案号码已变化，请刷新并重新核对。' : '');
  const approved = shared && accepted === key;
  const proof: SharedPhone | undefined = approved ? { phone, owner_ids: owners.map(c => c.id) } : undefined;
  return { loading, error, owners, shared, approved, proof, selectedId, call, invalid,
    blocked: !!(error || loading || (shared && !approved)), approve: (v: boolean) => setAccepted(v ? key : ''),
    retry: () => setAttempt(x => x + 1) };
}

export function PhoneReview({ review }: { review: ReturnType<typeof usePhoneReview> }) {
  const { loading, error, owners, shared, approved, call, selectedId } = review;
  if (loading) return <small role="status">正在核对号码归属…</small>;
  if (error) return <p role="alert" className="workflow-warn">{error}
    {!review.invalid && <button className={btn} type="button" onClick={review.retry}>重新核对</button>}</p>;
  if (!shared) return null;
  const ids = owners.map(c => c.id);
  return <div className="crm-phone-review">
    <strong>{call ? '多人共用此号，请先核对本次通话对象' : '这个号码已在其他档案中'}</strong>
    {owners.map(c => <p key={c.id}>{c.name} · {customerNumber(c.id, ids)}{selectedId === c.id && '（本次对象）'}</p>)}
    <label><input type="checkbox" checked={approved} onChange={e => review.approve(e.target.checked)}/>
      {call ? '已核对共用号码，只记到本次选中的客户' : '已核实是不同客户，登记为家庭共用号码'}</label>
  </div>;
}
