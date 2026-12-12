// Focused contract tests for f5a8916. No browser, real model, or remote requests.
// Render the top-level function with React's server dispatcher, then invoke its form handler.
// When the composer is split, migrate this check to the shared submit hook or a DOM harness.
import {Children, isValidElement, type ReactNode, type FormEvent} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {it, expect, vi, afterEach} from 'vitest';
import {intakePreviewInput} from '@insurance-crm/shared';
import {TodayAgent} from '../src/components/TodayAgent.js';
import {QuickAgentOverlay} from '../src/components/QuickAgentOverlay.js';
import {req} from '../src/api.js';
import {useTodayQuery} from '../src/lib/useTodayQuery.js';

vi.mock('../src/api.js',async (original) => ({
  ...await original<typeof import('../src/api.js')>(),
  req: vi.fn(async () => ({items:[],text:'记一笔跟进',model_status:'manual'})),
}));
afterEach(()=> {vi.clearAllMocks();vi.unstubAllGlobals()});
type FormProps = {children?:ReactNode;onSubmit?:(e:FormEvent<HTMLFormElement>)=>void};
function findForm(n:ReactNode):FormProps['onSubmit']{
  for(const child of Children.toArray(n)){
    if(!isValidElement<FormProps>(child))continue;
    if(child.type==='form' && child.props.onSubmit)return child.props.onSubmit;
    const fn=findForm(child.props.children);
    if(fn)return fn;
  }
}
for(const entry of ['首页','快捷入口']) {
  it(entry+'手动整理时只提交合法、明确的手工项，或进入明细编辑',async()=>{
    vi.stubGlobal('localStorage',{getItem:()=>null});
    const noop=()=>{};
    const editor=vi.fn();
    const query={state:{status:'idle' as const},text:'记一笔跟进',setText:noop,run:vi.fn(async()=>{}),dismiss:noop};
    let submit:FormProps['onSubmit'];
    function Probe(){
      const shared={query:{...useTodayQuery(),...query},disabled:false,onEvent:noop,onCustomer:noop,onScreening:noop,onCalendar:noop};
      const tree=entry==='首页'?TodayAgent(shared):QuickAgentOverlay({...shared,open:true,
        onClose:noop,onNavigate:noop,onQuickCall:noop,onOpenIntake:editor,onSaved:noop});
      submit=findForm(tree);
      return tree;
    }
    expect(renderToStaticMarkup(<Probe/>)).toContain('记一笔跟进');
    expect(submit).toBeTypeOf('function');
    submit!({preventDefault:noop} as FormEvent<HTMLFormElement>);
    await Promise.resolve();
    expect(query.run).not.toHaveBeenCalled();
    const preview=vi.mocked(req).mock.calls.filter(([url])=>url==='api/v1/intake/preview');
    if(!preview.length){expect(editor).toHaveBeenCalled();return}
    expect(preview).toHaveLength(1);
    const body=JSON.parse(String(preview[0]![1]?.body));
    const parsed=intakePreviewInput.safeParse(body);
    expect(parsed.success,'请求未通过共享字段校验').toBe(true);
    expect(Array.isArray(body.items),'缺失 items 会进入默认模型分支').toBe(true);
    expect(body.text).toBe(query.text);
  });
}
