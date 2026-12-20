import type { CampaignListItem, Followup } from '@insurance-crm/shared';
import { MemberReviewInputSchema } from '@insurance-crm/shared';
import { renderToStaticMarkup } from 'react-dom/server';
import {describe,expect,it,vi} from 'vitest';
import {
  activeTasks,beijingTime,dateFromForm,dueAt,eventBinding,eventKey,groupMember,
  matchMember,mayNeedNotice,nextTask,replySlot,rosterSearch,scopeChanged,type Member,
} from '../src/lib/campaign-workflow.js';
import { CampaignRoster } from '../src/components/CampaignRoster.js';
import { MemberReview } from '../src/components/MemberReview.js';
import { TaskPanel } from '../src/components/TaskPanel.js';

const stamp='2026-12-11T16:30:00.000Z';
const member:Member={
  id:'m-a',customer_id:'a',customer_name:'演示甲',customer_phone_last4:'0012',campaign_id:'event',
  stage:'invited',invite_reply:'accepted',invite_result:null,round2_notes:null,call_attempts:1,
  updated_at:stamp,created_at:stamp,last_call_at:stamp,
};
const other:Member={...member,id:'m-b',customer_id:'b',customer_name:'演示乙',customer_phone_last4:'5012',invite_reply:'withdrawn'};
const campaign:CampaignListItem={
  id:'event',name:'周六场',event_date:stamp,created_at:stamp,updated_at:stamp,status:'active',
  notes:null,source_name:null,members:[member,other],
};
const noop=()=>{};

