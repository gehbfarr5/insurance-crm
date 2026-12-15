import {createHash, timingSafeEqual} from 'node:crypto';
import type {FastifyInstance, FastifyRequest, FastifyReply} from 'fastify';
import {z} from 'zod';
import {agentProvider} from '@insurance-crm/shared';
import {claimDraft, finishDraft, workerHeartbeat} from '../services/intake-worker.js';

function authenticate(req: FastifyRequest, reply: FastifyReply, done: () => void) {
  const token = process.env.CRM_INTAKE_WORKER_TOKEN;
  const digest = (s:string) => createHash('sha256').update(s).digest();
  if (!token || !timingSafeEqual(digest(req.headers.authorization || ''), digest('Bearer '+token))) {
    void reply.code(401).send({error:'UNAUTHORIZED'});
    return;
  }
  done();
}

export function registerIntakeWorkerRoutes(app: FastifyInstance) {
  const options = {preHandler:authenticate, logLevel:'warn' as const, bodyLimit:120000};
  const providers=z.object({providers:z.array(agentProvider).min(1).max(agentProvider.options.length)});
  app.post('/intake-worker/v1/heartbeat', options, async (req, reply) => {
    const input = providers.safeParse(req.body);
    if (!input.success) return reply.code(400).send({error:'INVALID_WORKER'});
    workerHeartbeat(input.data.providers);
    return {ok:true};
  });
  app.post('/intake-worker/v1/claim', options, async (req, reply) => {
    const input = providers.safeParse(req.body);
    if (!input.success) return reply.code(400).send({error:'INVALID_WORKER'});
    return {job:claimDraft(input.data.providers)};
  });
  app.post('/intake-worker/v1/result', options, async (req, reply) => {
    const input = z.object({id:z.string().uuid(), raw:z.string().max(60000).optional()}).safeParse(req.body);
    if (!input.success) return reply.code(400).send({error:'INVALID_RESULT'});
    if (!finishDraft(input.data.id,input.data.raw)) return reply.code(409).send({error:'JOB_EXPIRED'});
    return {ok:true};
  });
}
