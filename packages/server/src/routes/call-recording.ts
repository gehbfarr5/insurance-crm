import {
  CallRecordingCommitInputSchema,
  agentProvider,
  parseHuaweiRecordingFilename,
} from '@insurance-crm/shared';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  CallAsrClient,
  CallAsrError,
  CallExtractionError,
  buildCallRecordingSourceId,
  extractCallRecordingDraft,
  matchCustomerCandidates,
} from '../services/call-recording.js';
import type { GoogleSyncService } from '../services/google-sync.js';
import { configuredJsonPrompt, defaultAgentProvider, intakeProviderStatus } from '../services/intake-model.js';
import type { ActorContext, CrmStore } from '../services/store.js';

const MAX_AUDIO_BASE64_CHARS = 36 * 1024 * 1024; // ~26 MB decoded audio

const analyzeInputSchema = z.object({
  filename: z.string().trim().max(260).optional(),
  file_last_modified_ms: z.number().int().positive().optional(),
  audio_base64: z.string().max(MAX_AUDIO_BASE64_CHARS).optional(),
  transcript: z.string().trim().max(20_000).optional(),
  customer_id: z.string().uuid().optional(),
  occurred_at: z.string().datetime({ offset: true }).optional(),
  provider: agentProvider.optional(),
}).strict();

function decodeAudioBase64(raw: string): Buffer {
  const cleaned = raw.includes(',') && raw.startsWith('data:') ? raw.slice(raw.indexOf(',') + 1) : raw;
  const buf = Buffer.from(cleaned.trim(), 'base64');
  if (buf.length < 64 || buf.length > 26 * 1024 * 1024) {
    throw new CallAsrError('音频文件大小无效（支持 64B 至 26MB）。');
  }
  return buf;
}

