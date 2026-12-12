import type { IcloudPreviewItem } from '../api.js';

export type ContactPreviewRow = Pick<IcloudPreviewItem, 'customer_id'|'approval_hash'|'write_gate_status'>;
export const previewKey = (preset: string, query: string, offset: number) => JSON.stringify([preset,query.trim(),offset]);

// Invalidate synchronously before issuing any new request. Identity and
// sequence are both required when the user returns to the same query.
export class ContactPreview {
  private sequence = 0;
  private snapshot?: {key:string; rows:ContactPreviewRow[]; fingerprint:string};

  start() {
    this.snapshot = undefined;
    return ++this.sequence;
  }

  current(id:number) { return id === this.sequence; }

  accept(id:number, key:string, rows:ContactPreviewRow[]) {
    if (!this.current(id)) return false;
    this.snapshot = { key, rows, fingerprint: JSON.stringify(rows.map(r => [r.customer_id,r.approval_hash])) };
    return true;
  }

  consume(key:string, ids:string[]) {
    const view = this.snapshot;
    if (!view || view.key !== key || !ids.length || new Set(ids).size !== ids.length ||
        JSON.stringify(view.rows.map(r => [r.customer_id,r.approval_hash])) !== view.fingerprint) return null;
    const rows = view.rows.filter(row => ids.includes(row.customer_id));
    if (rows.length !== ids.length || rows.some(r => r.write_gate_status !== 'enabled' || !r.approval_hash)) return null;
    this.start();
    return Object.fromEntries(rows.map(r => [r.customer_id,r.approval_hash]));
  }
}

export function reminderSummary(r: {ok:boolean; pushed:number; updated:number; pulled_completed:number; errors:string[]}) {
  const counts = '新增 ' + r.pushed + '，更新 ' + r.updated + '，回拉完成 ' + r.pulled_completed;
  if (!r.ok || r.errors.length) return '提醒同步未全部完成。' + counts + '。' + (r.errors[0] ?? '请核对原提醒。');
  return '提醒同步完成。' + counts;
}
