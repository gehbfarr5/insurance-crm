import { PhoneReview, usePhoneReview } from './PhoneReview.js';
import { ageFromBirthday, ageLabel, birthdayIssue, businessDay, normalizePhone, phoneKind, PHONE_FORMAT_HINT, type SharedPhone } from '@insurance-crm/shared';
import type { Customer } from '@insurance-crm/shared';
import { X } from 'lucide-react';
import { useEffect, useId, useState } from 'react';
import { useDialogControl } from '../lib/dialog.js';
import { btn, btnPrimary, inputCls, selectCls } from '../lib/ui.js';

interface Props {
  customer: Customer | null;
  open: boolean;
  onClose: () => void;
  onSave: (patch: {
    primary_phone?: string | null;
    shared_phone?: SharedPhone;
    birthday_source?: Customer['birthday_source'];
    address: string;
    birthday?: string | null;
    rapport_tag: Customer['rapport_tag'];
    crm_only: boolean;
    enqueue_kjgx_writeback: boolean;
  }) => Promise<void>;
}

export function EditCustomerDialog({ customer, open, onClose, onSave }: Props) {
  const { ref, close } = useDialogControl(open, onClose);
  const titleId = useId();
  const phoneId = useId();
  const addrId = useId();
  const bdayId = useId();
  const rapportId = useId();

  const [phone, setPhone] = useState('');
  const [address, setAddress] = useState('');
  const [birthday, setBirthday] = useState('');
  const [rapport, setRapport] = useState<Customer['rapport_tag']>('unassessed');
  const [crmOnly, setCrmOnly] = useState(false);
  const [enqueueKjgx, setEnqueueKjgx] = useState(true);
  const [confirmedBirthday, setConfirmedBirthday] = useState('');
  const [editingVersion, setEditingVersion] = useState<Customer['version']>();
  const stale = !!customer && editingVersion !== customer.version;
  const phoneChanged = phone.trim() !== (customer?.primary_phone ?? '');
  const number = normalizePhone(phone);
  const check = usePhoneReview(open && phoneChanged && number !== normalizePhone(customer?.primary_phone) ? phone : '', customer?.id);
  const phoneError = phoneChanged && phoneKind(phone) === 'invalid' ? PHONE_FORMAT_HINT : null;
  const changed = birthday !== (customer?.birthday ?? '');
  const invalidBirthday = changed && birthdayIssue(birthday);
  const years = ageFromBirthday(birthday);
  const ageConflict = changed && !invalidBirthday && years != null && customer?.age_override != null && years !== customer.age_override;
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    if (open && customer) {
      setEditingVersion(customer.version);
      setConfirmedBirthday('');
      setPhone(customer.primary_phone ?? '');
      setAddress(customer.address ?? '');
      setBirthday(customer.birthday ?? '');
      setRapport(customer.rapport_tag);
      setCrmOnly(false);
      setEnqueueKjgx(true);
      setErr(null);
    }
  }, [open, customer?.id]);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (saving || stale || phoneError || check.blocked || invalidBirthday || (ageConflict && confirmedBirthday !== birthday)) return;
    setSaving(true);
    setErr(null);
    try {
      await onSave({
        ...(phoneChanged ? { primary_phone: number || null, shared_phone: check.proof } : {}),
        address: address.trim(),
        ...(changed ? { birthday: birthday || null, birthday_source: birthday ? 'manual' as const : 'unknown' as const } : {}),
        rapport_tag: rapport,
        crm_only: crmOnly,
        enqueue_kjgx_writeback: !crmOnly && enqueueKjgx,
      });
      close();
    } catch (error) {
      if (phoneChanged) check.retry();
      setErr(error instanceof Error ? error.message : '保存失败');
    } finally {
      setSaving(false);
    }
  };

  return (
    <dialog ref={ref} aria-labelledby={titleId}>
      <form onSubmit={submit} className="space-y-4 p-5">
        <div className="flex items-center justify-between gap-3">
          <h2 id={titleId} className="text-[15px] font-semibold">
            编辑资料 · {customer?.name ?? ''}
          </h2>
          <button
            type="button"
            onClick={close}
            aria-label="关闭"
            className="grid size-8 cursor-pointer place-items-center rounded-lg text-[color:var(--muted-foreground)] hover:bg-[var(--secondary)] hover:text-[color:var(--foreground)]"
          >
            <X className="size-4" />
          </button>
        </div>

        {stale && !saving && <p role="alert" className="workflow-warn">档案已更新，本次输入仍在。请核对后重新打开资料再保存。</p>}
        <div className="space-y-3">
          <label htmlFor={phoneId} className="block space-y-1">
            <span className="text-[12px] text-[color:var(--muted-foreground)]">联系电话 · 手机或座机</span>
            <input
              id={phoneId}
              type="tel"
              autoFocus
              placeholder="无号码可留空"
              value={phone}
              onChange={(e) => setPhone(e.target.value)}
              className={`${inputCls} tnum w-full`}
            />
          </label>
          {phoneError && !check.invalid && <p role="alert" className="workflow-warn">{phoneError}</p>}
          <PhoneReview review={check}/>
          <label htmlFor={addrId} className="block space-y-1">
            <span className="text-[12px] text-[color:var(--muted-foreground)]">居住地址</span>
            <input
              id={addrId}
              type="text"
              value={address}
              onChange={(e) => setAddress(e.target.value)}
              className={`${inputCls} w-full`}
            />
          </label>
          <div className="grid grid-cols-2 gap-3">
            <label htmlFor={bdayId} className="block space-y-1">
              <span className="text-[12px] text-[color:var(--muted-foreground)]">出生日期</span>
              <input
                id={bdayId}
                type="date"
                value={birthday} max={businessDay(new Date())} min="1900-01-01"
                onChange={(e) => { setConfirmedBirthday(''); setBirthday(e.target.value); }}
                className={`${inputCls} tnum w-full`}
              />
            </label>
            <label htmlFor={rapportId} className="block space-y-1">
              <span className="text-[12px] text-[color:var(--muted-foreground)]">沟通体感</span>
              <select
                id={rapportId}
                value={rapport}
                onChange={(e) => setRapport(e.target.value as Customer['rapport_tag'])}
                className={`${selectCls} w-full`}
              >
                <option value="friendly">沟通顺畅</option>
                <option value="neutral">中性待观察</option>
                <option value="cautious">需留心</option>
                <option value="paused">暂缓</option>
                <option value="unassessed">未评估</option>
              </select>
            </label>
          </div>
          {invalidBirthday ? <p role="alert" className="workflow-warn">{invalidBirthday}</p>
            : ageConflict ? <div className="crm-phone-review">
              <strong>按生日为 {years} 周岁，与手填估龄 {customer.age_override} 岁不一致</strong>
              <label><input type="checkbox" checked={confirmedBirthday === birthday}
                onChange={e => setConfirmedBirthday(e.target.checked ? birthday : '')}/> 生日已核实，按周岁筛选并保留原估龄</label>
              <button type="button" className="crm-link" onClick={() => setBirthday(customer.birthday ?? '')}>暂不改生日</button>
            </div> : customer && <small>{ageLabel({birthday, age_override:customer.age_override})}
              {years != null && customer.age_override != null && ' · 原估龄 '+customer.age_override+' 岁仅供核对'}</small>}
          <label className="flex cursor-pointer items-center gap-2 pt-1 text-[12.5px]">
            <input type="checkbox" checked={crmOnly} onChange={e => setCrmOnly(e.target.checked)} className="size-3.5 accent-[var(--primary)]"/>
            本次仅保存到 CRM
          </label>
          <label className="flex cursor-pointer items-center gap-2 pt-1 text-[12.5px]">
            <input
              type="checkbox"
              disabled={crmOnly}
              checked={!crmOnly && enqueueKjgx}
              onChange={(e) => setEnqueueKjgx(e.target.checked)}
              className="size-3.5 accent-[var(--primary)]"
            />
            <span>同步生成科技个险回写任务</span>
          </label>
          {err && <p className="text-[12.5px] text-[color:var(--error)]">{err}</p>}
        </div>

        <div className="flex items-center justify-end gap-2 pt-1">
          <button type="button" onClick={close} className={btn}>
            取消
          </button>
          <button type="submit" disabled={saving || stale || !!phoneError || check.blocked || !!invalidBirthday || (ageConflict && confirmedBirthday !== birthday)} className={btnPrimary}>
            {saving ? '保存中…' : '保存'}
          </button>
        </div>
      </form>
    </dialog>
  );
}
