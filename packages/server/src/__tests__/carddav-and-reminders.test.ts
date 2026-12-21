import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../app.js';
import { createDbClient } from '../db/client.js';
import {
  buildNewVcard,
  type CardDavContactPatch,
  type CardDavContactRecord,
  type CardDavTransport,
  DirectIcloudCardDavClient,
  parseVcard,
  patchVcardSurgical,
} from '../services/carddav-client.js';
import { DEMO_IDS } from '../services/seed-demo.js';
import { ConflictError } from '../services/store.js';

class InMemoryMockCardDavTransport implements CardDavTransport {
  readonly cards = new Map<string, CardDavContactRecord>();
  conflictNextUpdate = false;
  private seq = 1;
  customerGroup = new Set<string>();
  async addToCustomerGroup(uid:string) { this.customerGroup.add(uid); }

  async discoverAddressBook(): Promise<string> {
    return 'https://contacts.icloud.com/mock/card/';
  }

  async listContacts(): Promise<CardDavContactRecord[]> {
    return Array.from(this.cards.values()).filter((c) => !c.parsed.isGroup);
  }

  async getCard(href: string): Promise<CardDavContactRecord | null> {
    return this.cards.get(href) ?? null;
  }

  async createCard(sanitized: Parameters<typeof buildNewVcard>[0], note: string | null, uid = `uid-${this.seq++}`) {
    const href = `https://contacts.icloud.com/mock/card/${uid}.vcf`;
    const rawVcard = buildNewVcard(sanitized, note, uid);
    const etag = `"etag-${this.seq++}"`;
    this.cards.set(href, { href, etag, rawVcard, parsed: parseVcard(rawVcard) });
    return { href, etag, uid };
  }

  async updateCardSurgical(
    href: string,
    _expectedEtag: string | null,
    rawVcard: string,
    patch: CardDavContactPatch,
    mergedNote: string | null,
  ) {
    if (this.conflictNextUpdate) {
      this.conflictNextUpdate = false;
      throw new ConflictError('Simulated 412 ETag mismatch');
    }
    const nextVcard = patchVcardSurgical(rawVcard, patch, mergedNote);
    const etag = `"etag-${this.seq++}"`;
    this.cards.set(href, { href, etag, rawVcard: nextVcard, parsed: parseVcard(nextVcard) });
    return { href, etag };
  }

  async deleteCard(href: string): Promise<void> {
    this.cards.delete(href);
  }
}

