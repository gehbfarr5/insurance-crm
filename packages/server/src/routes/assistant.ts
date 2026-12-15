import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { AgentToolSchemas } from '@insurance-crm/shared';
import { AgentForbiddenError, type AgentScope, type AgentService } from '../services/agent-service.js';
import { AssistantUnavailable, type AssistantConnectionsStore } from '../services/assistant-connections.js';
import { interpret, runWorkflow } from '../services/assistant-drafts.js';
import { routeAssistant, type AssistantRuntime } from '../services/assistant-route.js';
import type { ActorContext } from '../services/store.js';

export interface AssistantDeps {
  connections:AssistantConnectionsStore;
  service:AgentService;
}
export function registerAssistantRoutes(v1:FastifyInstance, {service,connections}:AssistantDeps,
  actorOf:(req:FastifyRequest)=>ActorContext, onError:(e:unknown,reply:FastifyReply)=>unknown,
  runtime:AssistantRuntime) {
  function human(fn:(scope:AgentScope,req:FastifyRequest)=>Promise<unknown>) {
    return async(req:FastifyRequest,reply:FastifyReply)=>{
      reply.header('cache-control','no-store');
      const actor=actorOf(req);
      if(actor.actorType!=='human')return reply.code(403).send({error:'FORBIDDEN'});
      try {
        return await fn({connection:'web',advisor:actor.actorId,external:false},req);
      } catch(e) {
        if(e instanceof AgentForbiddenError)return reply.code(403).send({error:e.code,message:e.message});
        if(e instanceof AssistantUnavailable)return reply.code(503).send({error:'ASSISTANT_UNAVAILABLE',message:e.message});
        return onError(e,reply);
      }
    };
  }
  const base='/assistant/';
  const id=(req:FastifyRequest)=>z.object({id:z.string()}).parse(req.params).id;
  for(const name of Object.keys(AgentToolSchemas)) {
    v1.post(base+name,human((scope,req)=>service.call(scope,name,req.body)));
  }
  v1.get(base+'proposals',human(async scope=>({proposals:await service.list(scope)})));
  v1.get(base+'pending-count',human(scope=>service.pendingCount(scope)));
  for(const op of ['preview','confirm','reject'] as const) {
    v1.post(base+'proposals/:id/'+op,human((scope,req)=>service[op](scope,id(req),req.body)));
  }
  v1.get(base+'connections',human(scope=>connections.list(scope.advisor)));
  v1.post(base+'connections/:id',human((scope,req)=>{
    const {mode}=z.object({mode:z.enum(['off','read','propose'])}).strict().parse(req.body);
    return connections.set(scope.advisor,id(req),mode);
  }));
  v1.post(base+'workflow',human((_scope,req)=>runWorkflow(connections,req.body)));
  v1.post(base+'interpret',human((_scope,req)=>interpret(runtime.todayQueryPrompt,req.body)));
  v1.post(base+'route',human((_scope,req)=>routeAssistant(runtime,actorOf(req),req.body)));
}
