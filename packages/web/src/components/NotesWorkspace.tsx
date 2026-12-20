import { useEffect, useState, type MouseEvent, type ReactNode } from 'react';
import { ArrowDownUp, ChevronRight, LayoutGrid, Plus, Search, TableProperties, UserRound } from 'lucide-react';
import type { Memo } from '@insurance-crm/shared';
import { req } from '../api.js';
import { beijingTime } from '../lib/campaign-workflow.js';
import { filterNotes, noteItem, noteKind, noteTypes, workNotes, type NoteFilter, type WorkNote } from '../lib/note-workflow.js';
import { btn, btnGhost, btnPrimary, inputCls } from '../lib/ui.js';
import type { IntakeStart } from './IntakePanel.js';
import { storedDrafts } from '../lib/intake-session.js';
import { CustomerPicker, type PersonRef } from './CustomerPicker.js';
import { Segmented } from './Motion.js';
import { WorkflowPanel } from './WorkflowPanel.js';
import './notes-workspace.css';

import { finishDraft, hasText, selectDraft, type NoteBook, type NoteCategory, type NoteDraft as Draft } from '../lib/note-drafts.js';
import { identityHint } from '../lib/customer-identity.js';
type Compose=(start:IntakeStart)=>void;
const categories=(Object.keys(noteTypes) as NoteFilter[]).map(value=>({value,label:noteTypes[value]}));

function NoteEditor({draft,onChange,onPreview,onClose,others,choose}:{
  others:Draft[];choose:(category:NoteCategory,person:PersonRef|null)=>void;
  draft:Draft;onChange:(next:Draft)=>void;onPreview:Compose;onClose:()=>void;
}){
  const {title,body,person,category}=draft;
  const [error,setError]=useState('');
  const [switching,setSwitching]=useState(false);
  function pick(next:NoteCategory, recipient:PersonRef|null) {
    setError(''); setSwitching(false); choose(next,recipient);
  }
  const ready=!switching && body.trim() && (category!=='customer' || person) && (category!=='apple' || title.trim());
  function preview(){
    if(!ready)return;
    try{
      const item=noteItem(category,title,body,person?.id);
      onPreview({text:body,provider:'manual',item,...(category==='customer' && person?{person,memoOwnerId:person.id}:{})});
    }catch(e){setError(e instanceof Error?e.message:'请核对备忘内容')}
  }
  return <WorkflowPanel title="新建备忘" busy={false} onClose={onClose} onSubmit={preview}
    actions={<>
      <button type="button" className={btn} onClick={onClose}>暂存本页</button>
      <button type="submit" className={btnPrimary} disabled={!ready}>预览备忘</button>
    </>}>
    <label>保存位置
      <select className={inputCls} value={category}
        onChange={e=>pick(e.target.value as NoteCategory,null)}>
        <option value="work">CRM · 工作备忘</option>
        <option value="customer">CRM · 客户备忘</option>
        <option value="apple">iCloud · 备忘录</option>
      </select>
    </label>
    {category==='customer' && <div className="workflow-party"><span>客户档案</span>
      {switching && person && <div className="workflow-sub">
        原稿保留在 {person.name} · {identityHint(person.id,person.phone)}，换人后单独填写。{' '}
        <button type="button" className="crm-link" onClick={()=>setSwitching(false)}>取消更换</button>
      </div>}
      <CustomerPicker key={person?.id || 'unassigned'} person={switching?null:person}
        onChange={next=>next?pick(category,next):setSwitching(true)}/>
    </div>}
    {!!others.length && <div className="workflow-sub">本页其他草稿{' '}
      {others.map(other=><button type="button" key={other.person?.id||other.category} className="crm-link"
        onClick={()=>pick(other.category,other.person)}>
        {other.person?other.person.name+' · '+identityHint(other.person.id,other.person.phone):noteTypes[other.category]+(other.category==='customer'?'（待选客户）':'')}
      </button>)}
    </div>}
    <label>标题{category!=='apple'?' · 可选':''}
      <input type="text" className={inputCls} required={category==='apple'} maxLength={300}
        readOnly={switching} value={title} onChange={e=>onChange({...draft,title:e.target.value})}/>
    </label>
    <label>正文
      <textarea className={inputCls} rows={8} required maxLength={16000} placeholder="记录需要留存的内容"
        readOnly={switching} value={body} onChange={e=>onChange({...draft,body:e.target.value})}/>
    </label>
    <p className="workflow-sub">{category==='apple'?'下一步核对原文件夹，确认后才会写入。':
      category==='customer'?'将出现在该客户的时间轴，不计作一次联络。':'仅保存在 CRM 工作备忘，不关联客户或创建待办。'}</p>
    {error && <p role="alert" className="crm-error">{error}</p>}
  </WorkflowPanel>;
}

