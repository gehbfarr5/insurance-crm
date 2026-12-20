import {Children, isValidElement,type FormEvent,type ReactNode} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {afterEach,expect,it,vi} from 'vitest';
import {intakePreviewInput, type IntakePreview,type IntakeReceipt} from '@insurance-crm/shared';
import {composeText,confirmIds,confirmedReceipts,draftFields,readyIds,receiptCounts} from '../src/lib/intake-draft.js';
import {IntakePanel,intakeDraftSummaries} from '../src/components/IntakePanel.js';
import {TodayAgent} from '../src/components/TodayAgent.js';
import {QuickAgentOverlay} from '../src/components/QuickAgentOverlay.js';
import {req} from '../src/api.js';

vi.mock('../src/api.js',async original=>({...await original<typeof import('../src/api.js')>(),req:vi.fn()}));
afterEach(()=>{vi.clearAllMocks();vi.unstubAllGlobals();});
const noop=()=>{};
const base={query:{mentions:[],setMentions:noop,files:[],setFiles:noop,filesRef:{current:[]},
  clearComposer:noop,prefill:()=>false,focusComposer:{current:false},state:{status:'idle' as const},text:'记一笔跟进',setText:noop,run:vi.fn(),dismiss:noop},
  disabled:false,onEvent:noop,onCustomer:noop,onCalendar:noop,onScreening:noop};
type ElementProps={children?:ReactNode;onSubmit?:(e:FormEvent<HTMLFormElement>)=>void};
function findForm(node:ReactNode):ElementProps['onSubmit']{
  for (const child of Children.toArray(node)) {
    if(!isValidElement<ElementProps>(child))continue;
    if(child.type==='form')return child.props.onSubmit;
    const sub=findForm(child.props.children);
    if(sub)return sub;
  }
}
for (const entry of ['main','chat']){
  it(entry+' does not send or open a draft while service status is unknown',()=>{
    vi.stubGlobal('localStorage',{getItem:()=>null});
    const open=vi.fn();
    let submit:ElementProps['onSubmit'];
    function Probe(){
      const tree=entry==='main'?TodayAgent({...base,onOpenIntake:open}):QuickAgentOverlay({...base,open:true,
        onClose:noop,onNavigate:noop,onQuickCall:noop,onStartIntake:open,onSaved:noop});
      submit=findForm(tree);return tree;
    }
    const html=renderToStaticMarkup(<Probe/>);
    expect(html).toContain('保顾 Agent');
    expect(html).toContain('检查中');
    expect(html).not.toContain('手动整理');
    submit!({preventDefault:noop} as FormEvent<HTMLFormElement>);
    expect(open).not.toHaveBeenCalled();
    expect(vi.mocked(req)).not.toHaveBeenCalled();
    expect(base.query.run).not.toHaveBeenCalled();
  });
}
it('manual or edited drafts carry explicit legal items and never truncate long attachments',()=>{
  const body=composeText('记跟进',[{name:'名单.txt',textExcerpt:'文'.repeat(1000)+'末尾'}],['合成甲']);
  expect(body).toContain('文末尾');
  const manual=draftFields('manual',[]);
  expect(manual).toEqual({items:[]});
  expect(intakePreviewInput.parse({text:body,...manual}).items).toEqual([]);
  expect(draftFields('custom',[])).toEqual({provider:'custom'});
  const items=[{destination:'crm_work_memo' as const,operation:'create' as const,body:'工作记录'}];
  expect(draftFields('codex',items)).toEqual({items});
});
it('only eligible rows are confirmed, queued and blocked remain separate from verified work',()=>{
  const mk=(id:string,ready:boolean)=>({destination:'crm_work_memo' as const,operation:'create' as const,id,ready});
  const draft:IntakePreview={draft_id:'test',revision:2,text:'合成',model_status:'manual',
    items:[mk('a',true),mk('b',true),mk('c',true),mk('d',false)]};
  const receipts:IntakeReceipt[]=confirmedReceipts(['b','c'],[{id:'a',status:'verified'}],
    {items:[{id:'b',status:'queued'},{id:'c',status:'blocked'}]});
  expect(readyIds(draft,receipts)).toEqual([]);
  expect(confirmIds(draft,['d','a','b','c','c'],receipts)).toEqual([]);
  expect(receiptCounts(receipts)).toBe('已写入 1 项，已排队 1 项，需补充 1 项');
  expect(()=>confirmedReceipts(['a','b'],[],{items:[{id:'a',status:'verified'}]})).toThrow('缺少回执');
  vi.stubGlobal('sessionStorage',{getItem:()=>JSON.stringify({origin:'today',items:draft.items,receipts,draft,text:draft.text,
    provider:'manual',dirty:false,uncertain:false,selected:['a','b','d']})});
  const html=renderToStaticMarkup(<IntakePanel start={{resume:true}} source={null} onClose={noop} onSaved={noop} onCustomer={noop}/>);
  expect(html).toContain('已写入 1 项，已排队 1 项，需补充 2 项');
  expect(html).toContain('无待确认事项');
});
it('ambiguous targets cannot be confirmed without an item-level customer choice',()=>{
  vi.stubGlobal('sessionStorage',{getItem:()=>null});
  const preview:IntakePreview={draft_id:'test',revision:1,text:'合成',model_status:'manual',
    items:[{destination:'icloud_reminder',operation:'create',id:'i',ready:true,title:'约回访'}]};
  const html=renderToStaticMarkup(<IntakePanel start={{text:'合成',preview,provider:'manual',
    people:[{id:'a',name:'甲'},{id:'b',name:'乙'}]}} source={null} onClose={noop} onSaved={noop} onCustomer={noop}/>);
  expect(html).toContain('请选择此项所属客户');
  expect(html).toContain('无待确认事项');
});

