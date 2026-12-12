// Only transient draft text crosses this queue. A restart cancels pending previews.
import {randomUUID} from 'node:crypto';
import type {ProviderId} from './intake-model.js';
import {intakeDestination, intakeItemInput, IntakeContactFieldsSchema} from '@insurance-crm/shared';

// The worker can draft business fields, never IDs, target records, object versions or actions outside this list.
const item=intakeItemInput.shape;
export const outputSchema={
  type:'object',required:['items'],additionalProperties:false,properties:{
    question:{type:'string'},
    items:{type:'array',maxItems:12,items:{
      type:'object',required:['destination'],additionalProperties:false,
      properties:{
        destination:{type:'string',enum:intakeDestination.options},
        operation:{type:'string',enum:item.operation.removeDefault().options},
        outcome:{type:'string',enum:item.outcome.unwrap().options},
        status:{type:'string',enum:item.status.unwrap().options},
        ...Object.fromEntries(['title','body','due_at','start','end'].map(k=>[k,{type:'string'}])),
        contact_fields:{
          type:'object',additionalProperties:false,
          properties:Object.fromEntries(Object.keys(IntakeContactFieldsSchema.shape).map(k=>
            [k,k==='phones'?{type:'array',items:{type:'string'}}:{type:'string'}])),
        },
      },
    }},
  },
};

interface Job {
  provider: ProviderId;
  instructions: string;
  text: string;
  claimed: boolean;
  finish(raw?: string): void;
}
const jobs = new Map<string, Job>();
const seen = new Map<ProviderId, number>();
const timedOut = new Set<ProviderId>();

export function workerHeartbeat(providers: ProviderId[]) {
  for (const id of providers) {
    seen.set(id, Date.now());
    timedOut.delete(id);
  }
}

export function workerStatus(id: ProviderId) {
  if (!process.env.CRM_INTAKE_WORKER_TOKEN || !seen.has(id)) return 'offline';
  if (timedOut.has(id)) return 'timeout';
  // Existing workers can still finish a claimed 74 s CLI task without the heartbeat endpoint.
  if (Array.from(jobs.values()).some(job=>job.provider===id && job.claimed)) return 'busy';
  return seen.get(id)! > Date.now()-45000 ? 'online':'offline';
}

export function workerAvailable(id: ProviderId) {
  const status=workerStatus(id);
  return status==='online' || status==='busy';
}

export function requestWorkerDraft(provider: ProviderId, instructions: string, text: string) {
  if (!workerAvailable(provider)) throw new Error('模型工作机离线');
  if (jobs.size >= 3) throw new Error('模型工作机正忙，请稍后整理');
  const id = randomUUID();
  return new Promise<string>((resolve, reject) => {
    const finish = (raw?: string) => {
      clearTimeout(timer);
      jobs.delete(id);
      if (raw !== undefined) resolve(raw);
      else reject(new Error('模型工作机未能返回草稿，原文可以继续编辑'));
    };
    const timer = setTimeout(()=>{
      timedOut.add(provider);
      finish();
    }, 90000);
    jobs.set(id, {provider, instructions, text, claimed:false, finish});
  });
}

export function claimDraft(providers: ProviderId[]) {
  workerHeartbeat(providers);
  for (const [id, job] of jobs) {
    if (!job.claimed && providers.includes(job.provider)) {
      job.claimed = true;
      return {id, provider:job.provider, instructions:job.instructions, text:job.text, output_schema:outputSchema};
    }
  }
  return null;
}

export function finishDraft(id: string, raw?: string) {
  const job = jobs.get(id);
  if (!job?.claimed) return false;
  workerHeartbeat([job.provider]);
  job.finish(raw);
  return true;
}
