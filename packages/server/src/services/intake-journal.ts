import type {Pool,PoolClient} from 'pg';
import type {IntakePreview, IntakePreviewInput, IntakeReceipt} from '@insurance-crm/shared';
import {ConflictError,NotFoundError} from './store.js';

export interface StoredIntake {
  input: IntakePreviewInput;
  preview: IntakePreview;
}
const unavailable = () => new NotFoundError('未找到该草稿');
const changed = () => new ConflictError('草稿内容已变，请载入最新预览');
const working = (id: string): IntakeReceipt => ({ id,status:'needs_review',message:'上次执行尚未核实，请先按原对象读回，勿重复写入' });

type LogChange=(client?:PoolClient)=>Promise<unknown>;
export interface QueuedIntake {draftId:string;actorId:string;itemId:string;data:StoredIntake;}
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
  async claim(draft: string, revision: number, actor: string, item: string,
    initial:IntakeReceipt=working(item),log?:LogChange): Promise<IntakeReceipt|null> {
    if (this.pool) {
      const client=await this.pool.connect();
      try {
        await client.query('BEGIN');
        const current=await client.query('SELECT revision FROM crm_intake_drafts WHERE id=$1 AND actor_id=$2 FOR UPDATE',[draft,actor]);
        if (!current.rowCount) throw unavailable();
        if (current.rows[0].revision !== revision) throw changed();
        const saved=await client.query('INSERT INTO crm_intake_receipts(draft_id,item_id,result) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING',[draft,item,initial]);
        if (saved.rowCount && log) await log(client);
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
    try {await log?.();} catch (error) {this.receipts.delete(key);throw error;}
    return null;
  }
  /** Return only identifiers required to join a confirmed business record to its external deliveries. */
  async verifiedWorkLinks(groups: string[]): Promise<{group_id:string; destination:string; record_id:string}[]> {
    if (!groups.length) return [];
    if (this.pool) {
      const result = await this.pool.query<{group_id:string;destination:string;record_id:string}>(`
        SELECT r.draft_id AS group_id, item->>'destination' AS destination, r.result->>'record_id' AS record_id
        FROM crm_intake_receipts r JOIN crm_intake_drafts d ON d.id=r.draft_id
        CROSS JOIN LATERAL jsonb_array_elements(d.data->'preview'->'items') item
        WHERE r.draft_id=ANY($1::uuid[]) AND r.result->>'status'='verified' AND r.result->>'record_id' IS NOT NULL
          AND item->>'id'=r.item_id::text`, [groups]);
      return result.rows;
    }
    return groups.flatMap(group_id => (this.drafts.get(group_id)?.data.preview.items ?? []).flatMap(item => {
      const receipt = this.receipts.get(group_id+'/'+item.id);
      return receipt?.status==='verified' && receipt.record_id ? [{group_id,destination:item.destination,record_id:receipt.record_id}] : [];
    }));
  }
  async results(draft: string, actor: string): Promise<IntakeReceipt[]> {
    await this.read(draft,actor);
    if (this.pool) return (await this.pool.query('SELECT result FROM crm_intake_receipts WHERE draft_id=$1',[draft])).rows.map(row=>row.result);
    return [...this.receipts].filter(([k])=>k.startsWith(draft+'/')).map(([,r])=>structuredClone(r));
  }
  async listQueued(allowed:string[],limit=30):Promise<QueuedIntake[]> {
    if (this.pool) {
      const result=await this.pool.query(`SELECT r.draft_id,d.actor_id,r.item_id,d.data FROM crm_intake_receipts r
        JOIN crm_intake_drafts d ON d.id=r.draft_id WHERE r.result->>'status'='queued'
          AND EXISTS(SELECT 1 FROM jsonb_array_elements(d.data->'preview'->'items') x WHERE x->>'id'=r.item_id::text AND x->>'destination'=ANY($2::text[]))
        ORDER BY r.updated_at,r.item_id LIMIT $1`,[limit,allowed]);
      return result.rows.map(r=>({draftId:r.draft_id,actorId:r.actor_id,itemId:r.item_id,data:r.data}));
    }
    const queued:QueuedIntake[]=[];
    for (const [key,receipt] of this.receipts) {
      if (receipt.status!=='queued') continue;
      const [draftId,itemId]=key.split('/'), draft=this.drafts.get(draftId)!;
      if (!draft.data.preview.items.some(i=>i.id===itemId && allowed.includes(i.destination))) continue;
      queued.push({draftId,itemId,actorId:draft.actor,data:structuredClone(draft.data)});
      if (queued.length>=limit) break;
    }
    return queued;
  }

  async startQueued(draft:string,item:string,log?:LogChange) {
    const receipt:IntakeReceipt={...working(item),delivery_mode:'background'};
    if (this.pool) {
      const client=await this.pool.connect();
      try {
        await client.query('BEGIN');
        const result=await client.query("UPDATE crm_intake_receipts SET result=$3,updated_at=now() WHERE draft_id=$1 AND item_id=$2 AND result->>'status'='queued' RETURNING item_id",[draft,item,receipt]);
        if (result.rowCount && log) await log(client);
        await client.query('COMMIT');
        return Boolean(result.rowCount);
      } catch (e) {await client.query('ROLLBACK');throw e;} finally {client.release();}
    }
    const key=draft+'/'+item,previous=this.receipts.get(key);
    if (previous?.status!=='queued') return false;
    this.receipts.set(key,receipt);
    try {await log?.();} catch(e) {this.receipts.set(key,previous);throw e;}
    return true;
  }

  async finish(draft:string,receipt:IntakeReceipt,log?:LogChange) {
    if (this.pool) {
      const client=await this.pool.connect();
      try {
        await client.query('BEGIN');
        const result=await client.query("UPDATE crm_intake_receipts SET result=$3,updated_at=now() WHERE draft_id=$1 AND item_id=$2 AND result->>'status' <> 'verified'",[draft,receipt.id,receipt]);
        if(result.rowCount && log) await log(client);
        await client.query('COMMIT');
      } catch(e) {await client.query('ROLLBACK');throw e;} finally {client.release();}
    } else {
      const key=draft+'/'+receipt.id,previous=this.receipts.get(key);
      if (previous?.status==='verified') return;
      this.receipts.set(key,receipt);
      try {await log?.();} catch(e){if(previous)this.receipts.set(key,previous);else this.receipts.delete(key);throw e;}
    }
  }
}