function preferredCards(){
  try{return sessionStorage.getItem('crm.v2.note-layout')==='cards'}catch{return false}
}

export function NotesWorkspace({rows,active,readOnly,crmReady,appleReady,crmStatus,appleStatus,revision,onIntake,onOpen,onCustomer}:{
  rows:WorkNote[]; active:boolean; readOnly:boolean; crmReady:boolean; appleReady:boolean;
  crmStatus:ReactNode; appleStatus:ReactNode;revision:number;
  onIntake:Compose;onOpen:(row:WorkNote,event:MouseEvent<HTMLButtonElement>)=>void;
  onCustomer:(id:string)=>void;
}){
  const [cards,setCards]=useState(preferredCards);
  const [filter,setFilter]=useState<NoteFilter>('all');
  const [query,setQuery]=useState('');
  const [oldest,setOldest]=useState(false);
  const [person,setPerson]=useState<PersonRef|null>(null);
  const [book,setBook]=useState<NoteBook>(()=>({kept:new Map()}));
  const draft=book.current;
  // Only resume a customer note with the person it was originally written for.
  const [pending,setPending]=useState<{id:string;label:string}[]>([]);
  useEffect(()=>{
    if(!active || readOnly){setPending([]);return}
    const refresh=()=>setPending(storedDrafts().flatMap(row=>
      row.person && row.memoOwnerId===row.person.id && row.items.length===1 && row.items[0].customer_id===row.memoOwnerId
        ? [{id:row.localId,label:row.person.name+' · '+identityHint(row.person.id,row.person.phone)}] : []));
    refresh();
    window.addEventListener('crm:intake-draft-changed',refresh);
    return ()=>window.removeEventListener('crm:intake-draft-changed',refresh);
  },[active,readOnly]);
  const choose=(category:NoteCategory,recipient:PersonRef|null)=>setBook(b=>selectDraft(b,category,recipient));
  const [open,setOpen]=useState(false);
  const [retry,setRetry]=useState(0);
  const [specific,setSpecific]=useState<{id:string;records?:WorkNote[];error?:string}>();
  const customerId=filter==='customer'?person?.id:undefined;
  const available=customerId && specific?.id===customerId && !readOnly?specific:undefined;
  useEffect(()=>{
    let live=true;
    setSpecific(undefined);
    if(!active || readOnly || !customerId)return;
    void req<Memo[]>('api/v1/memos?limit=500&customer_id='+encodeURIComponent(customerId))
      .then(records=>{
        if(live)setSpecific({id:customerId,records:workNotes(records.filter(m=>m.customer_id===customerId),[])});
      }).catch(e=>{if(live)setSpecific({id:customerId,error:e instanceof Error?e.message:'无法读取原客户备忘。'})});
    return ()=>{live=false};
  },[active,customerId,readOnly,revision,retry]);
  const focused=available?.records??rows;
  const visible=filterNotes(focused,filter,query,customerId);
  if(oldest)visible.reverse();
  const ready=filter==='all'?crmReady && appleReady:filter==='apple'?appleReady:customerId?!!available?.records:crmReady;
  const hasDraft=hasText(draft) || book.kept.size>0;
  function toggleCards(value:boolean){
    setCards(value);
    try{sessionStorage.setItem('crm.v2.note-layout',value?'cards':'list')}catch{ /* Optional preference. */ }
  }
  function renderNote(row:WorkNote){
    const category=noteKind(row);
    const owner=row.source==='crm' && row.note.customer_id;
    return <li className="memo-entry" key={row.source+row.id}>
      <button type="button" className="memo-open" onClick={e=>onOpen(row,e)}>
        <span className="memo-copy">
          <strong>{row.title}</strong>
          <small>{row.body}</small>
        </span>
        <span className="memo-scope">
          <span className="today-tag">{category==='apple'?'iCloud':'CRM'}</span>
          <small>{row.source==='apple'?row.note.folder:owner?person?.id===owner?person.name:'客户备忘':'工作备忘'}</small>
        </span>
        <time dateTime={row.timestamp}>{beijingTime(row.timestamp)}</time>
        <ChevronRight size={15} aria-hidden/>
      </button>
      {owner && <button type="button" disabled={readOnly} title="查看原客户" aria-label={'查看「'+row.title+'」的原客户'}
        className={btnGhost+' crm-control--icon'} onClick={()=>onCustomer(owner)}><UserRound size={15} aria-hidden/></button>}
    </li>;
  }

  return <section className="memo-space" aria-label="工作备忘">
    <div className="memo-toolbar">
      <Segmented label="筛选备忘来源" options={categories} value={filter} onChange={next=>{
        if (filter !== next) { setFilter(next); setPerson(null); }
      }}/>
      <div className="memo-views" role="group" aria-label="备忘视图">
        <button type="button" className={btnGhost+' crm-control--icon'} title="表格" aria-label="表格" aria-pressed={!cards} onClick={()=>toggleCards(false)}>
          <TableProperties size={15} aria-hidden/>
        </button>
        <button type="button" className={btnGhost+' crm-control--icon'} title="卡片" aria-label="卡片" aria-pressed={cards} onClick={()=>toggleCards(true)}>
          <LayoutGrid size={15} aria-hidden/>
        </button>
      </div>
      {hasDraft && !readOnly && <button type="button" className={btnGhost} onClick={()=>setBook(finishDraft)}>{book.kept.size?'放弃当前草稿':'放弃草稿'}</button>}
      <button type="button" className={btnPrimary} disabled={readOnly} onClick={()=>{
        if(!hasDraft)choose(filter==='all'?'work':filter,person);
        setOpen(true);
      }}>
        <Plus size={14} aria-hidden/>{hasDraft?'继续草稿':'新建备忘'}
      </button>
    </div>
    {!readOnly && pending.map(item=><button type="button" key={item.id} className="crm-link memo-resume"
      onClick={()=>onIntake({resume:item.id})}>继续核对客户备忘 · {item.label}</button>)}
    <div className="memo-search">
      <label><Search size={15} aria-hidden/>
        <input type="search" className={inputCls} aria-label="搜索备忘" placeholder="搜索标题、正文或文件夹"
          value={query} onChange={e=>setQuery(e.target.value)} />
      </label>
      {filter==='customer' && !readOnly && <CustomerPicker person={person} onChange={setPerson}/>}
      <button type="button" className={btnGhost} onClick={()=>setOldest(!oldest)}>
        <ArrowDownUp size={14} aria-hidden/>{oldest?'最早在前':'最新在前'}
      </button>
    </div>
    {filter!=='apple' && !available?.records && crmStatus}
    {(filter==='all'||filter==='apple') && appleStatus}
    {customerId && !available && !readOnly && <p role="status" className="today-meta">正在读取客户备忘…</p>}
    {available?.error && <p role="alert" className="crm-error">
      {available.error} 当前仅显示最近读取的记录。 <button type="button" className={btn} onClick={()=>setRetry(n=>n+1)}>重读</button>
    </p>}
    <div className="memo-count today-meta">
      <span>当前显示 {visible.length} 条</span>
      {(query || customerId) && <button type="button" className="crm-link" onClick={()=>{setQuery('');setPerson(null)}}>清除筛选</button>}
      {filter!=='apple' && !customerId && rows.filter(row=>row.source==='crm').length>=100 && <span>CRM 显示最近 100 条，可按客户查找更早的记录。</span>}
      {available?.records?.length===500 && <span>当前客户显示最近 500 条。</span>}
    </div>
    {!!visible.length && <div className={cards?'memo-cards':'memo-list'}>
      {!cards && <div className="memo-head" aria-hidden><span>标题与正文</span><span>来源</span><span>更新时间 · 北京</span></div>}
      <ul>{visible.map(renderNote)}</ul>
    </div>}
    {!visible.length && ready && <div className="today-empty">
      {query || customerId?'未找到匹配的备忘。':'还没有这类备忘。'}
    </div>}
    {draft && active && open && !readOnly && <NoteEditor draft={draft} onChange={current=>setBook(b=>({...b,current}))} choose={choose}
      others={[...book.kept.values()]} onClose={()=>{if(!hasText(draft))setBook(finishDraft);setOpen(false)}}
      onPreview={start=>{setOpen(false);setBook(finishDraft);onIntake(start)}}/>}
  </section>;
}

