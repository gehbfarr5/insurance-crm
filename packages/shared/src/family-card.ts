import { z } from 'zod';
import { isPlaceholderName, isValidCnMobile, normalizeIdNo, normalizePhone, validateCnIdChecksum } from './dedup.js';
import { isValidIsoDate, validateIdGenderMatch } from './v14-sync-rules.js';

export const FAMILY_CARD_MAX_BYTES = 2 * 1024 * 1024;
export const FAMILY_CARD_MAX_SIDE = 4096;
export const familyCardFields = z.object({
  name: z.string().trim().max(64),
  gender: z.enum(['男', '女', '未知']),
  mobile: z.string().trim().max(32),
  identity_number: z.string().trim().max(32),
  birthday: z.string().trim().max(10),
  address: z.string().trim().max(300),
}).strict();
export type FamilyCardFields = z.infer<typeof familyCardFields>;

export function normalizeFamilyCard(fields: FamilyCardFields): FamilyCardFields {
  return {
    ...fields, name: fields.name.trim(), address: fields.address.trim(), birthday: fields.birthday.trim(),
    mobile: normalizePhone(fields.mobile), identity_number: normalizeIdNo(fields.identity_number),
  };
}

// The birth segment is used for consistency checks only. Never derive a blank field.
export function familyCardIssues(fields: FamilyCardFields): string[] {
  const issues: string[] = [];
  const parsed = familyCardFields.safeParse(fields);
  if (!parsed.success) return ['请检查家庭卡的字段格式及长度。'];
  const raw = parsed.data;
  const { name, mobile, gender, birthday, identity_number: id, address } = normalizeFamilyCard(raw);
  const today = new Intl.DateTimeFormat('sv-SE', {timeZone:'Asia/Shanghai'}).format(new Date());
  if (isPlaceholderName(name) || (name.match(/\p{L}/gu)?.length ?? 0) < 2 || !/^[\p{L}·. '’-]+$/u.test(name)) issues.push('请核对左上方主客户的真实姓名。');
  if (!/^(?:\+?86|0086)?1[3-9]\d{9}$/.test(raw.mobile.replace(/[\s-]/g, '')) || !isValidCnMobile(mobile)) {
    issues.push('请补齐主客户的 11 位手机号码。');
  }
  if (birthday && (!isValidIsoDate(birthday) || birthday.startsWith('0000') || birthday > today)) issues.push('请核对卡面手写生日，未填写请留空。');
  if (raw.identity_number) {
    const date = id.slice(6,10) + '-' + id.slice(10,12) + '-' + id.slice(12,14);
    if (!validateCnIdChecksum(id) || !isValidIsoDate(date) || date.startsWith('0000') || date > today || id[0] === '0') {
      issues.push('身份证号校验未通过，请对照原卡核实。');
    } else {
      if (!validateIdGenderMatch(gender, id).ok) issues.push('性别勾选与身份证不一致，请核对。');
      if (birthday && birthday !== date) issues.push('手写生日与身份证不一致，请核对。');
    }
  }
  if (/[\u0000-\u001f\u007f]/.test(address) || /\d{17}[\dX]/i.test(address.replace(/[\s-]/g, ''))) {
    issues.push('请只填写常住地址，不要夹带证件或其他资料。');
  }
  return issues;
}
