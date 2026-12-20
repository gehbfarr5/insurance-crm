import { FollowupSchema, type Followup, type IntakeItem, type WorkReminder } from '@insurance-crm/shared';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { req, ApiRequestError } from '../src/api.js';
import { TaskCheck } from '../src/components/TaskCheck.js';
import { TaskSchedule } from '../src/components/TaskSchedule.js';
import { taskLabel } from '../src/components/AgentPlanFields.js';
import { changeCrmTask, writeCrmTask } from '../src/lib/task-actions.js';
import { pushToast } from '../src/lib/toast-bus.js';
import { pendingReminderDrafts, storedDrafts } from '../src/lib/intake-session.js';
import { changedDeadline, matchesReminderPreview, taskDifference, plannedTime, sameDeadline,
  searchTaskOwners, taskLock, taskOwners, timeFields, workTasks } from '../src/lib/task-workflow.js';
import { decodeQueue, followupRequest, newCall } from '../src/lib/call-queue.js';

vi.mock('../src/api.js',async original=>({...await original<typeof import('../src/api.js')>(),req:vi.fn()}));
vi.mock('../src/lib/toast-bus.js',()=>({pushToast:vi.fn(),dismissToast:vi.fn()}));
vi.mock('../src/lib/today-cache.js',()=>({todayCacheSession:()=>1}));
afterEach(()=>vi.resetAllMocks());

const due='2026-12-18T08:00:00.000Z';
const task=FollowupSchema.parse({id:'task-a',title:'保单检视',action_type:'policy_review',customer_id:'person-a123456',
  customer_name:'王静',customer_phone_last4:'2999',interaction_id:'wx',priority:'high',due_at:due,notes:'带原清单',
  created_at:'2026-12-17T09:00:00.000Z',updated_at:due,created_by_actor:'human'});
const other:Followup={...task,customer_id:'person-b123456',id:'task-b',priority:'medium'};
const linked={...task,icloud_reminder_id:'original'};
const native:WorkReminder={id:'original',list_id:'work',title:task.title,notes:'原文',completed:false,due_at:due,
  editable:true,customer_id:task.customer_id,followup_id:task.id,followup_version:task.version};

