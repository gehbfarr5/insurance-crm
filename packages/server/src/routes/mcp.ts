import { canAccessCrmWorkflow, runWorkflowTool, workflowTools } from './workflow.js';
import {canUsePlannerTool,plannerTools,runPlannerTool} from './planner.js';
import type {PlannerIntake} from '../services/planner-intake.js';
import {
  CALL_FILTERS, FOLLOWUP_VIEWS, CAMPAIGN_STAGES,
  CallIntakePreviewInputSchema,
  CampaignMemberInputSchema,
  CreateCustomerInputSchema,
  CreateInteractionInputSchema,
  EnqueueKjgxJobInputSchema,
  ResolveConflictInputSchema,
  UpdateCustomerInputSchema,
  UpsertFollowupInputSchema,
  WriteGuardHaltedError,
} from '@insurance-crm/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  type GoogleSyncService,
  GoogleWriteLockedError,
  GoogleWriteUnknownError,
} from '../services/google-sync.js';
import { GoogleWritePilotDeniedError } from '../services/google-write-pilot.js';
import { IcloudWriteLockedError, type IcloudSyncService } from '../services/icloud-sync.js';
import type { KjgxWritebackService } from '../services/kjgx-worker-api.js';
import type { RemindersSyncService } from '../services/reminders-sync.js';
import type { WechatOpportunityService } from '../services/wechat-opportunities.js';
import { WechatOpportunityStatusSchema, agentProvider } from '@insurance-crm/shared';
import { ConflictError, type CrmStore, NotFoundError } from '../services/store.js';
import { resolveActorFromRequest } from './api.js';

export interface McpToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

const candidateQuery = z.object({
  query:z.string().max(256).optional(),address_query:z.string().max(256).optional(),
  campaign_id:z.string().uuid().optional(),min_premium:z.number().nonnegative().optional(),
  max_premium:z.number().nonnegative().optional(),min_age:z.number().int().min(0).max(120).optional(),
  max_age:z.number().int().min(0).max(120).optional(),gender:z.enum(['男','女','未知']).optional(),
  tags:z.array(z.string().max(100)).max(100).optional(),stage:z.enum(CAMPAIGN_STAGES).optional(),
  call_filter:z.enum(CALL_FILTERS).optional(),view:z.enum(FOLLOWUP_VIEWS).optional(),
  contact_from:z.string().date().optional(), contact_through:z.string().date().optional(),
  exclude_paused:z.boolean().optional(),limit:z.number().int().min(1).max(500).optional(),
  offset:z.number().int().nonnegative().optional(),
}).strict();

