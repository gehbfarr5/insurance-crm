import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createDbClient } from '../db/client.js';
import { migrateCrmDatabase } from '../db/migrate.js';
import { IdVault } from '../crypto/id-vault.js';
import { ConflictError, InMemoryDemoStore, PostgresStore, type CrmStore } from '../services/store.js';

const database = process.env.CRM_IMPORT_TEST_DATABASE;
const actor = { actorType: 'human', actorId: 'fixture-review' } as const;
const vault = () => new IdVault('11'.repeat(32), '22'.repeat(32));
const memory = () => new InMemoryDemoStore(vault());
const make = async (store: CrmStore, phone?: string) => {
  const res = await store.createCustomer({name:'合成核对'+randomUUID(),primary_phone:phone,source_type:'manual'},actor);
  if (!res.created) throw new Error('Test fixture creation failed');
  return res.customer;
};
async function reviewFields(store:CrmStore) {
  const c = await make(store);
  const add = (field_name:string, crm_value:unknown, remote_value:unknown) => store.createConflict({
    entity_type:'customer',entity_id:c.id,source_system:'icloud_contact',field_name,base_value:null,crm_value,remote_value,
    remote_etag:'sample',status:'open',
  });
  const apply = async(field:string,before:unknown,after:unknown) => {
    const cf = await add(field,before,after);
    return store.resolveConflict(cf.id,{resolution:'take_remote'},actor);
  };
  await apply('phones',[],['+86 13800000001','13800000002']);
  await apply('company',null,'合成单位');
  await apply('birthday',null,'1992-02-29');
  await apply('address',null,'合成地址');
  const current = (await store.getCustomer360(c.id)).customer;
  expect(current).toMatchObject({company_or_occupation:'合成单位',birthday:'1992-02-29',address:'合成地址',
    primary_phone:'13800000001',phones:[{value:'13800000001',is_primary:true},{value:'13800000002',is_primary:false}]});
  await expect(apply('address',null,'不应覆盖')).rejects.toBeInstanceOf(ConflictError);
  await expect(apply('birthday',current.birthday,'--12-22')).rejects.toThrow();
  await expect(apply('carddav_etag','v1','v2')).rejects.toThrow();
  expect((await store.getCustomer360(c.id)).open_conflicts).toHaveLength(3);
}
async function testMerge(a:CrmStore,b:CrmStore) {
  const phone = '139'+String(Math.floor(Math.random()*1e8)).padStart(8,'0');
  const c = await make(a,phone);
  const draft = await a.stageImportDraft({source_kind:'excel_upload',
    normalized_draft:{name:c.name,primary_phone:phone,note:'只出现一次的模拟备注'}},actor);
  const results = await Promise.allSettled([a.commitStaging(draft.id,actor),b.commitStaging(draft.id,actor)]);
  expect(results.some(r=>r.status==='fulfilled')).toBe(true);
  for (const result of results) if (result.status === 'rejected') expect(result.reason).toBeInstanceOf(ConflictError);
  expect((await b.commitStaging(draft.id,actor)).customer.id).toBe(c.id);
  await expect(b.rejectStaging(draft.id,actor)).rejects.toBeInstanceOf(ConflictError);
  const detail=(await a.getCustomer360(c.id));
  expect(detail.interactions.filter(i=>i.summary==='只出现一次的模拟备注')).toHaveLength(1);
  const ambiguous=await a.stageImportDraft({source_kind:'excel_upload',
    normalized_draft:{name:'另一个人',primary_phone:phone,note:'不应写入'}},actor);
  await expect(a.commitStaging(ambiguous.id,actor)).rejects.toBeInstanceOf(ConflictError);
}

async function batchReplay(a:CrmStore,b:CrmStore) {
  const input={source_kind:'excel_upload' as const,batch_id:'crm2-'+randomUUID(),source_ref:'crm2:row:5',
    normalized_draft:{name:'合成无号客户'+randomUUID()}};
  const both=await Promise.all([a.stageImportDraft(input,actor),b.stageImportDraft(input,actor)]);
  expect(both[1].id).toBe(both[0].id);
  await a.rejectStaging(both[0].id,actor);
  expect((await b.stageImportDraft(input,actor)).status).toBe('rejected');
  await expect(b.stageImportDraft({...input,normalized_draft:{name:'另一个人'}},actor)).rejects.toBeInstanceOf(ConflictError);
}
it('reuses pasted rows across retries and does not revive a rejected batch',async()=>{
  const store=memory();
  await batchReplay(store,store);
});
it('flags same names and ambiguous secondary phone matches before committing',async()=>{
  const store=memory();
  const a=await make(store,'13800000891'),b=await make(store,'13800000892');
  await store.updateCustomer(a.id,{expected_version:a.version,shared_phone:{phone:b.primary_phone!,owner_ids:[b.id]},
    phones:[{value:b.primary_phone!,is_primary:false,label:'mobile'}],crm_only:true},actor);
  const ambiguous=await store.stageImportDraft({source_kind:'excel_upload',
    normalized_draft:{name:b.name,primary_phone:b.primary_phone}},actor);
  expect(ambiguous.match_reason).toBe('ambiguous_phone');
  await expect(store.commitStaging(ambiguous.id,actor)).rejects.toBeInstanceOf(ConflictError);
  const similar=await store.stageImportDraft({source_kind:'excel_upload',normalized_draft:{name:a.name}},actor);
  expect(similar.match_reason).toBe('name_review');
  expect(similar.matched_customer_id).toBeNull();
});

