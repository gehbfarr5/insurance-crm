import { identityHint } from './customer-identity.js';
import type { AssistantRouteRequest, AssistantRouteResult, IntakePreview, TodayQueryResult } from '@insurance-crm/shared';
import { useCallback, useEffect, useRef, useState, type SetStateAction } from 'react';
import { req } from '../api.js';
import type { PersonRef } from '../components/CustomerPicker.js';

export type AttachedFile = {
  id: string;
  name: string;
  size: number;
  kind: 'image' | 'text' | 'file';
  thumbUrl?: string;
  textExcerpt?: string;
  reading?: boolean;
  error?: string;
};

export type CareRecipient = PersonRef & { recipientPhrase: string };
type Mention = PersonRef & { meta: string; recipientPhrase?: string };
type Composer = { text: string; mentions: Mention[] };

export function prefilledComposer(draft: Composer, text: string, person: CareRecipient, hasFiles = false): Composer | null {
  if (draft.text || draft.mentions.length || hasFiles || !text.trim() || !person.id || !person.recipientPhrase || !text.includes(person.recipientPhrase)) return null;
  const meta = identityHint(person.id, person.phone);
  return { text, mentions: [{ ...person, meta }] };
}

export function editComposer(draft: Composer, text: string): Composer {
  // Editing away the named recipient invalidates an automatic association. Never infer a new ID from text.
  return { text, mentions: draft.mentions.filter(m => !m.recipientPhrase || text.includes(m.recipientPhrase)) };
}

type AgentRequest = AssistantRouteRequest & { mode:'route'|'preview' };
type Handoff = Exclude<AssistantRouteResult,TodayQueryResult>;
type QueryState =
  | { status: 'idle' }
  | { status: 'loading'; request: AgentRequest }
  | { status: 'success'; result: TodayQueryResult; request: AgentRequest }
  | { status: 'error'; message: string; request: AgentRequest };

export function useTodayQuery() {
  const [composer, setComposer] = useState<Composer>({ text: '', mentions: [] });
  const [files, replaceFiles] = useState<AttachedFile[]>([]);
  const filesRef = useRef(files);
  filesRef.current = files;
  const focusComposer = useRef(false);
  useEffect(() => () => {
    for (const file of filesRef.current) if (file.thumbUrl) URL.revokeObjectURL(file.thumbUrl);
  }, []);

  function setText(text: string) {
    dismiss();
    setComposer(prev => editComposer(prev, text));
  }
  function setMentions(change: (prev: Mention[]) => Mention[]) {
    dismiss();
    setComposer(prev => ({ ...prev, mentions: change(prev.mentions) }));
  }
  function clearComposer() {
    setComposer({ text: '', mentions: [] });
    for (const file of filesRef.current) if (file.thumbUrl) URL.revokeObjectURL(file.thumbUrl);
    setFiles([]);
  }
  function prefill(text: string, person: CareRecipient) {
    const next = prefilledComposer(composer, text, person, files.length > 0);
    if (!next) return false;
    dismiss();
    focusComposer.current = true;
    setComposer(prev => prev === composer ? next : prev);
    return true;
  }

  const [state, setState] = useState<QueryState>({ status: 'idle' });
  // Both composers share one request. Changing text, mentions or attachments cancels its handoff too.
  const pending = useRef<AbortController | null>(null);
  const dismiss = useCallback(() => {
    pending.current?.abort();
    pending.current = null;
    setState(state => state.status==='idle' ? state : {status:'idle'});
  }, []);
  useEffect(() => () => {
    pending.current?.abort();
    pending.current = null;
  }, []);

  function run(request:AgentRequest, handoff:(result:Handoff)=>void) {
    if (pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    const {mode,...body} = request;
    const {signal} = controller;
    setState({status:'loading',request});
    const timeout=setTimeout(()=>{
      if(pending.current!==controller)return;
      controller.abort();
      pending.current=null;
      setState({status:'error',message:'Agent 处理超时，原文已保留，请稍后重试。',request});
    },105000);
    signal.addEventListener('abort',()=>clearTimeout(timeout),{once:true});
    async function send() {
      try {
        const init={method:'POST',body:JSON.stringify(body),signal};
        const result:AssistantRouteResult=mode==='preview'
          ? {kind:'intake',preview:await req<IntakePreview>('api/v1/intake/preview',init)}
          : await req<AssistantRouteResult>('api/v1/assistant/route',init);
        if (pending.current!==controller) return;
        if (result.kind==='clarify' || result.kind==='calendar' || result.kind==='screening') {
          setState({status:'success',result,request});
          return;
        }
        handoff(result);
        setState({status:'idle'});
      } catch(e) {
        if(pending.current===controller){
          setState({status:'error',message:e instanceof Error?e.message:'Agent 暂未完成处理，原文已保留。',request});
        }
      } finally {
        clearTimeout(timeout);
        if(pending.current===controller)pending.current=null;
      }
    }
    void send();
    return ()=>{if(pending.current===controller)dismiss();};
  }

  const setFiles = useCallback((change:SetStateAction<AttachedFile[]>) => {
    dismiss();
    replaceFiles(change);
  }, [dismiss]);

  return { ...composer, setText, setMentions, files, setFiles, filesRef, clearComposer,
    prefill, focusComposer, state, run, dismiss };
}

export type TodayQuery = ReturnType<typeof useTodayQuery>;
