import type {Pool} from 'pg';
import type {IntakePreview, IntakePreviewInput, IntakeReceipt} from '@insurance-crm/shared';
import {ConflictError,NotFoundError} from './store.js';

export interface StoredIntake {
  input: IntakePreviewInput;
  preview: IntakePreview;
}
const unavailable = () => new NotFoundError('未找到该草稿');
const changed = () => new ConflictError('草稿内容已变，请载入最新预览');
const working = (id: string): IntakeReceipt => ({ id,status:'needs_review',message:'上次执行尚未核实，请先按原对象读回，勿重复写入' });

export class IntakeJournal {
  private readonly drafts = new Map<string,{actor:string; data: StoredIntake}>();
  private readonly receipts = new Map<string,IntakeReceipt>();
  constructor(private readonly pool?: Pool) {}
  async read(id: string, actor: string): Promise<StoredIntake> {
    if (this.pool) {
      const r = await this.pool.query('SELECT data FROM crm_intake_drafts WHERE id=$1 AND actor_id=$2',[id,actor]);
      if (!r.rowCount) throw unavailable();
      return r.rows[0].data;
    }
    const row = this.drafts.get(id);
    if (!row || row.actor !== actor) throw unavailable();
    return structuredClone(row.data);
  }
  async save(data: StoredIntake, actor: string, previous?: number, observedItems:string[]=[]) {
    const { draft_id, revision } = data.preview;
    if (this.pool) {
      if (previous===undefined) {
        const inserted=await this.pool.query('INSERT INTO crm_intake_drafts(id,actor_id,revision,data) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING',[draft_id,actor,revision,data]);
        if(inserted.rowCount!==1) throw changed();
        return;
      }
      const client=await this.pool.connect();
      try {
        await client.query('BEGIN');
        const current=await client.query('SELECT revision FROM crm_intake_drafts WHERE id=$1 AND actor_id=$2 FOR UPDATE',[draft_id,actor]);
        if(current.rows[0]?.revision!==previous) throw changed();
        const newClaim=await client.query("SELECT 1 FROM crm_intake_receipts WHERE draft_id=$1 AND result->>'status'<>'blocked' AND NOT(item_id=ANY($2::uuid[])) LIMIT 1",[draft_id,observedItems]);
        if(newClaim.rowCount) throw changed();
        await client.query('UPDATE crm_intake_drafts SET data=$1,revision=$2,updated_at=now() WHERE id=$3',[data,revision,draft_id]);
        await client.query("DELETE FROM crm_intake_receipts WHERE draft_id=$1 AND result->>'status'='blocked'",[draft_id]);
        await client.query('COMMIT');
      } catch(error){await client.query('ROLLBACK');throw error;} finally {client.release();}
    } else {
      const old=this.drafts.get(draft_id);
      if (old?.data.preview.revision !== previous || (old && old.actor !== actor)) throw changed();
      if(old && [...this.receipts].some(([key,result])=>key.startsWith(draft_id+'/') &&
        result.status!=='blocked' && !observedItems.includes(result.id))) throw changed();
      this.drafts.set(draft_id,{actor,data:structuredClone(data)});
      if (old) for(const [key,r] of this.receipts) if(key.startsWith(draft_id+'/') && r.status==='blocked') this.receipts.delete(key);
    }
  }
  async claim(draft: string, revision: number, actor: string, item: string): Promise<IntakeReceipt|null> {
    const initial=working(item);
    if (this.pool) {
      const client=await this.pool.connect();
      try {
        await client.query('BEGIN');
        const current=await client.query('SELECT revision FROM crm_intake_drafts WHERE id=$1 AND actor_id=$2 FOR UPDATE',[draft,actor]);
        if (!current.rowCount) throw unavailable();
        if (current.rows[0].revision !== revision) throw changed();
        const saved=await client.query('INSERT INTO crm_intake_receipts(draft_id,item_id,result) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING',[draft,item,initial]);
        const old=saved.rowCount ? null : (await client.query('SELECT result FROM crm_intake_receipts WHERE draft_id=$1 AND item_id=$2',[draft,item])).rows[0].result;
        await client.query('COMMIT');
        return old;
      } catch (error) { await client.query('ROLLBACK');throw error; } finally {client.release();}
    }
    const current=this.drafts.get(draft);
    if (!current || current.actor!==actor) throw unavailable();
    if (current.data.preview.revision !== revision) throw changed();
    const key=draft+'/'+item, old=this.receipts.get(key);
    if (old) return old;
    this.receipts.set(key,initial);
    return null;
  }
  async results(draft: string, actor: string): Promise<IntakeReceipt[]> {
    await this.read(draft,actor);
    if (this.pool) return (await this.pool.query('SELECT result FROM crm_intake_receipts WHERE draft_id=$1',[draft])).rows.map(row=>row.result);
    return [...this.receipts].filter(([k])=>k.startsWith(draft+'/')).map(([,r])=>r);
  }
  async finish(draft: string, receipt: IntakeReceipt) {
    if (this.pool) await this.pool.query("UPDATE crm_intake_receipts SET result=$3,updated_at=now() WHERE draft_id=$1 AND item_id=$2 AND result->>'status' <> 'verified'",[draft,receipt.id,receipt]);
    else if (this.receipts.get(draft+'/'+receipt.id)?.status!=='verified') this.receipts.set(draft+'/'+receipt.id,receipt);
  }
}