it('maps all native fields, leaves invalid or stale conflicts open',async()=>reviewFields(memory()));
it('merges one note only and requires the matching identity to stay the same',async()=>{
  const store=memory();
  await testMerge(store,store);
});

it('records the observed remote baseline without claiming a local decision has been written remotely',async()=>{
  const store=memory(), c=await make(store);
  await store.upsertExternalLink({customer_id:c.id,system:'icloud_contact',external_id:randomUUID(),
    secondary_key:null,remote_etag:'e0',last_synced_hash:null,last_synced_payload:{address:'原地址'},
    sync_status:'conflict',last_synced_at:null});
  const cf=await store.createConflict({entity_id:c.id,entity_type:'customer',source_system:'icloud_contact',
    field_name:'address',base_value:'原地址',crm_value:null,remote_value:'新地址',remote_etag:'e1',status:'open'});
  await store.resolveConflict(cf.id,{resolution:'keep_crm'},actor);
  const result=await store.getCustomer360(c.id);
  expect(result.customer.address).toBeNull();
  expect(result.external_links[0]).toMatchObject({remote_etag:'e1',sync_status:'pending_push',last_synced_payload:{address:'新地址'}});
});

it('keeps earlier local decisions pending after taking a second field from iCloud',async()=>{
  const store=memory(), c=await make(store);
  await store.upsertExternalLink({customer_id:c.id,system:'icloud_contact',external_id:randomUUID(),
    secondary_key:null,remote_etag:'e0',last_synced_hash:null,last_synced_payload:{address:'旧址',company:'旧单位'},
    sync_status:'conflict',last_synced_at:null});
  const base={entity_id:c.id,entity_type:'customer',source_system:'icloud_contact',
    crm_value:null,remote_etag:'e1',status:'open'} as const;
  const home=await store.createConflict({...base,field_name:'address',base_value:'旧址',remote_value:'新址'});
  const work=await store.createConflict({...base,field_name:'company',base_value:'旧单位',remote_value:'新单位'});
  await store.resolveConflict(home.id,{resolution:'keep_crm'},actor);
  expect((await store.getCustomer360(c.id)).external_links[0]?.sync_status).toBe('conflict');
  await store.resolveConflict(work.id,{resolution:'take_remote'},actor);
  const result=await store.getCustomer360(c.id);
  expect(result.customer).toMatchObject({address:null,company_or_occupation:'新单位'});
  expect(result.external_links[0]?.sync_status).toBe('pending_push');
});

describe.skipIf(!database)('PG16 concurrent import decisions and conflict mapping',()=>{
  it('serializes two pools, replays final records, rolls back a failed import audit and rejects stale decisions',async()=>{
    const ca=createDbClient(database!),cb=createDbClient(database!);
    const a=new PostgresStore(ca.db,vault()),b=new PostgresStore(cb.db,vault());
    try {
      await migrateCrmDatabase(ca.pool);
      await batchReplay(a,b);
      await reviewFields(a);
      await testMerge(a,b);
      const name='合成草稿'+randomUUID();
      const draft=await a.stageImportDraft({source_kind:'excel_upload',normalized_draft:{name,note:'额外资料'}},actor);
      const constraint='fixture_import_'+draft.id.replaceAll('-','');
      await ca.pool.query(`ALTER TABLE audit_logs ADD CONSTRAINT ${constraint} CHECK (entity_id <> '${draft.id}'::uuid) NOT VALID`);
      try {
        await expect(a.commitStaging(draft.id,actor)).rejects.toThrow();
        expect((await b.searchCustomers({query:name})).total).toBe(0);
        expect((await b.listStaging('pending_review')).some(row=>row.id===draft.id)).toBe(true);
      } finally {
        await ca.pool.query(`ALTER TABLE audit_logs DROP CONSTRAINT ${constraint}`);
      }
      const both=await Promise.all([a.commitStaging(draft.id,actor),b.commitStaging(draft.id,actor)]);
      expect(both[0].customer.id).toBe(both[1].customer.id);
      expect((await a.searchCustomers({query:name})).total).toBe(1);
      const conflict=await a.createConflict({entity_id:both[0].customer.id,entity_type:'customer',source_system:'icloud_contact',
        field_name:'address',base_value:null,crm_value:null,remote_value:'另一地址',remote_etag:'e1',status:'open'});
      const results=await Promise.allSettled([a.resolveConflict(conflict.id,{resolution:'take_remote'},actor),
        b.resolveConflict(conflict.id,{resolution:'keep_crm'},actor)]);
      expect(results.filter(r=>r.status==='fulfilled')).toHaveLength(1);
      expect(results.find(r=>r.status==='rejected')?.reason).toBeInstanceOf(ConflictError);
    } finally {
      await Promise.all([ca.pool.end(),cb.pool.end()]);
    }
  },20_000);
});