export const CRM_MCP_TOOLS: McpToolDef[] = [
  // Read (8)
  {
    name: 'crm_search_customers',
    description: 'Search active CRM customers by query, tags, min_premium, rapport_tag, or quality flags.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        tags: { type: 'array', items: { type: 'string' } },
        min_premium: { type: 'number' },
        rapport_tag: { type: 'string' },
        has_quality_flag: { type: 'boolean' },
        limit: { type: 'integer', minimum: 1, maximum: 500 },
      },
    },
  },
  {
    name: 'crm_preview_call_intake',
    description: 'Check an exact phone number and call time for an existing record. Only proceed to write after confirmation when status is ready. This tool does not write records.',
    inputSchema: {
      type: 'object',
      required: ['phone', 'occurred_at'],
      properties: {
        phone: { type: 'string', minLength: 1, maxLength: 64, description: 'The phone number shown in the call record.' },
        occurred_at: { type: 'string', format: 'date-time', description: 'Actual call start with an explicit time zone.' },
        time_precision: { type: 'string', enum: ['minute', 'second'], default: 'minute' },
        source_call_id: { type: 'string', minLength: 1, maxLength: 200, description: 'A stable identifier for this call, if available.' },
      },
    },
  },
  {
    name: 'crm_get_customer_360',
    description: 'Fetch full 360 customer dossier: profile, policies, recent 20 interactions, followups, links, writeback jobs, and open conflicts.',
    inputSchema: {
      type: 'object',
      required: ['customer_id'],
      properties: { customer_id: { type: 'string' } },
    },
  },
  {
    name: 'crm_list_campaigns',
    description: 'List platform event / supervisor list campaigns with member funnel stages.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'crm_filter_candidates',
    description: 'Filter campaign candidates replacing legacy Python screening rules.',
    inputSchema: {
      type: 'object',
      properties: {
        campaign_id: { type: 'string' },
        query: { type:'string' }, address_query: { type:'string' },
        tags: { type:'array', items:{type:'string'} }, offset:{type:'integer', minimum:0},
        call_filter:{type:'string', enum:CALL_FILTERS}, view:{type:'string', enum:FOLLOWUP_VIEWS},
        contact_from:{type:'string',format:'date'}, contact_through:{type:'string',format:'date'},
        min_premium: { type: 'number' }, max_premium:{type:'number'},
        min_age: { type: 'integer' }, max_age: { type: 'integer' },
        gender: { type: 'string' },
        stage: { type: 'string' },
        exclude_paused: { type: 'boolean' },
        limit: { type: 'integer' },
      },
    },
  },
  {
    name: 'crm_list_followups',
    description: 'List open or completed followups synced with Apple Reminders (工作待办 Work).',
    inputSchema: {
      type: 'object',
      properties: { status: { type: 'string' }, customer_id: { type: 'string' } },
    },
  },
  {
    name: 'crm_list_conflicts',
    description: 'List 3-Way sync conflicts between CRM and iPhone Contacts/Reminders or KJGX.',
    inputSchema: {
      type: 'object',
      properties: { status: { type: 'string' } },
    },
  },
  {
    name: 'crm_kjgx_job_status',
    description: 'Check KJGX writeback queue jobs and readback receipts.',
    inputSchema: {
      type: 'object',
      properties: {
        job_id: { type: 'string' },
        customer_id: { type: 'string' },
        execution_status: { type: 'string' },
      },
    },
  },
  // Write (6)
  {
    name: 'crm_create_customer',
    description: 'Create a customer after strict exact dedup by phone and ID HMAC.',
    inputSchema: {
      type: 'object',
      required: ['name'],
      properties: {
        name: { type: 'string' },
        gender: { type: 'string' },
        birthday: { type: 'string' },
        primary_phone: { type: 'string' },
        address: { type: 'string' },
        source_type: { type: 'string' },
        id_no: { type: 'string' },
      },
    },
  },
  {
    name: 'crm_update_customer',
    description: 'Update customer profile enforcing optimistic lock expected_version and optional KJGX writeback.',
    inputSchema: {
      type: 'object',
      required: ['customer_id', 'expected_version'],
      properties: {
        customer_id: { type: 'string' },
        expected_version: { type: 'integer' },
        primary_phone: { type: 'string' },
        address: { type: 'string' },
        birthday: { type: 'string' },
        rapport_tag: { type: 'string' },
        manual_summary: { type: 'string' },
        crm_only: { type: 'boolean', description: '此次编辑仅保存于 CRM' },
        enqueue_kjgx_writeback: { type: 'boolean' },
      },
    },
  },
  {
    name: 'crm_log_interaction',
    description: 'Append an interaction timeline entry. For a regular interaction, reuse its request_id (UUID) on retry. For confirmed phone intake, supply the actual call time and reuse the same source_call_id on retry. This mode cannot create followups or KJGX jobs.',
    inputSchema: {
      type: 'object',
      required: ['customer_id', 'channel', 'outcome', 'summary'],
      properties: {
        customer_id: { type: 'string' },
        campaign_id: { type: ['string', 'null'] },
        channel: { type: 'string' },
        occurred_at: { type: 'string', format: 'date-time' },
        outcome: { type: 'string' },
        summary: { type: 'string' },
        source_call_id: { type: 'string', minLength: 1, maxLength: 200 },
        request_id: { type: 'string', format: 'uuid', description: 'Ordinary interactions only. source_call_id takes precedence for phone intake.' },
        crm_only: { type: 'boolean' },
        followup_title: { type: 'string' },
        enqueue_kjgx_visit: { type: 'boolean' },
      },
    },
  },
  {
    name: 'crm_upsert_followup',
    description: 'Create or update a followup with a stable request_id. Set crm_only to keep it in CRM.',
    inputSchema: {
      type: 'object',
      required: ['customer_id', 'title'],
      properties: {
        request_id: { type: 'string', format:'uuid' },
        crm_only: { type: 'boolean' },
        interaction_id: { type: 'string', format:'uuid' },
        id: { type: 'string' },
        customer_id: { type: 'string' },
        title: { type: 'string' },
        due_at: { type: 'string' },
        priority: { type: 'string' },
        status: { type: 'string' },
        expected_version: { type: 'integer' },
      },
    },
  },
  {
    name: 'crm_update_campaign_member',
    description: 'Advance a customer through platform event two-round screening stages.',
    inputSchema: {
      type: 'object',
      required: ['campaign_id', 'customer_id'],
      properties: {
        campaign_id: { type: 'string' },
        customer_id: { type: 'string' },
        stage: { type: 'string' },
        invite_result: { type: 'string' },
        invite_reply: { enum: ['invited','accepted','tentative','declined','withdrawn'] },
        notified_at: { type: ['string','null'], format: 'date-time' },
        round2_notes: { type: 'string' },
        expected_updated_at: { type: ['string', 'null'], format: 'date-time' },
      },
    },
  },
  {
    name: 'crm_stage_import_draft',
    description: 'Stage Family Card OCR, Excel rows, or AI-extracted notes into import_staging before commit.',
    inputSchema: {
      type: 'object',
      required: ['source_kind', 'normalized_draft'],
      properties: {
        source_kind: { type: 'string' },
        source_ref: { type: 'string' },
        normalized_draft: { type: 'object' },
        validation_warnings: { type: 'array', items: { type: 'string' } },
      },
    },
  },
  // Sync & Writeback (3)
  {
    name: 'crm_sync_icloud_preview',
    description: 'Preview 3-Way Diff and full CRM dossier note for iCloud Contacts/Reminders without mutating data.',
    inputSchema: {
      type: 'object',
      properties: {
        customer_id: { type: 'string' },
        query: { type: 'string' },
        min_premium: { type: 'number' },
        only_with_phone: { type: 'boolean' },
        has_manual_summary: { type: 'boolean' },
        limit: { type: 'integer', minimum: 1, maximum: 50 },
        offset: { type: 'integer', minimum: 0 },
      },
    },
  },
  {
    name: 'crm_sync_icloud_apply',
    description: 'Apply safe iCloud sync updates with ETag checks, CardDAV writeback, optional Reminders sync, and conflict resolutions.',
    inputSchema: {
      type: 'object',
      properties: {
        customer_id: { type: 'string' },
        customer_ids: { type: 'array', items: { type: 'string' }, maxItems: 50 },
        query: { type: 'string' },
        min_premium: { type: 'number' },
        only_with_phone: { type: 'boolean' },
        has_manual_summary: { type: 'boolean' },
        session_id: { type: 'string' },
        create_missing: { type: 'boolean' },
        limit: { type: 'integer', minimum: 1, maximum: 50 },
        offset: { type: 'integer', minimum: 0 },
        include_reminders: { type: 'boolean' },
        resolutions: { type: 'array', items: { type: 'object' } },
      },
    },
  },
  {
    name: 'crm_kjgx_enqueue_writeback',
    description: 'Enqueue a KJGX writeback draft (defaults to pending_review awaiting human approval).',
    inputSchema: {
      type: 'object',
      required: ['customer_id', 'job_type', 'payload_target'],
      properties: {
        customer_id: { type: 'string' },
        job_type: { type: 'string' },
        payload_target: { type: 'object' },
        field_diff: { type: 'array', items: { type: 'object' } },
        auto_approve: { type: 'boolean' },
      },
    },
  },
  // Google Workspace Official API Backup Dual-Track + v1.6.1 Writing Engine (iCloud primary)
  {
    name: 'crm_google_status',
    description:
      'Check Google Workspace backup dual-track readiness (iCloud is primary): OAuth config, write gates, UNKNOWN stop-write guard, target calendars (工作 / 生日 🎉), 客户 contact group, and 4 Google Tasks lists.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'crm_google_contacts_preview',
    description:
      'Preview v1.6.1 Contact Note (v1.4 §3.4 template with plaintext id_no, zero policy/CRM fields, native 客户 group) and phone-first match status against Google Contacts backup track without writing.',
    inputSchema: {
      type: 'object',
      properties: {
        customer_id: { type: 'string' },
        query: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: 50 },
      },
    },
  },
  {
    name: 'crm_google_contacts_sync',
    description:
      'Sync a CRM customer to Google Contacts backup track (客户 group, v1.6.1 note including id_no, phone-first dedup, ETag lock, mandatory 3-field readback).',
    inputSchema: {
      type: 'object',
      required: ['customer_id'],
      properties: {
        customer_id: { type: 'string' },
        create_missing: { type: 'boolean' },
      },
    },
  },
  {
    name: 'crm_google_calendar_list',
    description: 'List events from Google 工作 (backup) or 生日 🎉 (private birthdays) calendar by date range or query.',
    inputSchema: {
      type: 'object',
      properties: {
        calendar: { type: 'string', enum: ['work', 'birthday'] },
        calendar_id: { type: 'string' },
        time_min: { type: 'string' },
        time_max: { type: 'string' },
        query: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: 250 },
      },
    },
  },
  {
    name: 'crm_google_calendar_upsert_event',
    description:
      'Create or update a v1.6.1 platform event ([✅/📨/❌] 👥, empty session omits status emoji), 1-on-1 client visit, or private birthday in Google Calendar (backup track; iCloud is primary) with lockscreen title safety check, explicit +08:00 timezone, ETag guard, readback, and optional companion reminders.',
    inputSchema: {
      type: 'object',
      required: ['mode'],
      properties: {
        mode: { type: 'string', enum: ['platform_event', 'one_on_one', 'birthday'] },
        event_id: { type: 'string' },
        request_id: { type: 'string', format: 'uuid', description: 'Reuse the same ID when retrying event creation.' },
        expected_etag: { type: 'string' },
        cancelled: { type: 'boolean' },
        start_iso: { type: 'string' },
        end_iso: { type: 'string' },
        location: { type: 'string' },
        activity_name: { type: 'string' },
        entry_requirement: { type: 'string' },
        attendees: { type: 'array', items: { type: 'object' } },
        business_type: {
          type: 'string',
          enum: ['platform_event', 'first_visit', 'needs_proposal', 'signing', 'policy_service', 'relationship'],
        },
        summary_text: { type: 'string' },
        customer_id: { type: 'string' },
        customer_name: { type: 'string' },
        customer_phone: { type: 'string' },
        colleague_name: { type: 'string' },
        purpose: { type: 'string' },
        next_steps: { type: 'array', items: { type: 'string' } },
        log_date: { type: 'string' },
        log_fact: { type: 'string' },
        solar_birthday_date: { type: 'string' },
        create_companion_reminders: { type: 'boolean' },
      },
    },
  },
  {
    name: 'crm_google_tasks_sync',
    description:
      'Bidirectional sync between CRM followups and Google Tasks v1.0 four lists. Pass followup_id for a single CRM followup. User-deleted tasks are never recreated.',
    inputSchema: { type: 'object', properties: { followup_id: { type: 'string', format: 'uuid' } } },
  },
  {
    name: 'crm_wechat_status',
    description: 'Check read-only WeChat Runtime connection status, watched group count, and pending activity opportunity drafts.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'crm_wechat_list_opportunities',
    description: 'List WeChat-discovered company activity / client benefit opportunity drafts with objective CRM customer matches. Never auto-promotes.',
    inputSchema: {
      type: 'object',
      properties: {
        status: { type: 'string', enum: ['pending_review', 'promoted', 'dismissed'] },
      },
    },
  },
  {
    name: 'crm_wechat_scan_groups',
    description: 'Scan ONLY whitelisted WeChat work groups to stage pending_review activity opportunity drafts. Never reads DMs and never creates campaigns or calendar events.',
    inputSchema: {
      type: 'object',
      properties: {
        chat_username: { type: 'string' },
        lookback_hours: { type: 'integer', minimum: 1, maximum: 336 },
        provider: { type: 'string', enum: ['antigravity', 'codex', 'deepseek', 'custom'] },
        force_full_lookback: { type: 'boolean' },
      },
    },
  },
];

