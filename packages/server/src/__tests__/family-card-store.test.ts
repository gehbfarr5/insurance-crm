import { randomInt, randomUUID } from 'node:crypto';
import { validateCnIdChecksum, type CreateCustomerInput } from '@insurance-crm/shared';
import { describe, expect, it, vi } from 'vitest';
import { IdVault } from '../crypto/id-vault.js';
import { createDbClient } from '../db/client.js';
import { migrateCrmDatabase } from '../db/migrate.js';
import { type CrmStore, InMemoryDemoStore, PostgresStore } from '../services/store.js';

const database = process.env.CRM_IMPORT_TEST_DATABASE;
const vault = () => new IdVault('11'.repeat(32), '22'.repeat(32));
const actor = { actorType: 'human', actorId: 'fixture-card-' + randomUUID() } as const;
const phone = () => '138' + String(randomInt(100_000_000)).padStart(8, '0');

function card(): CreateCustomerInput {
  // A synthetic area code outside the mainland registry, with a valid check digit.
  const digits = '00' + randomInt(1000, 10000) + '19960229' + randomInt(100, 1000);
  const check = [...'0123456789X'].find(d => validateCnIdChecksum(digits + d));
  if (!check) throw new Error('Synthetic checksum unavailable');
  return {
    name: '合成主客户' + randomUUID(), gender: +digits[16] % 2 ? '男' : '女', id_no: digits + check,
    birthday: '1996-02-29', birthday_source: 'handwritten_card', primary_phone: phone(),
    address: '合成住宅' + randomUUID(), source_type: 'family_card_ocr',
  };
}

async function insert(store: CrmStore, input: CreateCustomerInput) {
  const result = await store.createCustomer(input, actor);
  if (!result.created) throw new Error('Expected a fresh fixture');
  return result.customer;
}

async function verifyMatches(store: CrmStore) {
  const draft = card();
  const other = phone();
  draft.phones = [
    { value: draft.primary_phone!, label: 'mobile', is_primary: true },
    { value: '+86 ' + other, label: 'other', is_primary: false },
  ];
  const sameName = await insert(store, { source_type: 'manual', name: '【客：】 ' + draft.name });
  const samePrimary = await insert(store, {
    source_type: 'manual', name: randomUUID(), primary_phone: '0086' + other,
  });
  const sameSecondary = await insert(store, {
    source_type: 'manual', name: randomUUID(), primary_phone: phone(),
    phones: [{ value: '+86 (' + draft.primary_phone + ')', label: 'other', is_primary: false }],
  });
  const sameId = await insert(store, { source_type: 'manual', name: randomUUID(), id_no: draft.id_no });
  // A substring, including the same number with an extra digit, is not an identity match.
  await expect(insert(store, { source_type: 'manual', name: draft.name + '甲', primary_phone: draft.primary_phone + '0' })).rejects.toThrow('手机');
  await insert(store, { source_type: 'manual', name: draft.name + '甲', primary_phone: phone() });
  const expected = [sameName, samePrimary, sameSecondary, sameId].map(c => c.id).sort();
  const found = await store.findFamilyCardDuplicates(draft);
  expect(found.map(c => c.id).sort()).toEqual(expected);
  const result = await store.createCustomer(draft, actor);
  expect(result.created).toBe(false);
  if (!result.created) expect(result.duplicates.map(c => c.id).sort()).toEqual(expected);
  for (const id of expected) await store.deleteCustomer(id, actor);
  expect(await store.findFamilyCardDuplicates(draft)).toEqual([]);
  const customer = await insert(store, draft);
  const detail = await store.getCustomer360(customer.id);
  expect(detail.customer).toMatchObject({
    name: draft.name, birthday: draft.birthday, birthday_source: 'handwritten_card', gender: draft.gender,
    phones: draft.phones, address: draft.address, id_no_checksum_ok: true, source_type: 'family_card_ocr',
  });
  expect(JSON.stringify(detail.customer)).not.toContain(draft.id_no);
  expect((await store.getDecryptedIdMap([customer.id])).get(customer.id)).toBe(draft.id_no);
  const audits = (await store.listAuditLogs(100)).filter(a => a.entity_id === customer.id);
  expect(audits).toHaveLength(1);
  for (const value of [draft.name, draft.id_no, draft.primary_phone, other, draft.address, customer.id_no_masked]) {
    expect(JSON.stringify(audits)).not.toContain(value);
  }
}

