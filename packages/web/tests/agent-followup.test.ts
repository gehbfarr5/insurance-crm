import {describe,expect,it} from 'vitest';
import type {AgentBrief, AgentTask, FollowupInterpretation} from '@insurance-crm/shared';
import {followupProblem, prepareFollowup} from '../src/lib/agent-followup.js';
import {planProblem} from '../src/components/AgentPlanFields.js';

const date = new Date('2026-12-14T16:10:00Z');
const event = (id:string, day:string, related=true) => ({campaign_id:id,event_date:day,name:'场次'+id,
  status:'active' as const,related,reply:null,attendance:null});
const brief:AgentBrief={customer_id:'A',name:'合成甲',selection_id:'S',expires_at:'',phone_last4:null,
  read_at:'',restriction:null,last_attempt:null,last_contact:null,coverage:'',followups:[],
  campaigns:[event('A','2026-12-16T16:30:00Z'),event('B','2026-12-19'),event('C','2026-12-17',false)]};
const suggestion:FollowupInterpretation={text:'周四答应，周六待定，明天回电',outcome:'connected',
  replies:[{event:'周四',reply:'accepted'},{event:'周六',reply:'tentative'}],
  next:{kind:'new',title:'回电',due_at:'2026-12-16'}};
const existing:AgentTask={id:'task',title:'原回电',due_at:'2026-12-16',action_type:'call',name:'合成甲',selection_id:'S'};
describe('Agent follow-up to advisor review',()=>{
  it('assigns only matching related events, preserves a date-only deadline and never invents a call time',()=>{
    const draft=prepareFollowup(brief,suggestion,'codex',undefined,date);
    expect(draft.plan.members).toEqual([{campaign_id:'A',reply:'accepted'},{campaign_id:'B',reply:'tentative'}]);
    expect(draft.plan.next).toMatchObject({kind:'new',due_at:'2026-12-16',action_type:'call'});
    expect(planProblem(draft.plan)).toContain('实际通话时间');
    expect(draft.agent?.provider).toBe('codex');
    draft.plan.call!.occurred_at='2026-12-15T11:00:00+08:00';
    expect(followupProblem(draft)).toBe('');
    draft.plan.call!.occurred_at='2026-12-14T11:00:00+08:00';
    expect(followupProblem(draft)).toContain('重新整理');
    expect(prepareFollowup(brief,suggestion,'codex',draft,date).agent?.day).toBe('2026-12-14');
  });
  it('keeps duplicate or uncertain matches pending until the advisor resolves them',()=>{
    const draft=prepareFollowup({...brief,campaigns:[...brief.campaigns,event('D','2026-12-17')],
      followups:[existing,{...existing,id:'task2'}]},suggestion,'antigravity',undefined,date);
    expect(draft.plan.members?.length).toBe(1);
    expect(draft.agent?.pending[0].event).toBe('周四');
    expect(draft.agent?.checkNext).toBe(true);
    expect(draft.plan.next).toBeUndefined();
    expect(followupProblem(draft)).toContain('核对');
  });
  it('仅微信客户不沿用受限电话，改成微信时保留服务内容与时间',()=>{
    const customer={...brief,restriction:'客户仅微信联系，已暂停电话',followups:[existing]};
    const next={kind:'new' as const,title:'回电核实家庭保障清单',due_at:'2026-12-16'};
    const draft=prepareFollowup(customer,{...suggestion,next},'codex',undefined,date);
    expect(draft.plan.next).toEqual({...next,action_type:'other',title:'微信跟进 · 核实家庭保障清单'});
    expect(prepareFollowup({...customer,restriction:'客户已要求暂停联系'},{...suggestion,next},'codex',undefined,date).plan.next).toBeUndefined();
  });
  it('reuses a unique callback without creating a duplicate or inventing a commitment',()=>{
    const draft=prepareFollowup({...brief,followups:[existing]},suggestion,'antigravity',undefined,date);
    expect(draft.plan.next).toEqual({kind:'existing',id:'task'});
    const missed=prepareFollowup(brief,{text:'无人接听',outcome:'no_answer',replies:[]},'codex',undefined,date);
    expect(missed.plan.next).toBeUndefined();
    expect(missed.plan.members).toBeUndefined();
    expect(followupProblem({requestId:'old',plan:{text:'未提交'}})).toContain('Agent');
  });
});