const JsonRpcSchema = z.object({
  jsonrpc: z.literal('2.0'),
  id: z.union([z.string(), z.number(), z.null()]).optional(),
  method: z.string(),
  params: z.record(z.string(), z.unknown()).optional(),
});

export function registerMcpRoute(
  app: FastifyInstance,
  deps: {
    store: CrmStore;
    icloudSync: IcloudSyncService;
    remindersSync: RemindersSyncService;
    googleSync: GoogleSyncService;
    kjgxService: KjgxWritebackService;
    authMode: 'bearer' | 'dev';
    keyMap: Map<string, string>;
    planner:PlannerIntake;
    wechatOpportunities: WechatOpportunityService;
    serverVersion: string;
  },
) {
  const { store, icloudSync, remindersSync, googleSync, kjgxService, authMode, keyMap, wechatOpportunities } = deps;

  app.get('/crm-mcp', async (req, reply) => {
    const actor = resolveActorFromRequest(req, authMode, keyMap);
    if (!actor) {
      return reply.code(401).send({ error: 'UNAUTHORIZED', message: 'Valid Agent Bearer Key required' });
    }
    return reply.header('Allow', 'POST, DELETE').code(405).send({
      error: 'METHOD_NOT_ALLOWED',
      message: 'This Streamable HTTP MCP server uses POST JSON-RPC only (no SSE GET stream).',
    });
  });

  app.delete('/crm-mcp', async (req, reply) => {
    const actor = resolveActorFromRequest(req, authMode, keyMap);
    if (!actor) {
      return reply.code(401).send({ error: 'UNAUTHORIZED', message: 'Valid Agent Bearer Key required' });
    }
    return reply.code(204).send();
  });

  app.post('/crm-mcp', async (req, reply) => {
    const actor = resolveActorFromRequest(req, authMode, keyMap);
    if (!actor) {
      return reply.code(401).send({ error: 'UNAUTHORIZED', message: 'Valid Agent Bearer Key required' });
    }

    const parsed = JsonRpcSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Invalid JSON-RPC 2.0 request' },
      });
    }

    const { id = null, method, params = {} } = parsed.data;

    if (method === 'initialize') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: '2025-03-26',
          capabilities: { tools: {} },
          serverInfo: { name: 'insurance-crm-mcp', version: deps.serverVersion },
        },
      };
    }

    if (method === 'ping') {
      return {
        jsonrpc: '2.0',
        id,
        result: {},
      };
    }

    if (method.startsWith('notifications/')) {
      return reply.code(202).send();
    }

    if (method === 'tools/list') {
      return {
        jsonrpc: '2.0',
        id,
        result: { tools: [...CRM_MCP_TOOLS, ...workflowTools.filter(tool => canAccessCrmWorkflow(actor, tool.name)),
          ...plannerTools.filter(tool=>canUsePlannerTool(actor,tool.name))] },
      };
    }

    if (method === 'tools/call') {
      const name = String(params.name ?? '');
      const args = (params.arguments ?? {}) as Record<string, unknown>;

      try {
        let data: unknown;
        if (plannerTools.some(tool=>tool.name===name)) {
          data=await runPlannerTool(deps.planner,name,args,actor);
        } else if (workflowTools.some(tool => tool.name === name)) {
          if (!canAccessCrmWorkflow(actor, name)) {
            return { jsonrpc: '2.0', id, result: { isError: true, content: [{type:'text', text: JSON.stringify({
              error: 'FORBIDDEN', message: '该身份尚未获得此操作权限',
            })}] } };
          }
          data = await runWorkflowTool(name, args, store, actor);
        } else switch (name) {
          case 'crm_search_customers':
            data = await store.searchCustomers(args as never);
            break;
          case 'crm_preview_call_intake':
            data = await store.previewCallIntake(CallIntakePreviewInputSchema.parse(args));
            break;
          case 'crm_get_customer_360': {
            const customerId = String(args.customer_id ?? '');
            const detail = await store.getCustomer360(customerId);
            const idMap = await store.getDecryptedIdMap([customerId]);
            data = {
              ...detail,
              customer: { ...detail.customer, id_no: idMap.get(customerId) ?? null },
            };
            break;
          }
          case 'crm_list_campaigns':
            data = await store.listCampaigns();
            break;
          case 'crm_filter_candidates':
            data = await store.filterCandidates(candidateQuery.parse(args));
            break;
          case 'crm_list_followups':
            data = await store.listFollowups(args as never);
            break;
          case 'crm_list_conflicts':
            data = await store.listConflicts(typeof args.status === 'string' ? args.status : undefined);
            break;
          case 'crm_kjgx_job_status':
            if (typeof args.job_id === 'string') {
              data = await store.getKjgxJob(args.job_id);
            } else {
              data = await store.listKjgxJobs(args as never);
            }
            break;
          case 'crm_create_customer':
            if (args.source_type === 'family_card_ocr') throw new Error('家庭卡须由顾问核对后确认建档');
            data = await store.createCustomer(CreateCustomerInputSchema.parse(args), actor);
            break;
          case 'crm_update_customer': {
            const customerId = String(args.customer_id ?? '');
            data = await store.updateCustomer(customerId, UpdateCustomerInputSchema.parse(args), actor);
            break;
          }
          case 'crm_log_interaction': {
            const customerId = String(args.customer_id ?? '');
            const { replayed, ...logRes } = await store.logInteraction(customerId, CreateInteractionInputSchema.parse(args), actor);
            if (!replayed && logRes.followup && remindersSync.isConfigured && remindersSync.writeEnabled) {
              try {
                const detail = await store.getCustomer360(logRes.followup.customer_id);
                const pushRes = await remindersSync.pushFollowup(logRes.followup, detail.customer, actor);
                if (pushRes.followup) logRes.followup = pushRes.followup;
              } catch {
                // Non-blocking sync hook
              }
            }
            data = logRes;
            break;
          }
          case 'crm_upsert_followup': {
            const fu = await store.upsertFollowup(UpsertFollowupInputSchema.parse(args), actor);
            if (!fu.replayed && fu.external_sync_allowed !== false && remindersSync.isConfigured && remindersSync.writeEnabled) {
              try {
                const detail = await store.getCustomer360(fu.customer_id);
                const pushRes = await remindersSync.pushFollowup(fu, detail.customer, actor, args.status !== undefined && args.expected_version !== undefined);
                data = pushRes.followup ?? fu;
              } catch {
                data = fu;
              }
            } else {
              data = fu;
            }
            break;
          }
          case 'crm_update_campaign_member': {
            const { campaign_id, ...patch } = args;
            const input = CampaignMemberInputSchema.parse(patch);
            data = await store.updateCampaignMember(z.string().uuid().parse(campaign_id), input.customer_id, input, actor);
            break;
          }
          case 'crm_stage_import_draft':
            data = await store.stageImportDraft(args as never, actor);
            break;
          case 'crm_sync_icloud_preview':
            data = await icloudSync.previewSync({
              customerId: typeof args.customer_id === 'string' ? args.customer_id : undefined,
              query: typeof args.query === 'string' ? args.query : undefined,
              minPremium: typeof args.min_premium === 'number' ? args.min_premium : undefined,
              onlyWithPhone: typeof args.only_with_phone === 'boolean' ? args.only_with_phone : undefined,
              hasManualSummary: typeof args.has_manual_summary === 'boolean' ? args.has_manual_summary : undefined,
              limit: typeof args.limit === 'number' ? args.limit : undefined,
              offset: typeof args.offset === 'number' ? args.offset : undefined,
            });
            break;
          case 'crm_sync_icloud_apply': {
            const contactRes = await icloudSync.applySync(
              {
                customerId: typeof args.customer_id === 'string' ? args.customer_id : undefined,
                customerIds: Array.isArray(args.customer_ids)
                  ? args.customer_ids.filter((x): x is string => typeof x === 'string')
                  : undefined,
                query: typeof args.query === 'string' ? args.query : undefined,
                minPremium: typeof args.min_premium === 'number' ? args.min_premium : undefined,
                onlyWithPhone: typeof args.only_with_phone === 'boolean' ? args.only_with_phone : undefined,
                hasManualSummary: typeof args.has_manual_summary === 'boolean' ? args.has_manual_summary : undefined,
                sessionId: typeof args.session_id === 'string' ? args.session_id : undefined,
                createMissing: typeof args.create_missing === 'boolean' ? args.create_missing : undefined,
                limit: typeof args.limit === 'number' ? args.limit : undefined,
                offset: typeof args.offset === 'number' ? args.offset : undefined,
                resolutions: Array.isArray(args.resolutions)
                  ? args.resolutions.map((r) => ({
                      conflict_id: String((r as Record<string, unknown>).conflict_id),
                      ...ResolveConflictInputSchema.parse(r),
                    }))
                  : undefined,
              },
              actor,
            );
            if (args.include_reminders === true) {
              try {
                const remindersSyncRes = await remindersSync.syncAll(actor);
                data = { ...contactRes, reminders_sync: remindersSyncRes };
              } catch (err) {
                // Contacts and Reminders use independent transports. Keep the
                // verified contact result visible when the optional reminder
                // bridge is unavailable so callers do not retry the contact
                // write as if the whole operation had failed.
                data = {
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
            } else {
              data = contactRes;
            }
            break;
          }
          case 'crm_kjgx_enqueue_writeback':
            data = await kjgxService.enqueue(EnqueueKjgxJobInputSchema.parse(args), actor);
            break;
          case 'crm_google_status':
            data = await googleSync.getStatus();
            break;
          case 'crm_google_contacts_preview':
            data = await googleSync.previewContactsSync({
              customerId: typeof args.customer_id === 'string' ? args.customer_id : undefined,
              query: typeof args.query === 'string' ? args.query : undefined,
              limit: typeof args.limit === 'number' ? args.limit : undefined,
            });
            break;
          case 'crm_google_contacts_sync':
            data = await googleSync.syncContactToGoogle(String(args.customer_id ?? ''), actor, {
              createMissing: typeof args.create_missing === 'boolean' ? args.create_missing : undefined,
            });
            break;
          case 'crm_google_calendar_list':
            data = await googleSync.listCalendarEvents({
              calendarTarget: args.calendar === 'birthday' ? 'birthday' : 'work',
              calendarId: typeof args.calendar_id === 'string' ? args.calendar_id : undefined,
              timeMin: typeof args.time_min === 'string' ? args.time_min : undefined,
              timeMax: typeof args.time_max === 'string' ? args.time_max : undefined,
              query: typeof args.query === 'string' ? args.query : undefined,
              maxResults: typeof args.limit === 'number' ? args.limit : undefined,
            });
            break;
          case 'crm_google_calendar_upsert_event':
            data = await googleSync.upsertCalendarEvent(
              {
                mode: (args.mode as 'platform_event' | 'one_on_one' | 'birthday') ?? 'platform_event',
                eventId: typeof args.event_id === 'string' ? args.event_id : undefined,
                requestId: z.string().uuid().optional().parse(args.request_id),
                expectedEtag: typeof args.expected_etag === 'string' ? args.expected_etag : undefined,
                cancelled: typeof args.cancelled === 'boolean' ? args.cancelled : undefined,
                startIso: typeof args.start_iso === 'string' ? args.start_iso : undefined,
                endIso: typeof args.end_iso === 'string' ? args.end_iso : undefined,
                location: typeof args.location === 'string' ? args.location : undefined,
                activityName: typeof args.activity_name === 'string' ? args.activity_name : undefined,
                entryRequirement: typeof args.entry_requirement === 'string' ? args.entry_requirement : undefined,
                attendees: Array.isArray(args.attendees) ? (args.attendees as never) : undefined,
                businessType: typeof args.business_type === 'string' ? (args.business_type as never) : undefined,
                summaryText: typeof args.summary_text === 'string' ? args.summary_text : undefined,
                customerId: typeof args.customer_id === 'string' ? args.customer_id : undefined,
                customerName: typeof args.customer_name === 'string' ? args.customer_name : undefined,
                customerPhone: typeof args.customer_phone === 'string' ? args.customer_phone : undefined,
                colleagueName: typeof args.colleague_name === 'string' ? args.colleague_name : undefined,
                purpose: typeof args.purpose === 'string' ? args.purpose : undefined,
                nextSteps: Array.isArray(args.next_steps)
                  ? args.next_steps.filter((x): x is string => typeof x === 'string')
                  : undefined,
                logDate: typeof args.log_date === 'string' ? args.log_date : undefined,
                logFact: typeof args.log_fact === 'string' ? args.log_fact : undefined,
                solarBirthdayDate:
                  typeof args.solar_birthday_date === 'string' ? args.solar_birthday_date : undefined,
                createCompanionReminders:
                  typeof args.create_companion_reminders === 'boolean'
                    ? args.create_companion_reminders
                    : undefined,
              },
              actor,
            );
            break;
          case 'crm_google_tasks_sync':
            data = await googleSync.syncFollowupsToGoogleTasks(
              actor,
              z.string().uuid().optional().parse(args.followup_id),
            );
            break;
          case 'crm_wechat_status':
            data = await wechatOpportunities.getStatus();
            break;
          case 'crm_wechat_list_opportunities':
            data = {
              opportunities: await wechatOpportunities.listOpportunities(
                args.status ? WechatOpportunityStatusSchema.parse(args.status) : undefined,
              ),
            };
            break;
          case 'crm_wechat_scan_groups':
            data = await wechatOpportunities.scanWatchedGroups({
              chatUsername: typeof args.chat_username === 'string' ? args.chat_username : undefined,
              lookbackHours: typeof args.lookback_hours === 'number' ? args.lookback_hours : undefined,
              provider: args.provider ? agentProvider.parse(args.provider) : undefined,
              forceFullLookback: args.force_full_lookback === true,
            });
            break;
          default:
            return {
              jsonrpc: '2.0',
              id,
              error: { code: -32601, message: `Unknown MCP tool: ${name}` },
            };
        }

        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(data) }],
            structuredContent: data,
          },
        };
      } catch (err) {
        const code =
          err instanceof IcloudWriteLockedError
            ? 'ICLOUD_WRITE_LOCKED'
            : err instanceof GoogleWriteLockedError || err instanceof GoogleWritePilotDeniedError
              ? err.code
              : err instanceof WriteGuardHaltedError
                ? 'WRITE_GUARD_UNKNOWN_HALTED'
                : err instanceof GoogleWriteUnknownError
                  ? 'GOOGLE_WRITE_UNKNOWN'
                  : err instanceof ConflictError
                    ? 'CONFLICT'
                    : err instanceof NotFoundError
                      ? 'NOT_FOUND'
                      : 'INVALID_INPUT';
        return {
          jsonrpc: '2.0',
          id,
          result: {
            isError: true,
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  error: code,
                  message: err instanceof Error ? err.message : String(err),
                  latest: err instanceof ConflictError ? err.latest : undefined,
                }),
              },
            ],
          },
        };
      }
    }

    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not supported: ${method}` },
    };
  });
}
