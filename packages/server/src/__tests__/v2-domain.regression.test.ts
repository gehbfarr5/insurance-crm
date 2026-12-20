/**
 * From the repository root, after building @insurance-crm/shared:
 * pnpm --filter @insurance-crm/server exec vitest run src/__tests__/v2-domain.regression.test.ts
 *
 * Each case uses a new in-memory store. No HTTP, database, device or account is required.
 * Compare changes against the initial counts so unrelated demo records do not affect the result.
 */
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IdVault } from '../crypto/id-vault.js';
import { queryDesk } from '../services/desk.js';
import { RecentWorkService, summarizeWork } from '../services/recent-work.js';
import { ConflictError, InMemoryDemoStore } from '../services/store.js';

const actor = { actorType: 'human', actorId: 'synthetic-domain-test' } as const;
const now = new Date('2026-12-12T12:00:00+08:00');
let store: InMemoryDemoStore;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(now);
  store = new InMemoryDemoStore(new IdVault('00'.repeat(32), '11'.repeat(32)));
});
afterEach(() => { vi.useRealTimers(); });

async function addCustomer(name: string, birthday?: string) {
  const result = await store.createCustomer({ name, birthday, source_type: 'manual' }, actor);
  if (!result.created) throw new Error('Expected a new synthetic customer');
  return result.customer;
}

// A duplicate decision may replay the first result or signal a conflict. It must not
// create a second record or silently reverse a decision. Propagate all unrelated errors.
async function allowConflict<T>(operation: Promise<T>) {
  try { return await operation; }
  catch (error) {
    if (!(error instanceof ConflictError)) throw error;
    return undefined;
  }
}

describe('导入草稿的重复确认与终态', () => {
  it('同一份无电话草稿的并发确认和重试只产生一份客户档案', async () => {
    const name = '合成导入重复确认样本';
    const draft = await store.stageImportDraft({ source_kind: 'excel_upload', normalized_draft: { name } }, actor);
    const confirm = () => allowConflict(store.commitStaging(draft.id, actor));
    const replies = await Promise.all([confirm(), confirm()]);
    replies.push(await confirm());
    const ids = replies.flatMap(reply => reply ? [reply.customer.id] : []);
    expect(ids.length).toBeGreaterThan(0);
    const saved = await store.searchCustomers({ query: name });
    expect(saved.total).toBe(1);
    expect([...new Set(ids)]).toEqual([saved.customers[0]!.id]);
  });

  it('已拒绝的草稿不因迟到的确认而建档', async () => {
    const name = '合成导入已拒绝样本';
    const draft = await store.stageImportDraft({ source_kind: 'excel_upload', normalized_draft: { name } }, actor);
    await store.rejectStaging(draft.id, actor);
    await allowConflict(store.commitStaging(draft.id, actor));
    expect((await store.searchCustomers({ query: name })).total).toBe(0);
    expect((await store.listStaging()).find(row => row.id === draft.id)?.status).toBe('rejected');
  });
});

describe('客户搜索口径', () => {
  it('全文搜索覆盖来源和标签，备用号码与空白摘要筛选保持一致', async () => {
    const target = await store.createCustomer({
      name: '合成搜索口径样本', source_type: 'icloud_contact', primary_phone: null,
      phones: [{ value: '13800001234', label: 'mobile', is_primary: true }],
      tags: ['仅微信', '重点'], manual_summary: '  ',
    }, actor);
    if (!target.created) throw new Error('Expected a searchable synthetic profile');
    expect((await store.searchCustomers({ query: 'icloud_contact' })).customers.map(c => c.id)).toContain(target.customer.id);
    expect((await store.searchCustomers({ query: '重点' })).customers.map(c => c.id)).toContain(target.customer.id);
    expect((await store.searchCustomers({ query: '13800001234' })).customers.map(c => c.id)).toContain(target.customer.id);
    expect((await store.searchCustomers({ only_with_phone: true })).customers.map(c => c.id)).toContain(target.customer.id);
    expect((await store.searchCustomers({ has_manual_summary: true })).customers.map(c => c.id)).not.toContain(target.customer.id);
  });
});

