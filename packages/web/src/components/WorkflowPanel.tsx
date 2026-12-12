import { useLayoutEffect, useId, useRef, type ReactNode } from 'react';
import { X } from 'lucide-react';
import { closeTopLayer } from '../lib/dialog.js';
import { notifyTopLayerChanged } from '../lib/top-layer.js';
import { btnGhost } from '../lib/ui.js';
import './campaign-workflow.css';

/** A single, scrollable body keeps the heading and actions reachable with a soft keyboard. */
export function WorkflowPanel({title,busy,onClose,children,actions,onSubmit}:{
  title:string;
  busy:boolean;
  onClose:()=>void;
  children:ReactNode;
  actions:ReactNode;
  onSubmit:()=>void;
}) {
  const ref=useRef<HTMLDialogElement>(null);
  const titleId=useId();
  const composing=useRef(false);
  const closing=useRef(false);
  useLayoutEffect(()=>{
    const element=ref.current;
    if (!element) return;
    if (!element.open) element.showModal();
    notifyTopLayerChanged();
    const adjust=()=>{
      const viewport=window.visualViewport;
      if (!viewport) return;
      element.style.setProperty('--workflow-height',viewport.height+'px');
      element.style.setProperty('--workflow-y',viewport.offsetTop+'px');
    };
    adjust();
    window.visualViewport?.addEventListener('resize',adjust);
    window.visualViewport?.addEventListener('scroll',adjust);
    return ()=>{
      if (element.open) element.close();
      window.visualViewport?.removeEventListener('resize',adjust);
      window.visualViewport?.removeEventListener('scroll',adjust);
      notifyTopLayerChanged();
    };
  },[]);
  function dismiss(){
    if (busy || closing.current || !ref.current) return;
    closing.current=true;
    void closeTopLayer(ref.current).then(onClose);
  }
  return <dialog className="drawer workflow-panel" aria-labelledby={titleId} ref={ref}
    onCancel={e=>{e.preventDefault();dismiss()}}
    onKeyDown={e=>{
      if(e.key==='Escape') {
        e.stopPropagation();
        if (e.nativeEvent.isComposing || composing.current) e.preventDefault();
      }
      if(e.key==='Enter' && e.nativeEvent.isComposing) e.stopPropagation();
    }}
    onClick={e=>{if (e.target===e.currentTarget) dismiss()}}>
    <form className="workflow-form" onSubmit={e=>{e.preventDefault();if(!busy && !closing.current && !composing.current)onSubmit();}}
      onCompositionStart={()=>{composing.current=true}} onCompositionEnd={()=>{composing.current=false}}>
      <header><h2 id={titleId}>{title}</h2>
        <button type="button" className={btnGhost+' crm-control--icon'} aria-label="关闭面板" onClick={dismiss} disabled={busy}>
          <X aria-hidden size={16} />
        </button>
      </header>
      <div className="workflow-content">{children}</div>
      <footer className="workflow-foot">{actions}</footer>
    </form>
  </dialog>;
}

