// The CRM id belongs to the profile. Phone, name and address may be shared or change.
export function customerNumber(id: string, peers: Iterable<string> = []) {
  const others = [...peers].filter(x => x && x !== id);
  let chars = 6;
  while (chars < id.length && others.some(x => x.endsWith(id.slice(-chars)))) chars++;
  return '编号 ' + id.slice(-chars);
}

export function identityHint(id?: string | null, phone?: string | null, peers?: Iterable<string>) {
  const suffix = phone?.replace(/\D/g, '').slice(-4);
  return [suffix?.length === 4 ? '尾号 ' + suffix : '', id ? customerNumber(id, peers) : ''].filter(Boolean).join(' · ') || '身份待核对';
}

// Keep only complete administrative-area tokens, never part of a house number.
export function areaHint(address?: string | null) {
  const text = address?.trim();
  const area = text?.match(/^([\p{Script=Han}]{1,8}?(?:省|市|自治区|自治州|区|县|旗))/u)?.[1];
  return area && text && text.length > area.length ? area + '…' : '';
}
