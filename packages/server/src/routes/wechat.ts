import {
  UpdateCampaignLinkageInputSchema,
  WechatAllowedSenderSchema,
  WechatOpportunityStatusSchema,
  WechatPromoteInputSchema,
  agentProvider,
} from '@insurance-crm/shared';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { ActorContext } from '../services/store.js';
import type { WechatOpportunityService } from '../services/wechat-opportunities.js';

const toggleGroupSchema = z.object({
  chat_name: z.string().trim().min(1).max(200),
  enabled: z.boolean(),
  allowed_senders: z.array(WechatAllowedSenderSchema).max(50).optional(),
}).strict();

const scanBodySchema = z.object({
  chat_username: z.string().trim().max(200).optional(),
  lookback_hours: z.number().int().min(1).max(336).optional(),
  provider: agentProvider.optional(),
  force_full_lookback: z.boolean().optional(),
}).strict();

export function registerWechatRoutes(
  v1: FastifyInstance,
  deps: {
    service: WechatOpportunityService;
    actorOf: (req: FastifyRequest) => ActorContext;
    handleError: (err: unknown, reply: FastifyReply) => unknown;
  },
) {
  const { service, actorOf, handleError } = deps;

  v1.register(async (app) => {
    app.addHook('onRequest', async (_req, reply) => {
      reply.header('Cache-Control', 'no-store');
    });
    app.addHook('preHandler', async (req, reply) => {
      if (actorOf(req).actorType !== 'human') {
        return reply.code(403).send({ error: 'FORBIDDEN', message: '仅顾问可管理微信活动发现。' });
      }
    });

    app.get('/status', async () => service.getStatus());

    app.get('/groups', async () => service.listAvailableGroups());

    app.get('/groups/:chatUsername/members', async (req, reply) => {
      try {
        const { chatUsername } = req.params as { chatUsername: string };
        return await service.listGroupMembers(chatUsername);
      } catch (err) {
        return handleError(err, reply);
      }
    });

    app.put('/groups/:chatUsername', async (req, reply) => {
      try {
        const { chatUsername } = req.params as { chatUsername: string };
        const body = toggleGroupSchema.parse(req.body);
        return await service.setWatchedGroup(chatUsername, body.chat_name, body.enabled, body.allowed_senders);
      } catch (err) {
        return handleError(err, reply);
      }
    });

    app.get('/opportunities', async (req, reply) => {
      try {
        const q = req.query as Record<string, string | undefined>;
        const status = q.status ? WechatOpportunityStatusSchema.parse(q.status) : undefined;
        return { opportunities: await service.listOpportunities(status) };
      } catch (err) {
        return handleError(err, reply);
      }
    });

    app.post('/scan', async (req, reply) => {
      try {
        const body = scanBodySchema.parse(req.body ?? {});
        return await service.scanWatchedGroups({
          chatUsername: body.chat_username,
          lookbackHours: body.lookback_hours,
          provider: body.provider,
          forceFullLookback: body.force_full_lookback,
        });
      } catch (err) {
        return handleError(err, reply);
      }
    });

    app.post('/opportunities/:id/promote', async (req, reply) => {
      try {
        const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
        const body = WechatPromoteInputSchema.parse(req.body);
        return await service.promoteOpportunity(id, body, actorOf(req));
      } catch (err) {
        return handleError(err, reply);
      }
    });

    app.post('/opportunities/:id/dismiss', async (req, reply) => {
      try {
        const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
        return await service.dismissOpportunity(id);
      } catch (err) {
        return handleError(err, reply);
      }
    });

    app.post('/opportunities/:id/restore', async (req, reply) => {
      try {
        const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
        return await service.restoreOpportunity(id);
      } catch (err) {
        return handleError(err, reply);
      }
    });

    app.get('/campaigns/:campaignId/linkage', async (req, reply) => {
      try {
        const { campaignId } = z.object({ campaignId: z.string().uuid() }).parse(req.params);
        return { linkage: await service.getCampaignLinkage(campaignId) };
      } catch (err) {
        return handleError(err, reply);
      }
    });

    app.put('/campaigns/:campaignId/linkage', async (req, reply) => {
      try {
        const { campaignId } = z.object({ campaignId: z.string().uuid() }).parse(req.params);
        const body = UpdateCampaignLinkageInputSchema.parse(req.body);
        return { linkage: await service.upsertCampaignLinkage(campaignId, body) };
      } catch (err) {
        return handleError(err, reply);
      }
    });

    app.post('/campaigns/:campaignId/sync-calendar', async (req, reply) => {
      try {
        const { campaignId } = z.object({ campaignId: z.string().uuid() }).parse(req.params);
        const body = z.object({
          request_id: z.string().uuid(),
          location: z.string().trim().max(240).nullable().optional(),
        }).strict().parse(req.body);
        return await service.syncCampaignToGoogleCalendar(campaignId, body, actorOf(req));
      } catch (err) {
        return handleError(err, reply);
      }
    });
  }, { prefix: '/wechat' });
}
