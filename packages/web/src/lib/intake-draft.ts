import type { IntakeItem, IntakeItemInput, IntakePreview, IntakeReceipt } from '@insurance-crm/shared';
import type { Provider } from '../components/ProviderChoice.js';

export function draftFields(provider: Provider, items: IntakeItemInput[]) {
  return {
    ...(provider === 'manual' ? {} : {provider}),
    ...(items.length || provider === 'manual' ? {items} : {}),
  };
}

export function receiptCounts(rows: IntakeReceipt[], blockedInPreview: string[] = []) {
  const labels: [IntakeReceipt['status'], string][] = [
    ['verified', '已写入'], ['queued', '已排队'], ['running', '处理中'], ['blocked', '需补充'], ['needs_review', '待核对'],
  ];
  return labels.map(([key, label]) => {
    const unseen = key === 'blocked' ? blockedInPreview.filter(id => !rows.some(row=>row.id===id)).length : 0;
    const count = rows.filter(row => row.status === key).length + unseen;
    return count ? label + ' ' + count + ' 项' : '';
  }).filter(Boolean).join('，');
}

export function confirmedReceipts(
  selected: string[], previous: IntakeReceipt[], response: {items: IntakeReceipt[]},
): IntakeReceipt[] {
  const rows = response?.items;
  if (!Array.isArray(rows) || rows.length !== selected.length ||
      !selected.every(id => rows.some(row => row.id === id &&
        ['verified','queued','running','blocked','needs_review'].includes(row.status)))) {
    throw new Error('部分事项缺少回执。');
  }
  return [...previous.filter(old => !selected.includes(old.id)), ...rows];
}

export function isFinalOrOutstanding(receipts: IntakeReceipt[], id: string) {
  return receipts.some(row => row.id === id && row.status !== 'blocked');
}

export function readyIds(draft: Pick<IntakePreview,'items'>, receipts: IntakeReceipt[]) {
  return draft.items.filter(item => item.ready && !receipts.some(row => row.id === item.id)).map(item => item.id);
}

export function confirmIds(draft: IntakePreview, selected: string[], receipts: IntakeReceipt[]) {
  const ready = readyIds(draft, receipts);
  return [...new Set(selected.filter(id => ready.includes(id)))];
}

export function cleanItem(item: IntakeItem): IntakeItemInput & { id: string } {
  const {ready: _ready, message: _message, before: _before, target_label: _label, before_contact_fields: _original,
    calendar_uid: _calendar, contact_uid: _contact, note_scope: _scope, ...fields} = item;
  return fields;
}

export function looksLikeWriteIntent(text: string) {
  const s = text.trim();
  if (!s || /^(查|找|搜|看|筛|列出|有哪些|有没有|多少|帮我查|帮我筛)/.test(s)) return false;
  // Anything outside explicit read requests in the composer belongs in the editable draft.
  // In particular, never send an unclear customer note to the separate query model.
  return !/(有哪些日程|有哪些安排|有什么安排|有什么日程|哪些客户|有空吗|有时间吗|多少人|多少位)[？?。]?$/.test(s);
}

export const TEXT_LIMIT=16000;
export function composeText(raw: string, files: Array<{name:string;textExcerpt?:string}>, names: string[]){
  return [
    names.length ? '关联客户：'+names.join('、') : '',
    raw.trim(), ...files.filter(f => f.textExcerpt).map(f => '附件《'+f.name+'》内容：\n'+f.textExcerpt),
  ].filter(Boolean).join('\n');
}
