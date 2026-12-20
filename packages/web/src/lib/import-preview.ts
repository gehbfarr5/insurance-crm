import { normalizePhone, phoneKind } from '@insurance-crm/shared';

export interface ImportLine {
  row: number;
  draft: { name: string; primary_phone: string | null; address: string | null; note: string | null };
  warnings: string[];
  blocked: boolean;
}

function splitRows(text: string): string[][] {
  const first = text.split(/\r?\n/,1)[0] ?? '';
  const delimiter = first.includes('\t') ? '\t' : first.includes(',') ? ',' : '，';
  const output: string[][] = [];
  let field = '', quoted = false, row: string[] = [];
  const push = () => { row.push(field.trim()); field = ''; };
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quoted) {
      if (c !== '"') field += c;
      else if (text[i + 1] === '"') { field += '"'; i++; }
      else quoted = false;
    } else if (c === '"' && !field.trim()) {
      quoted = true;
    } else if (c === delimiter) {
      push();
    } else if (c === '\n' || c === '\r') {
      push();
      if (row.some(Boolean)) output.push(row);
      row = [];
      if (c === '\r' && text[i + 1] === '\n') i++;
    } else field += c;
  }
  if (quoted) throw new Error('有未闭合的双引号，请检查分隔符和备注。');
  push();
  if (row.some(Boolean)) output.push(row);
  return output;
}

const columns = [
  ['姓名','客户姓名','客户','name'],
  ['电话','手机','手机号','手机号码','联系电话','电话号码','phone','primary_phone'],
  ['地址','区域','联系地址','居住地址','address'],
  ['备注','摘要','note'],
];

export function previewImport(raw: string): ImportLine[] {
  const rows = splitRows(raw.replace(/^\uFEFF/, ''));
  const header = rows[0]?.map(col => col.toLowerCase()) ?? [];
  const indices = columns.map(names => header.findIndex(name => names.includes(name)));
  const hasHeader = indices[0]! >= 0;
  if (hasHeader) {
    if (header.some((key,i) => key && !indices.includes(i))) throw new Error('表头含重复或未支持的列，请只保留姓名、电话、地址、备注。');
    rows.shift();
  } else if (indices[1]! >= 0 || header.every(v => columns.some(names => names.includes(v)))) throw new Error('首行表头中缺少「姓名」。');
  if (!rows.length) throw new Error('请粘贴至少一位客户的信息。');

  const seen = new Set<string>();
  const lines = rows.map((cells, idx) => {
    const row = idx + (hasHeader ? 2 : 1);
    const value = (index: number) => cells[hasHeader ? indices[index]! : index] ?? '';
    const name = value(0), original = value(1);
    const phone = phoneKind(original) === 'invalid' ? original : normalizePhone(original);
    const draft = { name, primary_phone:phone || null, address:value(2) || null, note:value(3) || null };
    const warnings: string[] = [];
    let blocked = false;
    if (!name) { warnings.push('缺少姓名'); blocked = true; }
    if (cells.slice(hasHeader ? header.length : 4).some(Boolean)) {warnings.push('多余列，请检查分隔符');blocked = true;}
    if (!original) warnings.push('电话待补');
    else if (phoneKind(original) === 'invalid') { warnings.push('请核对电话号码'); blocked = true; }
    const key = JSON.stringify(draft);
    if (seen.has(key)) { warnings.push('本批重复，已跳过'); blocked = true; }
    seen.add(key);
    return {row,draft,warnings,blocked};
  });
  const byPhone = new Map<string, Set<string>>();
  for (const {draft} of lines) {
    const p = draft.primary_phone;
    if (!p) continue;
    if (!byPhone.has(p)) byPhone.set(p, new Set());
    byPhone.get(p)!.add(draft.name);
  }
  for (const line of lines) {
    if ((byPhone.get(line.draft.primary_phone ?? '')?.size ?? 0) > 1) {
      line.blocked = true;
      line.warnings.push('同号不同人，需先核对');
    }
  }
  return lines;
}

export async function importBatch(lines: ImportLine[]) {
  const data = new TextEncoder().encode(JSON.stringify(lines.map(l => [l.row,l.draft])));
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', data));
  return 'crm2-' + Array.from(bytes, b => b.toString(16).padStart(2,'0')).join('');
}
