import { useCallback, useEffect, useRef, useState } from 'react';
import { type KjgxWorkerStatusResponse, api } from '../api.js';
import { kjgxProbeState, probeIntervalMs } from './connection-status.js';

export type KjgxState = 'checking' | 'connected' | 'expired' | 'unavailable' | 'unconfigured';

export function useKjgxConnection(enabled: boolean) {
  const [status, setStatus] = useState<KjgxWorkerStatusResponse | null>(null);
  const [state, setState] = useState<KjgxState>('checking');
  const [lastSuccess, setLastSuccess] = useState<number | null>(null);
  const evidence = useRef<{ at: number; session: string | null } | null>(null);
  const sequence = useRef(0);
  const checking = useRef<Promise<boolean> | null>(null);

  const check = useCallback((forceProbe = false): Promise<boolean> => {
    if (!enabled) return Promise.resolve(false);
    if (checking.current && !forceProbe) return checking.current;
    const version = ++sequence.current;
    const current = () => version === sequence.current;
    const run = async () => {
      try {
        const st = await api.getKjgxWorkerStatus();
        if (!current()) return false;
        setStatus(st);
        if (!st.session_present) {
          evidence.current = null;
          setState(st.credentials_configured ? 'expired' : 'unconfigured');
          return false;
        }
        const session = st.session_updated_at ?? null;
        if (!forceProbe && evidence.current?.session === session && Date.now() - evidence.current.at < probeIntervalMs) {
          return true;
        }
        const verified = await api.probeKjgxWorker();
        if (!current()) return false;
        setState(kjgxProbeState(verified));
        if (!verified.ok) {
          evidence.current = null;
          return false;
        }
        const at = Date.now();
        evidence.current = { at, session };
        setLastSuccess(at);
        return true;
      } catch {
        if (current()) {
          evidence.current = null;
          setState('unavailable');
        }
        return false;
      } finally {
        if (current()) checking.current = null;
      }
    };
    return checking.current = run();
  }, [enabled]);

  useEffect(() => {
    if (!enabled) {
      evidence.current = null;
      setStatus(null);
      setState('checking');
      setLastSuccess(null);
      return;
    }
    const refresh = () => {
      if (document.visibilityState !== 'hidden' && navigator.onLine) void check();
    };
    const reconnect = () => { void check(true); };
    const initial = window.setTimeout(refresh, 0);
    const timer = window.setInterval(refresh, 45_000);
    window.addEventListener('online', reconnect);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      ++sequence.current;
      checking.current = null;
      window.clearTimeout(initial);
      window.clearInterval(timer);
      window.removeEventListener('online', reconnect);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [enabled, check]);

  return { state, status, check, lastSuccess };
}
