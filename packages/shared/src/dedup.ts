const ID_WEIGHTS = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2] as const;
const ID_CHECK_CHARS = '10X98765432';

export const PLACEHOLDER_NAMES = new Set([
  '微信用户',
  '客户',
  '未知',
  '匿名',
  '无',
  '测试',
  '生日祝福',
  '客户详情',
  '我的客户',
]);

export function normalizePhone(raw: string | null | undefined): string {
  const digits = String(raw ?? '').normalize('NFKC').replace(/\D/g, '');
  const international = digits.startsWith('0086') ? digits.slice(4)
    : digits.startsWith('86') && digits.length >= 12 ? digits.slice(2) : null;
  if (international !== null) {
    // A mainland landline in international notation drops the domestic trunk "0".
    return /^(?:10|2\d)\d{8}$|^[3-9]\d{9,10}$/.test(international) ? '0' + international : international;
  }
  return digits;
}

export function isValidCnMobile(phone: string | null | undefined): boolean {
  const norm = normalizePhone(phone);
  return /^1[3-9]\d{9}$/.test(norm);
}

export const PHONE_FORMAT_HINT = '请填写 11 位大陆手机号或有效座机号码，无号码可留空';

export function phoneKind(raw?: string | null): 'mobile' | 'landline' | 'missing' | 'invalid' {
  const text = raw?.normalize('NFKC').trim().replace(/[\s\-‐‑–—]/g, '') ?? '';
  if (!text) return raw?.trim() ? 'invalid' : 'missing';
  // Check the raw syntax first. Stripping arbitrary characters could turn an
  // extension, a dial command or a typo into another customer's valid number.
  if (!/^(?:\+86|0086|86)?(?:(?:\(\d{2,4}\))?\d+|\(\d{7,12}\))$/.test(text)) return 'invalid';
  const n = normalizePhone(text);
  if (isValidCnMobile(n)) return 'mobile';
  if (/^(?:0(?:10|2\d)[2-9]\d{7}|0[3-9]\d{2}[2-9]\d{6,7}|[2-9]\d{6,7})$/.test(n) &&
      !(n.length <= 8 && /^(?:\+86|0086)/.test(text))) return 'landline';
  return 'invalid';
}

export function normalizeIdNo(raw: string | null | undefined): string {
  return String(raw ?? '')
    .replace(/[\s-]/g, '')
    .toUpperCase();
}

export function validateCnIdChecksum(raw: string | null | undefined): boolean | null {
  const norm = normalizeIdNo(raw);
  if (!/^\d{17}[\dX]$/.test(norm)) return null;
  let total = 0;
  for (let i = 0; i < 17; i += 1) {
    total += Number(norm[i]) * ID_WEIGHTS[i];
  }
  return ID_CHECK_CHARS[total % 11] === norm[17];
}

export function maskIdNo(raw: string | null | undefined): string | null {
  const norm = normalizeIdNo(raw);
  if (!norm) return null;
  if (norm.includes('*')) return norm;
  if (norm.length === 18) {
    return `${norm.slice(0, 4)}**********${norm.slice(14)}`;
  }
  if (norm.length > 4) {
    return `${norm.slice(0, 2)}${'*'.repeat(norm.length - 4)}${norm.slice(-2)}`;
  }
  return '****';
}

export function normalizeName(raw: string | null | undefined): string {
  return String(raw ?? '')
    .replace(/\u3000/g, '')
    .replace(/\s+/g, '')
    .trim();
}

export function isPlaceholderName(raw: string | null | undefined): boolean {
  const name = normalizeName(raw);
  return name === '' || PLACEHOLDER_NAMES.has(name);
}

export function normalizeDate(raw: string | null | undefined): string | null {
  const text = String(raw ?? '').trim();
  if (!text) return null;
  const match = text.match(/^(\d{4})[-/.]?(\d{1,2})[-/.]?(\d{1,2})/);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}
