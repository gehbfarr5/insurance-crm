import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MUSE_REMINDER_LISTS } from '@insurance-crm/shared';
import { buildApp } from '../app.js';
import { IdVault } from '../crypto/id-vault.js';
import { AppleDeliveryJournal } from '../services/apple-deliveries.js';
import { GoogleSyncService } from '../services/google-sync.js';
import { RemindersSyncService } from '../services/reminders-sync.js';
import { DEMO_IDS } from '../services/seed-demo.js';
import { InMemoryDemoStore } from '../services/store.js';

const human = { actorType: 'human', actorId: 'human_fixture' } as const;
const daemon = { actorType: 'sync_daemon', actorId: 'fixture_sync' } as const;
const vault = () => new IdVault('ab'.repeat(32), 'cd'.repeat(32));
const noNetwork = vi.fn(async () => { throw new Error('Unexpected outbound fetch in local regression test'); });

beforeEach(() => {
  noNetwork.mockClear();
  vi.stubGlobal('fetch', noNetwork);
});
afterEach(() => {
  vi.unstubAllGlobals();
  expect(noNetwork).not.toHaveBeenCalled();
});

describe('CRM v2 • cross-provider follow-up integrity', () => {
  it('moving a Google task must not cancel the CRM follow-up or delete its Apple reminder', async () => {
    const store = new InMemoryDemoStore(vault());
    const followup = await store.upsertFollowup({
      customer_id: DEMO_IDS.cust1, title: '合成回访', status: 'open',
    }, human);
    // Run the real polling loop, isolating the fixture from unrelated demo reminders.
    const list = store.listFollowups.bind(store);
    vi.spyOn(store, 'listFollowups').mockImplementation(async params =>
      (await list(params)).filter(row => row.id === followup.id));

    const reminders = new Map<string, Record<string, unknown>>();
    const deletions: string[] = [];
    const apple = new RemindersSyncService(store, {
      bridgeUrl: 'https://fixture.invalid', bridgeToken: 'fixture', writeEnabled: true,
      fetchImpl: async (input, init) => {
        const url = new URL(String(input));
        if (init?.method === 'POST' && url.pathname === '/reminders') {
          const row = { ...JSON.parse(String(init.body)), id: 'apple-original' };
          reminders.set(row.id, row);
          return Response.json(row);
        }
        if (init?.method === 'DELETE') {
          const id = decodeURIComponent(url.pathname.split('/').at(-1)!);
          deletions.push(id);
          reminders.delete(id);
          return Response.json({ ok: true });
        }
        if ((init?.method ?? 'GET') === 'GET' && url.pathname === '/reminders') {
          return Response.json({ list_title: MUSE_REMINDER_LISTS.work, reminders: [...reminders.values()] });
        }
        throw new Error('Unexpected mock Apple call');
      },
    });
    apple.setDeliveryJournal(new AppleDeliveryJournal());
    expect((await apple.syncAll(daemon)).ok).toBe(true);
    expect((await store.getFollowup(followup.id)).icloud_reminder_id).toBe('apple-original');

    const lists = Object.entries(MUSE_REMINDER_LISTS).map(([id, title]) => ({ id, title }));
    let location = 'work';
    let task: Record<string, unknown> | undefined;
    let creations = 0;
    const google = new GoogleSyncService(store, {
      enabled: true, tasksWriteEnabled: true,
      clientId: 'fixture', clientSecret: 'fixture', refreshToken: 'fixture',
      fetchImpl: async (input, init) => {
        const { pathname } = new URL(String(input));
        if (pathname === '/token') return Response.json({ access_token: 'fixture' });
        if (pathname.endsWith('/@me/lists')) return Response.json({ items: lists });
        const match = pathname.match(/\/lists\/([^/]+)\/tasks(?:\/([^/]+))?$/);
        if (!match) throw new Error('Unexpected mock Google call');
        const [, listId, taskId] = match;
        if (init?.method === 'POST') {
          creations++;
          task = { ...JSON.parse(String(init.body)), id: 'google-original', etag: 'e1' };
          return Response.json(task);
        }
        const found = task && listId === location;
        if (taskId) return found && taskId === task?.id ? Response.json(task) : Response.json({}, { status: 404 });
        return Response.json({ items: found ? [task] : [] });
      },
    });
    const syncGoogle = () => google.syncFollowupsToGoogleTasks(human, followup.id);
    expect((await syncGoogle()).pushed).toBe(1);
    expect(task).toMatchObject({ id: 'google-original', status: 'needsAction' });
    expect((await syncGoogle()).skipped_user_deleted).toBe(0);

    // No tombstone. Same live task and FollowupID are now visible in another list.
    location = 'personal';
    const afterMove = await syncGoogle();
    const crm = await store.getFollowup(followup.id);
    await apple.syncAll(daemon);
    expect.soft(afterMove.skipped_user_deleted, 'a move is not a deletion').toBe(0);
    expect.soft(crm.status, 'the CRM follow-up remains open').toBe('open');
    expect.soft(deletions, 'no DELETE should be sent to Apple').toEqual([]);
    expect.soft(reminders.has('apple-original'), 'the Apple original survives').toBe(true);
    expect.soft((await store.getFollowup(followup.id)).icloud_reminder_id).toBe('apple-original');
    expect(creations).toBe(1);
  });
});

describe('CRM v2 • existing REST intake contract', () => {
  it('manual items bypass the model and confirmation reports each outcome by ID', async () => {
    const organize = vi.fn(async () => ({ items: [] }));
    const h = await buildApp({
      storage: 'memory', authMode: 'dev', logger: false, vault: vault(),
      deliveryIntervalSeconds: 0, remindersAutoSyncIntervalSec: 0, intakeModel: { organize },
    });
    try {
      const post = (route: string, payload: Record<string, unknown>) =>
        h.app.inject({ method: 'POST', url: '/api/v1/intake/' + route, payload });
      const text = '合成工作备忘';
      const manual = await post('preview', { text, items: [] });
      expect(manual.statusCode).toBe(200);
      expect(manual.json()).toMatchObject({ model_status: 'manual', items: [] });
      const preview = await post('preview', {
        text, items: [
          { destination: 'crm_work_memo', operation: 'create', body: text },
          { destination: 'crm_timeline', operation: 'create', body: '未指定客户' },
        ],
      });
      expect(preview.statusCode).toBe(200);
      const { draft_id, revision, items } = preview.json();
      const [ready, blocked] = items;
      expect(ready.ready).toBe(true);
      expect(blocked.ready).toBe(false);
      const args = { draft_id, revision, confirmed: true, item_ids: [ready.id, blocked.id] };
      const confirmed = await post('confirm', args);
      expect(confirmed.statusCode).toBe(200);
      expect(confirmed.json().items).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: ready.id, status: 'verified' }),
        expect.objectContaining({ id: blocked.id, status: 'blocked' }),
      ]));
      expect((await post('confirm', args)).statusCode).toBe(200);
      expect((await h.store.listMemos()).filter(m => m.body === text)).toHaveLength(1);
      expect(organize).not.toHaveBeenCalled();
    } finally {
      await h.close();
    }
  });
});
