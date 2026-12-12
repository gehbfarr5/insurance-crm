import {familyCardIssues, normalizeFamilyCard, type FamilyCardFields} from '@insurance-crm/shared';
import {Camera, FileImage, ZoomIn, ZoomOut} from 'lucide-react';
import {useCallback, useEffect, useLayoutEffect, useRef, useState, type ChangeEvent} from 'react';
import {ApiRequestError} from '../api.js';
import {familyCardApi, prepareFamilyCard} from '../lib/family-card.js';
import {btn, btnGhost, btnPrimary, inputCls} from '../lib/ui.js';

type Settings = Awaited<ReturnType<typeof familyCardApi.status>>;
type Draft = Awaited<ReturnType<typeof familyCardApi.recognize>>;
type Preview = Awaited<ReturnType<typeof familyCardApi.check>>;
type Task = 'status' | 'photo' | 'recognize' | 'check' | 'commit' | 'readback';
export type CardWriteState = 'idle' | 'saving' | 'uncertain';
type Props = {
  active:boolean;
  onWrite:(state:CardWriteState)=>void;
  onClose:()=>void;
  onOpen:(id:string)=>void;
  onSaved:()=>void;
};
const progress:Record<Task,string>={
  status:'正在检查识别服务…',photo:'正在处理照片…',recognize:'正在识别笔迹并整理主客户资料…',
  check:'正在核对已有客户…',commit:'正在建档并回读核实…',readback:'正在核实建档结果…',
};

// Validation errors are recomputed on each edit. Keep only the original OCR cautions.
export function reviewDraft(result:Draft):Draft {
  const validation=familyCardIssues(result.fields);
  const warnings=[...new Set(result.warnings)].filter(item=>!validation.includes(item));
  return {...result,warnings};
}

function useCardRequest(active:boolean) {
  const current=useRef<AbortController|null>(null);
  const [task,setTask]=useState<Task|null>(null);
  const [error,setError]=useState('');
  const cancel=useCallback(()=>{
    current.current?.abort();
    current.current=null;
    setTask(null);
  },[]);
  useLayoutEffect(()=>{
    if(!active)cancel();
    return ()=>{current.current?.abort();current.current=null};
  },[active,cancel]);

  // One operation owns the draft at a time. Some transports cannot be interrupted.
  const run=useCallback(async <T,>(action:Task,load:(signal:AbortSignal)=>Promise<T>,apply:(result:T)=>void)=>{
    if(!active||current.current)return;
    const request=new AbortController();
    current.current=request;
    setError('');setTask(action);
    try{
      const result=await load(request.signal);
      if(current.current===request)apply(result);
    }catch(e){
      if(current.current===request)setError(e instanceof Error&&e.name==='TimeoutError'?'请求超时，请核对当前状态。':
        e instanceof TypeError?'网络连接中断，请检查网络后再核对。':
        e instanceof Error?e.message:'操作未完成，请检查网络。');
    }finally{
      if(current.current===request){current.current=null;setTask(null)}
    }
  },[active]);
  return {task,error,setError,run,cancel};
}