type AppleOriginal={status:'present';note_id:string;etag:string;folder:string;title:string;body:string} |
  {status:'absent';note_id:string};
type OriginalProps={
  source:WorkNote['source'];id:string;preview?:WorkNote;readOnly:boolean;
  onCustomer:(id:string)=>void;onIntake:Compose;
};
export async function readOriginal(source:WorkNote['source'],id:string,preview?:WorkNote):Promise<WorkNote|undefined>{
  if(source==='crm'){
    const memos=await req<Memo[]>('api/v1/memos?id='+encodeURIComponent(id));
    return workNotes(memos.filter(m=>m.id===id),[])[0];
  }
  const record=await req<AppleOriginal>('api/v1/apple-notes/'+encodeURIComponent(id));
  if(record.status!=='present' || record.note_id!==id)return;
  const timestamp=preview?.source==='apple' && preview.id===id && preview.note.etag===record.etag?preview.timestamp:'';
  return {source,id,title:record.title,body:record.body,timestamp,note:{...record,modified_at:timestamp}};
}

export function NoteOriginal({source,id,preview,readOnly,onCustomer,onIntake}:OriginalProps){
  const [loaded,setLoaded]=useState<{record?:WorkNote;error?:string}>();
  const [retry,setRetry]=useState(0);
  useEffect(()=>{
    let current=true;
    setLoaded(undefined);
    if(readOnly)return;
    void readOriginal(source,id,preview)
      .then(record=>{if(current)setLoaded({record})})
      .catch(e=>{if(current)setLoaded({error:e instanceof Error?e.message:'无法核对原件'})});
    return ()=>{current=false};
  },[source,id,readOnly,retry]);
  const record=readOnly?preview:loaded?.record;
  function edit(operation:'update'|'delete'){
    if(record?.source!=='apple' || readOnly)return;
    onIntake({
      text:(operation==='delete'?'移至最近删除':'更新')+' iCloud 备忘录「'+record.title+'」',
      item:{destination:'apple_note',operation,target_id:record.note.note_id,etag:record.note.etag,
        title:record.title,body:record.body},provider:'manual',
    });
  }
  if(!record) {
    if(readOnly)return <p role="status" className="today-meta">此原件没有离线副本，请联网核对。</p>;
    if(!loaded)return <p role="status" className="today-meta">正在核对原件…</p>;
    return <div className="today-detail-actions">
      <p role="alert">{loaded.error || '未找到原件，请更新列表后核对。'}</p>
      <button type="button" className={btn} onClick={()=>setRetry(n=>n+1)}>重新读取</button>
    </div>;
  }
  return <>
    <p className="today-meta">
      {record.source==='apple'?'iCloud · '+record.note.folder:record.note.customer_id?'CRM · 客户备忘':'CRM · 工作备忘'}
      {record.timestamp && ' · '+beijingTime(record.timestamp)}
      {readOnly?' · 离线副本':' · 已核实原件'}
    </p>
    <h3 className="memo-original-title">{record.title}</h3>
    <p className="today-detail-text">{record.body}</p>
    <div className="today-detail-actions">
      {record.source==='apple'?<>
        <button type="button" className={btn} disabled={readOnly} onClick={()=>edit('update')}>编辑</button>
        <button type="button" className={btnGhost} disabled={readOnly} onClick={()=>edit('delete')}>移至最近删除</button>
      </>:record.note.customer_id && <button type="button" className={btn} disabled={readOnly}
        onClick={()=>onCustomer(record.note.customer_id!)}>原客户</button>}
    </div>
  </>;
}
