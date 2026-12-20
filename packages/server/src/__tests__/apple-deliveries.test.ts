import {randomUUID} from 'node:crypto';
import {describe,it,expect} from 'vitest';
import type {Pool} from 'pg';
import {CreateCustomerInputSchema} from '@insurance-crm/shared';
import {AppleDeliveryJournal,type DeliverySeed} from '../services/apple-deliveries.js';
import {ContactDeliveryWorker} from '../services/contact-delivery.js';
import {parseVcard,patchVcardSurgical,type CardDavTransport} from '../services/carddav-client.js';
import {IdVault} from '../crypto/id-vault.js';
import {ConflictError,InMemoryDemoStore,PostgresStore} from '../services/store.js';
import {createDbClient} from '../db/client.js';
import {migrateCrmDatabase} from '../db/migrate.js';

const human={actorId:'human_test',actorType:'human'} as const;
const database=process.env.CRM_DELIVERY_TEST_DATABASE;
async function setup(pg:boolean) {
  let pool:Pool|undefined;
  const vault=IdVault.fromEnv();
  const db=pg?createDbClient(database!):undefined;
  if(db) {pool=db.pool;await migrateCrmDatabase(pool);}
  const journal=new AppleDeliveryJournal(pool);
  const store=db?new PostgresStore(db.db,vault,true):new InMemoryDemoStore(vault,journal);
  const id=randomUUID(),href='https://fixture.example/card/'+id;
  const name='合成客户'+id.slice(0,5),primary='139'+String(Math.floor(10_000_000+Math.random()*89_000_000));
  const extra='138'+primary.slice(3);
  const created=await store.createCustomer(CreateCustomerInputSchema.parse({name,primary_phone:primary,
    address:'合成旧址',phones:[{value:primary,label:'mobile',is_primary:true},{value:extra,label:'work',is_primary:false}]}),human);
  if(!created.created) throw Error('fixture collision');
  const c=created.customer;
  await store.upsertExternalLink({customer_id:c.id,system:'icloud_contact',external_id:href,secondary_key:id,
    remote_etag:'v1',last_synced_hash:null,last_synced_payload:{address:c.address},sync_status:'linked',last_synced_at:new Date().toISOString()});
  let raw=['BEGIN:VCARD','VERSION:3.0','UID:'+id,'FN:'+name,'TEL:'+primary,'TEL:'+extra,'ADR:;;合成旧址;;;;','NOTE:保留原注','END:VCARD'].join('\r\n');
  let version=1,writes=0,loseAfterPut=false,down=false;
  const transport={
    async getCard(key:string) {
      if(down) throw Error('fixture network unavailable');
      return key===href?{href,etag:'v'+version,rawVcard:raw,parsed:parseVcard(raw)}:null;
    },
    async updateCardSurgical(key,etag,base,patch,notes) {
      if(key!==href || etag!=='v'+version || base!==raw) throw new ConflictError('version mismatch');
      writes++;raw=patchVcardSurgical(raw,patch,notes);version++;
      if(loseAfterPut) {loseAfterPut=false;throw Error('synthetic lost acknowledgement');}
      return {href,etag:'v'+version};
    },
  } as CardDavTransport;
  return {c,journal,store,worker:new ContactDeliveryWorker(journal,store,transport,true),extra,
    raw:()=>parseVcard(raw),writes:()=>writes,lose:()=>{loseAfterPut=true;},down:(on:boolean)=>{down=on;},
    editAddress:(address:string)=>{raw=patchVcardSurgical(raw,{address},null);version++;},close:()=>pool?.end()};
}

