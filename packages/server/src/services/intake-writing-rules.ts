import {assertSafeLockscreenTitle, isValidIsoDate, stripNameCategoryPrefix, type IntakeItem} from '@insurance-crm/shared';
import {ValidationError, type CrmStore} from './store.js';

export async function checkWorkReminder(item: IntakeItem, linkedCustomerId: string | null, store: CrmStore) {
  if (linkedCustomerId && item.customer_id && linkedCustomerId !== item.customer_id) {
    throw new ValidationError('原待办与所选客户不符，请核对客户和事项');
  }
  if (item.due_at != null) {
    const day = item.due_at.slice(0, 10);
    const timed = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}.*(?:Z|[+-]\d\d:\d\d)$/.test(item.due_at);
    if (!isValidIsoDate(day) || (item.due_at !== day && (!timed || !Number.isFinite(Date.parse(item.due_at))))) {
      throw new ValidationError('提醒日期须为真实日期或含时区的时刻');
    }
  }
  // An existing reminder can be completed or rescheduled with its historical wording intact.
  if (!item.before || item.title !== item.before.title) {
    const title = item.title?.trim();
    if (!title || /[\r\n]/.test(title) || !/[\p{L}\p{N}]/u.test(title)) {
      throw new ValidationError('请用一行填写本次独立待办的具体动作');
    }
    try {
      assertSafeLockscreenTitle(title);
    } catch (error) {
      throw new ValidationError((error as Error).message);
    }
    const customerId = item.customer_id ?? linkedCustomerId;
    if (customerId) {
      const {customer} = await store.getCustomer360(customerId);
      const name = stripNameCategoryPrefix(customer.name);
      const action = title.slice(name.length);
      if (!name || !title.startsWith(name) || !/^\s+\S/.test(action) || !/[\p{L}\p{N}]/u.test(action)) {
        throw new ValidationError('请按「' + name + ' 具体动作」填写客户提醒标题');
      }
    }
  }
  if ((!item.before || item.body !== item.before.body) && !item.body?.trim()) {
    throw new ValidationError('请在提醒备注填写实际来源或背景，供到期执行时核对');
  }
}

const datedFact = /^(\d{4}-\d{2}-\d{2})[ \t]+(.+)$/;
// These are structured field assignments. A fact such as “约定见面整理保单” is valid.
const internalField = /(?:保单(?:号(?:码)?|件数|数量|金额)?|保额|保费|跟进优先级|活动标签|客户\s*(?:ID|编号)|CRM\s*(?:内部)?\s*(?:ID|编号)|customer_id)\s*[:：=]/i;
const normalizeLines = (value: string) => value.replace(/\r\n?/g, '\n');

export function appendContactFacts(original: string, proposed: string | undefined): string {
  if (!proposed?.trim()) throw new ValidationError('请填写本次追加的带日期交流事实');
  const existing = normalizeLines(original);
  const incoming = normalizeLines(proposed);
  if (incoming === existing) return original;
  // The editor can send either just new facts or the previous full preview after an edit.
  const hasOriginal = existing && incoming.startsWith(existing) &&
    (existing.endsWith('\n') || incoming[existing.length] === '\n');
  const additions = (hasOriginal ? incoming.slice(existing.length) : incoming).split('\n').map(line => line.trim()).filter(Boolean);
  const historic = existing.split('\n').map(line => line.trim());
  const known = new Set(historic);
  const fresh: string[] = [];
  for (const line of additions) {
    const match = datedFact.exec(line);
    if (!match || !isValidIsoDate(match[1])) throw new ValidationError('每条联系人交流事实须独占一行，以真实日期 YYYY-MM-DD 和空格开头');
    const fact = match[2].trim();
    if (internalField.test(fact)) throw new ValidationError('联系人交流事实不可夹带保单或 CRM 内部字段，请在 CRM 单独记录');
    const entry = match[1] + ' ' + fact;
    if (!known.has(entry)) {
      fresh.push(entry);
      known.add(entry);
    }
  }
  if (!fresh.length) return original;
  const newline = original.includes('\r\n') ? '\r\n' : '\n';
  // Insert a blank line before the first timeline entry without trimming or rewriting any old bytes.
  const requiredBreaks = !original ? 0 : historic.some(line => datedFact.test(line)) ? 1 : 2;
  const trailingBreaks = existing.match(/\n*$/)![0].length;
  return original + newline.repeat(Math.max(0, requiredBreaks - trailingBreaks)) + fresh.join(newline);
}
