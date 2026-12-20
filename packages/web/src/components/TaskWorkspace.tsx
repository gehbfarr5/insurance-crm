import { lazy, Suspense, useState, type ReactNode } from 'react';
import { Columns3, LayoutGrid, Plus, Rows3 } from 'lucide-react';
import { todayTaskFilters } from '../lib/workspace-navigation.js';
import { pushToast } from '../lib/toast-bus.js';
import { btnGhost, btnPrimary } from '../lib/ui.js';
import { Segmented } from './Motion.js';
import type { IntakeStart } from './IntakePanel.js';
import './task-workspace.css';

const TaskPanel=lazy(async()=>({default:(await import('./TaskPanel.js')).TaskPanel}));
type TaskFilter=(typeof todayTaskFilters)[number];
const lanes=['逾期','今天','以后','未定日期','已完成'] as const;
type Lane=(typeof lanes)[number];
type TaskGroups<T>=Record<Lane,T[]>;
const layouts=[['列表',Rows3],['卡片',LayoutGrid],['看板',Columns3]] as const;
type Layout=(typeof layouts)[number][0];

export function taskSections<T>(groups:TaskGroups<T>,filter:TaskFilter){
  return lanes.filter(lane=>filter==='全部' || (filter==='未完成' && lane!=='已完成') || filter===lane)
    .map(lane=>({lane,tasks:groups[lane]}));
}
function taskLayout():Layout {
  try {
    const last=sessionStorage.getItem('crm.v2.task-layout');
    return layouts.find(([name])=>name===last)?.[0]??'列表';
  } catch { return '列表' }
}

export function TaskWorkspace<T>({groups,filter,filtered,renderTask,onFilter,sources,ready,readOnly,onSave,onIntake,onOpenTask}:{
  groups:TaskGroups<T>;
  filter:TaskFilter;
  filtered:T[];
  renderTask:(task:T)=>ReactNode;
  onFilter:(filter:TaskFilter)=>void;
  sources:ReactNode;
  ready:boolean;
  readOnly:boolean;
  onSave:()=>void;
  onOpenTask?:(id:string)=>void;
  onIntake:(start:IntakeStart)=>void;
}){
  const [layout,setLayout]=useState(taskLayout);
  const [creating,setCreating]=useState(false);
  const sections=taskSections(groups,filter).filter(({tasks})=>tasks.length>0);
  const options=todayTaskFilters.map(value=>({
    value,label:value,count:ready?taskSections(groups,value).reduce((sum,section)=>sum+section.tasks.length,0):undefined,
  }));
  return <section className="task-workspace" aria-label="待办列表">
    <div className="task-actions">
      <Segmented label="筛选待办" value={filter} options={options} onChange={onFilter}/>
      <div className="task-views" role="group" aria-label="待办视图">
        {layouts.map(([name,Icon])=><button type="button" key={name} className={btnGhost+' crm-control--icon'} title={name} aria-label={name}
          aria-pressed={layout===name} onClick={()=>{
            setLayout(name);
            try { sessionStorage.setItem('crm.v2.task-layout',name) } catch { /* View works without storage. */ }
          }}>
          <Icon size={15} strokeWidth={1.65} aria-hidden/>
        </button>)}
      </div>
      <button type="button" disabled={readOnly} className={btnPrimary} onClick={()=>setCreating(true)}>
        <Plus size={15} aria-hidden/> 新建待办
      </button>
    </div>
    {sources}
    {ready && !filtered.length && <p className="today-empty">暂无此类待办。</p>}
    {!!filtered.length && (layout==='看板' ?
      <div className="task-board" tabIndex={0} role="region" aria-label="按到期状态分组">
        {sections.map(({lane,tasks})=><section className="task-lane" key={lane} aria-label={lane}>
          <h3>{lane} <span>{tasks.length}</span></h3>
          <ul className="today-rows task-cards">{tasks.map(renderTask)}</ul>
        </section>)}
      </div>
      : <ul className={'today-rows '+(layout==='卡片'?'task-cards task-grid':'task-list')}>{filtered.map(renderTask)}</ul>)}
    {creating && !readOnly && <Suspense fallback={<p role="status" className="today-meta">正在打开新建面板…</p>}>
      <TaskPanel onOpenTask={onOpenTask} onChanged={onSave} onClose={()=>setCreating(false)} onSaved={message=>{pushToast({text:message,durationMs:3000});onSave()}}
        onStandalone={(text,item)=>onIntake({text,item,provider:'manual'})}/>
    </Suspense>}
  </section>;
}
