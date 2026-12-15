import { expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { dateRange, dueFilters, dueConditions, type Conditions } from '../src/lib/assistant.js';
import { PlanSummary, planProblem } from '../src/components/AgentPlanFields.js';
import { affectedTodayParts } from '../src/lib/today-cache.js';

const sunday=new Date('2026-12-12T16:10:00Z');
const base:Conditions={...dateRange(true,sunday),action:'',address:'',exclude:false};
it('sends only active filters and preserves the Beijing week and returned restrictions',()=>{
  expect([base.from,base.through]).toEqual(['2026-12-14','2026-12-20']);
  const context=dueFilters({...base,address:' 城南 ',exclude:true,action:'call'});
  expect(context).toEqual({from:base.from,through:base.through,address_query:'城南',exclude_paused:true,action_type:'call'});
  expect(dueConditions({kind:'due',...context})).toEqual({...base,address:'城南',exclude:true,action:'call'});
  expect(dueConditions({kind:'due',from:base.from,through:base.through})).toEqual(base);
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