describe('CRM 2.0 场次、追踪和待办',()=>{
  it.each(['archived','cancelled'] as const)('冻结场次 %s 只在可以操作时显示登记或更正通知',status=>{
    const frozen={...campaign,status,members:[member,other,
      {...other,id:'m-c',customer_id:'c',invite_reply:null,stage:'screened_in' as const},
      {...other,id:'m-d',customer_id:'d',invite_reply:'declined' as const},
      {...member,id:'m-e',customer_id:'e',notified_at:stamp}]};
    const save=vi.fn();
    const roster=renderToStaticMarkup(<CampaignRoster campaign={frozen} campaigns={[frozen]} busy={false} readOnly={false}
      onSaveMember={save} onAttendance={save} onCustomer={noop} onUnauthorized={noop} onSelect={noop} reload={async()=>{}} issue=""/>);
    expect(roster.match(/>登记通知</g)).toHaveLength(1);
    expect(roster.match(/>更正通知</g)).toHaveLength(1);
    expect(roster.match(/>补充说明</g)).toHaveLength(3);
    expect(roster).not.toMatch(/加入客户|编辑邀约|记会后沟通|记未到场/);
    expect(save).not.toHaveBeenCalled();
  });
  it('会前只展示邀约入口，改期旧答复和通知均不计入明确答应',()=>{
    const moved:Member={...member,invite_reply:null,notified_at:stamp,prior_acceptances:[
      {event_date:stamp,changed_at:stamp,quote:'原下午三点可以'}]};
    const future={...campaign,event_date:new Date(Date.now()+9*86400_000).toISOString(),members:[moved]};
    const roster=renderToStaticMarkup(<CampaignRoster campaign={future} campaigns={[future]} busy={false} readOnly={false}
      onSaveMember={vi.fn()} onAttendance={vi.fn()} onCustomer={noop} onUnauthorized={noop} onSelect={noop} reload={async()=>{}} issue=""/>);
    expect(roster).toContain('编辑邀约');
    expect(roster).toContain('新时间待确认 1 人');
    expect(roster).toContain('原下午三点可以');
    expect(roster).not.toMatch(/记会后沟通|记未到场|记到场/);
    expect(groupMember(moved)).toBe('invited');
    for (const key of ['notified','unknown','reconfirm'] as const) expect(matchMember(moved,key)).toBe(true);
    for (const key of ['pending','accepted'] as const) expect(matchMember(moved,key)).toBe(false);
    expect(matchMember({...moved,invite_reply:'accepted'},'reconfirm')).toBe(false);
  });
  it('两通电话分别指向原时段和当前时段，不给缺少证据的旧记录补造日期',()=>{
    const m={...member,reply_interaction_id:'new',prior_acceptances:[
      {event_date:'2026-12-26T06:00:00Z',quote:'周一再确认',changed_at:stamp,interaction_id:'old'}]};
    const current={...campaign,event_date:'2026-12-26T05:00:00Z',members:[m]};
    const html=renderToStaticMarkup(<CampaignRoster campaign={current} campaigns={[current]} busy={false} readOnly={false}
      onSaveMember={vi.fn()} onAttendance={vi.fn()} onCustomer={noop} onUnauthorized={noop} onSelect={noop} reload={async()=>{}} issue=""/>);
    expect(html).toContain('查看答复通话 · 原时段 2026-12-26 14:00');
    expect(html).toContain('查看答复通话 · 当前时段 2026-12-26 13:00');
    expect(replySlot(m,'unrelated',current.event_date)).toBe('本次答复');
    expect(replySlot({...m,invite_reply:'declined'},'new',current.event_date)).toBe('本次答复');
  });
  it('保留日期精度，不把零点误作未定时间',()=>{
    expect(dueAt('','')).toBeNull();
    expect(dueAt('2026-12-12','')).toBe('2026-12-12');
    expect(dueAt('2026-12-12','00:00')).toBe('2026-12-11T16:00:00.000Z');
    expect(dateFromForm('2026-12-12T00:30')).toBe(stamp);
    expect(dateFromForm('')).toBeNull();
    expect(beijingTime(stamp)).toBe('2026-12-12 00:30');
    expect(()=>dueAt('2026-02-29','')).toThrow();
    expect(()=>dueAt('','13:00')).toThrow();
    expect(()=>dueAt('2026-12-12','24:00')).toThrow();
  });
  it('改名与改期分开，取消仅影响当前场次',()=>{
    expect(scopeChanged(campaign,'2026-12-12T00:30','active')).toBe(false);
    expect(scopeChanged(campaign,'2026-12-12T00:30','cancelled')).toBe(true);
    expect(scopeChanged(campaign,'','active')).toBe(true);
    expect(scopeChanged(campaign,'2026-12-13T14:00','active')).toBe(true);
    expect(mayNeedNotice(other)).toBe(false);
    expect(mayNeedNotice({...member,invite_reply:'declined'})).toBe(false);
    expect(matchMember(member,'pending')).toBe(true);
    expect(matchMember({...member,notified_at:stamp},'pending')).toBe(false);
    expect(matchMember({...member,notified_at:stamp},'notified')).toBe(true);
  });
  it('筛选按姓名或尾号，答应不代表到场，历史文本不推算答应',()=>{
    expect(rosterSearch(campaign.members,'甲','all')).toEqual([member]);
    expect(rosterSearch(campaign.members,'012','accepted')).toEqual([member]);
    expect(rosterSearch(campaign.members,'12','all')).toHaveLength(2);
    expect(rosterSearch(campaign.members,'','attended')).toEqual([]);
    expect(rosterSearch(campaign.members,'','invited')).toHaveLength(2);
    expect(matchMember({...member,invite_reply:null,invite_result:'可能会来'},'accepted')).toBe(false);
    expect(groupMember(member)).toBe('accepted');
    expect(groupMember(other)).toBe('out');
    const arrived:Member={...member,attendance:{id:'at-a',outcome:'attended',occurred_at:stamp}};
    expect(groupMember(arrived)).toBe('attended');
    expect(matchMember(arrived,'review')).toBe(true);
    expect(matchMember({...arrived,reviews:[{interaction_id:'r',followup_id:null,quote:'保留原话',judgment:null,created_at:stamp}]},'review')).toBe(false);
  });
  it('历史发出邀约不推断答应、待回复或需要通知，单独出席不推断发出邀约',()=>{
    const attendee:Member={...member,stage:'attended',invite_reply:null,attendance:{id:'at',outcome:'attended',occurred_at:stamp}};
    expect(matchMember(attendee,'invited')).toBe(false);
    const historical={...attendee,ever_invited:true};
    expect(matchMember(historical,'invited')).toBe(true);
    expect(matchMember(historical,'accepted')).toBe(false);
    expect(matchMember(historical,'pending')).toBe(false);
    expect(groupMember(historical)).toBe('attended');
    expect(groupMember({...historical,stage:'nurture',attendance:undefined})).toBe('candidate');
  });
  it('同名日程用原日历、事件与实例共同确认',()=>{
    const event={id:'e',calendar_id:'work',uid:'u',etag:'v1',title:'演示约见',description:'',start:stamp,end:stamp,
      all_day:false,location:'',status:'confirmed',recurrence_id:'20261212',editable:false};
    expect(eventKey(event)).not.toEqual(eventKey({...event,recurrence_id:'20261213'}));
    expect(eventKey(event)).not.toEqual(eventKey({...event,calendar_id:'another'}));
    expect(eventBinding(event,stamp)).toEqual({calendar_id:'work',event_uid:'u',recurrence_id:'20261212',etag:'v1',verified_at:stamp});
  });
  it('只复用当前客户的开放任务，新建服务待办符合共享契约',()=>{
    const task={id:'one',customer_id:'a',title:'回电',status:'open',due_at:stamp} as Followup;
    const later={...task,id:'two',due_at:null};
    expect(activeTasks([later,{...task,status:'done'},{...task,status:'cancelled'},{...task,customer_id:'b'},task],'a')).toEqual([task,later]);
    const next=nextTask({title:' 检视保单 ',day:'2026-12-18',time:'',action_type:'policy_review'});
    expect(MemberReviewInputSchema.parse({request_id:crypto.randomUUID(),expected_updated_at:stamp,next}).next)
      .toEqual({kind:'new',title:'检视保单',action_type:'policy_review',due_at:'2026-12-18'});
  });
  it('名单、复盘和待办组件以合成数据渲染，不执行真实请求',()=>{
    const save=vi.fn(async()=>true);
    const roster=renderToStaticMarkup(<CampaignRoster campaign={campaign} campaigns={[campaign]} busy={false} readOnly={false}
      onSaveMember={save} onAttendance={save} onCustomer={noop} onUnauthorized={noop} onSelect={noop} reload={async()=>{}} issue=""/>);
    expect(roster).toContain('尾号 0012');
    expect(roster).toContain('登记出席');
    expect(roster).toContain('退出本场');
    const review=renderToStaticMarkup(<MemberReview campaignId={campaign.id} member={member} campaigns={[campaign]} close={noop} reload={async()=>{}}/>);
    for(const option of ['暂无行动','沿用已有待办','新建 CRM 待办','关联下一场活动','关联原日程'])expect(review).toContain(option);
    const panel=renderToStaticMarkup(<TaskPanel customer={{id:'a',name:'演示甲'}} initialTitle="安排保单检视" onClose={noop} onSaved={noop}/>);
    expect(panel).toContain('演示甲');
    expect(panel).toContain('仅保存到 CRM');
    expect(panel).toMatch(/value="policy_review" selected/);
    expect(save).not.toHaveBeenCalled();
  });
});


