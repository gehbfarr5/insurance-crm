import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { formatMuseReminderPayload } from '@insurance-crm/shared';
import { buildApp } from '../app.js';

const databaseUrl = process.env.CRM_RECOVERY_TEST_DATABASE;
const actor = { actorType: 'human', actorId: 'human_test' } as const;
const headers = { authorization: 'Bearer synthetic-reminder-test' };
const list = '工作待办 Work';

async function setup() {
  type Reminder = { id: string; title: string; desc: string; due_date: string | null; all_day?: boolean; priority: number; completed: boolean };
  const records = new Map<string, Reminder>();
  let writes = 0;
  const mock: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    if (method === 'GET' && url.pathname === '/reminders' && url.searchParams.get('list_title') === list) {
      return Response.json({list_title:list,reminders:[...records.values()]});
    }
    const body = JSON.parse(String(init?.body)) as Reminder & {expected?:Partial<Reminder>};
    if (method === 'POST' && url.pathname === '/reminders') {
      const due = body.all_day && body.due_date && body.due_date.length === 10
        ? body.due_date + 'T00:00:00+00:00'
        : body.due_date;
      const row = {id:`fixture-${randomUUID()}`,title:body.title,desc:body.desc,
        due_date:due,all_day:body.all_day,priority:body.priority,completed:body.completed};
      records.set(row.id,row);
      writes += 1;
      return Response.json(row,{status:201});
    }
    if (method === 'PATCH' && url.pathname.startsWith('/reminders/')) {
      const row = records.get(url.pathname.split('/').at(-1)!);
      if (!row) return Response.json({error:'NOT_FOUND'},{status:404});
      for (const [key,value] of Object.entries(body.expected ?? {})) {
        const current = key === 'due_date' && row.all_day && typeof value === 'string' && value.length === 10
          ? row.due_date?.slice(0, 10) ?? null
          : row[key as keyof Reminder];
        if (current !== value) return Response.json({error:'VERSION_CONFLICT'},{status:409});
      }
      const due = body.all_day && body.due_date && body.due_date.length === 10
        ? body.due_date + 'T00:00:00+00:00'
        : body.due_date;
      Object.assign(row,{title:body.title,desc:body.desc,completed:body.completed,priority:body.priority,due_date:due,all_day:body.all_day});
      writes += 1;
      return Response.json(row);
    }
    throw new Error('Unexpected synthetic reminders request');
  };
  const h = await buildApp({storage:databaseUrl?'postgres':'memory',databaseUrl,authMode:'bearer',
    agentKeys:{human_test:'synthetic-reminder-test'},remindersAutoSyncIntervalSec:0,deliveryIntervalSeconds:0,
    remindersBridgeUrl:'https://reminders.fixture.invalid',remindersBridgeToken:'synthetic-only',
    remindersFetch:mock,icloudRemindersWriteEnabled:true});
  if (!databaseUrl) {
    for (const demo of await h.store.listFollowups()) {
      // Leave demo links intact and give each a matching original. A CRM-only
      // write cannot detach an existing iCloud reminder.
      const id=demo.icloud_reminder_id;
      if (!id) continue;
      const {customer}=await h.store.getCustomer360(demo.customer_id);
      const original=formatMuseReminderPayload(demo,customer.name,customer.legacy_group_key);
      records.set(id,{id,title:original.title,desc:original.notes,due_date:original.dueDate,
        priority:original.priority==='High'?1:0,completed:demo.status==='done'});
    }
  }
  const name = '合成待办客户';
  const created = await h.store.createCustomer({name,source_type:'manual'},actor);
  if (!created.created) throw new Error('Fixture customer was not created');
  const customer = created.customer;
  const create = async () => {
    const response = await h.app.inject({method:'POST',url:'/api/v1/followups',headers,payload:{
      customer_id:customer.id,title:'原约访记录',notes:'原备注',due_at:'2026-12-05T11:00:00.000Z',priority:'high',
    }});
    expect(response.statusCode).toBe(201);
    const followup = await h.store.getFollowup(response.json().id);
    expect(followup.sync_state).toBe('in_sync');
    const remote = records.get(followup.icloud_reminder_id!)!;
    expect(remote).toBeDefined();
    return {followup,remote};
  };
  const sync = async () => (await h.app.inject({method:'POST',url:'/api/v1/sync/reminders/sync',headers})).json();
  const close = async () => {
    try { await h.store.deleteCustomer(customer.id,actor); } finally { await h.close(); }
  };
  return {h,create,sync,records,customer,writes:()=>writes,close};
}

