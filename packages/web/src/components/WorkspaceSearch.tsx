import { useEffect, useId, useRef, useState } from 'react';
import { ArrowUpRight, CalendarDays, CornerDownLeft, FolderClock, Inbox, Search, UserRound, ListChecks, X } from 'lucide-react';
import type { Customer, Followup, SavedScreening, Campaign } from '@insurance-crm/shared';
import { req } from '../api.js';
import { useDialogControl } from '../lib/dialog.js';

export type SearchTarget =
  | {kind:'person'|'campaign'|'task';id:string}
  | {kind:'screening'; id:string; name:string}
  | {kind:'page';page:'today'|'desk'|'tasks'|'calendar'|'notes'|'inbox'|'campaigns'|'assistant'|'sync'};
interface Choice { label:string; sub:string; icon:typeof Search; target:SearchTarget }
const actions:Choice[] = ([
  ['desk','客户','查找档案与名单'],['today','今日','日程、承诺与回电'],['campaigns','平台会','邀约与复盘'],
  ['calendar','工作日历','查看日程与空档'],['tasks','待办','查找到期任务'],['inbox','待核对','补录、导入与写入日志'],
  ['notes','工作备忘','CRM 和 iCloud'],['assistant','助手','整理记录与查询'],['sync','设置','管理连接与偏好'],
] as const).map(([page,label,sub])=>({label,sub,icon:ArrowUpRight,target:{kind:'page',page}}));

const keyFor = (target: SearchTarget) => target.kind === 'page' ? 'page:' + target.page : target.kind + ':' + target.id;

export function WorkspaceSearch({open,onClose,onPick}:{open:boolean;onClose:()=>void;onPick:(target:SearchTarget)=>void}) {
  const {ref,close}=useDialogControl(open,onClose);
  const box=useRef<HTMLInputElement>(null);
  const [q,setQ]=useState(''), [index,setIndex]=useState(0);
  const [result,setResult]=useState<{q:string;matches:Choice[];partial:boolean}|null>(null);
  const id=useId();
  const term=q.trim().toLocaleLowerCase();
  const quick=actions.filter(x=>(x.label+x.sub).toLocaleLowerCase().includes(term));
  const ready=result?.q===term ? result:null;
  // Keep shortcuts stable while delayed results arrive under the pointer.
  const rows = term ? [...quick, ...(ready?.matches ?? [])] : actions;
  const selected=Math.min(index,rows.length-1);
  useEffect(()=>{
    if(!open)return;
    setIndex(0);setQ('');setResult(null);
    box.current?.focus({preventScroll:true});
  },[open]);
  useEffect(()=>{
    if(!open||!term)return;
    const ctrl=new AbortController(), opts={signal:ctrl.signal};
    const timer=setTimeout(async()=>{
      const matches=(s:string)=>s.toLocaleLowerCase().includes(term);
      const groups=await Promise.allSettled([
        req<{customers:Customer[]}>('api/v1/customers?limit=10&query='+encodeURIComponent(term),opts)
          .then(({customers})=>customers.map(c=>({label:c.name,sub:'客户 · '+(c.primary_phone?'尾号 '+c.primary_phone.slice(-4):'暂无号码'),icon:UserRound,target:{kind:'person' as const,id:c.id}}))),
        req<{items:SavedScreening[]}>('api/v1/screenings?offset=0',opts)
          .then(({items})=>items.filter(x=>matches(x.name)).slice(0,6).map(x=>({label:x.name,sub:'已存名单 · '+x.count+' 人',icon:FolderClock,target:{kind:'screening' as const,id:x.id,name:x.name}}))),
        req<Campaign[]>('api/v1/campaigns/summary',opts)
          .then(xs=>xs.filter(x=>matches(x.name)).slice(0,6).map(x=>({label:x.name,sub:'平台会 · '+(x.event_date?.slice(0,10)??'待定'),icon:CalendarDays,target:{kind:'campaign' as const,id:x.id}}))),
        req<Followup[]>('api/v1/followups?status=open',opts)
          .then(xs=>xs.filter(x=>matches(x.title)).slice(0,6).map(x=>({label:x.title,sub:'待办 · '+(x.due_at?.slice(0,10)??'未定日期'),icon:ListChecks,target:{kind:'task' as const,id:x.id}}))),
      ]);
      if(!ctrl.signal.aborted){
        setResult({q:term,partial:groups.some(g=>g.status==='rejected'),matches:groups.flatMap<Choice>(g=>g.status==='fulfilled'?g.value:[])});
      }
    },180);
    return ()=>{clearTimeout(timer);ctrl.abort()};
  },[term,open]);
  // Network results should not reset a manual scroll.
  useEffect(()=>{
    const list=document.getElementById(id);
    if(open && list) list.scrollTop=0;
  },[open,q,id]);
  const choose=(row:Pick<Choice,'target'>)=>{onClose();onPick(row.target)};
  return <dialog ref={ref} className="v2-command" aria-label="全局搜索" onKeyDown={e=>{
    if(e.nativeEvent.isComposing||e.keyCode===229)return;
    if(e.key==='Escape'){e.preventDefault();e.stopPropagation();close();return}
    if(e.target!==box.current||!rows.length)return;
    if(e.key==='ArrowDown'||e.key==='ArrowUp'){
      e.preventDefault();
      const next=(selected+(e.key==='ArrowDown'?1:-1)+rows.length)%rows.length;
      setIndex(next);
      document.getElementById(id+'-'+next)?.scrollIntoView({block:'nearest'});
    }
    if(e.key==='Enter'&&rows[selected]){e.preventDefault();choose(rows[selected])}
  }}>
    <div>
      <div className="v2-search-head"><Search size={19}/><input ref={box} role="combobox" aria-label="搜索客户、名单、平台会和待办" autoComplete="off"
        aria-controls={id} aria-expanded={open} aria-autocomplete="list" aria-activedescendant={selected>=0?id+'-'+selected:undefined}
        value={q} placeholder="搜索客户、名单、平台会和待办…" onChange={e=>{setQ(e.target.value);setIndex(0)}}/>
        {q && <button type="button" className="v2-search-clear" aria-label="清空搜索"
          onClick={()=>{setQ('');setIndex(0);box.current?.focus({preventScroll:true})}}>清空</button>}
        <button type="button" aria-label="关闭搜索" onClick={close}><X size={17}/></button>
      </div>
      <div className="v2-search-scroll" role="listbox" id={id} aria-busy={!!term&&!ready} aria-label="搜索结果">
        {rows.map(({icon:Icon,...row},i)=><button type="button" role="option" key={keyFor(row.target)} tabIndex={-1} id={id+'-'+i} aria-selected={i===selected}
          onPointerMove={e=>{if(e.pointerType==='mouse'&&i!==selected)setIndex(i)}} onClick={()=>choose(row)}>
          <Icon size={17}/><span><strong>{row.label}</strong><small>{row.sub}</small></span>{i===selected&&<CornerDownLeft size={15}/>}
        </button>)}
      </div>
      <div className="v2-command-foot" role="status"><Inbox size={14}/>{term&&!ready?'正在查找…':ready?.partial?'部分来源未读到，重新输入可重试':!rows.length?'没有匹配结果，可试试客户姓名或号码':term?rows.length+' 项匹配 · 含最近 50 份名单':'快速前往'}<span>↑ ↓ 选择　↵ 打开　Esc 关闭</span></div>
    </div>
  </dialog>;
}