import {applyCancellations,dayOfWeek,sameScope} from '../src/lib/campaign-workflow.js';

describe('取消范围与核对',()=>{
  const thu={...campaign,id:'thu',event_date:'2026-12-10T06:00:00Z'};
  const fri={...campaign,id:'fri',event_date:'2026-12-11T06:00:00Z',event_binding:{
    event_uid:'work-1',calendar_id:'work',recurrence_id:'20261211',verified_at:stamp,
  }};
  const sat={...campaign,id:'sat'};
  const selected=[{campaign:thu,updateCalendar:false},{campaign:fri,updateCalendar:true}];
  it('只处理明确选择的工作日，保留周六和已有历史',async()=>{
    expect(dayOfWeek(stamp)).toBe('周六');
    let rows=[thu,fri,sat];
    const save=vi.fn(async(id:string,body:Parameters<Parameters<typeof applyCancellations>[3]['save']>[1])=>{
      const row=rows.find(c=>c.id===id)!;
      const next={...row,...body,updated_at:'2026-12-12T07:00:00.000Z'};
      rows=rows.map(c=>c.id===id?next:c);return next;
    });
    const receipts=await applyCancellations(selected,' 变更 ','通知',{read:async()=>rows,save});
    expect(receipts.map(x=>x.status)).toEqual(['verified','verified']);
    expect(save).toHaveBeenCalledTimes(2);
    expect(save.mock.calls.map(([id,body])=>[id,body.sync_destination])).toEqual([['thu','crm_only'],['fri','icloud_calendar']]);
    expect(rows[2]).toEqual(sat);
    expect(rows[0]?.members).toEqual(thu.members);
  });
  it('场次、实例或名单在预览后变化时不写原场',async()=>{
    expect(sameScope(fri,{...fri,event_binding:{...fri.event_binding,recurrence_id:'20261212'}})).toBe(false);
    expect(sameScope(thu,{...thu,members:[member]})).toBe(false);
    const save=vi.fn();
    const results=await applyCancellations(selected,'调整','负责人',{read:async()=>[{...thu,members:[]},{...fri,status:'cancelled'}],save});
    expect(results.map(r=>r.status)).toEqual(['blocked','blocked']);
    expect(save).not.toHaveBeenCalled();
  });
  it('未知结果停在原编号，不自动重提后续场次',async()=>{
    const save=vi.fn(async()=>{throw new Error('连接中断')});
    const results=await applyCancellations(selected,'变更','负责人',{read:async()=>[thu,fri,sat],save});
    expect(results.map(r=>r.status)).toEqual(['unverified','not_sent']);
    expect(save).toHaveBeenCalledTimes(1);
    await expect(applyCancellations([selected[0]!,selected[0]!],'调整','负责人',{read:async()=>[thu],save})).rejects.toThrow();
    expect(save).toHaveBeenCalledTimes(1);
  });
});


