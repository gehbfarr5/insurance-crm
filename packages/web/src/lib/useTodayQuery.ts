import type { TodayQueryRequest, TodayQueryResult } from '@insurance-crm/shared';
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
  const meta = person.phone ? '尾号 ' + person.phone.slice(-4) : '编号 ' + person.id.slice(-6);
  return { text, mentions: [{ ...person, meta }] };
}

export function editComposer(draft: Composer, text: string): Composer {
  // Editing away the named recipient invalidates an automatic association. Never infer a new ID from text.
  return { text, mentions: draft.mentions.filter(m => !m.recipientPhrase || text.includes(m.recipientPhrase)) };
}

type QueryState =
  | { status: 'idle' }
  | { status: 'loading'; request: TodayQueryRequest }
  | { status: 'success'; result: TodayQueryResult; request: TodayQueryRequest }
  | { status: 'error'; message: string; request: TodayQueryRequest };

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
  const pending = useRef<{ controller: AbortController; key: string } | null>(null);

  useEffect(() => () => {
    pending.current?.controller.abort();
    pending.current = null;
  }, []);

  async function run(request: TodayQueryRequest) {
    const key = (request.provider??'') + ':' + request.text.trim();
    if (pending.current?.key === key) return;
    pending.current?.controller.abort();
    const controller = new AbortController();
    pending.current = { controller, key };
    setState({ status: 'loading', request });
    try {
      const result = await req<TodayQueryResult>('api/v1/today/query', {
        method: 'POST', body: JSON.stringify(request), signal: controller.signal,
      });
      if (pending.current?.controller === controller) setState({ status: 'success', result, request });
    } catch (error) {
      if (pending.current?.controller === controller) {
        setState({ status: 'error', message: error instanceof Error ? error.message : '查询失败', request });
      }
    } finally {
      if (pending.current?.controller === controller) pending.current = null;
    }
  }

  const dismiss = useCallback(() => {
    pending.current?.controller.abort();
    pending.current = null;
    setState(state => state.status==='idle' ? state : {status:'idle'});
  }, []);
  const setFiles = useCallback((change:SetStateAction<AttachedFile[]>) => {
    dismiss();
    replaceFiles(change);
  }, [dismiss]);

  return { ...composer, setText, setMentions, files, setFiles, filesRef, clearComposer,
    prefill, focusComposer, state, run, dismiss };
}

export type TodayQuery = ReturnType<typeof useTodayQuery>;
