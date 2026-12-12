import type { TodayQueryRequest, TodayQueryResult } from '@insurance-crm/shared';
import { useEffect, useRef, useState } from 'react';
import { req } from '../api.js';

type QueryState =
  | { status: 'idle' }
  | { status: 'loading'; request: TodayQueryRequest }
  | { status: 'success'; result: TodayQueryResult; request: TodayQueryRequest }
  | { status: 'error'; message: string; request: TodayQueryRequest };

export function useTodayQuery() {
  const [text, setText] = useState('');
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

  function dismiss() {
    pending.current?.controller.abort();
    pending.current = null;
    setState({ status: 'idle' });
  }

  return { text, setText, state, run, dismiss };
}

export type TodayQuery = ReturnType<typeof useTodayQuery>;
