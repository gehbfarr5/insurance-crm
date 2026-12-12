import { expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { assistantIntent, dateRange, refineConditions, type Conditions } from '../src/lib/assistant.js';
import { PlanSummary, planProblem } from '../src/components/AgentPlanFields.js';
import { affectedTodayParts } from '../src/lib/today-cache.js';

const sunday=new Date('2026-12-12T16:10:00Z');
const base:Conditions={...dateRange(true,sunday),action:'',address:'',exclude:false};
it('inherits the Beijing week, region and restrictions across service and date refinements',()=>{
  expect([base.from,base.through]).toEqual(['2026-12-14','2026-12-20']);
  const region=refineConditions(base,'只看城南')!;
  const excluded=refineConditions(region,'再排除暂停电话的')!;
  expect(excluded).toEqual({...base,address:'城南',exclude:true});
  const next=refineConditions(excluded,'只看明天回电',sunday)!;
  expect(next).toEqual({...excluded,action:'call',from:'2026-12-14',through:'2026-12-14'});
  expect(refineConditions(next,'今天的拜访',sunday)).toEqual({...next,action:'visit',from:'2026-12-13',through:'2026-12-13'});
  expect(refineConditions(next,'下周',sunday)).toEqual({...excluded,action:'call'});
  for(const prompt of ['只看保费八万以上','只看后天回电','只看上月生日','只看年龄最大的','下星期六']) {
    expect(refineConditions(excluded,prompt,sunday)).toBeNull();
  }
});
it('distinguishes explicit shortcuts from the existing calendar and general intake requests',()=>{
  expect(assistantIntent('今天答应给谁回电？')).toMatchObject({mode:'due',conditions:{action:'call'}});
  expect(assistantIntent('下周要联系哪些人？')).toMatchObject({mode:'due'});
  expect(assistantIntent('陈女士上次说了什么？还有什么没办？')).toEqual({mode:'search',query:'陈女士'});
  expect(assistantIntent('后来打过吗？','selected')).toEqual({mode:'brief',customerId:'selected'});
  expect(assistantIntent('查客户尾号 1234')).toEqual({mode:'search',query:'1234'});
  expect(assistantIntent('周四她明确说来，周六还没定。明天下午三点按原计划回电。先别发消息。')).toEqual({mode:'follow'});
  expect(assistantIntent('查一下未来两周有哪些日程')).toBeNull();
  expect(assistantIntent('记一笔跟进')).toBeNull();
});
it('requires an answered call for campaign replies and identifies archived items without a fresh brief',()=>{
  const plan={text:'合成记录',members:[{campaign_id:'event-123456',reply:'accepted' as const}],next:{kind:'existing' as const,id:'task-654321'}};
  expect(planProblem(plan)).toContain('已接通');
  const call={source_call_id:'source',occurred_at:'2026-12-12T09:00:00+08:00',outcome:'connected' as const};
  expect(planProblem({...plan,call})).toBe('');
  expect(planProblem({...plan,call:{...call,outcome:'no_answer'}})).toContain('已接通');
  const label=renderToStaticMarkup(<PlanSummary plan={{...plan,call}}/>);
  expect(label).toContain('123456');
  expect(label).toContain('654321');
  expect(label).not.toContain('待核对');
});
it('does not invalidate customer records for a model or connection change',()=>{
  expect(affectedTodayParts('api/v1/assistant/connections/codex','POST')).toEqual([]);
});
