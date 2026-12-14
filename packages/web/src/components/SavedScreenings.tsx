import { useEffect, useRef, useState } from 'react';
import type { SavedScreening } from '@insurance-crm/shared';
import { req } from '../api.js';
import { toDeskParams, type DeskFilters } from '../lib/desk-filters.js';
import { btn, inputCls } from '../lib/ui.js';

type Selection = Pick<SavedScreening,'id'|'name'>;
export function SavedScreenings({selectionKey,total,filters,current,backToLive,onOpen,onRefresh,onToast,onConditions,onBatch}:{
  selectionKey:string|null; total:number|undefined; filters:DeskFilters; current:Selection|null; backToLive?:boolean; onOpen:(item:Selection|null)=>void;
  onRefresh:()=>void; onToast:(text:string)=>void;onConditions:(value:DeskFilters)=>void;onBatch?:()=>void;
}) {
  const [mode,setMode]=useState<'save'|'list'|'views'|null>(null);
  const [views,setViews]=useState<Array<{id:string;name:string;filters:DeskFilters}>>(()=>{
    try{const raw=JSON.parse(localStorage.getItem('crm.v2.views')||'[]');return Array.isArray(raw)?raw:[]}catch{return []}
  });
  const [viewTitle,setViewTitle]=useState('');
  function updateViews(updated:typeof views){
    try{localStorage.setItem('crm.v2.views',JSON.stringify(updated));setViews(updated);setError('')}
    catch{setError('当前设备无法保存视图。')}
  }
  const [name,setName]=useState('');
  const [lists,setLists]=useState<SavedScreening[]>([]);
  const [more,setMore]=useState(false);
  const [loading,setLoading]=useState(false);
  const [saving,setSaving]=useState(false);
  const [error,setError]=useState('');
  const request=useRef<{signature:string;id:string}|null>(null);
  const readGeneration=useRef(0);
  const writeLock=useRef(false);
  useEffect(()=>()=>{readGeneration.current++;},[]);
  async function list(append:boolean) {
    const generation=++readGeneration.current;
    setLoading(true);setError('');
    try {
      const {items}=await req<{items:SavedScreening[]}>('api/v1/screenings?offset='+(append?lists.length:0));
      if (generation!==readGeneration.current) return;
      setLists(old=>append?[...old,...items]:items);setMore(items.length===50);
    } catch(e) {if(generation===readGeneration.current)setError(e instanceof Error?e.message:String(e));}
    finally {if(generation===readGeneration.current)setLoading(false);}
  }
  async function save() {
    if (writeLock.current || !name.trim() || !selectionKey || current) return;
    writeLock.current=true;setSaving(true);setError('');
    const {offset:_offset,limit:_limit,...criteria}=toDeskParams(filters,0,50);
    const signature=JSON.stringify([name.trim(),criteria,selectionKey]);
    if (request.current?.signature!==signature) request.current={id:crypto.randomUUID(),signature};
    try {
      const item=await req<SavedScreening>('api/v1/screenings',{method:'POST',body:JSON.stringify({id:request.current.id,name:name.trim(),filters:criteria,selection_key:selectionKey})});
      onToast('已保存「'+item.name+'」 · '+item.count+' 位客户');setMode(null);request.current=null;
    } catch(e) {setError(e instanceof Error?e.message:String(e));onRefresh();}
    finally {writeLock.current=false;setSaving(false);}
  }
  return <section className="crm-screenings" aria-label="筛客名单">
    <div className="crm-actions">
      {current ? <><strong>{current.name}</strong>{!backToLive && <button className="ac-back-link" onClick={()=>{onOpen(null);setMode(null);}}>返回实时筛选</button>}</>
      : <button className={btn} disabled={!selectionKey || !total || saving} aria-expanded={mode==='save'} onClick={()=>{
        setError('');setMode(mode==='save'?null:'save');
        if (!name) setName(new Date().toLocaleDateString('zh-CN',{timeZone:'Asia/Shanghai',month:'numeric',day:'numeric'})+' 筛客名单');
      }}>保存名单</button>}
      {!current&&<button className={btn} disabled={saving} aria-expanded={mode==='views'} onClick={()=>{setMode(mode==='views'?null:'views');setError('')}}>条件视图</button>}
      <button className={btn} aria-expanded={mode==='list'} disabled={saving} onClick={()=>{
        if(mode==='list'){readGeneration.current++;setMode(null);return;}
        setMode('list');void list(false);
      }}>已存名单</button>
      <button className={btn} disabled={saving || !onBatch} onClick={onBatch}>选人入场</button>
    </div>
    {mode==='views'&&!current&&<div className="crm-screenings-list">
      <form className="crm-actions" onSubmit={e=>{
        e.preventDefault();
        if(!viewTitle.trim())return;
        updateViews([{id:crypto.randomUUID(),name:viewTitle.trim(),filters},...views]);setViewTitle('');
      }}>
        <label>视图名 <input className={inputCls} required maxLength={50} value={viewTitle} onChange={e=>setViewTitle(e.target.value)}/></label>
        <button className={btn} disabled={!viewTitle.trim()}>在本机保存条件</button>
      </form>
      <small>按当前条件重新筛选，不固定人员或顺序。退出登录时清除。</small>
      {views.map(view=><span key={view.id} className="crm-actions">
        <button type="button" className={btn} onClick={()=>{onConditions(view.filters);setMode(null)}}>{view.name}</button>
        <button type="button" aria-label={'移除视图'+view.name} onClick={()=>updateViews(views.filter(v=>v.id!==view.id))}>×</button>
      </span>)}
    </div>}
    {mode==='save' && !current && <form className="crm-actions" onSubmit={e=>{e.preventDefault();void save();}}>
      <label>名单名称 <input className={inputCls} value={name} maxLength={80} required disabled={saving} onChange={e=>setName(e.target.value)}/></label>
      <button className={btn} disabled={saving || !name.trim() || !selectionKey || !total}>{saving?'正在保存…':total===undefined?'保存名单':'保存 '+total+' 位'}</button>
    </form>}
    {mode==='list' && <div className="crm-screenings-list">
      {lists.map(s=><button key={s.id} onClick={()=>{onOpen(s);setMode(null);}}>{s.name} · {s.count} 位</button>)}
      {loading?<span role="status">正在读取…</span>:more?<button onClick={()=>void list(true)}>加载更多</button>:!error && !lists.length?<span>暂未保存名单。</span>:null}
    </div>}
    {error && <p role="alert" className="crm-error">{error}</p>}
  </section>;
}
