import {afterEach, describe, expect, it, vi} from 'vitest';
import Fastify from 'fastify';
import {intakeDestination, IntakeContactFieldsSchema} from '@insurance-crm/shared';
import {registerIntakeWorkerRoutes} from '../routes/intake-worker.js';
import {claimDraft, finishDraft, requestWorkerDraft, workerHeartbeat, workerStatus} from '../services/intake-worker.js';
import {parseModelOutput} from '../services/intake-model.js';

afterEach(()=>{vi.useRealTimers();vi.unstubAllEnvs();});

describe('worker liveness during serial previews',()=>{
  it('keeps an in-progress CLI call busy at 60 s and handles worker loss after the 90 s deadline',async()=>{
    vi.stubEnv('CRM_INTAKE_WORKER_TOKEN','fixture');
    vi.useFakeTimers();
    workerHeartbeat(['custom']);
    const task=requestWorkerDraft('custom','instructions','synthetic');
    const timeout=expect(task).rejects.toThrow('未能返回草稿');
    const job=claimDraft(['custom'])!;
    await vi.advanceTimersByTimeAsync(60000);
    expect(workerStatus('custom')).toBe('busy');
    await vi.advanceTimersByTimeAsync(30000);
    await timeout;
    expect(workerStatus('custom')).toBe('timeout');
    expect(finishDraft(job.id,'late')).toBe(false);
    workerHeartbeat(['custom']);
    expect(workerStatus('custom')).toBe('online');
    await vi.advanceTimersByTimeAsync(45001);
    expect(workerStatus('custom')).toBe('offline');
  });
  it('heartbeat never consumes a job; the advertised schema covers every shared contact field', async()=>{
    vi.stubEnv('CRM_INTAKE_WORKER_TOKEN','fixture');
    const app=Fastify();
    registerIntakeWorkerRoutes(app);
    try {
      const heartbeat=()=>app.inject({method:'POST',url:'/intake-worker/v1/heartbeat',
        headers:{authorization:'Bearer fixture'},payload:{providers:['antigravity']}});
      expect((await heartbeat()).json()).toEqual({ok:true});
      const task=requestWorkerDraft('antigravity','instructions','synthetic');
      expect((await heartbeat()).json()).toEqual({ok:true});
      const job=claimDraft(['antigravity'])!;
      const fields=job.output_schema.properties.items.items.properties;
      expect(fields.destination.enum).toEqual(intakeDestination.options);
      expect(Object.keys(fields.contact_fields.properties)).toEqual(Object.keys(IntakeContactFieldsSchema.shape));
      const update={destination:'contact_fields',operation:'update',contact_fields:{fullName:'合成客户',phones:['0000']}};
      expect(finishDraft(job.id,JSON.stringify({items:[update]}))).toBe(true);
      expect(parseModelOutput(await task).items).toEqual([update]);
    } finally {await app.close();}
  });
});

it('manual read mode keeps supported templates local and never sends ambiguous text to a configured model', async()=>{
  const {runTodayQuery}=await import('../services/today-query.js');
  const {InMemoryDemoStore}=await import('../services/store.js');
  const {IdVault}=await import('../crypto/id-vault.js');
  const store=new InMemoryDemoStore(new IdVault('ab'.repeat(32),'cd'.repeat(32)));
  const readCalendar=vi.fn(async()=>({status:'ready' as const,items:[],last_success_at:null}));
  const prompt=vi.fn();
  const ask=(text:string)=>runTodayQuery({text,provider:'manual'},store,{readCalendar},prompt,new Date('2026-12-05T16:01:00Z'));
  await expect(ask('查一下未来两周有哪些日程')).resolves.toMatchObject({kind:'calendar',from:'2026-12-06',through:'2026-12-19'});
  await expect(ask('筛选白云区总保费 5 万以上、近 7 天没外呼的客户')).resolves.toMatchObject({
    kind:'screening',filters:{address_query:'白云区',min_premium:50000,call_filter:'exclude_7d'},
  });
  await expect(ask('筛选近七天没有电话记录的客户')).resolves.toMatchObject({
    kind:'screening',filters:{call_filter:'exclude_7d'},
  });
  await expect(ask('筛白云区总保费 5 万以上、近 7 天没有电话记录的客户')).resolves.toMatchObject({
    kind:'screening',filters:{address_query:'白云区',min_premium:50000,call_filter:'exclude_7d'},
  });
  await expect(ask('筛 40-55 岁、保费 10 万以上且没有电话记录的客户')).resolves.toMatchObject({
    kind:'screening',filters:{min_age:40,max_age:55,min_premium:100000,call_filter:'never_called'},
  });
  await expect(ask('筛 34-50 岁、保费 12 万以上且从未外呼的客户')).resolves.toMatchObject({
    kind:'screening',filters:{min_age:34,max_age:50,min_premium:120000,call_filter:'never_called'},
  });
  await expect(ask('查苏州的未来两周有哪些日程')).resolves.toMatchObject({kind:'clarify'});
  expect(readCalendar).toHaveBeenCalledOnce();
  expect(prompt).not.toHaveBeenCalled();
});