async function concurrentCreates(a: CrmStore, b: CrmStore) {
  for (const key of ['name', 'primary_phone', 'id_no'] as const) {
    const one = card(), two = { ...card(), [key]: one[key] };
    if (key === 'name') two.name = '[客:] ' + one.name;
    if (key === 'primary_phone') two.primary_phone = '+86 ' + one.primary_phone;
    if (key === 'id_no') two.gender = one.gender;
    const results = await Promise.all([a.createCustomer(one, actor), b.createCustomer(two, actor)]);
    expect(results.map(r => r.created).sort()).toEqual([false, true]);
    expect((await a.findFamilyCardDuplicates(one)).map(c => c.id)).toEqual(
      (await b.findFamilyCardDuplicates(two)).map(c => c.id),
    );
  }
}

it('blocks any active exact match, then seals a reviewed card without copying its contents into the audit', async () => {
  await verifyMatches(new InMemoryDemoStore(vault()));
});

it('rechecks the identity during creation before yielding to a competing request', async () => {
  const store = new InMemoryDemoStore(vault());
  await concurrentCreates(store, store);
});

it('does not create a partial customer if sealing fails, or a masked customer in place of a full ID', async () => {
  const keys = vault(), store = new InMemoryDemoStore(keys), draft = card();
  vi.spyOn(keys, 'seal').mockReturnValueOnce(null);
  await expect(store.createCustomer(draft, actor)).rejects.toThrow();
  await expect(store.createCustomer({ ...draft, id_no: '0000**********0000' }, actor)).rejects.toThrow();
  expect(await store.findFamilyCardDuplicates(draft)).toEqual([]);
});

it('preserves the existing manual decision to add another person with the same name', async () => {
  const store = new InMemoryDemoStore(vault()), name = randomUUID();
  const first = await insert(store, { name, source_type: 'manual' });
  const next = await insert(store, { name, source_type: 'manual' });
  expect(first.id).not.toBe(next.id);
});

it('keeps previously staged same-name cards on their original review path', async () => {
  const store = new InMemoryDemoStore(vault()), name = randomUUID();
  const first = await insert(store, { name, source_type: 'manual' });
  const row = await store.stageImportDraft({ source_kind: 'family_card_ocr', normalized_draft: { name } }, actor);
  expect(row.match_reason).toBe('name_review');
  const reviewed = await store.commitStaging(row.id, actor);
  expect(reviewed.customer.id).not.toBe(first.id);
  expect(reviewed.customer.source_type).toBe('family_card_ocr');
});

describe.skipIf(!database)('PostgreSQL family cards', () => {
  it('checks the same identity across two pools and rolls back the new card if its audit fails', async () => {
    const first = createDbClient(database!), second = createDbClient(database!);
    const a = new PostgresStore(first.db, vault()), b = new PostgresStore(second.db, vault());
    try {
      await migrateCrmDatabase(first.pool);
      await verifyMatches(a);
      await concurrentCreates(a, b);
      const draft = card(), reason = 'fixture_card_' + randomUUID().replaceAll('-', '');
      const failingActor = { ...actor, actorId: reason };
      await first.pool.query(`ALTER TABLE audit_logs ADD CONSTRAINT ${reason} CHECK (actor_id <> '${reason}') NOT VALID`);
      try {
        await expect(a.createCustomer(draft, failingActor)).rejects.toThrow();
        expect(await b.findFamilyCardDuplicates(draft)).toEqual([]);
      } finally {
        await first.pool.query(`ALTER TABLE audit_logs DROP CONSTRAINT ${reason}`);
      }
    } finally {
      await Promise.all([first.pool.end(), second.pool.end()]);
    }
  }, 20_000);
});
