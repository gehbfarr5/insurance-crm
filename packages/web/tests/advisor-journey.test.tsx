import { describe, expect, it, vi, afterEach } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { type CalendarEntry, type DeskCustomer, type Followup, type WorkReminder } from '@insurance-crm/shared';
import { selectDraft, finishDraft, type NoteBook } from '../src/lib/note-drafts.js';
import { identityHint, areaHint } from '../src/lib/customer-identity.js';
import { AgentTaskLine, taskLabel } from '../src/components/AgentPlanFields.js';
import { DeskRegistration, DialLink } from '../src/components/DeskTable.js';
import { CustomerPicker } from '../src/components/CustomerPicker.js';
import { overlaps, openCommitments, dayRange } from '../src/lib/availability.js';
import { newCall, followupRequest } from '../src/lib/call-queue.js';
import { markProgress } from '../src/lib/desk-progress.js';
import { appointmentRequest, saveAppointment } from '../src/lib/call-appointment.js';
import { channelChange, taskTitleField, preferredPlan } from '../src/lib/contact-plan.js';
import { api, req } from '../src/api.js';
import { previewImport } from '../src/lib/import-preview.js';

vi.mock('../src/api.js',async orig=>{
  const real=await orig<typeof import('../src/api.js')>();
  return {...real,req:vi.fn(),api:{...real.api,getCustomer360:vi.fn()}};
});
afterEach(()=>vi.resetAllMocks());
const a={id:'11111111-ecca-4a19-9ef2-ab5925100001',name:'王静',phone:'13800002999'};
const b={id:'22222222-1d13-4422-8606-ac2925200002',name:'王静',phone:'13900002999'};
describe('保险顾问操作路径',()=>{
  it('助手受限承诺把日期和时分整组换行，纯文字选项仍保留同样的身份与提醒',()=>{
    const task={id:'task',action_type:'call' as const,selection_id:'S',name:'测试客户',title:'核实计划',
      due_at:'2026-12-18T14:10:00+08:00',phone_restriction:'仅微信'};
    const html=renderToStaticMarkup(<AgentTaskLine task={task}/>);
    expect(html).toContain('<span class="whitespace-nowrap">2026-12-18 14:10</span>');
    expect(html.replace(/<[^>]+>/g,'')).toBe(taskLabel(task));
  });
  it('客户列表、表格、档案对受限客户均保留补记入口，不预选未接或邀约',()=>{
    const customer={...a,primary_phone:a.phone,status:'active',tags:[]} as unknown as DeskCustomer;
    for (const compact of [true,false]) {
      const controls=(c:DeskCustomer)=>renderToStaticMarkup(<>
        <DialLink customer={c} onDial={()=>false} compact={compact}/>
        <DeskRegistration customer={c} onQuick={()=>{}} compact={compact}/>
      </>);
      expect(controls(customer)).toContain('data-outcome="no_answer"');
      for (const overrides of [{tags:['仅微信']},{tags:['暂停电话']},{tags:['停止联系']},{tags:['禁止联系']},{status:'inactive'},{primary_phone:null},{primary_phone:'123'}]) {
        const html=controls({...customer,...overrides});
        expect(html).toContain('补记');
        expect(html).not.toMatch(/data-direct-dial|data-outcome|未接|已邀约/);
        if ('status' in overrides || ('tags' in overrides && overrides.tags.some(tag => ['停止联系','禁止联系'].includes(tag)))) {
          expect(html).toContain('已暂停全部联系');
        }
      }
    }
  });
  it('同名同尾号选中后仍能核实编号，门牌不截成另一地址',()=>{
    for (const who of [a,b]) {
      const markup=renderToStaticMarkup(<CustomerPicker person={who} onChange={()=>{}}/>);
      expect(markup).toContain('尾号 2999');
      expect(markup).toContain(who.id.slice(-6));
      expect(markup).not.toContain(who.phone);
    }
    expect(identityHint(a.id,a.phone)).not.toEqual(identityHint(b.id,b.phone));
    expect(identityHint('A123456',null,['A123456','B123456'])).toContain('A123456');
    expect(areaHint('模拟市滨江大道 168 弄 5 号')).toBe('模拟市…');
    expect(areaHint('滨江大道168号')).toBe('');
  });
  it('两份客户草稿和工作备忘隔离，首位可接收未指定对象的文字，预览只取走该份',()=>{
    const title='给甲核实'.repeat(30),body='客户的原话，保留空格。\n  第二段。'.repeat(350);
    const blank: NoteBook = {kept:new Map(),current:{title,body,category:'customer',person:null}};
    const first=selectDraft(blank,'customer',a);
    expect(first.current).toMatchObject({person:a,title,body});
    expect(selectDraft(first,'customer',a).current).toEqual(first.current);
    const second=selectDraft(first,'customer',b);
    expect(second.current).toMatchObject({person:b,title:'',body:''});
    second.current!.body='乙的备忘';
    const work=selectDraft(second,'work',null);
    expect(work.current!.body).toBe('');
    work.current!.body='工作备忘';
    const back=selectDraft(work,'customer',a);
    expect(back.current).toEqual(first.current);
    const done=finishDraft(back);
    expect(selectDraft(done,'customer',a).current!.body).toBe('');
    expect(selectDraft(done,'customer',b).current!.body).toBe('乙的备忘');
    expect(selectDraft(done,'work',null).current!.body).toBe('工作备忘');
  });
  it('导入与手工号码的格式一致',()=>{
    const rows=previewImport('姓名,电话\n甲,123\n乙,0086 138 0000 1222\n丙,(010) 6600-1234\n丁,\n戊,1380000123a4');
    expect(rows.map(x=>x.blocked)).toEqual([true,false,false,false,true]);
    expect(rows.map(x=>x.draft.primary_phone)).toEqual(['123','13800001222','01066001234',null,'1380000123a4']);
  });
  it('未来通话转为仅 CRM 预约，断线按原请求重试，不能成为已登记电话',async()=>{
    const draft={...newCall(a,'connected'),summary:' 核实下周见面 ',occurred:'2026-12-18T13:00:00+08:00'};
    const payload=appointmentRequest(draft);
    expect(payload).toMatchObject({notes:'核实下周见面',due_at:draft.occurred,customer_id:a.id,crm_only:true,action_type:'call'});
    const row={...payload,id:crypto.randomUUID()};
    const retry=appointmentRequest({...draft,appointment:payload,pending:true});
    expect(retry).toEqual(payload);
    vi.mocked(req).mockResolvedValue(row);
    vi.mocked(api.getCustomer360).mockRejectedValueOnce(new Error('读回中断')).mockResolvedValueOnce(
      {followups:[row]} as unknown as Awaited<ReturnType<typeof api.getCustomer360>>);
    await expect(saveAppointment(payload)).rejects.toThrow('读回中断');
    expect(await saveAppointment(retry)).toEqual(row);
    expect(vi.mocked(req).mock.calls[0]).toEqual(vi.mocked(req).mock.calls[1]);
    expect(vi.mocked(req).mock.calls[0]![0]).toEqual('api/v1/followups');
    expect(markProgress({}, {...draft,verified:true,appointment:payload}, false)).toEqual({});
  });
  it('预约草稿恢复时重新核对联系偏好并沿用原编号',()=>{
    const draft={...newCall(a,'connected'),summary:'核实材料',occurred:'2026-12-18T13:00:00+08:00'};
    const payload=appointmentRequest(draft);
    const changed=appointmentRequest({...draft,appointment:payload,pending:true},'客户仅微信联系，已暂停电话');
    expect(changed.request_id).toBe(payload.request_id);
    expect(changed.action_type).toBe('other');
    expect(changed.title).toBe('微信跟进');
    expect(changed.due_at).toBe(payload.due_at);
  });
  it('自定义、清空和粘贴标题不更改微信渠道，主动切换后才去掉渠道标记',()=>{
    const value=preferredPlan('仅微信');
    const edit=taskTitleField(value);
    expect(edit.value).toBe('');
    expect(edit.write('')).toBe('微信跟进');
    const title=edit.write('保单核对');
    expect(title).toBe('微信跟进 · 保单核对');
    expect(edit.write(title)).toBe(title);
    expect(taskTitleField({...value,title})).toMatchObject({wechat:true,value:'保单核对'});
    expect(channelChange('visit',title)).toEqual({action_type:'visit',title:'保单核对'});
  });
  it('共号核实、原话来源与确定的客户绑定，停联不默认推荐电话',()=>{
    const sharedPhone={phone:a.phone,owner_ids:[a.id,b.id]};
    const d={...newCall(a,'connected'),expectedPhone:a.phone,reason:'客户主动来电',sharedPhone,requestId:crypto.randomUUID()};
    expect(followupRequest(d)).toMatchObject({shared_phone:sharedPhone,call_reason:d.reason,expected_phone:a.phone});
    expect(preferredPlan('客户仅微信联系，已暂停电话')).toEqual({title:'微信跟进',action_type:'other'});
    expect(preferredPlan('待补充号码')).toEqual({title:'核对联系方式',action_type:'other'});
    expect(preferredPlan('客户已要求暂停联系').title).not.toMatch(/微信|回电/);
  });
});
describe('同时段核对',()=>{
  const meeting={id:'meeting',start:'2026-12-18T15:00:00+08:00',end:'2026-12-18T16:30:00+08:00',
    status:'confirmed',all_day:false} as CalendarEntry;
  const cancelled={...meeting,id:'cancelled',status:'CANCELLED'};
  const allDay={...meeting,id:'all-day',all_day:true,start:'2026-12-18',end:'2026-12-19'};
  const cross={...meeting,id:'cross',start:'2026-12-17T22:00:00+08:00',end:'2026-12-18T01:30:00+08:00'};
  const task={customer_id:a.id,id:'self',due_at:'2026-12-18T08:00:30Z',status:'open'} as Followup;
  const tasks=[task,{...task,id:'second'},{...task,id:'date',due_at:'2026-12-18'},
    {...task,id:'none',due_at:null},{...task,status:'cancelled' as const},{...task,status:'done' as const}];
  it.each([['15:00',true],['16:00',true],['16:30',false],['14:59',false]])('%s 开始计入，结束不计入',(time,conflict)=>{
    const check=overlaps('2026-12-18T'+time+':00+08:00',[meeting,cancelled,allDay,cross],tasks,'self');
    expect(check.meetings).toEqual(conflict?[meeting]:[]);
    expect(check.allDay).toEqual([allDay]);
    expect(check.commitments.map(row=>row.id)).toEqual(time==='16:00'?['second']:[]);
  });
  it('跨日会议、未定时、取消和更改自己的时间',()=>{
    expect(overlaps('2026-12-18T00:10:00+08:00',[cross],[]).meetings).toEqual([cross]);
    expect(openCommitments(tasks,'self').map(t=>t.id)).toEqual(['second']);
    expect(dayRange('2026-12-18')).toEqual({from:'2026-12-17T16:00:00.000Z',to:'2026-12-18T16:00:00.000Z'});
  });
  it('把未关联的 iCloud 提醒纳入撞期核对，已关联和已完成提醒不重复计入',()=>{
    const external={id:'external',list_id:'work',title:'外部回电提醒',notes:'',due_at:'2026-12-18T15:00:00+08:00',
      completed:false,editable:true,customer_id:null,followup_id:null} as WorkReminder;
    const linked={...external,id:'linked',followup_id:'crm-task'};
    const done={...external,id:'done',completed:true};
    const dayOnly={...external,id:'day-only',due_at:'2026-12-18',all_day:true};
    const midnightAllDay={...external,id:'midnight-all-day',due_at:'2026-12-18T00:00:00+08:00',all_day:true};
    const check=overlaps('2026-12-18T15:00:00+08:00',[],[],undefined,[external,linked,done,dayOnly,midnightAllDay]);
    expect(check.reminders.map(row=>row.id)).toEqual(['external']);
    expect(check.reminderAllDay.map(row=>row.id)).toEqual(['day-only','midnight-all-day']);
  });
});
