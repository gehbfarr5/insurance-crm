import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../app.js';

describe('Huawei Call Recording Intake & Structured Debrief', () => {
  let handle: Awaited<ReturnType<typeof buildApp>>;

  beforeAll(async () => {
    vi.stubEnv('CRM_DEEPSEEK_API_KEY', 'mock-ds-key');
    vi.stubEnv('CRM_AGENT_DEFAULT_PROVIDER', 'deepseek');

    const asrFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith('/health')) {
        return new Response(JSON.stringify({ ok: true, engine: 'sensevoice-small-int8' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.endsWith('/transcribe')) {
        return new Response(
          JSON.stringify({
            ok: true,
            text: '客户说原来12月22号来不了，改约12月24号下午两点来职场，另外提到家里现有两份重疾险想顺便做保单检视。',
            duration_sec: 42.5,
            segments: 2,
            engine: 'sensevoice-small-int8',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response('not found', { status: 404 });
    };

    const origFetch = globalThis.fetch;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      if (String(input).includes('api.deepseek.com')) {
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    outcome: 'invited',
                    summary: '客户原定12月22日无法到场，已改约12月24日14:00参加职场活动，并提出希望做保单检视。',
                    policy_clues: ['客户提到家中现有两份重疾险，希望做保单检视'],
                    objections_or_facts: ['12月22日有事无法到场，改约12月24日'],
                    campaign_replies: [],
                    suggested_followup: {
                      title: '提醒客户携带重疾险保单资料参加12月24日活动',
                      action_type: 'policy_review',
                      due_at: '2026-12-24T10:00:00+08:00',
                    },
                    questions: [],
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return origFetch(input, init);
    });

    handle = await buildApp({
      storage: 'memory',
      authMode: 'bearer',
      agentKeys: { human_web: 'human-tok', antigravity: 'agent-tok' },
      asrBridgeUrl: 'http://127.0.0.1:18771',
      asrBridgeToken: 'asr-secret',
      asrFetch,
    });
  });

  afterAll(async () => {
    await handle.close();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it('reports ASR status and rejects non-human callers', async () => {
    const denied = await handle.app.inject({
      method: 'GET',
      url: '/api/v1/call-recording/status',
      headers: { authorization: 'Bearer agent-tok' },
    });
    expect(denied.statusCode).toBe(403);

    const ok = await handle.app.inject({
      method: 'GET',
      url: '/api/v1/call-recording/status',
      headers: { authorization: 'Bearer human-tok' },
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({
      asr_enabled: true,
      asr_engine: 'sensevoice-small-int8',
      default_provider: 'deepseek',
    });
  });

  it('parses Huawei filename, matches CRM customer, transcribes, extracts structured draft, and commits idempotently', async () => {
    const created = await handle.store.createCustomer(
      { name: '测试华为客户', primary_phone: '13911112222', gender: '女', source_type: 'manual' },
      { actorType: 'human', actorId: 'human_web' },
    );
    const fakeAudio = Buffer.alloc(256, 0x11).toString('base64');

    const analyzeRes = await handle.app.inject({
      method: 'POST',
      url: '/api/v1/call-recording/analyze',
      headers: { authorization: 'Bearer human-tok' },
      payload: {
        filename: '测试华为客户_13911112222_20261222140530.m4a',
        audio_base64: fakeAudio,
        provider: 'deepseek',
      },
    });
    expect(analyzeRes.statusCode).toBe(200);
    const analyzed = analyzeRes.json();
    expect(analyzed.matched_customer?.id).toBe(created.customer.id);
    expect(analyzed.parsed_meta.occurred_at).toBe('2026-12-22T14:05:30+08:00');
    expect(analyzed.asr_engine).toBe('sensevoice-small-int8');
    expect(analyzed.draft.policy_clues).toHaveLength(1);
    expect(analyzed.draft.suggested_followup?.action_type).toBe('policy_review');

    const requestId = randomUUID();
    const commitPayload = {
      request_id: requestId,
      customer_id: created.customer.id,
      source_call_id: analyzed.source_call_id,
      occurred_at: analyzed.parsed_meta.occurred_at,
      outcome: analyzed.draft.outcome,
      summary: analyzed.draft.summary,
      policy_clues: analyzed.draft.policy_clues,
      objections_or_facts: analyzed.draft.objections_or_facts,
      members: [],
      next: {
        kind: 'new',
        title: analyzed.draft.suggested_followup.title,
        action_type: analyzed.draft.suggested_followup.action_type,
        due_at: analyzed.draft.suggested_followup.due_at,
      },
      sync_google_contact: false,
      sync_google_task: false,
    };

    const commitRes = await handle.app.inject({
      method: 'POST',
      url: '/api/v1/call-recording/commit',
      headers: { authorization: 'Bearer human-tok' },
      payload: commitPayload,
    });
    expect(commitRes.statusCode).toBe(200);
    const committed = commitRes.json();
    expect(committed.crm_saved).toBe(true);
    expect(committed.replayed).toBe(false);
    expect(committed.followup_id).toBeTruthy();

    // Idempotent replay with same request_id
    const replayRes = await handle.app.inject({
      method: 'POST',
      url: '/api/v1/call-recording/commit',
      headers: { authorization: 'Bearer human-tok' },
      payload: commitPayload,
    });
    expect(replayRes.statusCode).toBe(200);
    expect(replayRes.json().replayed).toBe(true);
    expect(replayRes.json().interaction_id).toBe(committed.interaction_id);

    const profile = await handle.store.getCustomer360(created.customer.id);
    expect(profile.interactions[0]?.summary).toContain('【保单/保障线索】');
    expect(profile.followups).toHaveLength(1);
  });
});