it('restores only the selected draft and never applies its customer to a fresh instruction',()=>{
  const drafts=['甲','乙'].map(id=>({localId:id,origin:id,person:{id,name:id+'客户'},text:id+'原文',
    provider:'manual',items:[],selected:[],receipts:[],dirty:true,uncertain:false}));
  vi.stubGlobal('sessionStorage',{getItem:(key:string)=>key==='crm.v1.composer'?JSON.stringify([...drafts,{origin:'broken',items:[]}]):null});
  expect(intakeDraftSummaries().map(d=>d.title)).toEqual(['甲客户 · 编号 甲','乙客户 · 编号 乙']);
  const props={source:null,onClose:noop,onSaved:noop,onCustomer:noop};
  const resumed=renderToStaticMarkup(<IntakePanel {...props} start={{resume:'乙'}}/>);
  expect(resumed).toContain('乙原文');
  expect(resumed).not.toContain('甲客户');
  const fresh=renderToStaticMarkup(<IntakePanel {...props} start={{text:'新指令',provider:'manual'}}/>);
  expect(fresh).toContain('新指令');
  expect(fresh).not.toContain('乙客户');
  expect(fresh).not.toContain('甲原文');
});
it('counts an incomplete unsubmitted timeline and allows fixing the customer after memo success',()=>{
  const draft:IntakePreview={draft_id:'d',revision:1,text:'合成',model_status:'manual',items:[
    {destination:'crm_work_memo',operation:'create',id:'a',ready:true},
    {destination:'crm_timeline',operation:'create',id:'b',ready:false},
  ]};
  vi.stubGlobal('sessionStorage',{getItem:()=>JSON.stringify({origin:'today',text:draft.text,draft,items:draft.items,selected:[],
    receipts:[{id:'a',status:'verified'}],provider:'manual',dirty:false})});
  const html=renderToStaticMarkup(<IntakePanel start={{resume:true}} source={null} onClose={noop} onSaved={noop} onCustomer={noop}/>);
  expect(html).toContain('已写入 1 项，需补充 1 项');
  expect(html).toContain('<fieldset><legend>关联客户（可选）');
  expect(html).toContain('无待确认事项');
});