const recoveryDatabase = process.env.CRM_RECOVERY_TEST_DATABASE;
describe.each(recoveryDatabase ? ['memory','postgres'] as const : ['memory'] as const)('linked contact pull (%s)', storage => {
  it('applies native fields and advances the contact baseline without another Apple write', async () => {
    const cardDav = new InMemoryMockCardDavTransport();
    const updateCard = vi.spyOn(cardDav, 'updateCardSurgical');
    const options = { storage, databaseUrl:recoveryDatabase, cardDav, icloudContactsWriteEnabled:true,
      authMode:'bearer' as const, agentKeys:{human_test:'synthetic-contact-pull'}, deliveryIntervalSeconds:0 };
    const h = await buildApp(options);
    const pool = storage === 'postgres' ? createDbClient(recoveryDatabase!).pool : undefined;
    const headers = { authorization:'Bearer synthetic-contact-pull' };
    try {
      const created = await h.app.inject({method:'POST', url:'/api/v1/customers', headers, payload:{
        name:'合成原联系人', primary_phone:'13900000251', address:'原地址', birthday:'1990-01-01',
        phones:[{value:'13900000251', label:'工作', is_primary:true},{value:'13900000252', label:'家庭'}],
      }});
      expect(created.statusCode).toBe(201);
      const id = created.json().id as string;
      const apply = (approval?:string) => h.app.inject({method:'POST',url:'/api/v1/sync/icloud/apply',headers,
        payload:{customer_id:id,create_missing:true,approved_previews:approval?{[id]:approval}:undefined}});
      const preview = async () => (await h.app.inject({url:'/api/v1/sync/icloud/preview?customer_id='+id,headers})).json()[0];
      expect((await apply()).json().created_customers).toEqual([id]);
      const [card] = [...cardDav.cards.values()];
      const change = { fullName:'真机侧合成新姓名', phones:['13900000259','13900000251'],
        birthday:'1990-02-03', address:'真机侧合成地址', company:'真机侧合成单位' };
      const rawVcard = patchVcardSurgical(card!.rawVcard,change,null);
      const native = { ...card!, rawVcard, etag:'"fixture-phone-edit"', parsed:parseVcard(rawVcard) };
      cardDav.cards.set(native.href,native);
      const plan = await preview();
      expect(plan.diff.toPullToCrm).toEqual({...change,phones:['13900000251','13900000259']});
      const staleRead = vi.spyOn(cardDav,'getCard').mockResolvedValueOnce({...native,etag:'"changed-after-preview"'});
      try {
        expect((await apply(plan.approval_hash)).statusCode).toBe(409);
        expect((await h.store.getCustomer360(id)).customer.address).toBe('原地址');
      } finally { staleRead.mockRestore(); }

      if (pool) {
        const original = await h.store.getCustomer360(id);
        await pool.query(`ALTER TABLE audit_logs ADD CONSTRAINT fail_contact_pull_audit
          CHECK (entity_id <> '${id}'::uuid OR action NOT LIKE '更新客户%') NOT VALID`);
        try {
          expect((await apply(plan.approval_hash)).statusCode).toBe(500);
          const afterFailure = await h.store.getCustomer360(id);
          expect(afterFailure.customer).toEqual(original.customer);
          expect(afterFailure.external_links).toEqual(original.external_links);
        } finally {
          await pool.query('ALTER TABLE audit_logs DROP CONSTRAINT fail_contact_pull_audit');
        }
      }

      const applied = await apply(plan.approval_hash);
      expect(applied.statusCode).toBe(200);
      expect(applied.json().pulled_customers).toEqual([id]);
      const after = await h.store.getCustomer360(id);
      expect(after.customer).toMatchObject({name:change.fullName,primary_phone:'13900000251',birthday:change.birthday,
        birthday_source:'icloud',address:change.address,company_or_occupation:change.company,
        phones:[{value:'13900000259',is_primary:false},{value:'13900000251',is_primary:true,label:'工作'}]});
      expect(after.external_links[0]).toMatchObject({remote_etag:native.etag,last_synced_payload:{...change,phones:['13900000251','13900000259']}});
      expect(updateCard).not.toHaveBeenCalled();
      expect((await preview()).diff.inSync).toBe(true);

      await h.store.updateCustomer(id,{expected_version:after.customer.version,address:'CRM 下一次地址'},
        {actorType:'human',actorId:'human_test'});
      expect((await preview()).diff).toMatchObject({toPushToRemote:{address:'CRM 下一次地址'},toPullToCrm:{},conflicts:[]});
      expect((await apply()).json().pushed_customers).toEqual([id]);
      expect(updateCard).toHaveBeenCalledTimes(1);

      const verified = cardDav.cards.get(native.href)!;
      const partial = patchVcardSurgical(verified.rawVcard,{birthday:'--05-18'},null);
      cardDav.cards.set(native.href,{...verified,etag:'"partial-birthday"',rawVcard:partial,parsed:parseVcard(partial)});
      expect((await preview()).diff).toMatchObject({toPullToCrm:{},conflicts:[{field:'birthday',remoteValue:'--05-18'}]});
      expect((await apply()).json().created_conflicts).toHaveLength(1);
      expect((await h.store.getCustomer360(id)).customer.birthday).toBe(change.birthday);
    } finally { await h.close(); await pool?.end(); }
  });
});

