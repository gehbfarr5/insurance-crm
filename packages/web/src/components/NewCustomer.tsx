import { normalizePhone, phoneKind, PHONE_FORMAT_HINT } from '@insurance-crm/shared';
import { identityHint, areaHint } from '../lib/customer-identity.js';
import { PhoneReview, usePhoneReview } from './PhoneReview.js';
import type {Customer} from '@insurance-crm/shared';
import {useLayoutEffect,useRef,useState} from 'react';
import {api,ApiRequestError,req} from '../api.js';
import {useDialogControl} from '../lib/dialog.js';
import {btn,btnPrimary,inputCls} from '../lib/ui.js';
import {FamilyCardIntake, type CardWriteState} from './FamilyCardIntake.js';
import './family-card.css';

export function NewCustomer({onClose,onOpen,onSaved}:{
  onClose:()=>void;onOpen:(id:string)=>void;onSaved:()=>void;
}){
  const {ref}=useDialogControl(true,onClose);
  const [family,setFamily]=useState(false);
  const [write,setWrite]=useState<CardWriteState>('idle');
  const [name,setName]=useState(''),[phone,setPhone]=useState(''),[address,setAddress]=useState(''),[note,setNote]=useState('');
  const [notice,setNotice]=useState('');
  const [results,setResults]=useState<Customer[]|null>(null);
  const [ack,setAck]=useState(false),[busy,setBusy]=useState(false);
  const [pending,setPending]=useState(false);
  const lock=useRef(false);
  const saving=write==='saving'||(busy&&pending);
  const locked=write!=='idle'||busy||pending;
  // Keep the same dialog and receipt accessible throughout a write, including on Esc.
  useLayoutEffect(()=>{
    const dialog=ref.current;
    if(!dialog||!saving)return;
    const preventDismiss=(event:Event)=>{
      if(event.target!==dialog)return;
      event.preventDefault();event.stopImmediatePropagation();
    };
    dialog.addEventListener('cancel',preventDismiss,true);
    dialog.addEventListener('click',preventDismiss,true);
    return ()=>{
      dialog.removeEventListener('cancel',preventDismiss,true);
      dialog.removeEventListener('click',preventDismiss,true);
    };
  },[ref,saving]);
  const number=normalizePhone(phone);
  const review=usePhoneReview(results ? phone : '');
  function reset(){setResults(null);setAck(false);setNotice('')}
  async function submit(again=false){
    if(family||lock.current||!name.trim()||pending)return;
    if(phoneKind(phone)==='invalid'){setNotice(PHONE_FORMAT_HINT);return}
    lock.current=true;setBusy(true);setNotice('');
    try{
      if(!results){
        const found=await Promise.all([...new Set([name.trim(),number].filter(Boolean))].map(query=>api.searchCustomers({query,limit:25})));
        setResults([...new Map(found.flatMap(f=>f.customers).map(c=>[c.id,c])).values()]);
        if(found.some(f=>f.truncated))setNotice('可能存在更多同名客户，请先核实完整号码。');
        return;
      }
      if(review.blocked || (results.length && !review.shared && !ack))return;
      setPending(true);
      const person=await req<Customer>('api/v1/customers',{method:'POST',body:JSON.stringify({
        name:name.trim(),primary_phone:number||null,shared_phone:review.proof,address:address.trim()||null,manual_summary:note.trim()||null,source_type:'manual'
      })});
      const actual=await api.getCustomer360(person.id);
      if(actual.customer.id!==person.id || actual.customer.name!==person.name)throw new Error('原档尚未核对。');
      onSaved();setPending(false);
      if(again){
        setName('');setPhone('');setAddress('');setNote('');reset();setNotice('已核实 '+person.name+' 的档案，可继续录入。');
        requestAnimationFrame(()=>ref.current?.querySelector<HTMLInputElement>('input')?.focus());
      }else onOpen(person.id);
    }catch(e){
      if(e instanceof ApiRequestError && [400,409,422].includes(e.status)){
        setPending(false);reset();
      }
      setNotice(e instanceof ApiRequestError && e.status===409?'发现重复候选，请重新查重并核实原档。':e instanceof Error?e.message:String(e));
    }finally{lock.current=false;setBusy(false)}
  }
  function switchInput(next:boolean){
    if(locked||family===next)return;
    reset();setFamily(next);
    if(ref.current)ref.current.scrollTop=0;
  }
  return <dialog ref={ref} className="crm-modal new-customer" aria-label="新建客户" data-family={family}>
    <div className="crm-modal-inner">
    <header className="new-customer-heading">
      <h2>新建客户</h2>
      <div className="crm-segmented" role="group" aria-label="录入方式">
        <button type="button" className="crm-choice" aria-pressed={!family} disabled={locked} onClick={()=>switchInput(false)}>手动填写</button>
        <button type="button" className="crm-choice" aria-pressed={family} disabled={locked} onClick={()=>switchInput(true)}>家庭卡识别</button>
      </div>
    </header>
    <div hidden={!family}>
      <FamilyCardIntake active={family} onWrite={setWrite} onOpen={onOpen} onSaved={onSaved} onClose={onClose}/>
    </div>
    {!family&&<form className="new-customer-manual" onSubmit={e=>{e.preventDefault();void submit()}}>
    <fieldset className="crm-fields" disabled={busy||pending}>
      <label>姓名<input className={inputCls} required value={name} onChange={e=>{reset();setName(e.target.value)}}/></label>
      <label>联系电话<input className={inputCls} value={phone} type="tel" onChange={e=>{reset();setPhone(e.target.value)}} placeholder="没有号码可留空"/></label>
      <label>居住地址<input className={inputCls} value={address} onChange={e=>setAddress(e.target.value)}/></label>
      <label>顾问备注<textarea className={inputCls} value={note} onChange={e=>setNote(e.target.value)} rows={2}/></label>
      {results && (results.length?<><small>可能是已有客户，点选查看原档。</small>{results.map(c=><button type="button" key={c.id} className={btn} onClick={()=>onOpen(c.id)}>
        {c.name} · {identityHint(c.id,c.primary_phone,results.map(x=>x.id))} {areaHint(c.address)}</button>)}
        {!review.shared && !review.loading && <label><input type="checkbox" checked={ack} onChange={e=>setAck(e.target.checked)}/> 已核实为不同客户</label>}</>:!review.loading && !review.error && !review.shared && <small>未发现同名或同号客户。</small>)}
      {results && <PhoneReview review={review}/>}
    </fieldset>
    {notice&&<p role="status">{notice}</p>}
    {pending&&!busy&&<p role="alert">结果尚待核对，请先在客户名单查找原档，不要重复提交。</p>}
    <div className="crm-actions"><button className={btn} type="button" disabled={saving} onClick={onClose}>关闭</button>
    {results && <button className={btn} type="button" disabled={busy||pending||review.blocked||!!results.length&&!review.shared&&!ack} onClick={()=>void submit(true)}>保存并继续</button>}
    <button className={btnPrimary} disabled={busy||pending||!name.trim()||review.blocked||!!results?.length&&!review.shared&&!ack}>{busy?'核对中…':results?'保存并打开':'查重并预览'}</button></div>
    </form>}
    </div>
  </dialog>
}
