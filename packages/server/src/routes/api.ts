import {registerFamilyCardRoutes} from './family-card.js';
import {registerCallRecordingRoutes} from './call-recording.js';
import type {CallAsrClient} from '../services/call-recording.js';
import {registerWechatRoutes} from './wechat.js';
import type {WechatOpportunityService} from '../services/wechat-opportunities.js';
import { registerAssistantRoutes, type AssistantDeps } from './assistant.js';
import { InvalidCallChoice, MissingCallChoice, StaleCallChoice } from '../services/call-workflows.js';
import type {Pool} from 'pg';
import type {IntakeJournal} from '../services/intake-journal.js';
import type {AppleDeliveryJournal} from '../services/apple-deliveries.js';
import type {ContactDeliveryWorker} from '../services/contact-delivery.js';
import type {CampaignDeliveryWorker} from '../services/campaign-delivery.js';
import {registerAppleDeliveryRoutes} from './apple-deliveries.js';
import {registerRecentWorkRoutes} from './recent-work.js';
import { canAccessCrmWorkflow, registerWorkflowRest } from './workflow.js';
import {
  CallIntakePreviewInputSchema,
  CallResultInputSchema,
  CampaignAttendanceInputSchema,
  CampaignMemberInputSchema,
  CreateCampaignInputSchema,
  CreateCustomerInputSchema,
  CreateInteractionInputSchema, CallTimeCorrectionSchema,
  EnqueueKjgxJobInputSchema,
  ResolveConflictInputSchema,
  UpdateCampaignInputSchema,
  UpdateCustomerInputSchema,
  UpsertFollowupInputSchema,
  WriteGuardHaltedError,
  formatMuseReminderPayload,
} from '@insurance-crm/shared';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { queryDesk } from '../services/desk.js';
import {registerPlannerRoutes} from './planner.js';
import type { JsonPrompt, ProviderId } from '../services/intake-model.js';
import { runTodayQuery } from '../services/today-query.js';
import type {PlannerIntake} from '../services/planner-intake.js';
import {
  type GoogleSyncService,
  GoogleWriteLockedError,
  GoogleWriteUnknownError,
} from '../services/google-sync.js';
import { GoogleWritePilotDeniedError } from '../services/google-write-pilot.js';
import { IcloudWriteLockedError, type IcloudSyncService } from '../services/icloud-sync.js';
import type { KjgxWritebackService } from '../services/kjgx-worker-api.js';
import type { RemindersSyncService } from '../services/reminders-sync.js';
import {
  type ActorContext,
  ConflictError,
  type CrmStore,
  NotFoundError,
  ValidationError,
} from '../services/store.js';

export function resolveActorFromRequest(
  req: FastifyRequest,
  authMode: 'bearer' | 'dev',
  keyMap: Map<string, string>,
): ActorContext | null {
  const header = req.headers.authorization;
  if (header?.startsWith('Bearer ')) {
    const token = header.slice('Bearer '.length).trim();
    const actorId = keyMap.get(token);
    if (actorId) {
      const actorType: ActorContext['actorType'] = actorId.startsWith('human') || actorId.startsWith('jin')
        ? 'human'
        : actorId.includes('pixel')
          ? 'kjgx_worker'
          : 'agent';
      return { actorType, actorId };
    }
    if (authMode === 'bearer') return null;
  }
  if (authMode === 'dev') {
    const hdrActor = req.headers['x-crm-actor'];
    const actorId = typeof hdrActor === 'string' && hdrActor.trim() ? hdrActor.trim() : 'human_web';
    return {
      actorType: actorId.startsWith('human') || actorId.startsWith('jin') ? 'human' : 'agent',
      actorId,
    };
  }
  return null;
}

function handleRouteError(err: unknown, reply: FastifyReply) {
  if (err instanceof IcloudWriteLockedError || err instanceof GoogleWriteLockedError || err instanceof GoogleWritePilotDeniedError) {
    return reply.code(403).send({ error: err.code, message: err.message });
  }
  if (err instanceof WriteGuardHaltedError || err instanceof GoogleWriteUnknownError) {
    return reply.code(503).send({ error: err.code, message: err.message });
  }
  if (err instanceof ConflictError) {
    return reply.code(409).send({ error: err.code, message: err.message, latest: err.latest });
  }
  if (err instanceof NotFoundError) {
    return reply.code(404).send({ error: err.code, message: err.message });
  }
  if (err instanceof ValidationError || err instanceof z.ZodError) {
    return reply.code(400).send({ error: 'INVALID_INPUT', message: err instanceof Error ? err.message : String(err) });
  }
  throw err;
}

