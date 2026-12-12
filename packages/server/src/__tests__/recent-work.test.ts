import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { buildApp } from '../app.js';
import { addConfirmedAppleWork, summarizeWork, type WorkFact } from '../services/recent-work.js';
import type { DeskResponse, RecentWork, SavedScreening } from '@insurance-crm/shared';

const now=new Date('2026-12-02T00:10:00+08:00');
const at=now.toISOString();
const customer=randomUUID();
describe('advisor work report',()=>{
  it('counts recorded business actions once across external writes, technically repeated dispatches, and Shanghai day boundaries',()=>{
    const call=randomUUID(), group=randomUUID();
    const facts:WorkFact[]=[
      {id:call,title:'已接通',kind:'call',occurred_at:at,customer_id:customer,contacted:true},
      {id:'prior',title:'未接',kind:'call',occurred_at:'2026-12-01T15:59:00Z',customer_id:customer},
      {id:'later',title:'未来的拜访',kind:'visit',occurred_at:'2026-12-02T12:00:00Z'},
      {id:'list1',title:'A',kind:'screening',occurred_at:at,screened:[customer,'other']},
      {id:'list2',title:'B',kind:'screening',occurred_at:at,screened:[customer]},
    ];
    const delivery={group_id:group,created_at:at,reconcile_kind:'intake' as const,after:{}};
    addConfirmedAppleWork(facts,[
      {...delivery,id:'new-event',destination:'icloud_calendar',operation:'create'},
      {...delivery,id:'update',destination:'contact_note',operation:'update'},
      {...delivery,id:'done',destination:'icloud_reminder',operation:'update',after:{status:'done'}},
      {...delivery,id:'poll',group_id:'poll',destination:'reminder',operation:'push',reconcile_kind:undefined},
    ],[{group_id:group,destination:'crm_timeline',record_id:call}]);
    const report=summarizeWork(facts,undefined,now);
    expect(report.week).toEqual({calls:2,contacted:1,visits:0,completed:1,appointments:1,screenings:2,screened_customers:2});
    expect(report.today).toBe('2026-12-02');
    expect(report.days).toHaveLength(28);
    expect(report.days.at(-1)?.count).toBe(3);
    expect(report.entries.find(e=>e.id===call)?.log_group_id).toBe(group);
    expect(JSON.stringify(report.entries)).not.toContain('screened');
    expect(()=>summarizeWork(facts,'2026-11-03',now)).toThrow();
  });

  it('keeps an exact result snapshot across changing filters, guards stale saves and retries and restricts each list to its owner',async()=>{
    const account='human_'+randomUUID();
    const options={ [account]:'synthetic-a', human_b:'synthetic-b', agent:'synthetic-agent' };
    const databaseUrl=process.env.CRM_REPORT_TEST_DATABASE;
    const h=await buildApp({storage:databaseUrl?'postgres':'memory',databaseUrl,authMode:'bearer',agentKeys:options,remindersAutoSyncIntervalSec:0});
    const app=h.app;
    const headers={authorization:'Bearer '+options[account]};
    const prefix='/api/v1';
    const get=async<T>(url:string,token=headers.authorization)=>(await app.inject({method:'GET',url:prefix+url,headers:{authorization:token}})).json<T>();
    try {
      const name='合成筛客'+randomUUID().slice(0,7);
      const create=async(suffix:string)=>{const r=await app.inject({method:'POST',url:prefix+'/customers',headers,payload:{name:name+suffix,source_type:'manual'}});expect(r.statusCode).toBe(201);return r.json().id as string;};
      const one=await create('一');
      const list=await get<DeskResponse>('/desk/customers?query='+encodeURIComponent(name));
      expect(list.total).toBe(1);
      const input={id:randomUUID(),name:'隔离名单',selection_key:list.selection_key,filters:{query:name}};
      const save=(payload:typeof input)=>app.inject({method:'POST',url:prefix+'/screenings',headers,payload});
      expect((await get<RecentWork>('/recent-work')).week.screenings).toBe(0);
      const first=await save(input);
      expect(first.statusCode).toBe(200);expect(first.json<SavedScreening>().count).toBe(1);
      await create('二');
      expect((await save(input)).json<SavedScreening>().id).toBe(input.id);
      expect((await save({...input,id:randomUUID()})).statusCode).toBe(409);
      const saved=await get<DeskResponse>('/screenings/'+input.id+'/customers');
      expect(saved.items.map(c=>c.id)).toEqual([one]);
      const original=await get<DeskResponse>('/screenings/'+input.id+'/customers?positions=original');
      expect(original).toMatchObject({original_page:true,original_total:1,items:[{id:one,original_position:1}]});
      expect(original.items[0].phone_review).toBeUndefined();
      expect(original).not.toHaveProperty('phone_marks');
      expect((await get<RecentWork>('/recent-work')).week.screenings).toBe(1);
      expect((await app.inject({method:'GET',url:prefix+'/screenings/'+input.id+'/customers',headers:{authorization:'Bearer '+options.human_b}})).statusCode).toBe(404);
      expect((await app.inject({method:'GET',url:prefix+'/recent-work',headers:{authorization:'Bearer '+options.agent}})).statusCode).toBe(403);
    } finally {await h.close();}
  });
});