export function FamilyCardIntake({active,onClose,onWrite,onOpen,onSaved}:Props){
  const file=useRef<HTMLInputElement>(null);
  const camera=useRef<HTMLInputElement>(null);
  const container=useRef<HTMLDivElement>(null);
  const [settings,setSettings]=useState<Settings|null>(null);
  const [model,setModel]=useState('');
  const [image,setImage]=useState('');
  const [authorized,setAuthorized]=useState(false);
  const [draft,setDraft]=useState<Draft|null>(null);
  const [expired,setExpired]=useState(false);
  const [preview,setPreview]=useState<Preview|null>(null);
  const [confirmed,setConfirmed]=useState(false);
  const [pending,setPending]=useState<'open'|'next'|null>(null);
  const [success,setSuccess]=useState('');
  const {task,error,setError,run,cancel}=useCardRequest(active);
  const busy=!!task;
  const provider=settings?.providers.find(item=>item.id===model);
  const ready=!!settings?.enabled&&!!provider;
  const issues=draft?familyCardIssues(draft.fields):[];
  const canConfirm=!!preview?.review_id&&!preview.duplicates.length&&!issues.length;
  const refresh=useCallback(()=>void run('status',()=>familyCardApi.status(),value=>{
    setSettings(value);setModel(value.providers[0]?.id??'');setAuthorized(false);
  }),[run]);
  useEffect(()=>{if(active&&!settings)refresh()},[active,settings,refresh]);
  useLayoutEffect(()=>{
    if(!active){
      setAuthorized(false);setConfirmed(false);setPreview(null);setError('');
    }
  },[active,setError]);
  useLayoutEffect(()=>{
    onWrite(pending?(busy?'saving':'uncertain'):'idle');
  },[pending,busy,onWrite]);

  const clearCheck=useCallback(()=>{setPreview(null);setConfirmed(false);setError('')},[setError]);
  const resetCard=useCallback(()=>{
    clearCheck();setSuccess('');setImage('');setDraft(null);setAuthorized(false);setExpired(false);
    const dialog=container.current?.closest('dialog');
    if(dialog)dialog.scrollTop=0;
  },[clearCheck]);
  const prepare=useCallback((source:File)=>{
    if(!ready||pending||busy)return;
    // Invalidate the previous card before decoding, even if its replacement is corrupt.
    resetCard();
    void run('photo',()=>prepareFamilyCard(source),setImage);
  },[ready,pending,busy,resetCard,run]);
  function choose(event:ChangeEvent<HTMLInputElement>){
    const source=event.target.files?.[0];
    event.target.value='';
    if(source)prepare(source);
  }
  useEffect(()=>{
    if(!active||!ready||draft||busy)return;
    function paste(event:ClipboardEvent){
      const photos=Array.from(event.clipboardData?.files??[]).filter(item=>item.type.startsWith('image/'));
      if(!photos.length)return;
      event.preventDefault();
      if(photos.length!==1){resetCard();setError('请一次粘贴一张家庭卡。');return}
      prepare(photos[0]);
    }
    document.addEventListener('paste',paste);
    return ()=>document.removeEventListener('paste',paste);
  },[active,ready,draft,busy,setError,resetCard,prepare]);

  // Newly inserted confirmation or recovery controls can be below the fold on phones.
  useLayoutEffect(()=>{
    const dialog=container.current?.closest('dialog');
    if(dialog && (preview || error))dialog.scrollTop=dialog.scrollHeight;
  },[preview,error]);
  function recognize(){
    if(!ready||!image||!authorized||draft||pending)return;
    setAuthorized(false);
    void run('recognize',signal=>familyCardApi.recognize(image,model,signal),result=>{
      setDraft(reviewDraft(result));clearCheck();
      const dialog=container.current?.closest('dialog');
      if(dialog)dialog.scrollTop=0;
    });
  }
  function check(){
    if(!draft||issues.length||pending||expired)return;
    clearCheck();
    const fields=normalizeFamilyCard(draft.fields);
    void run('check',async signal=>{
      try{
        return await familyCardApi.check(draft.draft_id,fields);
      }catch(e){
        if(!signal.aborted&&e instanceof ApiRequestError&&e.status===410)setExpired(true);
        throw e;
      }
    },result=>{
      if(!result.review_id&&!result.duplicates.length)throw new Error('查重结果不完整，请重新核对。');
      setDraft({...draft,fields});setPreview(result);
    });
  }
  function save(destination:'open'|'next'){
    if(expired||!draft||!preview?.review_id||!canConfirm||(!pending&&!confirmed))return;
    const {draft_id,fields}=draft;
    const reviewId=preview.review_id;
    // A lost reply may follow a committed write. Preserve its exact fields and only read it back.
    void run(pending?'readback':'commit',async signal=>{
      if(!pending)setPending(destination);
      try{
        if(pending)return await familyCardApi.readback(draft_id,reviewId,fields);
        return await familyCardApi.commit(draft_id,reviewId,fields);
      }catch(e){
        if(!signal.aborted&&e instanceof ApiRequestError&&e.status===410){
          setExpired(true);
        }else if(!pending&&!signal.aborted&&e instanceof ApiRequestError&&e.writeState==='not_committed'){
          setPending(null);clearCheck();
        }
        throw e;
      }
    },receipt=>{
      if(!receipt.customer_id)throw new Error('未能核实客户档案。');
      setPending(null);resetCard();onSaved();
      if(destination==='open')onOpen(receipt.customer_id);
      else setSuccess('已建档并回读核实，可继续录入下一张。');
    });
  }

  if(!active)return null;
  return <div ref={container} className="family-card">
    <input type="file" hidden accept="image/*" ref={file} aria-label="选择家庭卡照片" onChange={choose}/>
    <input type="file" hidden accept="image/*" capture="environment" ref={camera} aria-label="拍摄家庭卡" onChange={choose}/>
    {success&&<p role="status" className="family-success">{success}</p>}
    {!ready? (!busy&&<div className="family-availability">
      <p>{settings?.reason||'家庭卡识别服务暂不可用。可切换到手动填写。'}</p>
      <button type="button" className="crm-link" onClick={refresh}>重新检查</button>
    </div>) : !image ? <div className="family-select">
      <FileImage aria-hidden size={26} strokeWidth={1.5}/>
      <strong>一次拍清一张家庭卡</strong>
      <p>拍全卡面，确保左上方主客户和跨行地址清晰。<br/>只录入主客户资料，家属和保单信息不建档。</p>
      <div className="crm-actions">
        <button type="button" className={btnPrimary+' family-camera'} disabled={busy} onClick={()=>camera.current?.click()}>
          <Camera aria-hidden size={16}/>拍照
        </button>
        <button type="button" className={btn} disabled={busy} onClick={()=>file.current?.click()}>选择照片</button>
      </div>
      <small><span className="family-paste">也可直接粘贴图片 · </span>单张不超过 32 MB</small>
    </div> : <div className={'family-layout'+(draft?' family-review':'')}>
      <CardPhoto image={image} locked={busy||!!pending} onChoose={()=>{setAuthorized(false);clearCheck();file.current?.click()}}/>
      {!draft ? <div className="family-consent">
        <label>语义识别模型
          <select className={inputCls} disabled={busy} value={model}
            onChange={e=>{setModel(e.target.value);setAuthorized(false);setError('')}}>
            {settings?.providers.map(item=><option key={item.id} value={item.id}>{item.label}</option>)}
          </select>
        </label>
        <label className="crm-check">
          <input type="checkbox" checked={authorized} disabled={busy} onChange={e=>setAuthorized(e.target.checked)}/>
          <span>我确认已获授权，同意将整张照片交给百度 OCR，将可能含身份证号、电话和地址的识别文字交给{provider?.label}整理。</span>
        </label>
        <p>草稿有效期 30 分钟。核对并确认后才会在保顾建档。</p>
      </div> : <div className="family-editor">
        <div><strong>核对主客户</strong><p>请核对左上方投保人和跨行地址的村组、门牌。生日只填卡面手写日期。</p></div>
        {!!draft.warnings.length&&<details open className="family-warn"><summary>识别时需核对的项目</summary>
          {draft.warnings.map((warning,i)=><p key={i}>{warning}</p>)}
        </details>}
        <CardFields fields={draft.fields} locked={busy||!!pending||expired} change={fields=>{
          clearCheck();setDraft({...draft,fields});
        }}/>
        {preview&&<CardCheck preview={preview} confirmed={confirmed} locked={busy||!!pending}
          onConfirm={setConfirmed} onOpen={onOpen}/>}
      </div>}
    </div>}
    {task&&<p role="status">{progress[task]}</p>}
    {error&&<p className="family-error" role="alert">{error}</p>}
    {expired&&!error&&<p role="alert" className="family-warn">草稿已失效，请重新识别并核对。</p>}
    {pending&&!busy&&!expired&&<p role="alert" className="family-warn">建档结果尚未核实。请重新回读，勿重复保存。关闭后请到客户名单核对。</p>}
    <footer className="family-footer">
      {!!issues.length&&!expired&&<div className="family-validation" role="status">
        {issues.length>1&&<span>有 {issues.length} 项待核实。 </span>}{issues[0]}
      </div>}
      <div className="crm-actions family-actions">
      <button type="button" className={btnGhost} disabled={busy&&!!pending} onClick={onClose}>关闭</button>
      {task==='recognize' ? <button type="button" className={btn} onClick={()=>{
        cancel();setError('已停止等待。本次请求可能仍在处理中，不会自动建档。');
      }}>取消等待</button> :
        !draft ? image&&<button type="button" className={btnPrimary} disabled={!authorized||busy} onClick={recognize}>开始识别</button> :
        pending&&expired ? null : pending ? <button type="button" className={btnPrimary} disabled={busy} onClick={()=>save(pending)}>回读核实</button> :
        expired ? <button type="button" className={btn} onClick={()=>{resetCard();setImage(image)}}>重新识别这张卡</button> :
        canConfirm ? <>
          <button type="button" className={btn} disabled={!confirmed||busy} onClick={()=>save('next')}>保存并继续</button>
          <button type="button" className={btnPrimary} disabled={!confirmed||busy} onClick={()=>save('open')}>保存并打开</button>
        </> : !preview?.duplicates.length&&<button type="button" className={btnPrimary} disabled={!!issues.length||busy} onClick={check}>查重并预览</button>}
      </div>
    </footer>
  </div>;
}

