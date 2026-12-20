import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { createDbClient } from '../db/client.js';
import { migrateCrmDatabase } from '../db/migrate.js';
import { IdVault } from '../crypto/id-vault.js';
import { queryDesk, querySavedDesk, type DeskReader } from '../services/desk.js';
import { RecentWorkService } from '../services/recent-work.js';
import { PostgresStore } from '../services/store.js';

const database = process.env.CRM_SCREENING_TEST_DATABASE;

describe.skipIf(!database)('PostgreSQL screening snapshots', () => {
  it('T12 persists phone marks without a text search, retaining the baseline across retries and restarts',async()=>{
    const {db,pool}=createDbClient(database!);
    const vault=new IdVault('66'.repeat(32),'22'.repeat(32));
    const store=new PostgresStore(db,vault);
    const work=new RecentWorkService(store,pool);
    const id=randomUUID(), actor='human_fixture';
    const filters={address_query:'原名单'+id};
    try {
      await migrateCrmDatabase(pool);
      await pool.query(`INSERT INTO customers(name,address,primary_phone,total_premium) VALUES
        ('合成甲',$1,'10000000001',2),('合成乙',$1,'10000000002',1)`,[filters.address_query]);
      const list=await queryDesk(store,filters);
      expect(list.total).toBe(2);
      const input={id,name:'双人名单',filters,selection_key:list.selection_key!};
      await work.save(input,actor);
      const restarted=new RecentWorkService(store,pool);
      const saved=await restarted.snapshot(id,actor);
      expect(saved.phone_marks).toEqual(list.items.map(c=>vault.screeningPhoneMark(c)));
      await pool.query("UPDATE customers SET primary_phone='10000000003' WHERE id=$1",[saved.customer_ids[0]]);
      await pool.query("UPDATE customers SET primary_phone='100-0000-0002' WHERE id=$1",[saved.customer_ids[1]]);
      await restarted.save(input,actor);
      const retry=await restarted.snapshot(id,actor);
      expect(retry.phone_marks).toEqual(saved.phone_marks);
      const page=await querySavedDesk(store,retry.customer_ids,0,50,{phoneMarks:retry.phone_marks,originalPage:true});
      expect(page.items.map(c=>c.phone_review)).toEqual(['changed',undefined]);
      await pool.query('UPDATE crm_saved_screenings SET phone_marks=NULL WHERE id=$1',[id]);
      const legacy=await restarted.snapshot(id,actor);
      const oldPage=await querySavedDesk(store,legacy.customer_ids,0,50,{phoneMarks:legacy.phone_marks,originalPage:true});
      expect(oldPage.items.map(c=>c.phone_review)).toEqual(['unknown','unknown']);
    } finally {
      await pool.query('DELETE FROM crm_saved_screenings WHERE id=$1',[id]);
      await pool.query('DELETE FROM customers WHERE address=$1',[filters.address_query]);
      await pool.end();
    }
  });

  it('saves every matching customer exactly once across tied pages and reads only the matching profiles', async () => {
    const { db, pool } = createDbClient(database!);
    const vault = new IdVault('66'.repeat(32), '22'.repeat(32));
    const decrypt = vi.spyOn(vault, 'decrypt');
    const store = new PostgresStore(db, vault);
    const work = new RecentWorkService(store, pool);
    const id = randomUUID();
    const name = '合成筛客' + id;
    try {
      await migrateCrmDatabase(pool);
      const {rows} = await pool.query<{id:string}>(
        `INSERT INTO customers(name,total_premium,id_no_encrypted,address)
         SELECT $1,100,$2::bytea,CASE WHEN n=1 THEN '只取一条' END FROM generate_series(1,2400) n RETURNING id`, [name,vault.encrypt('110100197001010016')]);
      const ids = rows.map(row => row.id).sort();
      const slice = await queryDesk(store, {query:name, offset:490, limit:40});
      expect(slice.total).toBe(2400);
      expect(slice.items.map(c => c.id)).toEqual(ids.slice(490,530));

      expect(decrypt).toHaveBeenCalledTimes(40);

      const input = { id, name, selection_key:slice.selection_key!, filters:{query:name} };
      expect((await work.save(input,'human_fixture')).count).toBe(2400);
      expect(decrypt).toHaveBeenCalledTimes(40);
      const saved = await work.snapshot(id,'human_fixture');
      expect(saved.customer_ids).toEqual(ids);
      const query = {query:name, address_query:'只取一条'};
      expect(await store.withDeskSnapshot(reader => reader.candidates(query, new Date()))).toHaveLength(1);
      expect((await queryDesk(store, query)).total).toBe(1);

      await pool.query('UPDATE customers SET status=$1 WHERE id=$2',['archived',ids[490]]);
      const reopened = await querySavedDesk(store, saved.customer_ids, 490, 40);
      expect(reopened.total).toBe(2399);
      expect(reopened.items.map(c => c.id)).toEqual(ids.slice(491,531));

    } finally {
      await pool.query('DELETE FROM crm_saved_screenings WHERE id=$1',[id]);
      await pool.query('DELETE FROM customers WHERE name=$1',[name]);
      await pool.end();
    }
  });

  it('keeps page fields, phone filters and counts consistent during a concurrent committed edit', async () => {
    const { db, pool } = createDbClient(database!);
    const vault = new IdVault('66'.repeat(32), '22'.repeat(32));
    const id = randomUUID();
    const name = '一致读取' + id;
    try {
      await migrateCrmDatabase(pool);
      await pool.query(`INSERT INTO customers(id,name,primary_phone,manual_summary) VALUES($1,$2,'13900000042','ÉCOLE%_')`, [id,name]);

      // Commit on a second connection between the shortlist and the phone/page queries.
      const concurrentStore = new class extends PostgresStore {
        override withDeskSnapshot<T>(read: (reader: DeskReader) => Promise<T>) {
          return super.withDeskSnapshot(reader => read({
            ...reader,
            candidates: async (q,now) => {
              const initial = await reader.candidates(q,now);
              await pool.query('UPDATE customers SET address=$1 WHERE id=$2',['新地址',id]);
              await pool.query(`INSERT INTO interactions(customer_id,channel,outcome,summary,recorded_by_actor)
                VALUES ($1,'phone','invited','合成电话','human_fixture')`,[id]);
              return initial;
            },
          }));
        }
      }(db,vault);

      const q = {query:name, call_filter:'never_called'};
      const during = await queryDesk(concurrentStore,q);
      expect(during.view_counts?.all).toBe(1);
      expect(during.items).toMatchObject([{id,address:null,call_count:0}]);

      const store = new PostgresStore(db,vault);
      expect((await queryDesk(store,q)).total).toBe(0);
      const after = await queryDesk(store,{query:'école%_',call_filter:'invited',address_query:'新地址'});
      expect(after.items).toEqual(expect.arrayContaining([expect.objectContaining({id,address:'新地址',call_count:1,last_call_outcome:'invited'})]));
      const phone = await queryDesk(store,{query:'139-0000-0042', address_query:'新地址'});
      expect(phone.items.map(c => c.id)).toContain(id);

      await pool.query("UPDATE customers SET birthday=date '2000-02-29' WHERE id=$1", [id]);
      const onBoundary = (date: Date, age: number) => store.withDeskSnapshot(reader =>
        reader.candidates({query:name, min_age:age, max_age:age}, date));
      expect(await onBoundary(new Date(2025,1,28),24)).toHaveLength(1);
      expect(await onBoundary(new Date(2025,1,28),25)).toHaveLength(0);
      expect(await onBoundary(new Date(2025,2,1),25)).toHaveLength(1);
    } finally {
      await pool.query('DELETE FROM customers WHERE id=$1',[id]);
      await pool.end();
    }
  });
  it('preserves age overrides, the inclusive seven-day exclusion and literal text and phone ordering', async () => {
    const { db, pool } = createDbClient(database!);
    const store = new PostgresStore(db, new IdVault('66'.repeat(32), '22'.repeat(32)));
    const name = '条件核验' + randomUUID();
    const [boundary, older, untouched] = [randomUUID(), randomUUID(), randomUUID()];
    const now = new Date('2026-12-02T15:00:00Z');
    const [firstCall, lastCall] = [randomUUID(), randomUUID()].sort();
    try {
      await migrateCrmDatabase(pool);
      await pool.query(`INSERT INTO customers(id,name,birthday,age_override,manual_summary,address) VALUES
        ($1,$4,'2000-02-29',70,'ÉCOLE%_',$4), ($2,$4,'2000-02-29',null,'ÉCOLEX1',$4), ($3,$4,null,null,null,$4)`,
      [boundary,older,untouched,name]);
      await pool.query(`INSERT INTO interactions(id,customer_id,occurred_at,channel,outcome,summary,recorded_by_actor) VALUES
        ($1,$3,'2026-11-25T15:00:00Z','phone','rejected','同秒首条','fixture'),
        ($2,$3,'2026-11-25T15:00:00Z','phone','invited','同秒末条','fixture'),
        (gen_random_uuid(),$4,'2026-11-25T14:59:59.999Z','phone','connected','超过七天','fixture')`,
      [firstCall,lastCall,boundary,older]);
      const eligible = (query: Parameters<DeskReader['candidates']>[0]) =>
        store.withDeskSnapshot(async reader => (await reader.candidates({query:name, ...query}, now)).map(row => row.id).sort());
      expect(await eligible({min_age:70,max_age:70})).toEqual([]);
      expect(await eligible({min_age:26,max_age:26})).toEqual([boundary,older].sort());
      expect(await eligible({call_filter:'exclude_7d'})).toEqual([older,untouched].sort());
      expect(await eligible({call_filter:'never_called'})).toEqual([untouched]);
      expect(await eligible({call_filter:'invited'})).toEqual([boundary]);
      expect(await eligible({call_filter:'exclude_rejected'})).toEqual([older,untouched].sort());

      const page = await queryDesk(store,{query:'école%_',address_query:name});
      expect(page.items).toMatchObject([{id:boundary,age:26,call_count:2,last_call_outcome:'invited',
        last_call_summary:'同秒末条',ever_invited:true,ever_rejected:true}]);
    } finally {
      await pool.query('DELETE FROM customers WHERE name=$1',[name]);
      await pool.end();
    }
  });

});