export function registerCallRecordingRoutes(
  v1: FastifyInstance,
  deps: {
    store: CrmStore;
    asrClient: CallAsrClient;
    googleSync: GoogleSyncService;
    actorOf: (req: FastifyRequest) => ActorContext;
    handleError: (err: unknown, reply: FastifyReply) => unknown;
  },
) {
  const { store, asrClient, googleSync, actorOf, handleError } = deps;

  v1.register(async (app) => {
    app.addHook('onRequest', async (_req, reply) => {
      reply.header('Cache-Control', 'no-store');
    });
    app.addHook('preHandler', async (req, reply) => {
      if (actorOf(req).actorType !== 'human') {
        return reply.code(403).send({ error: 'FORBIDDEN', message: '仅顾问可使用通话录音复盘。' });
      }
    });

    app.get('/status', async () => {
      const [asrHealth, providers] = await Promise.all([
        asrClient.health(),
        Promise.resolve(intakeProviderStatus()),
      ]);
      const configuredProviders = providers.filter((p) => p.configured).map(({ id, label }) => ({ id, label }));
      const preferredDefault = defaultAgentProvider();
      const resolvedDefault =
        configuredProviders.find((p) => p.id === preferredDefault)?.id ??
        configuredProviders.find((p) => p.id === 'deepseek')?.id ??
        configuredProviders[0]?.id ??
        null;

      return {
        asr_enabled: asrHealth.ok,
        asr_engine: asrHealth.engine,
        asr_error: asrHealth.error ?? null,
        providers: configuredProviders,
        default_provider: resolvedDefault,
        google_contacts_enabled: googleSync.contactsWriteEnabled,
        google_tasks_enabled: googleSync.tasksWriteEnabled,
      };
    });

    app.post('/analyze', { bodyLimit: MAX_AUDIO_BASE64_CHARS + 65_536 }, async (req, reply) => {
      try {
        const input = analyzeInputSchema.parse(req.body);
        if (!input.audio_base64 && !input.transcript) {
          return reply.code(400).send({ error: 'INVALID_INPUT', message: '请上传通话录音文件，或直接粘贴转写文本。' });
        }

        const parsedMeta = parseHuaweiRecordingFilename(
          input.filename ?? '',
          input.file_last_modified_ms,
        );
        const occurredAt = input.occurred_at ?? parsedMeta.occurred_at;

        // 1. Resolve customer match
        let matchedCustomer = null;
        let candidateCustomers: Array<{ id: string; name: string; primary_phone: string | null }> = [];
        let recentInteractions: string[] = [];

        if (input.customer_id) {
          const detail = await store.getCustomer360(input.customer_id);
          matchedCustomer = detail.customer;
          candidateCustomers = [{ id: detail.customer.id, name: detail.customer.name, primary_phone: detail.customer.primary_phone }];
          recentInteractions = detail.interactions.slice(0, 3).map((i) => `${i.occurred_at.slice(0, 10)} ${i.summary}`);
        } else if (parsedMeta.phone || parsedMeta.contact_name) {
          const queries = [parsedMeta.phone, parsedMeta.contact_name].filter((x): x is string => Boolean(x));
          const seen = new Map<string, Awaited<ReturnType<typeof store.searchCustomers>>['customers'][number]>();
          for (const q of queries) {
            const res = await store.searchCustomers({ query: q, limit: 15 });
            for (const c of res.customers) seen.set(c.id, c);
          }
          const matchResult = matchCustomerCandidates([...seen.values()], parsedMeta.phone, parsedMeta.contact_name);
          matchedCustomer = matchResult.matched;
          candidateCustomers = matchResult.candidates.map((c) => ({
            id: c.id,
            name: c.name,
            primary_phone: c.primary_phone,
          }));
          if (matchedCustomer) {
            const detail = await store.getCustomer360(matchedCustomer.id);
            recentInteractions = detail.interactions.slice(0, 3).map((i) => `${i.occurred_at.slice(0, 10)} ${i.summary}`);
          }
        }

        // 2. Transcribe audio if provided
        let transcript = input.transcript?.trim() ?? '';
        let durationSec: number | null = null;
        let asrEngine: string | null = transcript ? 'pasted_text' : null;

        if (!transcript && input.audio_base64) {
          const audioBuffer = decodeAudioBase64(input.audio_base64);
          const asr = await asrClient.transcribe(audioBuffer, input.filename ?? 'recording.m4a');
          transcript = asr.text;
          durationSec = asr.duration_sec;
          asrEngine = asr.engine;
        }

        if (!transcript) {
          return reply.code(422).send({
            error: 'EMPTY_TRANSCRIPT',
            message: '未能从录音中识别到有效语音内容，请确认录音清晰或手动粘贴转写文本。',
            duration_sec: durationSec,
            asr_engine: asrEngine,
          });
        }

        // 3. Semantic structured extraction using configured Seoul model worker
        const available = intakeProviderStatus().filter((p) => p.configured);
        const selectedProvider =
          input.provider ??
          (available.some((p) => p.id === defaultAgentProvider()) ? defaultAgentProvider() : undefined) ??
          (available.some((p) => p.id === 'deepseek') ? 'deepseek' : available[0]?.id);

        const prompt = selectedProvider ? configuredJsonPrompt(selectedProvider) : undefined;
        if (!prompt || !selectedProvider) {
          return reply.code(503).send({
            error: 'MODEL_UNAVAILABLE',
            message: '当前没有在线的保顾 Agent 拟稿服务，已保留转写文本，可稍后重试或手动整理。',
            transcript,
            duration_sec: durationSec,
            asr_engine: asrEngine,
            parsed_meta: parsedMeta,
          });
        }

        const campaigns = await store.listCampaigns();
        const activeCampaigns = campaigns.filter((c) => c.status === 'active');

        const draft = await extractCallRecordingDraft({
          transcript,
          occurredAt,
          customerName: matchedCustomer?.name ?? parsedMeta.contact_name,
          campaigns: activeCampaigns,
          recentInteractions,
          prompt,
        });

        const sourceCallId = buildCallRecordingSourceId(parsedMeta.filename, occurredAt, transcript);

        return {
          source_call_id: sourceCallId,
          transcript,
          duration_sec: durationSec,
          asr_engine: asrEngine,
          provider_used: selectedProvider,
          parsed_meta: { ...parsedMeta, occurred_at: occurredAt },
          matched_customer: matchedCustomer
            ? { id: matchedCustomer.id, name: matchedCustomer.name, primary_phone: matchedCustomer.primary_phone }
            : null,
          candidate_customers: candidateCustomers,
          active_campaigns: activeCampaigns.map((c) => ({
            id: c.id,
            name: c.name,
            event_date: c.event_date,
            updated_at: c.updated_at,
          })),
          draft,
        };
      } catch (err) {
        if (err instanceof CallAsrError || err instanceof CallExtractionError) {
          return reply.code(502).send({ error: err.name.toUpperCase(), message: err.message });
        }
        return handleError(err, reply);
      }
    });

    app.post('/commit', async (req, reply) => {
      try {
        const input = CallRecordingCommitInputSchema.parse(req.body);
        const actor = actorOf(req);

        const summarySections = [input.summary.trim()];
        if (input.policy_clues.length) {
          summarySections.push(`【保单/保障线索】${input.policy_clues.join('；')}`);
        }
        if (input.objections_or_facts.length) {
          summarySections.push(`【关键事实/异议】${input.objections_or_facts.join('；')}`);
        }
        const finalSummary = summarySections.join('\n');

        const crmResult = await store.confirmCallResult(
          input.customer_id,
          {
            request_id: input.request_id,
            call: {
              source_call_id: input.source_call_id,
              occurred_at: input.occurred_at,
              outcome: input.outcome,
              summary: finalSummary,
            },
            members: input.members,
            next: input.next
              ? {
                  kind: 'new',
                  title: input.next.title,
                  action_type: input.next.action_type,
                  due_at: input.next.due_at ?? null,
                }
              : undefined,
          },
          actor,
        );

        let googleContact: { ok: boolean; action?: string; readback_verified?: boolean; error?: string } | null = null;
        if (input.sync_google_contact && googleSync.contactsWriteEnabled) {
          try {
            const res = await googleSync.syncContactToGoogle(input.customer_id, actor, { createMissing: true });
            googleContact = { ok: true, action: res.action, readback_verified: res.readback_verified };
          } catch (err) {
            googleContact = { ok: false, error: err instanceof Error ? err.message : String(err) };
          }
        }

        let googleTask: { ok: boolean; pushed?: number; error?: string } | null = null;
        const createdFollowupId = crmResult.followup?.id;
        if (input.sync_google_task && createdFollowupId && googleSync.tasksWriteEnabled) {
          try {
            const res = await googleSync.syncFollowupsToGoogleTasks(actor, createdFollowupId);
            googleTask = {
              ok: res.errors.length === 0,
              pushed: res.pushed + res.updated + res.recovered,
              ...(res.errors.length ? { error: res.errors.join('；') } : {}),
            };
          } catch (err) {
            googleTask = { ok: false, error: err instanceof Error ? err.message : String(err) };
          }
        }

        return {
          crm_saved: true,
          replayed: Boolean(crmResult.replayed),
          interaction_id: crmResult.interaction.id,
          followup_id: createdFollowupId ?? null,
          google_contact: googleContact,
          google_task: googleTask,
        };
      } catch (err) {
        return handleError(err, reply);
      }
    });
  }, { prefix: '/call-recording' });
}