describe('任务身份、原提醒和时间',()=>{
  it('uses the minimum different suffix when name, phone suffix and six ID digits coincide',()=>{
    const owner=taskOwners([task,other]);
    expect(owner(task)).toBe('王静 · 尾号 2999 · 编号 a123456');
    expect(owner(other)).toBe('王静 · 尾号 2999 · 编号 b123456');
    expect(taskOwners([task,task])(task)).toBe('王静 · 尾号 2999');
    expect(owner(task,false)).toBe('尾号 2999 · 编号 a123456');
    const own={...native,followup_id:null,customer_id:null,followup_version:undefined,id:'own'};
    const rows=workTasks([task,other],[own]);
    expect(rows[0].owner).toBeUndefined();
    expect(rows[0].person).toBeNull();
    expect(rows[1].owner).not.toEqual(rows[2].owner);
  });
  it('pairs the only remaining open task with the right same-name profile in search',()=>{
    const clients=[task,other].map((x,i)=>({id:x.customer_id,name:'王静',primary_phone:'139000'+i+'2999'}));
    const {people,owner}=searchTaskOwners(clients,[other]);
    expect(owner(other)).toBe('王静 · 尾号 2999 · 编号 b123456');
    expect(owner(people[1],false)).toBe('尾号 2999 · 编号 b123456');
    expect(owner(people[0],false)).toBe('尾号 2999 · 编号 a123456');
    expect(searchTaskOwners(clients.slice(1),[other]).owner(other)).toBe('王静 · 尾号 2999');
    expect(searchTaskOwners([],[task,other]).owner(task)).toContain('编号 a123456');
  });
  it('offers a direct CRM recovery after undo expires and previews a linked recovery',()=>{
    const box=(native:boolean,disabled=false)=>renderToStaticMarkup(<TaskCheck done disabled={disabled}
      label="王静 · 编号 a123456" native={native} onToggle={()=>{}}/>);
    expect(box(false)).toContain('aria-label="恢复为未完成 · 王静 · 编号 a123456"');
    expect(box(false)).toContain('aria-pressed="true"');
    expect(box(false)).not.toContain(' disabled');
    expect(box(true)).toContain('aria-label="预览恢复原提醒 · 王静 · 编号 a123456"');
    expect(box(true,true)).toContain(' disabled');
  });
  it('renders only one row and permits changes only with a live matched editable original',()=>{
    const [row,...others]=workTasks([linked],[native]);
    expect(others).toHaveLength(0);
    expect(taskLock(row,true,true)).toBe('');
    for(const [crmLive,nativeLive] of [[true,false],[false,true]])expect(taskLock(row,crmLive,nativeLive)).toBeTruthy();
    expect(taskLock(workTasks([linked],[])[0],true,true)).toMatch(/尚未读到/);
    expect(taskLock(workTasks([],[native])[0],true,true)).toMatch(/关联已变化/);
    for(const change of [{editable:false},{followup_version:4},{customer_id:other.customer_id},{followup_id:'different'}]){
      expect(taskLock({...row,native:{...native,...change}},true,true)).toBeTruthy();
    }
    const html=renderToStaticMarkup(<TaskCheck done={false} disabled={false} locked="原件未读到" label="王静 · 保单检视" onToggle={()=>{}}/>);
    expect(html).toContain('原件未读到 · 王静 · 保单检视');
    expect(html).not.toContain('<button');
  });
  it('flags a one-sided readback on the row and resumes only the original outstanding operation',()=>{
    const [row]=workTasks([linked],[native]);
    expect(taskDifference(row)).toBe('');
    const completed={...native,completed:true};
    expect(taskDifference({...row,native:completed})).toBe('iCloud 已完成，CRM 未完成');
    expect(taskDifference({...row,native:{...native,due_at:null}})).toContain('2026-12-18 16:00');
    const [draft]=[{
      reminderAction:{original:native},draft:{draft_id:'submission'},localId:'return-here',
      items:[{destination:'icloud_reminder',id:'item',target_id:native.id}],receipts:[{id:'item',status:'needs_review'}],
    }] as ReturnType<typeof storedDrafts>;
    const pending=pendingReminderDrafts([draft]);
    expect(pending(completed)).toBe('return-here');
    for(const change of [{followup_id:'other'},{id:'other'},{followup_version:2},{customer_id:'other'},{list_id:'another'}]) {
      expect(pending({...native,...change})).toBeUndefined();
    }
    expect(pendingReminderDrafts([{...draft,receipts:[]}])(native)).toBeUndefined();
    expect(pendingReminderDrafts([{...draft,receipts:[],uncertain:true}])(native)).toBe('return-here');
  });
  it('does not switch the original, the owner link, or the content between detail and preview',()=>{
    const item:IntakeItem={id:'item',ready:true,destination:'icloud_reminder',operation:'update',target_id:native.id,
      title:native.title,body:native.notes,status:'done',linked_followup:{id:task.id,version:1},
      before:{title:native.title,body:native.notes,status:'open',due_at:native.due_at}};
    expect(matchesReminderPreview({original:native},item)).toBe(true);
    for(const change of [{target_id:'wrong'},{linked_followup:undefined},{linked_followup:{id:task.id,version:2}},
      {title:'同名的另一条'},{body:'修改备注'},{before:{...item.before,status:'done'}},{before:{...item.before,due_at:null}}]){
      expect(matchesReminderPreview({original:native},{...item,...change})).toBe(false);
    }
  });
  it('keeps date-only, midnight, unknown, rollover and a moved hour distinct in summaries and editors',()=>{
    expect(plannedTime(null)).toBe('未定日期');
    expect(plannedTime('2027-01-04')).toBe('2027-01-04 · 未定时');
    expect(plannedTime('2026-12-31T16:00:00Z',true)).toBe('2027-01-01 00:00 北京时间');
    expect(sameDeadline('2027-01-01','2026-12-31T16:00:00Z')).toBe(false);
    expect(sameDeadline(due,'2026-12-18T16:00:00+08:00')).toBe(true);
    expect(changedDeadline('2026-12-18T07:00:00Z','2026-12-18','16:00')).toBe(due);
    expect(changedDeadline('2026-12-18T07:00:45.123Z','2026-12-19','15:00')).toBe('2026-12-19T07:00:45.123Z');
    expect(changedDeadline(due,'2027-01-04','')).toBe('2027-01-04');
    expect(changedDeadline(due,'','')).toBeNull();
    expect(()=>changedDeadline(due,'2027-02-29','12:00')).toThrow();
    expect(()=>changedDeadline(due,'2027-02-28','25:00')).toThrow();
    expect(timeFields('2027-01-04')).toEqual({day:'2027-01-04',time:''});
    const html=renderToStaticMarkup(<TaskSchedule due={due} busy={false} onSave={()=>{}}/>);
    expect(html).toContain('value="16:00"');
    expect(html).toContain('只留日期');
    expect(taskLabel({id:task.id,action_type:'policy_review',selection_id:'1',name:'王静',
      title:task.title,due_at:'2027-01-04',priority:'high'})).toBe('2027-01-04 · 未定时 · 重点 · 保单检视');
  });
  it.each([due,'2027-01-04'])('persists the selected callback precision after a reload · %s',due_at=>{
    const next={kind:'new',title:'回电',action_type:'call',due_at} as const;
    const d={...newCall({id:crypto.randomUUID(),name:'合成客户'},'connected'),summary:'客户有约',next};
    const [restored]=decodeQueue(JSON.stringify([d]));
    expect(followupRequest({...restored,requestId:crypto.randomUUID()}).next).toEqual(next);
  });
});

