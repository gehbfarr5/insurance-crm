import { randomUUID } from 'node:crypto';
import type { Campaign, CampaignAttendance, CampaignListItem, CampaignMember } from '@insurance-crm/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../app.js';

describe('CRM campaign workflow through REST', () => {
  const headers = { authorization: 'Bearer test-muse-campaign' };
  const campaignsUrl = '/api/v1/campaigns';
  const eventDate = '2026-12-02T14:00:00+08:00';
  const occurredAt = '2026-12-02T16:00:00+08:00';
  const actor = { actorId: 'muse', actorType: 'agent' } as const;
  const remindersFetch = vi.fn(async () => new Response(null, { status: 500 }));
  const googleFetch = vi.fn(async () => new Response(null, { status: 500 }));
  const icloudCall = vi.fn(async () => ({}));
  const cardDavCall = vi.fn(async () => { throw new Error('Unexpected CardDAV access'); });
  let handle: Awaited<ReturnType<typeof buildApp>>;

  beforeEach(async () => {
    remindersFetch.mockClear();
    googleFetch.mockClear();
    icloudCall.mockClear();
    cardDavCall.mockClear();
    handle = await buildApp({
      storage: 'memory',
      authMode: 'bearer',
      agentKeys: { muse: 'test-muse-campaign' },
      icloudTransport: { isLive: true, callTool: icloudCall },
      cardDav: {
        discoverAddressBook: cardDavCall,
        listContacts: cardDavCall,
        getCard: cardDavCall,
        createCard: cardDavCall,
        updateCardSurgical: cardDavCall,
        deleteCard: cardDavCall,
      },
      icloudContactsWriteEnabled: true,
      icloudRemindersWriteEnabled: true,
      remindersBridgeUrl: 'http://reminders-fixture.invalid',
      remindersBridgeToken: 'test-bridge',
      remindersAutoSyncIntervalSec: 0,
      remindersFetch,
      googleSync: {
        enabled: true,
        clientId: 'test-google-client',
        clientSecret: 'test-google-secret',
        refreshToken: 'test-google-token',
        contactsWriteEnabled: true,
        calendarWriteEnabled: true,
        tasksWriteEnabled: true,
        fetchImpl: googleFetch,
      },
    });
  });

  afterEach(async () => {
    await handle.close();
  });

  async function createCampaign(name: string): Promise<Campaign> {
    const response = await handle.app.inject({
      method: 'POST', url: campaignsUrl, headers, payload: { request_id: randomUUID(), name, event_date: eventDate },
    });
    expect(response.statusCode).toBe(201);
    return response.json<Campaign>();
  }

  async function createCustomer(name: string) {
    const result = await handle.store.createCustomer({ name, source_type: 'manual' }, actor);
    if (!result.created) throw new Error('Expected a new synthetic customer');
    return result.customer;
  }

  async function addInvitedMember(campaignId: string, customerId: string, expectedUpdatedAt?: string | null) {
    const response = await handle.app.inject({
      method: 'POST',
      url: `${campaignsUrl}/${campaignId}/members`,
      headers,
      payload: { customer_id: customerId, stage: 'invited', invite_result: '已确认邀约', expected_updated_at: expectedUpdatedAt },
    });
    expect(response.statusCode).toBe(200);
    return response.json<CampaignMember>();
  }

  async function readCampaigns() {
    const response = await handle.app.inject({ method: 'GET', url: campaignsUrl, headers });
    expect(response.statusCode).toBe(200);
    return response.json<CampaignListItem[]>();
  }

  function recordAttendance(campaignId: string, customerId: string, payload: Record<string, unknown>) {
    return handle.app.inject({
      method: 'PUT', url: `${campaignsUrl}/${campaignId}/members/${customerId}/attendance`, headers, payload,
    });
  }

  it('requires authentication to read or change campaign data', async () => {
    const campaignId = randomUUID();
    const customerId = randomUUID();
    const responses = await Promise.all([
      handle.app.inject({ method: 'GET', url: campaignsUrl }),
      handle.app.inject({ method: 'POST', url: campaignsUrl, payload: { request_id: randomUUID(), name: '合成平台会' } }),
      handle.app.inject({
        method: 'PATCH', url: `${campaignsUrl}/${campaignId}`, payload: { expected_updated_at: occurredAt, status: 'completed' },
      }),
      handle.app.inject({
        method: 'PUT',
        url: `${campaignsUrl}/${campaignId}/members/${customerId}/attendance`,
        payload: { outcome: 'attended', previous_attendance_id: null, occurred_at: occurredAt },
      }),
    ]);
    expect(responses.map(({ statusCode }) => statusCode)).toEqual([401, 401, 401, 401]);
  });

  it('creates one campaign for a replayed request and saves its recap with an optimistic lock', async () => {
    const payload = {
      request_id: randomUUID(),
      name: '合成平台会',
      source_name: '合成名单',
      event_date: eventDate,
      status: 'active',
      notes: '会前安排',
    };
    const create = (body: typeof payload) => handle.app.inject({ method: 'POST', url: campaignsUrl, headers, payload: body });
    const created = await create(payload);
    expect(created.statusCode).toBe(201);
    const campaign = created.json<Campaign>();
    expect(campaign).toMatchObject({ name: payload.name, source_name: payload.source_name, status: 'active', notes: '会前安排' });
    expect(Date.parse(campaign.event_date!)).toBe(Date.parse(eventDate));

    const replay = await create(payload);
    expect([200, 201]).toContain(replay.statusCode);
    expect(replay.json<Campaign>().id).toBe(campaign.id);
    expect((await create({ ...payload, name: '冲突的名称' })).statusCode).toBe(409);

    const patch = (body: Record<string, unknown>) => handle.app.inject({
      method: 'PATCH', url: `${campaignsUrl}/${campaign.id}`, headers, payload: body,
    });
    const correctedDate = '2026-12-02T15:00:00+08:00';
    const updated = await patch({
      expected_updated_at: campaign.updated_at,
      event_date: correctedDate,
      status: 'completed',
      notes: '会后复盘',
    });
    expect(updated.statusCode).toBe(200);
    expect(updated.json<Campaign>().updated_at).not.toBe(campaign.updated_at);
    const stale = await patch({ expected_updated_at: campaign.updated_at, notes: '过期的会后复盘' });
    expect(stale.statusCode).toBe(409);

    const replayAfterPatch = await create(payload);
    expect([200, 201]).toContain(replayAfterPatch.statusCode);
    expect(replayAfterPatch.json<Campaign>()).toMatchObject({ id: campaign.id, status: 'completed', notes: '会后复盘' });
    expect((await create({ ...payload, event_date: correctedDate, status: 'completed', notes: '会后复盘' })).statusCode).toBe(409);

    const matches = (await readCampaigns()).filter(({ name }) => name === payload.name);
    expect(matches).toEqual([expect.objectContaining({
      id: campaign.id, source_name: payload.source_name, status: 'completed', notes: '会后复盘', members: [],
    })]);
    expect(Date.parse(matches[0]!.event_date!)).toBe(Date.parse(correctedDate));
  });

  it('records, replays, and corrects scoped attendance without creating follow-ups or outbound writes', async () => {
    const campaign = await createCampaign('合成主活动');
    const otherCampaign = await createCampaign('合成其他活动');
    const customer = await createCustomer('合成到场客户');
    const otherCustomer = await createCustomer('合成其他客户');
    const invited = await addInvitedMember(campaign.id, customer.id, null);
    await addInvitedMember(campaign.id, otherCustomer.id);
    await addInvitedMember(otherCampaign.id, customer.id);

    const initialRequest = { outcome: 'attended', previous_attendance_id: null, occurred_at: occurredAt };
    const invalid = await recordAttendance(campaign.id, customer.id, { ...initialRequest, outcome: 'rescheduled' });
    expect(invalid.statusCode).toBe(400);
    const missingVersion = await recordAttendance(campaign.id, customer.id, { outcome: 'not_attended' });
    expect(missingVersion.statusCode).toBe(400);
    const initial = await recordAttendance(campaign.id, customer.id, initialRequest);
    expect(initial.statusCode).toBe(200);
    const attendance = initial.json<CampaignAttendance>();
    expect(attendance).toMatchObject({ id: expect.any(String), outcome: 'attended' });
    expect(Date.parse(attendance.occurred_at)).toBe(Date.parse(occurredAt));
    const replay = await recordAttendance(campaign.id, customer.id, initialRequest);
    expect(replay.statusCode).toBe(200);
    expect(replay.json<CampaignAttendance>()).toEqual(attendance);
    const initialReadback = (await readCampaigns()).find(({ id }) => id === campaign.id);
    expect(initialReadback?.members.find(({ customer_id }) => customer_id === customer.id)).toMatchObject({
      stage: 'attended', attendance,
    });
    const staleInvitation = await handle.app.inject({
      method: 'POST',
      url: `${campaignsUrl}/${campaign.id}/members`,
      headers,
      payload: { customer_id: customer.id, stage: 'invited', expected_updated_at: invited.updated_at },
    });
    expect(staleInvitation.statusCode).toBe(409);

    const correction = { outcome: 'not_attended', previous_attendance_id: attendance.id, occurred_at: occurredAt, correction_reason: '顾问复核签到记录' };
    expect((await recordAttendance(campaign.id, otherCustomer.id, correction)).statusCode).toBe(409);
    expect((await recordAttendance(otherCampaign.id, customer.id, correction)).statusCode).toBe(409);

    const corrected = await recordAttendance(campaign.id, customer.id, correction);
    expect(corrected.statusCode).toBe(200);
    const latest = corrected.json<CampaignAttendance>();
    expect(latest).toMatchObject({ id: expect.any(String), outcome: 'not_attended' });
    expect(latest.id).not.toBe(attendance.id);
    expect((await recordAttendance(campaign.id, customer.id, {
      ...correction, outcome: 'attended',
    })).statusCode).toBe(409);

    const campaigns = await readCampaigns();
    const members = campaigns.find(({ id }) => id === campaign.id)?.members;
    expect(members?.find(({ customer_id }) => customer_id === customer.id)).toMatchObject({
      customer_name: customer.name, invite_result: '已确认邀约', attendance: latest,
    });
    const otherMember = members?.find(({ customer_id }) => customer_id === otherCustomer.id);
    expect(otherMember).toMatchObject({ customer_name: otherCustomer.name, stage: 'invited' });
    expect(otherMember?.attendance).toBeUndefined();
    const otherCampaignMember = campaigns.find(({ id }) => id === otherCampaign.id)?.members[0];
    expect(otherCampaignMember).toMatchObject({ customer_id: customer.id, stage: 'invited' });
    expect(otherCampaignMember?.attendance).toBeUndefined();

    const history = (await handle.store.getCustomer360(customer.id)).interactions;
    expect(history).toHaveLength(2);
    expect(history).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: attendance.id, channel: 'platform_event', campaign_id: campaign.id, outcome: 'attended' }),
      expect.objectContaining({ id: latest.id, channel: 'platform_event', campaign_id: campaign.id, outcome: 'not_attended' }),
    ]));
    expect((await handle.store.getCustomer360(otherCustomer.id)).interactions).toEqual([]);

    for (const customerId of [customer.id, otherCustomer.id]) {
      const profile = await handle.store.getCustomer360(customerId);
      expect(profile.followups).toEqual([]);
      expect(profile.external_links).toEqual([]);
      expect(profile.pending_jobs).toEqual([]);
    }
    expect(remindersFetch).not.toHaveBeenCalled();
    expect(googleFetch).not.toHaveBeenCalled();
    expect(icloudCall).not.toHaveBeenCalled();
    expect(cardDavCall).not.toHaveBeenCalled();
  });

  it('keeps one attendance outcome when competing initial submissions race', async () => {
    const campaign = await createCampaign('合成并发活动');
    const customer = await createCustomer('合成并发客户');
    await addInvitedMember(campaign.id, customer.id);
    const [attended, notAttended] = await Promise.all([
      recordAttendance(campaign.id, customer.id, { outcome: 'attended', previous_attendance_id: null }),
      recordAttendance(campaign.id, customer.id, { outcome: 'not_attended', previous_attendance_id: null }),
    ]);
    expect([attended.statusCode, notAttended.statusCode].sort()).toEqual([200, 409]);
    const winner = (attended.statusCode === 200 ? attended : notAttended).json<CampaignAttendance>();
    const readback = (await readCampaigns()).find(({ id }) => id === campaign.id);
    expect(readback?.members).toEqual([expect.objectContaining({ customer_id: customer.id, attendance: winner })]);
    expect((await handle.store.getCustomer360(customer.id)).interactions).toHaveLength(1);
  });
});