describe('联系人冲突处理结果与 CRM 档案一致', () => {
  it('采纳远端 fullName 后读回的客户姓名必须与决议相同', async () => {
    const customer = await addCustomer('合成冲突本地姓名');
    const remote = '合成冲突远端姓名';
    const conflict = await store.createConflict({
      entity_type: 'customer', entity_id: customer.id, source_system: 'icloud_contact',
      field_name: 'fullName', base_value: '合成原姓名', crm_value: customer.name,
      remote_value: remote, remote_etag: 'fixture-etag', status: 'open',
    });
    const decision = await store.resolveConflict(conflict.id, { resolution: 'take_remote' }, actor);
    expect(decision.status).toBe('resolved_take_remote');
    expect((await store.getCustomer360(customer.id)).customer.name).toBe(remote);
  });

  it('同一冲突的过期决议不能覆盖已完成的选择', async () => {
    const customer = await addCustomer('合成冲突重复处理样本');
    const conflict = await store.createConflict({
      entity_type: 'customer', entity_id: customer.id, source_system: 'icloud_contact',
      field_name: 'address', base_value: '合成原址', crm_value: null,
      remote_value: '合成新址', remote_etag: 'fixture-etag', status: 'open',
    });
    const first = await store.resolveConflict(conflict.id, { resolution: 'keep_crm' }, actor);
    expect(first.status).toBe('resolved_keep_crm');
    await allowConflict(store.resolveConflict(conflict.id, { resolution: 'take_remote' }, actor));
    expect((await store.listConflicts()).find(row => row.id === conflict.id)?.status).toBe('resolved_keep_crm');
    expect((await store.getCustomer360(customer.id)).customer.address).toBeNull();
  });
});

async function contactedCount() {
  const { funnel } = await store.getTodayInsights();
  const bucket = funnel.find(item => item.key === 'contacted_7d');
  if (!bucket) throw new Error('Missing contacted_7d metric');
  return bucket.count;
}

describe('有效联络与外呼尝试分别统计', () => {
  it.each(['内部备忘', '未接电话'] as const)('%s 不增加已联络人数，接通后才增加一人', async kind => {
    const customer = await addCustomer('合成触达口径样本');
    const before = await contactedCount();
    if (kind === '内部备忘') {
      await store.createMemo({ request_id: randomUUID(), customer_id: customer.id, body: '内部核对资料' }, actor);
    } else {
      await store.logInteraction(customer.id, { channel: 'phone', call_reason:'档外号码', outcome: 'no_answer', summary: '未接' }, actor);
    }
    const facts = await new RecentWorkService(store).facts('2026-12-11T16:00:00.000Z', actor.actorId);
    const { week } = summarizeWork(facts.filter(fact => fact.customer_id === customer.id), undefined, now);
    expect(week).toMatchObject({ calls: kind === '未接电话' ? 1 : 0, contacted: 0 });
    expect((await contactedCount()) - before).toBe(0);
    await store.logInteraction(customer.id, { channel: 'phone', call_reason:'档外号码', outcome: 'connected', summary: '已接通' }, actor);
    expect((await contactedCount()) - before).toBe(1);
  });
});

describe('工作台和平台会使用同一份客户事实', () => {
  it('无手填年龄时，候选筛选和工作台均按生日保留 60 岁、排除 61 岁', async () => {
    const prefix = '合成年龄边界样本';
    const eligible = await addCustomer(prefix + '甲', '1966-01-01');
    await addCustomer(prefix + '乙', '1965-01-01');
    const desk = await queryDesk(store, { query: prefix, max_age: 60 });
    expect(desk.items.map(row => row.id)).toEqual([eligible.id]);
    const candidates = await store.filterCandidates({ max_age: 60, limit: 500 });
    const selected = candidates.filter(row => row.customer.name.startsWith(prefix));
    expect(selected.map(row => row.customer.id)).toEqual([eligible.id]);
  });

  it('已明确关联平台会的通话重试后，工作台和该场活动均只计一次', async () => {
    const customer = await addCustomer('合成活动邀约样本');
    const campaign = await store.createCampaign({ name: '合成活动', request_id: randomUUID() }, actor);
    await store.updateCampaignMember(campaign.id, customer.id, { stage: 'screened_in' }, actor);
    const input = {
      request_id: randomUUID(), campaign_id: campaign.id, channel: 'phone', call_reason:'档外号码', outcome: 'invited', summary: '已邀约',
    } as const;
    await store.logInteraction(customer.id, input, actor);
    await store.logInteraction(customer.id, input, actor);
    const { items } = await queryDesk(store, { query: customer.name });
    expect(items[0]).toMatchObject({ id: customer.id, call_count: 1 });
    const event = (await store.listCampaigns()).find(row => row.id === campaign.id);
    const member = event?.members.find(row => row.customer_id === customer.id);
    expect(member?.call_attempts).toBe(1);
    expect(member?.last_call_at).toBe(items[0]!.last_call_at);
  });
});
