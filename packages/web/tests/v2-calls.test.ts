import { describe, expect, it, afterEach, vi } from 'vitest';
import { CallResultInputSchema, type DeskCustomer, EMPTY_CALL_STATS, CustomerSchema, phoneRestriction } from '@insurance-crm/shared';
import { changeCall, decodeQueue, followupRequest, fortnight, isAppointmentDraft, newCall, updateQueue, type CallDraft, readLastDesk, saveOrigin, deskStorageKey } from '../src/lib/call-queue.js';
import { batchKey, markProgress, nextRow, readAnchor, rememberAnchor, rowState } from '../src/lib/desk-progress.js';
import { DEFAULT_FILTERS } from '../src/lib/desk-filters.js';

const a={id:crypto.randomUUID(),name:'合成甲',phone:'13800000001'};
const b={id:crypto.randomUUID(),name:'合成乙',phone:'13800000002'};
const origin={filters:DEFAULT_FILTERS,offset:50,screening:{id:crypto.randomUUID(),name:'测试批次'}};
const task=crypto.randomUUID(),member1=crypto.randomUUID(),member2=crypto.randomUUID();
function composite():CallDraft {
  return {...newCall(a,'connected',origin),summary:'第一场可以，另一场待定',requestId:crypto.randomUUID(),members:[
    {campaign_id:member1,reply:'accepted',expected_updated_at:null,label:'周四'},
    {campaign_id:member2,reply:'tentative',expected_updated_at:'2026-12-14T06:00:00.000Z',label:'周六'},
  ],next:{kind:'existing',id:task,expected_version:2,label:'回电'}};
}
function row(person:typeof a,tags:string[]=[]):DeskCustomer {
  return {...CustomerSchema.parse({id:person.id,name:person.name,tags,primary_phone:person.phone,
    created_at:'2026-12-10T00:00:00Z',updated_at:'2026-12-10T00:00:00Z'}), ...EMPTY_CALL_STATS,age:null,id_no:null};
}
afterEach(()=>vi.unstubAllGlobals());

