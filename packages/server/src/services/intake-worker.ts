// Only transient draft text crosses this queue. A restart cancels pending previews.
import {randomUUID} from 'node:crypto';
import type {ProviderId} from './intake-model.js';

interface Job {
  provider: ProviderId;
  instructions: string;
  text: string;
  claimed: boolean;
  finish(raw?: string): void;
}
const jobs = new Map<string, Job>();
const seen = new Map<ProviderId, number>();

export function workerAvailable(id: ProviderId) {
  return Boolean(process.env.CRM_INTAKE_WORKER_TOKEN) && (seen.get(id) ?? 0) > Date.now() - 45000;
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
    const timer = setTimeout(finish, 90000);
    jobs.set(id, {provider, instructions, text, claimed:false, finish});
  });
}

export function claimDraft(providers: ProviderId[]) {
  for (const id of providers) seen.set(id, Date.now());
  for (const [id, job] of jobs) {
    if (!job.claimed && providers.includes(job.provider)) {
      job.claimed = true;
      return {id, provider:job.provider, instructions:job.instructions, text:job.text};
    }
  }
  return null;
}

export function finishDraft(id: string, raw?: string) {
  const job = jobs.get(id);
  if (!job?.claimed) return false;
  job.finish(raw);
  return true;
}
