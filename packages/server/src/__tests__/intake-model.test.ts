import {afterEach, describe, expect, it, vi} from 'vitest';
import Fastify from 'fastify';
import {registerIntakeWorkerRoutes} from '../routes/intake-worker.js';
import {ChatIntakeModel, configuredIntakeModel, intakeProviderStatus} from '../services/intake-model.js';

afterEach(() => vi.unstubAllEnvs());

describe('human draft providers', () => {
  it('sends only the current source to the selected chat service and drops model-supplied object ids', async () => {
    const req = vi.fn(async () => Response.json({choices:[{message:{content:JSON.stringify({items:[
      {destination:'crm_work_memo',body:'样例文字',target_id:'not-approved'},
    ]})}}]}));
    const model = new ChatIntakeModel('https://example.test/chat/completions','fixture','fixture',req);
    const output = await model.organize('仅写示例工作备忘');
    const request = req.mock.calls[0] as unknown as [string,RequestInit];
    const body = JSON.parse(String(request[1].body));
    expect(body.messages.at(-1)).toEqual({role:'user',content:'仅写示例工作备忘'});
    expect(output.items[0]).toEqual({operation:'create',destination:'crm_work_memo',body:'样例文字'});
  });
  it('separates the worker credential, claims once and verifies only a successful model result', async () => {
    vi.stubEnv('CRM_INTAKE_WORKER_TOKEN','synthetic-worker');
    const app = Fastify();
    registerIntakeWorkerRoutes(app);
    const claim = (token:string) => app.inject({method:'POST',url:'/intake-worker/v1/claim',
      headers:{authorization:'Bearer '+token},payload:{providers:['antigravity']}});
    try {
      expect((await claim('wrong')).statusCode).toBe(401);
      expect((await claim('synthetic-worker')).json().job).toBeNull();
      const entry = configuredIntakeModel('antigravity')!;
      const preview = entry.organize('样例');
      const job = (await claim('synthetic-worker')).json().job;
      expect(job.text).toBe('样例');
      expect((await claim('synthetic-worker')).json().job).toBeNull();
      const result = () => app.inject({method:'POST',url:'/intake-worker/v1/result',
        headers:{authorization:'Bearer synthetic-worker'},payload:{id:job.id,raw:'{"items":[],"question":"目标？"}'}});
      expect((await result()).statusCode).toBe(200);
      expect((await preview).question).toBe('目标？');
      expect((await result()).statusCode).toBe(409);
      expect(intakeProviderStatus().find(p=>p.id==='antigravity')?.verified).toBe(true);
    } finally {await app.close();}
  });
});