describe('linked iCloud reminder consistency', () => {
  it('merges the iPhone completion with a pending CRM title edit and verifies all fields', async () => {
    const {h,create,sync,customer,writes,close} = await setup();
    try {
      const {followup,remote} = await create();
      await h.store.upsertFollowup({id:followup.id,customer_id:customer.id,title:'改为周末拜访'},actor);
      remote.completed = true;
      remote.due_date = '2026-12-05T19:00:00+08:00';
      const res = await sync();
      expect(res).toMatchObject({ok:true,updated:1,pulled_completed:1});
      expect(writes()).toBe(2);
      expect(remote).toMatchObject({title:customer.name+' 改为周末拜访',completed:true,priority:1});
      expect(await h.store.getFollowup(followup.id)).toMatchObject({title:'改为周末拜访',status:'done',sync_state:'in_sync',
        last_synced_payload:{id:remote.id,title:remote.title,completed:true}});
    } finally { await close(); }
  });

  it('keeps a genuine title conflict visible after importing completion, and converges only on an exact match', async () => {
    const {h,create,sync,customer,records,writes,close} = await setup();
    try {
      const {followup,remote} = await create();
      await h.store.upsertFollowup({id:followup.id,customer_id:customer.id,title:'CRM 改拜访安排'},actor);
      remote.title = '手机独立改了标题';
      remote.completed = true;
      expect(await sync()).toMatchObject({ok:false,updated:0,pulled_completed:1});
      expect(writes()).toBe(1);
      const conflict = await h.store.getFollowup(followup.id);
      expect(conflict).toMatchObject({title:'CRM 改拜访安排',status:'done',sync_state:'conflict',
        last_synced_payload:{title:customer.name+' 原约访记录',completed:true}});
      expect(await sync()).toMatchObject({ok:false,updated:0,pulled_completed:0});
      expect((await h.store.getFollowup(followup.id)).version).toBe(conflict.version);
      remote.title = customer.name+' CRM 改拜访安排';
      expect(await sync()).toMatchObject({ok:true,updated:0});
      expect((await h.store.getFollowup(followup.id)).sync_state).toBe('in_sync');

      records.delete(remote.id);
      expect(await sync()).toMatchObject({ok:false,updated:0});
      expect(await h.store.getFollowup(followup.id)).toMatchObject({status:'done',sync_state:'unlinked',icloud_reminder_id:remote.id});
      expect(writes()).toBe(1);
    } finally { await close(); }
  });

  it('syncs date-only all_day followups cleanly without false readback or conflict mismatches', async () => {
    const {h,sync,records,customer,close} = await setup();
    try {
      const res = await h.app.inject({
        method: 'POST',
        url: '/api/v1/followups',
        headers,
        payload: {
          customer_id: customer.id,
          title: '全天日期回访',
          due_at: '2026-12-25',
          priority: 'medium',
        },
      });
      expect(res.statusCode).toBe(201);
      const saved = await h.store.getFollowup(res.json().id);
      expect(saved.due_at).toBe('2026-12-25');
      expect(saved.sync_state).toBe('in_sync');
      const remote = records.get(saved.icloud_reminder_id!)!;
      expect(remote.all_day).toBe(true);
      expect(remote.due_date).toBe('2026-12-25T00:00:00+00:00');
      expect(await sync()).toMatchObject({ ok: true, pushed: 0, updated: 0, errors: [] });
      expect((await h.store.getFollowup(saved.id)).sync_state).toBe('in_sync');

      // Completing on iPhone pulls completion cleanly on the all-day reminder and allows cleanup.
      remote.completed = true;
      expect(await sync()).toMatchObject({ ok: true, updated: 0, pulled_completed: 1, errors: [] });
      expect(await h.store.getFollowup(saved.id)).toMatchObject({
        due_at: '2026-12-25',
        status: 'done',
        sync_state: 'in_sync',
      });
    } finally { await close(); }
  });
});
