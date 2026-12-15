import {Children, isValidElement, type FormEvent, type ReactNode} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {afterEach, expect, it, vi} from 'vitest';
import {QuickAgentOverlay} from '../src/components/QuickAgentOverlay.js';
import {TodayAgent} from '../src/components/TodayAgent.js';
import {IntakePanel} from '../src/components/IntakePanel.js';
import {editComposer, prefilledComposer, useTodayQuery} from '../src/lib/useTodayQuery.js';

import {req} from '../src/api.js';

vi.mock('../src/api.js',async original=>({...await original<typeof import('../src/api.js')>(),req:vi.fn()}));
vi.mock('../src/components/ProviderChoice.js',async original=>({
  ...await original<typeof import('../src/components/ProviderChoice.js')>(),
  useAgentProvider:()=>({status:'可用',provider:'antigravity',ready:true,label:'Antigravity CLI',refresh:vi.fn()}),
}));
const personA={id:'same-name-000001', name:'同名客户'};
const personB={id:'same-name-000002', name:'同名客户'};
const empty={text:'',mentions:[]};
const original='帮我提醒同名客户发生日祝福';
const toA={...personA, recipientPhrase:'提醒同名客户发生日祝福'};
const toB={...personB, recipientPhrase:'提醒同名客户发生日祝福'};
const noop=()=>{};
afterEach(()=>{vi.unstubAllGlobals();vi.clearAllMocks();});

it('今日预填只接纳一次，已编辑的文稿、手动关联和附件都能阻止新预填',()=>{
  const first=prefilledComposer(empty,original,toA)!;
  expect(first.mentions.map(m=>m.id)).toEqual([personA.id]);
  expect(prefilledComposer(first,original,toB)).toBeNull();
  const edited=editComposer(first,'新客户回访');
  expect(edited).toEqual({text:'新客户回访',mentions:[]});
  expect(prefilledComposer(edited,original,toA)).toBeNull();
  expect(prefilledComposer({...first,text:''},original,toB)).toBeNull();
  expect(prefilledComposer(empty,original,toB,true)).toBeNull();
  expect(prefilledComposer(editComposer(first,''),original,toB)?.mentions[0]?.id).toBe(personB.id);
});
it('原名字只是新收件人姓名的一部分时，清除旧关联并保留原文',()=>{
  const current=prefilledComposer(empty,'提醒给小李发祝福',{id:'one',name:'小李',recipientPhrase:'给小李发祝福'})!;
  const edited=editComposer(current,'提醒给小李明发祝福');
  expect(edited).toEqual({text:'提醒给小李明发祝福',mentions:[]});
});
it('保留原文补充和同名 ID，删除预填对象后不按姓名重新绑定',()=>{
  const draft=prefilledComposer(empty,original,toB)!;
  expect(editComposer(draft,original+'，人工确认').mentions[0]?.id).toBe(personB.id);
  const noPerson=editComposer(draft,'帮我提醒其他人发生日祝福');
  expect(editComposer(noPerson,original).mentions).toEqual([]);
});

type FormProps={children?:ReactNode;onSubmit?:(e:FormEvent<HTMLFormElement>)=>void};
function findForm(node:ReactNode):FormProps['onSubmit']{
  for (const child of Children.toArray(node)) {
    if(!isValidElement<FormProps>(child))continue;
    if(child.type==='form')return child.props.onSubmit;
    const found=findForm(child.props.children);
    if(found)return found;
  }
}
it.each(['助手','快捷聊天'])('%s 只向 Agent 提交明确关联的同名客户 ID，保留预览归属',async entry=>{
  vi.stubGlobal('localStorage',{getItem:()=>null});
  vi.mocked(req).mockResolvedValueOnce({kind:'intake',preview:{draft_id:'test',revision:1,text:original,
    model_status:'configured',items:[{destination:'crm_work_memo',operation:'create',ready:true,id:'test'}]}});
  const open=vi.fn();
  let submit:FormProps['onSubmit'];
  function Probe(){
    const query={...useTodayQuery(),...prefilledComposer(empty,original,toB)!};
    const props={query,disabled:false,onEvent:noop,onCustomer:noop,onCalendar:noop,onScreening:noop};
    const tree=entry==='助手'?TodayAgent({...props,onOpenIntake:open}):QuickAgentOverlay({...props,open:true,
      onClose:noop,onNavigate:noop,onQuickCall:noop,onStartIntake:open,onSaved:noop});
    submit=findForm(tree);
    return tree;
  }
  const html=renderToStaticMarkup(<Probe/>);
  expect(html).toContain('000002');
  submit!({preventDefault:noop} as FormEvent<HTMLFormElement>);
  await Promise.resolve();
  expect(req).toHaveBeenCalledTimes(1);
  const [url,init]=vi.mocked(req).mock.calls[0];
  expect(url).toBe('api/v1/assistant/route');
  expect(JSON.parse(String(init?.body))).toEqual({provider:'antigravity',customer_id:personB.id,text:original});
  expect(open).toHaveBeenCalledWith(expect.objectContaining({person:expect.objectContaining(personB)}));
});
it('客户档案入口按 ID 恢复同名客户的独立草稿',()=>{
  const rows=[personA,personB].map((p,i)=>({localId:p.id,origin:p.id,person:p,text:i?'乙的草稿':'甲的草稿',
    provider:'manual',items:[],receipts:[],selected:[],dirty:true,uncertain:false}));
  vi.stubGlobal('sessionStorage',{getItem:(k:string)=>k==='crm.v1.composer'?JSON.stringify(rows):null});
  const html=renderToStaticMarkup(<IntakePanel start={{person:personB}} source={null} onClose={noop}
    onSaved={noop} onCustomer={noop}/>);
  expect(html).toContain('乙的草稿');
  expect(html).not.toContain('甲的草稿');
});
