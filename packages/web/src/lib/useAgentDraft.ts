import {useEffect, useRef, useState} from 'react';
import type {IntakePreview} from '@insurance-crm/shared';
import type {PersonRef} from '../components/CustomerPicker.js';
import type {IntakeStart} from '../components/IntakePanel.js';
import type {Provider} from '../components/ProviderChoice.js';
import {req} from '../api.js';
import {draftFields, TEXT_LIMIT} from './intake-draft.js';

/** One handoff for both composers. Only the detail editor can confirm a draft. */
export function useAgentDraft(sourceKey:string, open?: (start:IntakeStart)=>void) {
  const [fallback,setFallback]=useState<IntakeStart|null>(null);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  const pending=useRef<AbortController|null>(null);
  const current=useRef(sourceKey);
  current.current=sourceKey;
  useEffect(()=>{
    setBusy(false);
    setError('');
    return ()=>{pending.current?.abort();pending.current=null;};
  },[sourceKey]);
  async function begin(text:string, provider:Provider, people:PersonRef[]=[], afterHandoff?:()=>void){
    if (!text.trim() || pending.current) return;
    if (text.length>TEXT_LIMIT) {setError('原文和附件合计超过 16,000 字，请缩短后再整理。');return;}
    const person=people.length===1 ? people[0] : undefined;
    const start:IntakeStart={text,provider,person,people:people.length>1?people:undefined};
    setError('');
    // Skip the model and the round trip when a detail editor is already available.
    if (provider==='manual' && open) {open(start);afterHandoff?.();return;}
    const controller=new AbortController();
    pending.current=controller;
    setBusy(true);
    try {
      const preview=await req<IntakePreview>('api/v1/intake/preview',{
        method:'POST',signal:controller.signal,
        body:JSON.stringify({text,customer_id:person?.id,...draftFields(provider,[])}),
      });
      if (pending.current!==controller || current.current!==sourceKey) return;
      (open??setFallback)({...start, preview});
      afterHandoff?.();
    } catch(e) {
      if (!controller.signal.aborted) setError(e instanceof Error?e.message:'暂未取得预览');
    } finally {
      if (pending.current===controller) {pending.current=null;setBusy(false);}
    }
  }
  return {begin,busy,error,fallback,close:()=>setFallback(null)};
}