import {rescheduledDue} from '../src/lib/campaign-workflow.js';
import {taskSections,TaskWorkspace} from '../src/components/TaskWorkspace.js';

describe('待办视图和改期',()=>{
  const groups={逾期:['未回电'],今天:['送合同'],以后:['保单检视'],未定日期:['待约时间'],已完成:['已履约']};
  const pending=['未回电','送合同','保单检视','待约时间'];
  it('仅更换日期，保留时刻、日期精度和跨日的北京时间',()=>{
    expect(rescheduledDue('2026-12-16',null)).toBe('2026-12-16');
    expect(rescheduledDue('2026-12-16','2026-12-12')).toBe('2026-12-16');
    expect(rescheduledDue('2026-12-16',stamp,true)).toBe('2026-12-16');
    expect(rescheduledDue('2026-12-16',stamp)).toBe('2026-12-15T16:30:00.000Z');
    expect(rescheduledDue('2026-12-16','2026-12-12T03:30:58.102+08:00')).toBe('2026-12-15T19:30:58.102Z');
    expect(()=>rescheduledDue('2026-13-16',stamp)).toThrow();
    expect(()=>rescheduledDue('2026-12-16','invalid')).toThrow();
  });
  it('看板和页签使用同一分组，未定日期不漏算',()=>{
    expect(taskSections(groups,'全部').flatMap(g=>g.tasks)).toEqual([...pending,'已履约']);
    expect(taskSections(groups,'未完成').flatMap(g=>g.tasks)).toEqual(pending);
    expect(taskSections(groups,'未定日期')).toEqual([{lane:'未定日期',tasks:['待约时间']}]);
    expect(taskSections(groups,'已完成')).toEqual([{lane:'已完成',tasks:['已履约']}]);
  });
  it('未读齐只陈列可见数据，完整加载后显示页签数量',()=>{
    const render=(ready:boolean)=>renderToStaticMarkup(<TaskWorkspace groups={groups} filter="未完成"
      filtered={pending} renderTask={text=><li key={text}>{text}</li>} onFilter={noop} sources={null}
      ready={ready} readOnly={!ready} onSave={noop} onIntake={noop}/>);
    const loaded=render(true);
    for(const text of [...pending,'新建待办','列表','卡片','看板'])expect(loaded).toContain(text);
    expect(loaded).not.toContain('已履约');
    expect(loaded).toContain('未完成<span class="tnum">4</span>');
    expect(render(false)).not.toContain('未完成<span class="tnum">4</span>');
  });
});