describe('Direct CardDAV & PyiCloud Reminders Unlocked Integration', () => {
  it('parses and surgically patches vCard preserving PHOTO, X-ABLabel, and personal NOTE', () => {
    const original = [
      'BEGIN:VCARD',
      'VERSION:3.0',
      'UID:mock-uid-1',
      'FN:测试联系人',
      'N:测;试联系人;;;',
      'item1.TEL;type=CELL:+86 138-0013-8001',
      'item1.X-ABLabel:私人手机',
      'item2.URL:https://example.com',
      'item2.X-ABLabel:_$!<HomePage>!$_',
      'PHOTO;ENCODING=b;TYPE=JPEG:/9j/4AAQSkZJRg==',
      'NOTE:喜欢喝乌龙茶\\n[#FUP:old001] 2026-11-01 | 档案 | 初始',
      'END:VCARD',
    ].join('\r\n');

    const parsed = parseVcard(original);
    expect(parsed.isGroup).toBe(false);
    expect(parsed.phones).toEqual(['13800138001']);
    expect(parsed.note).toContain('喜欢喝乌龙茶');

    const patched = patchVcardSurgical(
      original,
      { company: '示例科技公司' },
      '喜欢喝乌龙茶\n[#FUP:old001] 2026-11-24 | 跟进 | 约周三回访',
    );
    expect(patched).toContain('PHOTO;ENCODING=b;TYPE=JPEG:/9j/4AAQSkZJRg==');
    expect(patched).toContain('item2.URL:https://example.com');
    expect(patched).toContain('item2.X-ABLabel:_$!<HomePage>!$_');
    expect(patched).toContain('ORG:示例科技公司');
    expect(patched).toContain('喜欢喝乌龙茶\\n[#FUP:old001] 2026-11-24 | 跟进 | 约周三回访');
    expect(patched).toContain('BEGIN:VCARD');
    expect(patched).toContain('END:VCARD');

    const groupVcard = 'BEGIN:VCARD\r\nVERSION:3.0\r\nUID:grp-1\r\nX-ADDRESSBOOKSERVER-KIND:group\r\nFN:VIP\r\nEND:VCARD\r\n';
    expect(parseVcard(groupVcard).isGroup).toBe(true);
  });

  it('decodes &#13; XML numeric entities in iCloud CardDAV responses without corrupting TEL or NOTE', async () => {
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method === 'PROPFIND' && url === 'https://contacts.icloud.com/') {
        return new Response(
          '<d:multistatus xmlns:d="DAV:"><d:response><d:propstat><d:prop><d:current-user-principal><d:href>/p/1/</d:href></d:current-user-principal></d:prop></d:propstat></d:response></d:multistatus>',
          { status: 207 },
        );
      }
      if (method === 'PROPFIND' && url.endsWith('/p/1/')) {
        return new Response(
          '<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:carddav"><d:response><d:propstat><d:prop><c:addressbook-home-set><d:href>/home/</d:href></c:addressbook-home-set></d:prop></d:propstat></d:response></d:multistatus>',
          { status: 207 },
        );
      }
      if (method === 'PROPFIND' && url.endsWith('/home/')) {
        return new Response(
          '<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:carddav"><d:response><d:href>/home/card/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/><c:addressbook/></d:resourcetype></d:prop></d:propstat></d:response></d:multistatus>',
          { status: 207 },
        );
      }
      if (method === 'PROPFIND' && url.endsWith('/home/card/')) {
        return new Response(
          '<d:multistatus xmlns:d="DAV:"><d:response><d:href>/home/card/a.vcf</d:href><d:propstat><d:prop><d:getetag>"e1"</d:getetag></d:prop></d:propstat></d:response></d:multistatus>',
          { status: 207 },
        );
      }
      if (method === 'REPORT') {
        const vcard = [
          'BEGIN:VCARD',
          'VERSION:3.0',
          'UID:test-cr-1',
          'FN:丁敏',
          'TEL;TYPE=CELL:150-0000-3109',
          'NOTE:2026-10-31 约下周一',
          'END:VCARD',
        ].join('&#13;\n');
        return new Response(
          `<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:carddav"><d:response><d:href>/home/card/a.vcf</d:href><d:propstat><d:prop><d:getetag>"e1"</d:getetag><c:address-data>${vcard}</c:address-data></d:prop></d:propstat></d:response></d:multistatus>`,
          { status: 207 },
        );
      }
      return new Response('not found', { status: 404 });
    };

    const client = new DirectIcloudCardDavClient({
      email: 'test@example.com',
      appPassword: 'mock',
      baseUrl: 'https://contacts.icloud.com',
      fetchImpl: mockFetch,
    });
    const contacts = await client.listContacts();
    expect(contacts).toHaveLength(1);
    expect(contacts[0]!.parsed.fn).toBe('丁敏');
    expect(contacts[0]!.parsed.phones).toEqual(['15000003109']);
    expect(contacts[0]!.parsed.note).toBe('2026-10-31 约下周一');
  });

  describe('Unlocked CRM REST + CardDAV + Reminders bridge flow', () => {
    const cardDav = new InMemoryMockCardDavTransport();
    const remoteReminders = new Map<
      string,
      { id: string; list_id: string; list_title: string; title: string; desc: string; completed: boolean; priority: number }
    >();
    let remSeq = 1;

    const mockRemindersFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = (init?.method ?? 'GET').toUpperCase();
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};

      const parsedUrl = new URL(url);
      if (parsedUrl.pathname === '/health' && method === 'GET') {
        return new Response(
          JSON.stringify({
            status: 'ok',
            engine: 'pyicloud-cloudkit',
            macserver_dependency: false,
            authenticated: true,
            trusted: true,
            active_lists_count: 5,
            write_enabled: true,
            cookie_min_remaining_days: 30,
            hsa_trust_remaining_days: 83.2,
          }),
          { status: 200 },
        );
      }
      if (parsedUrl.pathname === '/lists' && method === 'GET') {
        return new Response(
          JSON.stringify({
            engine: 'pyicloud-cloudkit',
            lists: [{ list_id: 'List/work', title: '工作待办 Work', count: remoteReminders.size, color: 'blue' }],
          }),
          { status: 200 },
        );
      }
      if (url.endsWith('/reminders') && method === 'POST') {
        const id = `Reminder/mock-${remSeq++}`;
        const rec = {
          id,
          list_id: 'List/work',
          list_title: String(body.list_title ?? '工作待办 Work'),
          title: String(body.title ?? ''),
          desc: String(body.desc ?? ''),
          completed: false,
          priority: Number(body.priority ?? 0),
        };
        remoteReminders.set(id, rec);
        return new Response(JSON.stringify(rec), { status: 201 });
      }
      if (url.includes('/reminders?') && method === 'GET') {
        return new Response(
          JSON.stringify({
            list_id: 'List/work',
            list_title: '工作待办 Work',
            reminders: Array.from(remoteReminders.values()),
          }),
          { status: 200 },
        );
      }
      if (url.includes('/reminders/') && method === 'PATCH') {
        const id = decodeURIComponent(url.split('/reminders/')[1]!);
        const rec = remoteReminders.get(id);
        if (!rec) return new Response(JSON.stringify({ error: 'NOT_FOUND' }), { status: 404 });
        if (typeof body.completed === 'boolean') rec.completed = body.completed;
        if (typeof body.title === 'string') rec.title = body.title;
        if (typeof body.desc === 'string') rec.desc = body.desc;
        if (typeof body.priority === 'number') rec.priority = body.priority;
        return new Response(JSON.stringify(rec), { status: 200 });
      }
      if (url.includes('/reminders/') && method === 'DELETE') {
        const id = decodeURIComponent(url.split('/reminders/')[1]!);
        remoteReminders.delete(id);
        return new Response(JSON.stringify({ deleted: true, id }), { status: 200 });
      }
      return new Response(JSON.stringify({ error: 'NOT_FOUND' }), { status: 404 });
    };

    let handle: Awaited<ReturnType<typeof buildApp>>;

    beforeAll(async () => {
      handle = await buildApp({
        storage: 'memory',
        authMode: 'bearer',
        agentKeys: { human_web: 'test-web-key', muse: 'test-muse-key' },
        icloudContactsWriteEnabled: true,
        icloudRemindersWriteEnabled: true,
        cardDav,
        remindersBridgeUrl: 'http://127.0.0.1:18768',
        remindersBridgeToken: 'mock-bridge-secret',
        remindersFetch: mockRemindersFetch,
      });
    });

    afterAll(async () => {
      await handle.close();
    });

    it('reports unlocked CardDAV & Reminders status and performs single-customer create + update + 412 conflict check', async () => {
      const statusRes = await handle.app.inject({
        method: 'GET',
        url: '/api/v1/sync/reminders/status',
        headers: { authorization: 'Bearer test-web-key' },
      });
      expect(statusRes.statusCode).toBe(200);
      const statusBody = statusRes.json();
      expect(statusBody.configured).toBe(true);
      expect(statusBody.ok).toBe(true);
      expect(statusBody.bridge.write_enabled).toBe(true);
      expect(statusBody.contacts.contacts_write_enabled).toBe(true);
      expect(statusBody.contacts.carddav_connected).toBe(true);

      // Degraded reminders bridge keeps bridge diagnostics and independent contacts status intact.
      let degradedListsCalled = false;
      const degradedHandle = await buildApp({
        storage: 'memory',
        cardDav: new InMemoryMockCardDavTransport(),
        icloudContactsWriteEnabled: true,
        icloudRemindersWriteEnabled: true,
        remindersBridgeUrl: 'http://127.0.0.1:18768',
        remindersBridgeToken: 'test-bridge-token',
        remindersFetch: async (input) => {
          const u = new URL(String(input));
          if (u.pathname === '/health') {
            return Response.json({
              status: 'degraded',
              engine: 'pyicloud-cloudkit',
              authenticated: false,
              trusted: false,
              active_lists_count: 0,
              write_enabled: true,
              error: '2FA session expired',
            });
          }
          if (u.pathname === '/lists') {
            degradedListsCalled = true;
            return Response.json({ error: 'UPSTREAM_ERROR' }, { status: 502 });
          }
          return Response.json({ error: 'NOT_FOUND' }, { status: 404 });
        },
        authMode: 'bearer',
        agentKeys: { human_web: 'degraded-key' },
      });
      try {
        const degradedRes = await degradedHandle.app.inject({
          method: 'GET',
          url: '/api/v1/sync/reminders/status',
          headers: { authorization: 'Bearer degraded-key' },
        });
        expect(degradedRes.statusCode).toBe(502);
        const degradedBody = degradedRes.json();
        expect(degradedBody.ok).toBe(false);
        expect(degradedBody.bridge).toMatchObject({ status: 'degraded', authenticated: false, error: '2FA session expired' });
        expect(degradedBody.contacts).toMatchObject({ contacts_write_enabled: true, carddav_connected: true });
        expect(degradedListsCalled).toBe(false);
      } finally {
        await degradedHandle.close();
      }

      // A missing pre-existing binding is reported. A routine retry cannot recreate it.
      const missing = await handle.app.inject({method:'POST',url:'/api/v1/sync/icloud/apply',
        headers:{authorization:'Bearer test-web-key'},payload:{customer_id:DEMO_IDS.cust2,create_missing:true}});
      expect(missing.statusCode).toBe(200);
      expect(missing.json().unlinked_customers).toContain(DEMO_IDS.cust2);
      expect(cardDav.cards.size).toBe(0);

      // Contact writes remain observable when the optional reminder bridge is unavailable.
      const partialCardDav = new InMemoryMockCardDavTransport();
      const partialHandle = await buildApp({
        storage: 'memory',
        cardDav: partialCardDav,
        icloudContactsWriteEnabled: true,
        authMode: 'bearer',
        agentKeys: { human_web: 'partial-sync-key' },
      });
      try {
        const partialCustomer = await partialHandle.app.inject({
          method: 'POST',
          url: '/api/v1/customers',
          headers: { authorization: 'Bearer partial-sync-key' },
          payload: { name: '可核对提醒桥接客户', primary_phone: '13900009999' },
        });
        expect(partialCustomer.statusCode).toBe(201);
        const partialCustomerId = partialCustomer.json().id as string;
        const partialApply = await partialHandle.app.inject({
          method: 'POST',
          url: '/api/v1/sync/icloud/apply',
          headers: { authorization: 'Bearer partial-sync-key' },
          payload: { customer_id: partialCustomerId, create_missing: true, include_reminders: true },
        });
        expect(partialApply.statusCode).toBe(200);
        expect(partialApply.json().pushed_customers).toContain(partialCustomerId);
        expect(partialApply.json().reminders_sync).toMatchObject({ ok: false, mode: 'unavailable' });

        const partialMcp = await partialHandle.app.inject({
          method: 'POST',
          url: '/crm-mcp',
          headers: { authorization: 'Bearer partial-sync-key' },
          payload: {
            jsonrpc: '2.0',
            id: 7,
            method: 'tools/call',
            params: {
              name: 'crm_sync_icloud_apply',
              arguments: { customer_id: partialCustomerId, create_missing: true, include_reminders: true },
            },
          },
        });
        expect(partialMcp.statusCode).toBe(200);
        const partialMcpBody = partialMcp.json();
        expect(partialMcpBody.result.isError).not.toBe(true);
        expect(JSON.parse(partialMcpBody.result.content[0].text).reminders_sync)
          .toMatchObject({ ok: false, mode: 'unavailable' });
      } finally {
        await partialHandle.close();
      }

      // 1b. Create customer with real-format fictional id_no -> CardDAV receives decrypted 18-digit ID, idempotent on replay, preserves personal notes
      const fullIdRes = await handle.app.inject({
        method: 'POST',
        url: '/api/v1/customers',
        headers: { authorization: 'Bearer test-web-key' },
        payload: {
          name: '沈志强',
          primary_phone: '13900008899',
          id_no: '110101199001011234',
          manual_summary: '偏爱医疗加保方案',
        },
      });
      expect(fullIdRes.statusCode).toBe(201);
      const newCust = fullIdRes.json() as { id: string; version: number };

      const stalePreview = await handle.app.inject({method:'GET',url:'/api/v1/sync/icloud/preview?customer_id='+newCust.id,
        headers:{authorization:'Bearer test-web-key'}});
      const previewHash=stalePreview.json()[0].approval_hash;
      await handle.store.updateCustomer(newCust.id,{company_or_occupation:'合成验收单位',expected_version:newCust.version},
        {actorType:'human',actorId:'human_web'});
      const refused=await handle.app.inject({method:'POST',url:'/api/v1/sync/icloud/apply',headers:{authorization:'Bearer test-web-key'},
        payload:{customer_id:newCust.id,approved_previews:{[newCust.id]:previewHash}}});
      expect(refused.statusCode).toBe(409);
      expect([...cardDav.cards.values()].some(card=>card.parsed.fn==='沈志强')).toBe(false);

      const applyNew = await handle.app.inject({
        method: 'POST',
        url: '/api/v1/sync/icloud/apply',
        headers: { authorization: 'Bearer test-web-key' },
        payload: { customer_id: newCust.id, create_missing: true },
      });
      expect(applyNew.statusCode).toBe(200);
      expect(applyNew.json().pushed_customers).toContain(newCust.id);

      const newCard = Array.from(cardDav.cards.values()).find((c) => c.parsed.fn === '沈志强')!;
      expect(newCard).toBeDefined();
      expect(cardDav.customerGroup.has(newCard.parsed.uid!)).toBe(true);
      expect(newCard.parsed.note).toContain('身份证号：110101199001011234');
      expect(newCard.parsed.note).not.toContain('偏爱医疗加保方案');

      // Replay without changes -> skips push cleanly
      const replayNew = await handle.app.inject({
        method: 'POST',
        url: '/api/v1/sync/icloud/apply',
        headers: { authorization: 'Bearer test-web-key' },
        payload: { customer_id: newCust.id },
      });
      expect(replayNew.statusCode).toBe(200);
      expect(replayNew.json().pushed_customers).toEqual([]);

      // A personal note and CRM-only summary cause no new Apple write.
      const patchedWithPersonal = patchVcardSurgical(
        newCard.rawVcard,
        {},
        `个人手写备注：家中喜欢喝普洱茶\n${newCard.parsed.note ?? ''}`,
      );
      cardDav.cards.set(newCard.href, {
        ...newCard,
        etag: '"etag-iphone-personal"',
        rawVcard: patchedWithPersonal,
        parsed: parseVcard(patchedWithPersonal),
      });
      await handle.app.inject({
        method: 'PATCH',
        url: `/api/v1/customers/${newCust.id}`,
        headers: { authorization: 'Bearer test-web-key' },
        payload: { expected_version: newCust.version, manual_summary: '已约下周面谈重疾加保' },
      });
      const resyncPersonal = await handle.app.inject({
        method: 'POST',
        url: '/api/v1/sync/icloud/apply',
        headers: { authorization: 'Bearer test-web-key' },
        payload: { customer_id: newCust.id },
      });
      expect(resyncPersonal.statusCode).toBe(200);
      expect(resyncPersonal.json().pushed_customers).toEqual([]);
      const mergedCard = cardDav.cards.get(newCard.href)!;
      expect(mergedCard.parsed.note).toContain('个人手写备注：家中喜欢喝普洱茶');
      expect(mergedCard.parsed.note).not.toContain('已约下周面谈重疾加保');
      expect(mergedCard.parsed.note).toContain('身份证号：110101199001011234');
      expect(mergedCard.parsed.note).not.toContain('偏爱医疗加保方案');

      // 2. Simulate 412 conflict on next CardDAV update -> recorded as conflict, zero overwrite
      const before = await handle.store.getCustomer360(newCust.id);
      await handle.store.updateCustomer(newCust.id,{address:'合成地址变更',expected_version:before.customer.version},
        {actorType:'human',actorId:'human_web'});
      cardDav.conflictNextUpdate = true;
      const conflictApply = await handle.app.inject({
        method: 'POST',
        url: '/api/v1/sync/icloud/apply',
        headers: { authorization: 'Bearer test-web-key' },
        payload: { customer_id: newCust.id },
      });
      expect(conflictApply.statusCode).toBe(200);
      expect(conflictApply.json().created_conflicts).toHaveLength(1);
    });

    it('auto-pushes followups to CloudKit Reminders on create/complete and pulls remote completion back', async () => {
      // 1. Create followup -> auto-pushed to remoteReminders
      const createRes = await handle.app.inject({
        method: 'POST',
        url: '/api/v1/followups',
        headers: { authorization: 'Bearer test-muse-key' },
        payload: {
          customer_id: DEMO_IDS.cust1,
          title: '保单检视确认方案',
          priority: 'high',
        },
      });
      expect(createRes.statusCode).toBe(201);
      const createdFu = createRes.json() as { id: string; icloud_reminder_id: string; sync_state: string };
      expect(createdFu.icloud_reminder_id).toMatch(/^Reminder\/mock-/);
      expect(createdFu.sync_state).toBe('in_sync');
      expect(remoteReminders.get(createdFu.icloud_reminder_id)?.completed).toBe(false);

      // 2. Complete remotely on iPhone -> CRM pulls completion
      remoteReminders.get(createdFu.icloud_reminder_id)!.completed = true;
      const syncRes = await handle.app.inject({
        method: 'POST',
        url: '/api/v1/sync/reminders/sync',
        headers: { authorization: 'Bearer test-web-key' },
        payload: {},
      });
      expect(syncRes.statusCode).toBe(200);
      expect(syncRes.json().pulled_completed).toBeGreaterThanOrEqual(1);

      const fuList = await handle.store.listFollowups({ customer_id: DEMO_IDS.cust1 });
      const syncedFu = fuList.find((f) => f.id === createdFu.id);
      expect(syncedFu?.status).toBe('done');

      // 3. Reopen via PATCH -> pushes completed=false to CloudKit
      const reopenRes = await handle.app.inject({
        method: 'PATCH',
        url: `/api/v1/followups/${createdFu.id}`,
        headers: { authorization: 'Bearer test-web-key' },
        payload: { status: 'open', expected_version: syncedFu!.version },
      });
      expect(reopenRes.statusCode).toBe(200);
      expect(remoteReminders.get(createdFu.icloud_reminder_id)?.completed).toBe(false);
    });

    it('supports filtered preview, batch customer_ids CardDAV apply, and auto_sync reminders status', async () => {
      const batchCardDav = new InMemoryMockCardDavTransport();
      const batchHandle = await buildApp({
        storage: 'memory',
        authMode: 'bearer',
        agentKeys: { human_web: 'test-web-key', muse: 'test-muse-key' },
        icloudContactsWriteEnabled: true,
        icloudRemindersWriteEnabled: true,
        cardDav: batchCardDav,
        remindersBridgeUrl: 'http://127.0.0.1:18768',
        remindersBridgeToken: 'mock-bridge-secret',
        remindersFetch: mockRemindersFetch,
        remindersAutoSyncIntervalSec: 300,
      });

      try {
        // 1. Filtered preview with min_premium=100000 & offset pagination
        const page1 = await batchHandle.app.inject({
          method: 'GET',
          url: '/api/v1/sync/icloud/preview?min_premium=100000&only_with_phone=true&limit=1&offset=0',
          headers: { authorization: 'Bearer test-web-key' },
        });
        expect(page1.statusCode).toBe(200);
        expect(page1.json()).toHaveLength(1);
        expect(page1.json()[0].customer_name).toBe('苏晚晴');

        const page2 = await batchHandle.app.inject({
          method: 'GET',
          url: '/api/v1/sync/icloud/preview?min_premium=100000&only_with_phone=true&limit=1&offset=1',
          headers: { authorization: 'Bearer test-web-key' },
        });
        expect(page2.statusCode).toBe(200);
        expect(page2.json()).toHaveLength(1);
        expect(page2.json()[0].customer_name).toBe('林致远');

        // 2. Batch apply via customer_ids creates multiple cards cleanly and replays idempotently
        const batchApply = await batchHandle.app.inject({
          method: 'POST',
          url: '/api/v1/sync/icloud/apply',
          headers: { authorization: 'Bearer test-web-key' },
          payload: {
            customer_ids: [DEMO_IDS.cust3, DEMO_IDS.cust4],
            create_missing: true,
          },
        });
        expect(batchApply.statusCode).toBe(200);
        const batchData = batchApply.json();
        expect(batchData.created_customers).toEqual(expect.arrayContaining([DEMO_IDS.cust3, DEMO_IDS.cust4]));
        expect(batchData.pushed_customers).toEqual(expect.arrayContaining([DEMO_IDS.cust3, DEMO_IDS.cust4]));
        expect(batchCardDav.cards.size).toBe(2);

        const replayBatch = await batchHandle.app.inject({
          method: 'POST',
          url: '/api/v1/sync/icloud/apply',
          headers: { authorization: 'Bearer test-web-key' },
          payload: {
            customer_ids: [DEMO_IDS.cust3, DEMO_IDS.cust4],
          },
        });
        expect(replayBatch.statusCode).toBe(200);
        expect(replayBatch.json().pushed_customers).toEqual([]);

        // 3. Auto-sync reminders status enabled at 300s
        const statusRes = await batchHandle.app.inject({
          method: 'GET',
          url: '/api/v1/sync/reminders/status',
          headers: { authorization: 'Bearer test-web-key' },
        });
        expect(statusRes.statusCode).toBe(200);
        expect(statusRes.json().auto_sync).toEqual({
          enabled: true,
          interval_sec: 300,
          last_run_at: null,
          last_result: null,
        });
      } finally {
        await batchHandle.close();
      }
    });
  });
});
