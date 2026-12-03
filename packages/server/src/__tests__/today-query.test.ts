import { type CalendarEntry, type TodayQueryResult } from '@insurance-crm/shared';
import { describe, expect, it, vi } from 'vitest';
import { buildApp } from '../app.js';
import { IdVault } from '../crypto/id-vault.js';
import { runTodayQuery } from '../services/today-query.js';
import { InMemoryDemoStore } from '../services/store.js';

const event: CalendarEntry = {
  id: 'example-event', calendar_id: 'example-calendar', uid: 'example-uid', etag: '"2"',
  title: '合成面谈', description: '合成备注', start: '2026-12-05T01:00:00Z', end: '2026-12-05T02:00:00Z',
  all_day: false, location: '', status: 'confirmed', editable: true,
};
const human = { actorType: 'human', actorId: 'human_fixture' } as const;
const vault = () => new IdVault('ab'.repeat(32), 'cd'.repeat(32));

describe('Today read-only query', () => {
  it('reads 14 Beijing dates inclusively from a text query across a date boundary', async () => {
    const readCalendar = vi.fn(async () => ({ status: 'ready' as const, items: [event], last_success_at: event.start }));
    const model = vi.fn(async (_instructions: string, _text: string) => JSON.stringify({
      kind: 'calendar', from: '2026-12-03', through: '2026-12-16',
    }));
    const store = new InMemoryDemoStore(vault());
    const result = await runTodayQuery({ text: '看看未来两周的安排' }, store, { readCalendar }, () => model,
      new Date('2026-12-02T16:01:00Z'));
    expect(result).toMatchObject({ kind: 'calendar', from: '2026-12-03', through: '2026-12-16', calendar: { items: [event] } });
    expect(readCalendar.mock.calls).toEqual([['2026-12-02T16:00:00.000Z', '2026-12-16T16:00:00.000Z']]);
    expect(model.mock.calls).toEqual([[expect.stringContaining('从今天开始，到 2026-12-16'), '看看未来两周的安排']]);
  });

  it('returns actual desk matches and the selection key while limiting the result fields', async () => {
    const prompt = vi.fn(async () => JSON.stringify({ kind: 'screening', filters: { address_query: '白云', gender: '女', call_filter: 'exclude_7d' } }));
    const fixture = await buildApp({ storage: 'memory', authMode: 'dev', vault: vault(), todayQueryPrompt: prompt });
    try {
      const created = await fixture.store.createCustomer({
        name: '合成客户 A', gender: '女', primary_phone: '13800009876', address: '贵阳市白云区验收路',
        source_type: 'manual',
      }, human);
      const text = '筛选白云区女性，跳过近 7 天打过电话的客户';
      const agent = await fixture.app.inject({ method: 'POST', url: '/api/v1/today/query', payload: { text } });
      const desk = await fixture.app.inject({ url: '/api/v1/desk/customers?address_query=%E7%99%BD%E4%BA%91&gender=%E5%A5%B3&call_filter=exclude_7d' });
      expect(agent.statusCode).toBe(200);
      expect(prompt.mock.calls).toEqual([[expect.stringContaining('北京时间'), text]]);
      const answer = agent.json<TodayQueryResult>();
      if (answer.kind !== 'screening') throw new Error('Expected a screening');
      expect(created.created).toBe(true);
      expect(answer.total).toBe(1);
      expect(answer.selection_key).toBe(desk.json().selection_key);
      expect(answer.items.map(row => row.id)).toEqual(desk.json().items.map((row: {id: string}) => row.id));
      expect(answer.items[0]).toEqual({ id: desk.json().items[0].id, name: '合成客户 A', gender: '女', age: null, last_call_at: null });
      expect(await fixture.store.listMemos()).toHaveLength(0);
    } finally {
      await fixture.close();
    }
  });

  it('returns explicit source unavailability instead of reporting zero appointments', async () => {
    const calendar = { status: 'unavailable' as const, items: [], last_success_at: null, message: '日历未读到' };
    const store = new InMemoryDemoStore(vault());
    const result = await runTodayQuery({ text: '明天有什么安排' }, store, {
      readCalendar: async () => calendar,
    }, () => async () => '{"kind":"calendar","from":"2026-12-05","through":"2026-12-05"}');
    expect(result).toMatchObject({ kind: 'calendar', calendar });
  });

  it('reads through the installed Antigravity worker intake schema without creating a draft', async () => {
    vi.stubEnv('CRM_INTAKE_WORKER_TOKEN', 'today-synthetic-worker');
    vi.stubEnv('CRM_DEEPSEEK_API_KEY', '');
    const fixture = await buildApp({ storage: 'memory', authMode: 'dev', vault: vault() });
    const worker = { authorization: 'Bearer today-synthetic-worker' };
    const claim = () => fixture.app.inject({
      method: 'POST', url: '/intake-worker/v1/claim', headers: worker, payload: { providers: ['antigravity'] },
    });
    try {
      expect((await claim()).json().job).toBeNull();
      const text = '筛选住在云岑合成演练路的客户';
      const response = fixture.app.inject({ method: 'POST', url: '/api/v1/today/query', payload: { text } }).then(result => result);
      const job = await vi.waitFor(async () => {
        const pending = (await claim()).json().job;
        expect(pending).not.toBeNull();
        return pending;
      });
      const report = await fixture.app.inject({
        method: 'POST', url: '/intake-worker/v1/result', headers: worker,
        payload: { id: job.id, raw: JSON.stringify({ items: [], question: JSON.stringify({
          kind: 'screening', filters: { address_query: '云岑合成演练路' },
        }) }) },
      });
      const answer = await response;
      expect(job.text).toBe(text);
      expect(job.instructions).toContain('items 固定为空数组');
      expect(job.instructions).toContain('北京时间');
      expect(report.statusCode).toBe(200);
      expect(answer.statusCode).toBe(200);
      expect(answer.json()).toMatchObject({ kind: 'screening', total: 0, items: [] });
      expect(await fixture.store.listMemos()).toHaveLength(0);
    } finally {
      await fixture.close();
      vi.unstubAllEnvs();
    }
  });

  it('validates model output before accessing records and distinguishes missing configuration', async () => {
    const store = new InMemoryDemoStore(vault());
    const planner = { readCalendar: vi.fn() };
    await expect(runTodayQuery({ text: '帮我看日程' }, store, planner, () => undefined)).rejects.toMatchObject({ status: 503 });
    for (const raw of [
      '{"kind":"calendar","from":"2026-02-30","through":"2026-03-02"}',
      '{"kind":"calendar","from":"2026-12-01","through":"2027-04-01"}',
      '{"kind":"screening","filters":{}}',
      '{"kind":"screening","filters":{"min_age":65,"max_age":45}}',
      '{"kind":"write","title":"不支持的动作"}',
    ]) {
      await expect(runTodayQuery({ text: '测试查询' }, store, planner, () => async () => raw)).rejects.toMatchObject({ status: 502 });
    }
    expect(planner.readCalendar).not.toHaveBeenCalled();
    const clarification = { kind: 'clarify', question: '你想查询哪天的日程？' };
    await expect(runTodayQuery({ text: '帮我看看' }, store, planner, () => async () => JSON.stringify(clarification)))
      .resolves.toEqual(clarification);
  });

  it('uses the authenticated advisor session without expanding existing agent access', async () => {
    const prompt = vi.fn();
    const fixture = await buildApp({ storage: 'memory', authMode: 'bearer', vault: vault(), todayQueryPrompt: prompt,
      agentKeys: { human_fixture: 'demo-advisor', agent_fixture: 'demo-agent' } });
    try {
      const request = { method: 'POST' as const, url: '/api/v1/today/query', payload: { text: '测试查询' } };
      expect((await fixture.app.inject(request)).statusCode).toBe(401);
      expect((await fixture.app.inject({ ...request, headers: { authorization: 'Bearer demo-agent' } })).statusCode).toBe(403);
      expect((await fixture.app.inject({
        ...request, payload: { text: ' ' }, headers: { authorization: 'Bearer demo-advisor' },
      })).statusCode).toBe(400);
      for (const preset of ['agenda_next_two_weeks', 'customers_baiyun']) {
        expect((await fixture.app.inject({
          ...request, payload: { preset }, headers: { authorization: 'Bearer demo-advisor' },
        })).statusCode).toBe(400);
      }
      expect(prompt).not.toHaveBeenCalled();
    } finally {
      await fixture.close();
    }
  });
});