for(const pg of (database?[false,true]:[false])) {
  describe('linked contact durable delivery ('+(pg?'postgres':'memory')+')',()=>{
    it('queues only changed mapped fields; pause preserves pending work; exact original readback keeps other phones and note',async()=>{
      const h=await setup(pg);
      try {
        expect((await h.journal.list()).items.some(x=>x.target===h.c.name)).toBe(false);
        const local=await h.store.updateCustomer(h.c.id,{expected_version:h.c.version,tags:['fixture']},human);
        expect((await h.journal.list()).items.some(x=>x.target===h.c.name)).toBe(false);
        const changed=await h.store.updateCustomer(h.c.id,{expected_version:local.version,address:'合成新址'},human);
        await h.store.updateCustomer(h.c.id,{expected_version:changed.version,primary_phone:'13700000042'},human);
        await h.journal.setRule('contacts',false,human.actorId);
        await h.worker.tick();expect(h.writes()).toBe(0);
        await h.journal.setRule('contacts',true,human.actorId);
        await h.worker.tick();await h.worker.tick();
        const rows=(await h.journal.list()).items.filter(x=>x.target===h.c.name);
        expect(rows).toHaveLength(2);expect(rows.every(x=>x.status==='verified')).toBe(true);
        expect(rows.find(r=>r.after.address)?.observed).toEqual({address:'合成新址'});
        expect(h.raw().phones).toEqual(expect.arrayContaining(['13700000042',h.extra]));
        expect(h.raw().phones).toHaveLength(2);expect(h.raw().note).toBe('保留原注');expect(h.writes()).toBe(2);
      } finally {await h.close();}
    });
    it('preserves the phone edit on conflict and reconciles a lost acknowledgement without another PUT',async()=>{
      const h=await setup(pg);
      try {
        const updated=await h.store.updateCustomer(h.c.id,{expected_version:h.c.version,address:'确认的新址'},human);
        h.editAddress('手机不同的新址');await h.worker.tick();
        const job=(await h.journal.list()).items.find(x=>x.target===h.c.name)!;
        expect(job.status).toBe('blocked');expect(job.observed?.address).toBe('手机不同的新址');expect(h.writes()).toBe(0);
        h.editAddress('确认的新址');await h.worker.reconcile(job.id);
        expect((await h.journal.get(job.id))?.status).toBe('verified');expect(h.writes()).toBe(0);
        await h.store.updateCustomer(h.c.id,{expected_version:updated.version,address:'另一次修改'},human);
        h.lose();await h.worker.tick();
        const lost=(await h.journal.list()).items.find(x=>x.target===h.c.name && x.id!==job.id)!;
        expect(lost.status).toBe('needs_review');expect(h.writes()).toBe(1);
        await h.worker.tick();await h.worker.reconcile(lost.id);
        expect((await h.journal.get(lost.id))?.status).toBe('verified');expect(h.writes()).toBe(1);
      } finally {await h.close();}
    });
    it('keeps an explicit CRM-only profile edit local even when the client also requests KJGX',async()=>{
      const h=await setup(pg);
      try {
        await h.store.updateCustomer(h.c.id,{expected_version:h.c.version,address:'仅 CRM 保存',
          crm_only:true,enqueue_kjgx_writeback:true},human);
        await h.worker.tick();
        expect((await h.journal.list()).items.filter(j=>j.target===h.c.name)).toHaveLength(0);
        expect(await h.store.listKjgxJobs({customer_id:h.c.id})).toHaveLength(0);
        expect(h.writes()).toBe(0);
      } finally {await h.close();}
    });
    it('uses the verified Apple baseline through queued and CRM-only edits', async () => {
      const h = await setup(pg);
      try {
        const first = await h.store.updateCustomer(h.c.id, { expected_version:h.c.version, address:'排队地址' }, human);
        const local = await h.store.updateCustomer(h.c.id, { expected_version:first.version, address:'仅 CRM 的旧地址',
          company_or_occupation:'仅 CRM 的单位', crm_only:true }, human);
        await h.store.updateCustomer(h.c.id, { expected_version:local.version, address:'最终工作地址' }, human);
        await h.worker.tick();
        expect(h.writes()).toBe(2);
        expect(h.raw()).toMatchObject({address:'最终工作地址', company:null, note:'保留原注'});
        expect((await h.journal.list()).items.filter(row=>row.target===h.c.name).map(row=>row.status)).toEqual(['verified','verified']);
        expect((await h.store.listExternalLinks(h.c.id))[0]?.last_synced_payload).toEqual({address:'最终工作地址'});
      } finally { await h.close(); }
    });

    it('keeps a later manual Apple reconciliation from becoming approval for an older queued change', async () => {
      const h = await setup(pg);
      try {
        await h.store.updateCustomer(h.c.id, { expected_version:h.c.version, address:'CRM 排队地址' }, human);
        h.editAddress('手机独立地址');
        const [link] = await h.store.listExternalLinks(h.c.id);
        await h.store.observeIcloudContact({link:link!, uid:link!.secondary_key!, etag:'v2', values:{address:'手机独立地址'}});
        await h.worker.tick();
        expect(h.writes()).toBe(0);
        expect(h.raw().address).toBe('手机独立地址');
        expect((await h.journal.list()).items.find(row=>row.target===h.c.name)?.status).toBe('blocked');
      } finally { await h.close(); }
    });
    it('lets only one caller retry a definite pre-dispatch block and preserves uncertain outcomes',async()=>{
      const h=await setup(pg);
      try {
        const seed:DeliverySeed={id:randomUUID(),source:'direct',actorType:'human',actorId:human.actorId,
          destination:'icloud_reminder',operation:'update',target:'合成提醒'};
        await h.journal.recordPreflight(seed,'读取原件失败');
        expect((await Promise.all([h.journal.claimLegacy(seed),h.journal.claimLegacy(seed)])).filter(Boolean)).toHaveLength(1);
        await h.journal.recordPreflight(seed,'另一请求的前置读取未通过');
        expect((await h.journal.get(seed.id))?.status).toBe('running');
        await h.journal.record(seed,'needs_review','响应中断');
        await h.journal.recordPreflight(seed,'过期前置检查');
        expect(await h.journal.claimLegacy(seed)).toBe(false);
        expect((await h.journal.get(seed.id))?.status).toBe('needs_review');
      } finally {await h.close();}
    });
    it('delays a retry when the initial network read fails; no Apple write is dispatched',async()=>{
      const h=await setup(pg);
      try {
        await h.store.updateCustomer(h.c.id,{expected_version:h.c.version,address:'合成延迟重试'},human);
        h.down(true);await h.worker.tick();await h.worker.tick();
        const job=(await h.journal.list()).items.find(x=>x.target===h.c.name)!;
        expect(job.status).toBe('queued');
        expect(job.history.map(x=>x.status)).toEqual(['queued','running','queued']);
        expect(h.writes()).toBe(0);
      } finally {await h.close();}
    });
    it('claims each direct id once, stores revised drafts and pages without duplicates',async()=>{
      const h=await setup(pg);
      try {
        const base:DeliverySeed={id:randomUUID(),groupId:randomUUID(),source:'direct',actorId:human.actorId,actorType:'human',
          destination:'icloud_reminder',operation:'create',target:'原稿',reconcileKind:'intake',after:{body:'原文'}};
        const wins=await Promise.all([h.journal.claimLegacy(base),h.journal.claimLegacy(base)]);
        expect(wins.filter(Boolean)).toHaveLength(1);
        await h.journal.record(base,'blocked','需修正');
        const edit={...base,target:'修正',after:{body:'更新'}};
        await h.journal.record(edit,'running');await h.journal.record(edit,'verified','读回');
        await h.journal.record(base,'blocked');
        const result=await h.journal.get(base.id);
        expect(result).toMatchObject({status:'verified',target:'修正',after:{body:'更新'}});
        expect(result?.history[2]?.previous?.after).toEqual({body:'原文'});
        await h.journal.record({...base,id:randomUUID()},'blocked');
        const first=await h.journal.list({group_id:base.groupId,limit:1}),rest=await h.journal.list({group_id:base.groupId,limit:1,cursor:first.next_cursor!});
        expect(first.next_cursor).toBeTruthy();expect(rest.items[0]?.id).not.toBe(first.items[0]?.id);expect(rest.next_cursor).toBeNull();
      } finally {await h.close();}
    });
  });
}
