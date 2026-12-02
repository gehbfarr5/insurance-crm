import { createHash, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { AppleNotesWorker, appleNoteResult } from '../services/apple-notes.js';

const claimBody = z.object({}).strict();
const resultBody = z.object({ id: z.string().uuid(), result: appleNoteResult }).strict();

export function registerAppleNotesWorker(app: FastifyInstance, token: string): AppleNotesWorker {
  const worker = new AppleNotesWorker();
  const digest = (value: string) => createHash('sha256').update(value).digest();
  const expected = digest('Bearer ' + token);
  function authenticate(req: FastifyRequest, reply: FastifyReply, done: () => void) {
    if (!token || !timingSafeEqual(expected, digest(req.headers.authorization ?? ''))) {
      void reply.code(401).send({error:'UNAUTHORIZED'});
      return;
    }
    done();
  }
  const options = { preHandler: authenticate, logLevel: 'warn' as const, bodyLimit: 160_000 };
  app.post('/notes-worker/v1/claim', options, async (req, reply) => {
    if (!claimBody.safeParse(req.body).success) return reply.code(400).send({error:'INVALID_CLAIM'});
    return { job: worker.claim() };
  });
  app.post('/notes-worker/v1/result', options, async (req, reply) => {
    const input = resultBody.safeParse(req.body);
    if (!input.success) return reply.code(400).send({error:'INVALID_RESULT'});
    if (!worker.finish(input.data.id, input.data.result)) return reply.code(409).send({error:'JOB_EXPIRED'});
    return {ok:true};
  });
  app.addHook('onClose', async () => { worker.close(); });
  return worker;
}