describe('只撤销已核对的一条待办',()=>{
  const done:Followup={...task,status:'done',version:2,completed_at:due};
  const owner=taskOwners([task,other])(task);
  const patchAt=(n:number)=>JSON.parse(String(vi.mocked(req).mock.calls[n]![1]!.body));
  it('undo uses the completed version, original ID and a fresh request number',async()=>{
    const refresh=vi.fn(),restored={...task,version:3};
    vi.mocked(req).mockResolvedValueOnce(done).mockResolvedValueOnce([other,done])
      .mockResolvedValueOnce(restored).mockResolvedValueOnce([other,restored]);
    await changeCrmTask(task,owner,{status:'done'},refresh);
    const action=vi.mocked(pushToast).mock.calls[0]![0];
    expect(action.text).toContain(owner);
    expect(action.undoDescription).toContain('16:00');
    await action.onUndo!();
    expect(refresh).toHaveBeenCalledTimes(2);
    expect(patchAt(0)).toMatchObject({expected_version:1,status:'done',destination:'crm_only'});
    expect(patchAt(2)).toMatchObject({expected_version:2,status:'open',destination:'crm_only'});
    expect(patchAt(0).request_id).not.toBe(patchAt(2).request_id);
    expect([0,2].map(i=>vi.mocked(req).mock.calls[i]![0])).toEqual(Array(2).fill('api/v1/followups/task-a'));
    expect(vi.mocked(pushToast).mock.calls.at(-1)![0].text).toContain('已撤销完成');
  });
  it('does not force a stale undo or claim it succeeded',async()=>{
    vi.mocked(req).mockResolvedValueOnce(done).mockResolvedValueOnce([done]).mockRejectedValueOnce(new ApiRequestError('冲突',409));
    await changeCrmTask(task,owner,{status:'done'},vi.fn());
    await vi.mocked(pushToast).mock.calls[0]![0].onUndo!();
    expect(req).toHaveBeenCalledTimes(3);
    expect(vi.mocked(pushToast).mock.calls.at(-1)![0]).toMatchObject({text:expect.stringContaining('撤销待核对'),note:expect.stringContaining('未覆盖')});
  });
  it('does not offer a success receipt for a changed source, time, priority or failed readback',async()=>{
    await expect(writeCrmTask(linked,{status:'done'})).rejects.toThrow(/核对/);
    expect(req).not.toHaveBeenCalled();
    for(const change of [{priority:'medium'},{notes:'其他备注'},{interaction_id:null},{due_at:'2026-12-18'},{version:3}]){
      vi.mocked(req).mockResolvedValueOnce(done).mockResolvedValueOnce([{...done,...change}]);
      await expect(changeCrmTask(task,owner,{status:'done'},vi.fn())).rejects.toThrow(/核对/);
    }
    vi.mocked(req).mockResolvedValueOnce(done).mockRejectedValueOnce(new Error('断线'));
    await expect(changeCrmTask(task,owner,{status:'done'},vi.fn())).rejects.toThrow(/断线/);
    expect(pushToast).not.toHaveBeenCalled();
  });
});