function CardPhoto({image,locked,onChoose}:{image:string;locked:boolean;onChoose:()=>void}){
  const [zoom,setZoom]=useState(false);
  useEffect(()=>setZoom(false),[image]);
  return <div className="family-original">
    <div className="family-photo" data-zoom={zoom} tabIndex={0} aria-label="家庭卡全图，放大后可滚动查看" role="region">
      <img src={image} alt="待录入的家庭卡" draggable={false}/>
    </div>
    <div className="crm-actions">
      <button type="button" className={btnGhost} aria-pressed={zoom} onClick={()=>setZoom(!zoom)}>
        {zoom?<ZoomOut aria-hidden size={15}/>:<ZoomIn aria-hidden size={15}/>}{zoom?'恢复全图':'放大查看'}
      </button>
      <button type="button" className={btnGhost} disabled={locked} onClick={onChoose}>重选照片</button>
    </div>
  </div>;
}

export function CardFields({fields,locked,change}:{
  fields:FamilyCardFields; locked:boolean; change:(fields:FamilyCardFields)=>void;
}){
  return <fieldset className="family-fields" disabled={locked}>
    <label>主客户姓名<input className={inputCls} autoComplete="off" required maxLength={64} value={fields.name}
      onChange={e=>change({...fields,name:e.target.value})}/></label>
    <label>性别勾选<select className={inputCls} value={fields.gender}
      onChange={e=>change({...fields,gender:e.target.value as FamilyCardFields['gender']})}>
      <option value="未知">未确定</option><option>男</option><option>女</option>
    </select></label>
    <label>手机号<input className={inputCls} autoComplete="off" type="tel" required maxLength={32}
      value={fields.mobile} onChange={e=>change({...fields,mobile:e.target.value})}/></label>
    <label>手写生日<input className={inputCls} autoComplete="off" placeholder="YYYY-MM-DD" maxLength={10}
      value={fields.birthday} onChange={e=>change({...fields,birthday:e.target.value})}/></label>
    <label>身份证号<input className={inputCls} autoComplete="off" spellCheck={false} maxLength={32}
      value={fields.identity_number} onChange={e=>change({...fields,identity_number:e.target.value})}/></label>
    <label>常住地址<textarea className={inputCls} autoComplete="off" spellCheck={false} rows={2} maxLength={300}
      value={fields.address} onChange={e=>change({...fields,address:e.target.value})}/></label>
  </fieldset>;
}

export function CardCheck({preview,confirmed,locked,onConfirm,onOpen}:{
  preview:Preview;confirmed:boolean;locked:boolean;onConfirm:(value:boolean)=>void;onOpen:(id:string)=>void;
}){
  if(preview.duplicates.length)return <section className="family-matches">
    <p role="status">可能已有档案，已停止新建。请核对原档或修正上方资料。</p>
    {preview.duplicates.map(person=><button key={person.id} className="crm-picker-row" type="button" onClick={()=>onOpen(person.id)}>
      <span>{person.name} · {person.phone_tail?'尾号 '+person.phone_tail:'无号码'}</span><span>查看原档</span>
    </button>)}
  </section>;
  return <div className="family-confirm">
    <p role="status">未发现重复档案。修改任一字段后需重新查重。</p>
    <label className="crm-check"><input type="checkbox" checked={confirmed} disabled={locked||!preview.review_id} onChange={e=>onConfirm(e.target.checked)}/>
      已对照原卡核实以上资料，仅为主客户在保顾建档</label>
  </div>;
}