describe('通话队列和原名单',()=>{
  it('预约跨过约定时间仍然是草稿，改为补记须重新选择结果',()=>{
    vi.useFakeTimers({toFake:['Date']});
    try {
      vi.setSystemTime(new Date('2026-12-17T10:00:00+08:00'));
      const d=changeCall(composite(),{occurred:'2026-12-18T16:30:00+08:00'});
      expect(isAppointmentDraft(d)).toBe(true);
      const raw=JSON.stringify([d]);
      vi.setSystemTime(new Date('2026-12-19T10:00:00+08:00'));
      const restored=decodeQueue(raw)[0]!;
      expect(rowState(row(a),{},[restored])).toBe('拟预约');
      expect(markProgress({},restored,true)).toEqual({});
      expect(()=>followupRequest({...restored,requestId:crypto.randomUUID()})).toThrow(/预约草稿/);
      const actual=changeCall(restored,{occurred:'2026-12-18T16:32:00+08:00'});
      expect(isAppointmentDraft(actual)).toBe(false);
      expect(actual.outcome).toBe('');
      expect(actual.summary).toBe(d.summary);
    } finally {vi.useRealTimers()}
  });
  it('挂起甲，乙未接，重载再回甲，原草稿不被覆盖',()=>{
    const first=composite(),second=newCall(b,'no_answer',origin);
    const q=updateQueue([first],second.id,second);
    expect(decodeQueue(JSON.stringify(q))).toEqual([second,first]);
    expect(updateQueue(q,second.id)).toEqual([first]);
    expect(decodeQueue(JSON.stringify(first))).toEqual([first]);
    expect(decodeQueue('broken')).toEqual([]);
    expect(rowState(row(a),{},[first])).toBe('待补录');
    expect(rowState(row(b),{},[{...second,pending:true}])).toBe('待核对');
  });
  it('改客户、号码、分钟均使之前的候选失效，换人时不沿用答复或待办',()=>{
    const original={...composite(),interactionId:crypto.randomUUID(),annotation:'仅给甲'};
    const changed=changeCall(original,{person:b});
    expect(changed.person).toEqual(b);
    expect(changed.summary).toBe('');
    for(const k of ['members','next','interactionId','annotation','requestId'] as const)expect(changed[k]).toBeUndefined();
    expect(changeCall(original,{person:{...a,phone:'13800000003'}}).interactionId).toBeUndefined();
    expect(changeCall(original,{occurred:'2026-12-12T01:01:00.000Z'}).interactionId).toBeUndefined();
    expect(changeCall({...original,pending:true},{person:b}).person).toEqual(a);
  });
  it('一通谈两场，保留原待办版本；重试只复用同一请求号，已建档时改为引用原通话',()=>{
    const d=composite(),body=followupRequest(d);
    expect(CallResultInputSchema.parse(body)).toEqual(body);
    expect(body.call).toMatchObject({source_call_id:d.id});
    expect(body.members.map(x=>x.reply)).toEqual(['accepted','tentative']);
    expect(body.next).toEqual({kind:'existing',id:task,expected_version:2});
    expect(followupRequest({...d,pending:true})).toEqual(body);
    const interactionId=crypto.randomUUID();
    expect(followupRequest({...d,interactionId}).call).toEqual({interaction_id:interactionId});
  });
  it('仅日期不会变成零点；未接只记录一次尝试，无外部目标',()=>{
    const d={...newCall(a,'no_answer',origin),requestId:crypto.randomUUID()};
    const miss=CallResultInputSchema.parse(followupRequest(d));
    expect(miss.members).toEqual([]);
    expect(miss.next).toBeUndefined();
    expect(miss.call).toMatchObject({outcome:'no_answer',summary:'未接'});
    const withTask=CallResultInputSchema.parse(followupRequest({...d,next:{kind:'new',title:'回电',action_type:'call',due_at:'2026-12-14'}}));
    expect(withTask.next).toMatchObject({due_at:'2026-12-14'});
  });
  it('原名单第 38 位起暂停、无号、待补录均跳过；拒绝过某一场仍可继续',()=>{
    const rows=Array.from({length:100},(_,k)=>row({id:String(k+1),name:'演示',phone:'1380000'+String(k+1).padStart(4,'0')}));
    rows[38]!.tags=['仅微信'];rows[39]!.primary_phone=null;rows[41]!.ever_rejected=true;
    const drafts=[newCall({id:'41',name:'演示'})];
    expect(nextRow(rows,'38',{},drafts)?.id).toBe('42');
    expect(nextRow(rows,'100',{},drafts)).toBeNull();
    expect(nextRow(rows,'unknown',{},drafts)).toBeNull();
    expect(phoneRestriction(rows[41]!)).toBeNull();
    const marked=markProgress({}, {...newCall(a,'connected',origin),verified:true},false);
    expect(marked[batchKey(origin)]![a.id]).toBe('已登记');
    expect(batchKey(origin)).toBe(batchKey({...origin,offset:0}));
    expect(batchKey(origin)).not.toBe(batchKey({...origin,screening:null}));
  });
  it('还原确切名单页和游标，不在新名单复用旧游标',()=>{
    const data=new Map<string,string>();
    vi.stubGlobal('sessionStorage',{setItem:(k:string,v:string)=>data.set(k,v),getItem:(k:string)=>data.get(k)??null});
    saveOrigin(deskStorageKey,origin);rememberAnchor(origin,a.id);
    expect(readLastDesk()).toEqual(origin);
    expect(readAnchor(readLastDesk())).toEqual(a.id);
    expect(readAnchor({...origin,offset:0})).toBeNull();
    expect(readAnchor({...origin,screening:null})).toBeNull();
  });
  it('元旦前后两周按北京时间取完整日范围',()=>{
    expect(fortnight(new Date('2026-12-31T16:00:01Z'))).toEqual({from:'2026-12-31T16:00:00.000Z',to:'2027-01-14T16:00:00.000Z'});
  });
});