export function registerApiRoutes(
  app: FastifyInstance,
  deps: {
    assistant: AssistantDeps;
    store: CrmStore;
    icloudSync: IcloudSyncService;
    remindersSync: RemindersSyncService;
    googleSync: GoogleSyncService;
    kjgxService: KjgxWritebackService;
    planner: PlannerIntake;
    asrClient: CallAsrClient;
    wechatOpportunities: WechatOpportunityService;
    todayQueryPrompt: (preferred?: ProviderId) => JsonPrompt | undefined;
    deliveries: AppleDeliveryJournal;
    intakeJournal: IntakeJournal;
    contactWorker: ContactDeliveryWorker;
    campaignWorker: CampaignDeliveryWorker;
    pool?: Pool;
    authMode: 'bearer' | 'dev';
    keyMap: Map<string, string>;
  },
) {
  const { store, icloudSync, remindersSync, googleSync, kjgxService, authMode, keyMap } = deps;

  const autoPushFollowup = async (
    followup: Awaited<ReturnType<CrmStore['upsertFollowup']>>,
    actor: ActorContext,
    explicitStatus = false,
  ) => {
    if (followup.replayed || followup.external_sync_allowed === false || !remindersSync.isConfigured || !remindersSync.writeEnabled) return followup;
    try {
      const detail = await store.getCustomer360(followup.customer_id);
      const res = await remindersSync.pushFollowup(followup, detail.customer, actor,explicitStatus);
      return res.followup ?? followup;
    } catch {
      return followup;
    }
  };

  app.register(async (v1) => {
    v1.addHook('preHandler', async (req, reply) => {
      const actor = resolveActorFromRequest(req, authMode, keyMap);
      if (!actor) {
        return reply.code(401).send({ error: 'UNAUTHORIZED', message: 'Valid Bearer Access Key required' });
      }
      (req as FastifyRequest & { crmActor: ActorContext }).crmActor = actor;
    });

    const actorOf = (req: FastifyRequest) => (req as FastifyRequest & { crmActor: ActorContext }).crmActor;
    registerFamilyCardRoutes(v1,store,actorOf,authMode==='bearer');
    registerCallRecordingRoutes(v1,{store,asrClient:deps.asrClient,googleSync,actorOf,handleError:handleRouteError});
    registerWechatRoutes(v1,{service:deps.wechatOpportunities,actorOf,handleError:handleRouteError});
    registerAssistantRoutes(v1,deps.assistant,actorOf,handleRouteError,deps);
    registerPlannerRoutes(v1,deps.planner,actorOf,handleRouteError,
      input => runTodayQuery(input, store, deps.planner, deps.todayQueryPrompt));
    registerAppleDeliveryRoutes(v1,deps.deliveries,deps.contactWorker,deps.campaignWorker,icloudSync,remindersSync,actorOf,handleRouteError);
    registerRecentWorkRoutes(v1,store,deps.pool,actorOf,handleRouteError,deps.deliveries,deps.intakeJournal);

    registerWorkflowRest(v1, store, actorOf, handleRouteError);

    v1.get('/dashboard', async () => store.getDashboard());
    v1.get('/workspace/stats', async () => ({stats: await store.workspaceStats()}));
    v1.get('/campaigns/summary', async () => store.listCampaignSummaries());
    v1.get('/today/insights', async () => store.getTodayInsights());

    v1.get('/customers', async (req) => {
      const q = req.query as Record<string, string | undefined>;
      const minPremium = q.min_premium !== undefined && q.min_premium !== '' ? Number(q.min_premium) : undefined;
      return store.searchCustomers({
        query: q.query,
        min_premium: minPremium !== undefined && Number.isFinite(minPremium) ? minPremium : undefined,
        rapport_tag: q.rapport_tag,
        has_quality_flag: q.has_quality_flag === 'true',
        source_type: q.source_type,
        only_with_phone: q.only_with_phone === 'true',
        has_manual_summary: q.has_manual_summary === 'true',
        limit: q.limit ? Number(q.limit) : undefined,
        offset: q.offset ? Number(q.offset) : undefined,
      });
    });

    v1.post('/customers/phone-review', async (req, reply) => {
      try {
        if (actorOf(req).actorType !== 'human') return reply.code(403).send({ error: 'FORBIDDEN' });
        const { phone } = z.object({ phone: z.string().trim().min(1).max(64) }).parse(req.body);
        return { owners: await store.phoneOwners(phone) };
      } catch (err) {
        return handleRouteError(err, reply);
      }
    });

    v1.post('/customers', async (req, reply) => {
      try {
        const input = CreateCustomerInputSchema.parse(req.body);
        if (input.source_type === 'family_card_ocr') throw new ValidationError('请在家庭卡中核对后确认建档');
        const res = await store.createCustomer(input, actorOf(req));
        if (!res.created) {
          return reply.code(409).send({ error: 'DUPLICATE_CANDIDATES', duplicates: res.duplicates });
        }
        return reply.code(201).send(res.customer);
      } catch (err) {
        return handleRouteError(err, reply);
      }
    });

    v1.get('/desk/customers', async (req, reply) => {
      try {
        const q = req.query as Record<string, string | undefined>;
        const num = (v: string | undefined) => {
          if (v === undefined || v.trim() === '') return undefined;
          const n = Number(v);
          return Number.isFinite(n) ? n : undefined;
        };
        return await queryDesk(store, {
          query: q.query,
          gender: q.gender,
          min_age: num(q.min_age),
          max_age: num(q.max_age),
          min_premium: num(q.min_premium),
          max_premium: num(q.max_premium),
          address_query: q.address_query,
          call_filter: q.call_filter,
          view: q.view,
          contact_from: q.contact_from,
          contact_through: q.contact_through,
          sort_by: q.sort_by,
          sort_dir: q.sort_dir,
          limit: num(q.limit),
          offset: num(q.offset),
        });
      } catch (err) {
        return handleRouteError(err, reply);
      }
    });

    v1.get('/customers/:id', async (req, reply) => {
      try {
        const { id } = req.params as { id: string };
        const { include_interaction_id, interaction_offset, interaction_limit } = z.object({
          include_interaction_id: z.string().uuid().optional(),
          interaction_offset: z.coerce.number().int().min(0).max(100000).optional(),
          interaction_limit: z.coerce.number().int().min(1).max(100).optional(),
        }).parse(req.query);
        const detail = await store.getCustomer360(id, include_interaction_id, interaction_offset, interaction_limit);
        const idMap = await store.getDecryptedIdMap([id]);
        return { ...detail, customer: { ...detail.customer, id_no: idMap.get(id) ?? null } };
      } catch (err) {
        return handleRouteError(err, reply);
      }
    });

    v1.patch('/customers/:id', async (req, reply) => {
      try {
        const { id } = req.params as { id: string };
        const input = UpdateCustomerInputSchema.parse(req.body);
        return await store.updateCustomer(id, input, actorOf(req));
      } catch (err) {
        return handleRouteError(err, reply);
      }
    });

    v1.delete('/customers/:id', async (req, reply) => {
      try {
        const { id } = req.params as { id: string };
        return await store.deleteCustomer(id, actorOf(req));
      } catch (err) {
        return handleRouteError(err, reply);
      }
    });

    v1.post('/interactions/call-intake/preview', async (req, reply) => {
      try {
        return await store.previewCallIntake(CallIntakePreviewInputSchema.parse(req.body), actorOf(req));
      } catch (err) {
        return handleRouteError(err, reply);
      }
    });

    v1.post('/customers/:id/call-results', async (req, reply) => {
      try {
        const actor = actorOf(req);
        if (!canAccessCrmWorkflow(actor, 'crm_confirm_call_result')) {
          return reply.code(403).send({ error: 'FORBIDDEN', message: '该身份尚未获得登记通话结果权限' });
        }
        const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
        const result = await store.confirmCallResult(id, CallResultInputSchema.parse(req.body), actor);
        return reply.code(result.replayed ? 200 : 201).send(result);
      } catch (err) {
        if (err instanceof StaleCallChoice || err instanceof InvalidCallChoice || err instanceof MissingCallChoice) {
          const status = err instanceof StaleCallChoice ? 409 : err instanceof MissingCallChoice ? 404 : 400;
          return reply.code(status).send({ error: err.code, message: err.message, write_state: 'not_committed' });
        }
        return handleRouteError(err, reply);
      }
    });

    v1.post('/customers/:id/interactions', async (req, reply) => {
      try {
        const { id } = req.params as { id: string };
        const input = CreateInteractionInputSchema.parse(req.body);
        const actor = actorOf(req);
        const { replayed, ...res } = await store.logInteraction(id, input, actor);
        if (!replayed && res.followup) {
          res.followup = await autoPushFollowup(res.followup, actor);
        }
        return reply.code(201).send(res);
      } catch (err) {
        return handleRouteError(err, reply);
      }
    });

    v1.post('/interactions/:id/correct-time', async (req, reply) => {
      try {
        const actor = actorOf(req);
        if (actor.actorType !== 'human') return reply.code(403).send({error:'FORBIDDEN'});
        const {id} = z.object({id:z.string().uuid()}).parse(req.params);
        return await store.correctCallTime(id, CallTimeCorrectionSchema.parse(req.body), actor);
      } catch (err) {
        return handleRouteError(err, reply);
      }
    });

    v1.delete('/interactions/:id', async (req, reply) => {
      try {
        const { id } = req.params as { id: string };
        return await store.deleteInteraction(id, actorOf(req));
      } catch (err) {
        return handleRouteError(err, reply);
      }
    });

    v1.get('/followups', async (req) => {
      const q = req.query as Record<string, string | undefined>;
      return store.listFollowups({ status: q.status, customer_id: q.customer_id, withCustomer:q.with_customer==='1' });
    });

    v1.post('/followups', async (req, reply) => {
      try {
        const input = UpsertFollowupInputSchema.parse(req.body);
        const actor = actorOf(req);
        const created = await store.upsertFollowup(input, actor);
        const pushed = await autoPushFollowup(created, actor);
        return reply.code(201).send(pushed);
      } catch (err) {
        return handleRouteError(err, reply);
      }
    });

    v1.patch('/followups/:id', async (req, reply) => {
      try {
        const { id } = req.params as { id: string };
        const body = UpsertFollowupInputSchema.omit({id:true, customer_id:true}).extend({
          title: z.string().min(1).nullish(),
          destination: z.literal('crm_only').optional(),
        }).parse(req.body);
        const existing = await store.getFollowup(id);
        const { destination, ...patch } = body;
        const input = {
          ...patch,
          id,
          customer_id: existing.customer_id,
          title: patch.title ?? undefined,
        };
        const actor = actorOf(req);
        // Older clients can send a versioned status-only PATCH for both stores.
        // Verify the exact original *before* committing the CRM transition.
        if (existing.icloud_reminder_id && !destination && (body.status==='open' || body.status==='done') &&
            Object.keys(body).every(key=>key==='status' || key==='expected_version')) {
          if (existing.version!==body.expected_version) throw new ConflictError('请重新核对原待办版本',existing);
          if (!remindersSync.isConfigured || !remindersSync.writeEnabled || existing.external_sync_allowed===false ||
              existing.status==='cancelled') throw new ConflictError('原 iCloud 提醒暂时只读，请先核对原件');
          const {customer}=await store.getCustomer360(existing.customer_id);
          const result=await remindersSync.pushFollowup({...existing,status:body.status},customer,actor,true);
          if (!result.synced || !result.followup) throw new ConflictError(result.error || '原提醒未核实，请重新核对');
          return result.followup;
        }
        const updated = await store.upsertFollowup(input, destination === 'crm_only' ? { ...actor, crmOnly: true } : actor);
        return await autoPushFollowup(updated, actor, input.status !== undefined && input.expected_version !== undefined);
      } catch (err) {
        return handleRouteError(err, reply);
      }
    });

    v1.get('/campaigns', async () => store.listCampaigns());

    v1.post('/campaigns', async (req, reply) => {
      try {
        const input = CreateCampaignInputSchema.parse(req.body);
        if ((input.status === 'cancelled' || input.event_binding !== undefined || input.cancellation_reason !== undefined ||
            input.cancellation_source !== undefined) && !canAccessCrmWorkflow(actorOf(req), 'crm_create_campaign')) {
          return reply.code(403).send({ error: 'FORBIDDEN', message: '该身份尚未获得取消或关联原事件的权限' });
        }
        return reply.code(201).send(await store.createCampaign(input, actorOf(req)));
      } catch (err) {
        return handleRouteError(err, reply);
      }
    });

    v1.patch('/campaigns/:id', async (req, reply) => {
      try {
        const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
        const input = UpdateCampaignInputSchema.parse(req.body);
        if ((input.status === 'cancelled' || input.event_binding !== undefined || input.cancellation_reason !== undefined ||
            input.cancellation_source !== undefined) && !canAccessCrmWorkflow(actorOf(req), 'crm_update_campaign')) {
          return reply.code(403).send({ error: 'FORBIDDEN', message: '该身份尚未获得取消或关联原事件的权限' });
        }
        return await store.updateCampaign(id, input, actorOf(req));
      } catch (err) {
        return handleRouteError(err, reply);
      }
    });

    v1.post('/campaigns/:id/members', async (req, reply) => {
      try {
        const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
        const body = CampaignMemberInputSchema.parse(req.body);
        return await store.updateCampaignMember(id, body.customer_id, body, actorOf(req));
      } catch (err) {
        return handleRouteError(err, reply);
      }
    });

    v1.put('/campaigns/:id/members/:customerId/attendance', async (req, reply) => {
      try {
        const { id, customerId } = z.object({ id: z.string().uuid(), customerId: z.string().uuid() }).parse(req.params);
        const input = CampaignAttendanceInputSchema.parse(req.body);
        return await store.recordCampaignAttendance(id, customerId, input, actorOf(req));
      } catch (err) {
        return handleRouteError(err, reply);
      }
    });

    v1.get('/kjgx/jobs', async (req) => {
      const q = req.query as Record<string, string | undefined>;
      return store.listKjgxJobs({
        customer_id: q.customer_id,
        execution_status: q.execution_status,
        approval_status: q.approval_status,
      });
    });

    v1.post('/kjgx/jobs', async (req, reply) => {
      try {
        const input = EnqueueKjgxJobInputSchema.parse(req.body);
        return reply.code(201).send(await kjgxService.enqueue(input, actorOf(req)));
      } catch (err) {
        return handleRouteError(err, reply);
      }
    });

    v1.post('/kjgx/jobs/:id/approve', async (req, reply) => {
      try {
        const { id } = req.params as { id: string };
        return await kjgxService.approve(id, actorOf(req));
      } catch (err) {
        return handleRouteError(err, reply);
      }
    });

    v1.post('/kjgx/jobs/:id/reject', async (req, reply) => {
      try {
        const { id } = req.params as { id: string };
        return await kjgxService.reject(id, actorOf(req));
      } catch (err) {
        return handleRouteError(err, reply);
      }
    });

    v1.get('/kjgx/worker/status', async () => kjgxService.getWorkerStatus());

    v1.post('/kjgx/worker/probe', async () => kjgxService.probeSession());

    v1.post('/kjgx/worker/h5-check', async (_req, reply) => {
      try {
        return await kjgxService.checkH5Gate();
      } catch (err) {
        return handleRouteError(err, reply);
      }
    });

    v1.post('/kjgx/auth/captcha', async (req, reply) => {
      try {
        const body = z.object({ empNo: z.string().optional() }).optional().parse(req.body);
        return await kjgxService.getLoginCaptcha(body?.empNo);
      } catch (err) {
        return handleRouteError(err, reply);
      }
    });

    v1.post('/kjgx/auth/sms', async (req, reply) => {
      try {
        const body = z.object({ empNo: z.string().optional() }).optional().parse(req.body ?? {});
        return await kjgxService.sendLoginSms(body?.empNo);
      } catch (err) {
        return handleRouteError(err, reply);
      }
    });

    v1.post('/kjgx/auth/login', async (req, reply) => {
      try {
        const body = z
          .object({
            empNo: z.string().optional(),
            password: z.string().optional(),
            verifyId: z.string().optional(),
            verifyCode: z.string().optional(),
            mobilePhone: z.string().optional(),
            smsCode: z.string().optional(),
            devicesn: z.string().optional(),
          })
          .parse(req.body ?? {});
        const res = await kjgxService.loginDirect(body, actorOf(req));
        if (!res.ok) {
          req.log.warn(
            {
              msgcode: res.msgcode,
              message: res.message,
              needs_captcha: res.needs_captcha,
              needs_sms: res.needs_sms,
            },
            'KJGX direct login failed',
          );
          return reply.code(400).send(res);
        }
        return res;
      } catch (err) {
        return handleRouteError(err, reply);
      }
    });

    v1.post('/kjgx/auth/logout', async (req, reply) => {
      try {
        return await kjgxService.logoutSession(actorOf(req));
      } catch (err) {
        return handleRouteError(err, reply);
      }
    });

    v1.post('/kjgx/jobs/:id/execute', async (req, reply) => {
      try {
        const { id } = req.params as { id: string };
        const body = z.object({ dryRun: z.boolean().optional() }).optional().parse(req.body);
        return await kjgxService.executeJob(id, actorOf(req), { dryRun: body?.dryRun });
      } catch (err) {
        return handleRouteError(err, reply);
      }
    });

    v1.post('/kjgx/worker/heartbeat', async (req, reply) => {
      try {
        const body = z
          .object({
            deviceId: z.string().min(1),
            appVersion: z.string().min(1),
            bundleHash: z.string().min(1),
            executorReady: z.boolean().optional(),
            sessionToken: z.string().optional(),
            empNoAes: z.string().optional(),
          })
          .parse(req.body);
        return await kjgxService.recordHeartbeat(body);
      } catch (err) {
        return handleRouteError(err, reply);
      }
    });

    v1.post('/kjgx/worker/claim', async (req, reply) => {
      try {
        const body = z
          .object({
            deviceId: z.string().min(1),
            appVersion: z.string().min(1),
            bundleHash: z.string().min(1),
          })
          .parse(req.body);
        const res = await kjgxService.claimNext(body);
        if (!res.ok) return reply.code(409).send(res);
        return res;
      } catch (err) {
        return handleRouteError(err, reply);
      }
    });

    v1.post('/kjgx/worker/complete', async (req, reply) => {
      try {
        const body = z
          .object({
            jobId: z.string().min(1),
            deviceId: z.string().min(1),
            receipt: z.record(z.string(), z.unknown()),
          })
          .parse(req.body);
        return await kjgxService.completeJob(body.jobId, body.receipt, body.deviceId);
      } catch (err) {
        return handleRouteError(err, reply);
      }
    });

    v1.get('/sync/conflicts', async (req) => {
      const q = req.query as Record<string, string | undefined>;
      return store.listConflicts(q.status);
    });

    v1.post('/sync/conflicts/:id/resolve', async (req, reply) => {
      try {
        const { id } = req.params as { id: string };
        const input = ResolveConflictInputSchema.parse(req.body);
        return await icloudSync.resolveContactConflict(id, input, actorOf(req));
      } catch (err) {
        return handleRouteError(err, reply);
      }
    });

    v1.get('/sync/icloud/preview', async (req) => {
      const q = req.query as Record<string, string | undefined>;
      const minPremium = q.min_premium !== undefined && q.min_premium !== '' ? Number(q.min_premium) : undefined;
      return icloudSync.previewSync({
        customerId: q.customer_id,
        query: q.query,
        minPremium: minPremium !== undefined && Number.isFinite(minPremium) ? minPremium : undefined,
        onlyWithPhone: q.only_with_phone === 'true',
        hasManualSummary: q.has_manual_summary === 'true',
        limit: q.limit ? Number(q.limit) : 20,
        offset: q.offset ? Number(q.offset) : 0,
      });
    });

    v1.post('/sync/icloud/apply', async (req, reply) => {
      try {
        const body = z
          .object({
            customer_id: z.string().optional(),
            customer_ids: z.array(z.string()).max(50).optional(),
            query: z.string().optional(),
            min_premium: z.number().optional(),
            only_with_phone: z.boolean().optional(),
            has_manual_summary: z.boolean().optional(),
            session_id: z.string().optional(),
            create_missing: z.boolean().optional(),
            approved_previews: z.record(z.string().uuid(),z.string().regex(/^[a-f0-9]{64}$/)).optional(),
            limit: z.number().int().min(1).max(50).optional(),
            offset: z.number().int().min(0).optional(),
            include_reminders: z.boolean().optional(),
          })
          .parse(req.body ?? {});
        const actor = actorOf(req);
        const contactRes = await icloudSync.applySync(
          {
            customerId: body.customer_id,
            customerIds: body.customer_ids,
            query: body.query,
            minPremium: body.min_premium,
            onlyWithPhone: body.only_with_phone,
            hasManualSummary: body.has_manual_summary,
            sessionId: body.session_id,
            createMissing: body.create_missing,
            approvedPreviews: body.approved_previews,
            limit: body.limit,
            offset: body.offset,
          },
          actor,
        );
        if (body.include_reminders === true) {
          try {
            const remindersSyncRes = await remindersSync.syncAll(actor);
            return { ...contactRes, reminders_sync: remindersSyncRes };
          } catch (err) {
            // Contact writes may already be verified when the independent
            // reminder bridge fails. Preserve that result and expose the
            // reminder failure as a structured partial result instead of
            // turning the whole request into a misleading 500.
            return {
              ...contactRes,
              reminders_sync: {
                ok: false,
                mode: 'unavailable',
                pushed: 0,
                updated: 0,
                pulled_completed: 0,
                errors: [err instanceof Error ? err.message : String(err)],
              },
            };
          }
        }
        return contactRes;
      } catch (err) {
        return handleRouteError(err, reply);
      }
    });

    v1.get('/sync/reminders/shortcut-pull', async () => {
      const openFollowups = await store.listFollowups({ status: 'open' });
      const search = await store.searchCustomers({ limit: 500 });
      const custMap = new Map(search.customers.map((c) => [c.id, c]));

      const items = [];
      for (const f of openFollowups) {
        if (f.external_sync_allowed === false) continue;
        let cust = custMap.get(f.customer_id);
        if (!cust) {
          try {
            const detail = await store.getCustomer360(f.customer_id);
            cust = detail.customer;
            custMap.set(cust.id, cust);
          } catch {
            continue;
          }
        }
        const payload = formatMuseReminderPayload(f, cust.name, cust.legacy_group_key);
        items.push({
          followup_id: f.id,
          customer_id: f.customer_id,
          customer_name: cust.name,
          list_name: payload.listName,
          title: payload.title,
          due_iso: payload.dueDate,
          priority: payload.priority,
          notes: payload.notes,
          status: f.status,
          version: f.version,
          icloud_reminder_id: f.icloud_reminder_id,
          icloud_list_id: f.icloud_list_id ?? payload.listName,
        });
      }

      return {
        count: items.length,
        mode: 'iphone_shortcut_direct' as const,
        items,
      };
    });

    v1.post('/sync/reminders/shortcut-ack', async (req, reply) => {
      try {
        const body = z
          .object({
            items: z.array(
              z.object({
                followup_id: z.string(),
                icloud_reminder_id: z.string().nullable().optional(),
                icloud_list_id: z.string().nullable().optional(),
                status: z.enum(['open', 'done', 'cancelled']).optional(),
              }),
            ),
          })
          .parse(req.body);

        const existingList = await store.listFollowups();
        const byId = new Map(existingList.map((f) => [f.id, f]));
        const seen = new Map<string, (typeof body.items)[number]>();
        for (const ack of body.items) {
          const prior = seen.get(ack.followup_id);
          if (!prior) {
            seen.set(ack.followup_id, ack);
            continue;
          }
          const same = prior.icloud_reminder_id === ack.icloud_reminder_id &&
            prior.icloud_list_id === ack.icloud_list_id && prior.status === ack.status;
          if (!same) throw new ValidationError('同一待办在同一批次有不同回执，请拆分后重试');
        }
        const updatedIds: string[] = [];

        for (const ack of seen.values()) {
          const existing = byId.get(ack.followup_id);
          if (existing?.external_sync_allowed === false) throw new ValidationError('此待办仅保存在 CRM');
          if (!existing) {
            throw new NotFoundError(`Followup ${ack.followup_id} not found`);
          }
          if (existing.icloud_reminder_id && ack.icloud_reminder_id!==existing.icloud_reminder_id) {
            throw new ConflictError('请从快捷指令读回同一个原提醒的编号后再登记状态');
          }
          const nextReminderId = ack.icloud_reminder_id !== undefined ? ack.icloud_reminder_id : existing.icloud_reminder_id;
          const nextListId = ack.icloud_list_id !== undefined ? ack.icloud_list_id : existing.icloud_list_id;
          const nextStatus = ack.status ?? existing.status;
          const nextSyncState = nextReminderId ? 'in_sync' : existing.sync_state;
          // Shortcuts may retry after a lost HTTP response. Treat a receipt
          // that already matches the current CRM state as a successful no-op,
          // so a retry does not create a spurious version conflict.
          if (existing.icloud_reminder_id === nextReminderId && existing.icloud_list_id === nextListId &&
              existing.status === nextStatus && existing.sync_state === nextSyncState) {
            updatedIds.push(existing.id);
            continue;
          }
          const updated = await store.upsertFollowup(
            {
              id: existing.id,
              customer_id: existing.customer_id,
              status: nextStatus,
              icloud_reminder_id: nextReminderId,
              icloud_list_id: nextListId,
              sync_state: nextSyncState,
              expected_version: existing.version,
            },
            actorOf(req), existing.icloud_reminder_id ?? undefined,
          );
          updatedIds.push(updated.id);
        }

        return {
          updated_count: updatedIds.length,
          updated_ids: updatedIds,
        };
      } catch (err) {
        return handleRouteError(err, reply);
      }
    });

    v1.get('/sync/reminders/status', async (_req, reply) => {
      const status = await remindersSync.getStatus();
      const base = {
        ...status,
        contacts: icloudSync.status,
      };
      if (status.configured === true && status.ok === false) {
        return reply.code(502).send(base);
      }
      return base;
    });

    v1.post('/sync/reminders/sync', async (req, reply) => {
      try {
        return await remindersSync.syncAll(actorOf(req));
      } catch (err) {
        return handleRouteError(err, reply);
      }
    });

    // ==================== Google Workspace Dual-Track Routes ====================
    v1.get('/google/status', async () => googleSync.getStatus());

    v1.get('/google/contacts/preview', async (req, reply) => {
      try {
        const q = req.query as Record<string, string | undefined>;
        return await googleSync.previewContactsSync({
          customerId: q.customer_id,
          query: q.query,
          limit: q.limit ? Number(q.limit) : undefined,
        });
      } catch (err) {
        return handleRouteError(err, reply);
      }
    });

    v1.post('/google/contacts/sync', async (req, reply) => {
      try {
        const body = z
          .object({
            customer_id: z.string(),
            create_missing: z.boolean().optional(),
          })
          .parse(req.body);
        return await googleSync.syncContactToGoogle(body.customer_id, actorOf(req), {
          createMissing: body.create_missing,
        });
      } catch (err) {
        return handleRouteError(err, reply);
      }
    });

    v1.get('/google/calendar/events', async (req, reply) => {
      try {
        const q = req.query as Record<string, string | undefined>;
        return await googleSync.listCalendarEvents({
          calendarTarget: q.calendar === 'birthday' ? 'birthday' : 'work',
          calendarId: q.calendar_id,
          timeMin: q.time_min,
          timeMax: q.time_max,
          query: q.query,
          maxResults: q.limit ? Number(q.limit) : undefined,
        });
      } catch (err) {
        return handleRouteError(err, reply);
      }
    });

    v1.post('/google/calendar/events', async (req, reply) => {
      try {
        return await googleSync.upsertCalendarEvent(req.body as never, actorOf(req));
      } catch (err) {
        return handleRouteError(err, reply);
      }
    });

    v1.post('/google/tasks/sync', async (req, reply) => {
      try {
        const body = z.object({ followup_id: z.string().uuid().optional() }).parse(req.body ?? {});
        return await googleSync.syncFollowupsToGoogleTasks(actorOf(req), body.followup_id);
      } catch (err) {
        return handleRouteError(err, reply);
      }
    });

    v1.post('/google/guard/reconcile', async (req, reply) => {
      try {
        const actor = actorOf(req);
        if (actor.actorType !== 'human') {
          return reply.code(403).send({ error: 'FORBIDDEN', message: 'Google 停写对账需要人工操作' });
        }
        const readbackSchema = z.object({
          receipt_id: z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/),
          observed_at: z.string().datetime({ offset: true }),
          applied: z.boolean(),
        }).transform((receipt) => ({
          receiptId: receipt.receipt_id,
          observedAt: receipt.observed_at,
          applied: receipt.applied,
        }));
        const body = z
          .object({
            channel: z.enum(['contacts', 'calendar', 'tasks']),
            operation_id: z.string().uuid(),
            first_read: readbackSchema,
            second_read: readbackSchema,
          })
          .parse(req.body);
        return await googleSync.reconcileWriteGuard(
          body.channel,
          body.operation_id,
          body.first_read,
          body.second_read,
          actor,
        );
      } catch (err) {
        return handleRouteError(err, reply);
      }
    });

    v1.get('/staging', async (req) => {
      const q = req.query as Record<string, string | undefined>;
      return store.listStaging(q.status);
    });

    v1.post('/staging', async (req, reply) => {
      try {
        const body = z
          .object({
            batch_id: z.string().optional(),
            source_kind: z.enum(['legacy_812_migration', 'excel_upload', 'family_card_ocr', 'agent_note_extract']),
            source_ref: z.string().nullable().optional(),
            raw_payload: z.record(z.string(), z.unknown()).optional(),
            normalized_draft: z.record(z.string(), z.unknown()),
            validation_warnings: z.array(z.string()).optional(),
          })
          .parse(req.body);
        return reply.code(201).send(await store.stageImportDraft(body, actorOf(req)));
      } catch (err) {
        return handleRouteError(err, reply);
      }
    });

    v1.post('/staging/:id/commit', async (req, reply) => {
      try {
        const { id } = req.params as { id: string };
        return await store.commitStaging(id, actorOf(req));
      } catch (err) {
        return handleRouteError(err, reply);
      }
    });

    v1.post('/staging/:id/reject', async (req, reply) => {
      try {
        const { id } = req.params as { id: string };
        return await store.rejectStaging(id, actorOf(req));
      } catch (err) {
        return handleRouteError(err, reply);
      }
    });

    v1.get('/audit', async (req) => {
      const q = req.query as Record<string, string | undefined>;
      return store.listAuditLogs(q.limit ? Number(q.limit) : 30);
    });
  }, { prefix: '/api/v1' });
}
