import { ageFromBirthday, aggregateCallStats, EMPTY_CALL_STATS, type Customer, type DeskCustomer, type DeskResponse, type FollowupView } from '@insurance-crm/shared';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { type RefObject, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ApiUnauthorizedError, type SyncStatusResponse, api, req } from '../api.js';
import { DEFAULT_FILTERS, type DeskFilters, saveFilters, toDeskParams } from '../lib/desk-filters.js';
import type { DeskLocation } from '../lib/workspace-navigation.js';
import { RAPPORT_LABEL } from '../lib/format.js';
import type { KjgxState } from '../lib/kjgx.js';
import { pushToast } from '../lib/toast-bus.js';
import type { PersonRef } from './CustomerPicker.js';
import { btn } from '../lib/ui.js';
import { CustomerDrawer } from './CustomerDrawer.js';
import { DeskCardList } from './DeskCardList.js';
import { DeskTable, type QuickOutcome } from './DeskTable.js';
import { SavedScreenings } from './SavedScreenings.js';
import { FilterBar } from './FilterBar.js';

const PAGE_SIZE = 50;
export function DeskPage({
  syncStatus, kjgxState,
  location, listRef, onListReady, customerId, onCustomer, onCloseCustomer, onListChange, onScreening,
  canReturn, onReturn, backLabel,
  onToast,
  onUnauthorized, active, onOpenMemo, onCalendar, onCampaign, onCall, onDial, revision,
}: {
  location: DeskLocation;
  listRef: RefObject<HTMLDivElement | null>;
  onListReady: () => void;
  customerId: string | null;
  onCustomer: (id: string) => void;
  onCloseCustomer: () => void;
  onListChange: (location: DeskLocation) => void;
  onScreening: (item: DeskLocation['screening']) => void;
  canReturn: boolean;
  onReturn: () => void;
  backLabel: string;
  active:boolean; revision:number;
  onOpenMemo:(person:PersonRef)=>void; onCalendar:()=>void; onCampaign:(id:string)=>void;
  onCall:(c:PersonRef | null,outcome?:QuickOutcome)=>void; onDial:(c:PersonRef)=>boolean;
  syncStatus: SyncStatusResponse | null;
  kjgxState: KjgxState;
  onToast: (msg: string) => void;
  onUnauthorized: () => void;
}) {
  const {filters,offset,screening:snapshot,fromTodayQuery} = location;
  const [loaded, setLoaded] = useState<{ location: DeskLocation; key?: string } | null>(null);
  const [items, setItems] = useState<DeskCustomer[]>([]);
  const [total, setTotal] = useState(0);
  const [viewCounts, setViewCounts] = useState<Record<FollowupView, number> | undefined>(undefined);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [drawerTick, setDrawerTick] = useState(0);
  const [selected, setSelected] = useState<DeskCustomer | null>(null);
  const [pointerEntry, setPointerEntry] = useState<string | null>(null);
  const lastTriggerRef = useRef<HTMLElement | null>(null);
  const wasOpenRef = useRef(false);

  const reqRef = useRef(0);

  useEffect(() => {
    if (!fromTodayQuery) saveFilters(filters);
  }, [filters, fromTodayQuery]);

  useEffect(() => {
    const reqId = ++reqRef.current;
    if (!active) return;
    setLoading(true);
    const t = window.setTimeout(async () => {
      try {
        const res = snapshot ? await req<DeskResponse>('api/v1/screenings/'+snapshot.id+'/customers?offset='+offset+'&limit='+PAGE_SIZE)
          : await api.getDeskCustomers(toDeskParams(filters, offset, PAGE_SIZE));
        if (reqId !== reqRef.current) return;
        setItems(res.items);
        setLoaded({location,key:res.selection_key});
        setTotal(res.total);
        setViewCounts(res.view_counts);
        setError(null);
      } catch (err) {
        if (reqId !== reqRef.current) return;
        if (err instanceof ApiUnauthorizedError) {
          onUnauthorized();
          return;
        }
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (reqId === reqRef.current) setLoading(false);
      }
    }, 180);
    return () => window.clearTimeout(t);
  }, [active, location, filters, snapshot, offset, reloadKey, onUnauthorized, revision]);

  const listReady = loaded?.location===location;
  useLayoutEffect(()=>{
    if (active && listReady) onListReady();
  },[active,listReady,onListReady]);

  const detailOpen = Boolean(customerId && active);
  useLayoutEffect(() => {
    if (wasOpenRef.current && !detailOpen && active) {
      const target = lastTriggerRef.current;
      requestAnimationFrame(() => {
        if (target && target.isConnected) target.focus({ preventScroll: true });
      });
    }
    wasOpenRef.current = detailOpen;
  }, [detailOpen, active]);

  const drawerCustomer=items.find(row=>row.id===customerId) ?? (selected?.id===customerId?selected:null);
  useEffect(() => {
    if (!active || !customerId || drawerCustomer) return;
    let current=true;
    api.getCustomer360(customerId).then(d=>{
      if (!current) return;
      const stats=aggregateCallStats(d.interactions.filter(i=>i.channel==='phone')).get(d.customer.id) ?? EMPTY_CALL_STATS;
      setSelected({...d.customer,...stats,age:ageFromBirthday(d.customer.birthday,d.customer.age_override),id_no:d.customer.id_no??null});
    }).catch(e=>{ if(current) onToast(e instanceof Error?e.message:String(e)); });
    return ()=>{current=false;};
  },[active,customerId,drawerCustomer,onToast]);

  const updateCustomerField = useCallback(
    async (
      c: DeskCustomer,
      patch: Partial<Pick<Customer, 'rapport_tag' | 'visit_priority' | 'next_followup_at'>>,
      successText?: string,
    ) => {
      const prevRow = items.find((x) => x.id === c.id) ?? c;
      setItems((curr) => curr.map((x) => (x.id === c.id ? { ...x, ...patch } : x)));
      try {
        const updated = await api.updateCustomer(c.id, { expected_version: prevRow.version, ...patch });
        setItems((curr) => curr.map((x) => (x.id === c.id ? { ...x, ...updated } : x)));
        setDrawerTick((t) => t + 1);
        setReloadKey((k) => k + 1);
        if (successText) onToast(successText);
      } catch (err) {
        setItems((curr) => curr.map((x) => (x.id === c.id ? prevRow : x)));
        onToast(`更新失败：${err instanceof Error ? err.message : String(err)}`);
      }
    },
    [items, onToast],
  );

  const handleChangeStage = useCallback(
    (c: DeskCustomer, tag: Customer['rapport_tag']) => {
      if (c.rapport_tag === tag) return;
      void updateCustomerField(c, { rapport_tag: tag }, `${c.name} 已设为「${RAPPORT_LABEL[tag]}」`);
    },
    [updateCustomerField],
  );

  const deleteCustomer = useCallback(
    (c: DeskCustomer) => {
      const prevItems = items;
      const prevTotal = total;
      onCloseCustomer();
      setItems((curr) => curr.filter((x) => x.id !== c.id));
      setTotal((t) => Math.max(0, t - 1));
      pushToast({
        text: `已删除客户「${c.name}」`,
        durationMs: 5000,
        onUndo: () => {
          setItems(prevItems);
          setTotal(prevTotal);
        },
        onExpire: () => {
          void api
            .deleteCustomer(c.id)
            .then(() => setReloadKey((k) => k + 1))
            .catch((err: unknown) => {
              setItems(prevItems);
              setTotal(prevTotal);
              onToast(err instanceof Error ? err.message : '删除客户失败');
            });
        },
      });
    },
    [items, total, onCloseCustomer, onToast],
  );

  const from = !listReady || total===0 ? 0 : offset+1;
  const to = listReady ? Math.min(offset+PAGE_SIZE,total) : 0;
  const openDrawer = (c: DeskCustomer, pointer: boolean) => {
    if (document.activeElement instanceof HTMLElement) {
      lastTriggerRef.current = document.activeElement;
    }
    setSelected(c);
    setPointerEntry(pointer ? c.id : null);
    onCustomer(c.id);
  };
  const patchFilters = (patch: Partial<DeskFilters>) => onListChange({
    ...location, filters: {...filters,...patch}, offset: 0, fromTodayQuery: fromTodayQuery && {},
  });

  const showDetail = Boolean(drawerCustomer && active);

  return (
    <div data-detail={showDetail ? 'open' : undefined} className="crm-desk flex min-h-0 flex-1 flex-col bg-[var(--background)] md:h-[calc(100dvh-var(--crm-bar-height)-16px)]">
      <div className="flex min-h-0 flex-1 flex-col" hidden={showDetail}>
        <div className="crm-desk-header"><div>
          {canReturn && <button className={btn} onClick={onReturn}>
            <ChevronLeft size={15} aria-hidden="true" /> {backLabel}
          </button>}
          <h1>客户</h1></div>
          <div className="crm-actions"><button className="touch-action crm-control crm-control--primary" onClick={()=>onCall(null)}>记通话</button></div></div>
        {!snapshot && <FilterBar
          active={active && !showDetail}
          filters={filters}
          total={listReady ? total : 0}
          viewCounts={listReady ? viewCounts : undefined}
          onChange={patchFilters}
          onReset={() => patchFilters({ ...DEFAULT_FILTERS })}
        />}
        <SavedScreenings current={snapshot} filters={filters} total={listReady ? total : 0}
          selectionKey={listReady && !loading && !error && !snapshot ? loaded?.key ?? null : null}
          onOpen={onScreening}
          onRefresh={()=>setReloadKey(k=>k+1)} onToast={onToast} />
        {listReady && fromTodayQuery?.selectionKey && loaded?.key !== fromTodayQuery.selectionKey && (
          <p role="status" className="px-4 py-2 text-[var(--muted-foreground)]">客户名单已更新，正在显示同一条件的当前结果。</p>
        )}
        {error && (
          <div role="alert" className="border-b border-[var(--card-border)] px-4 py-2 text-[color:var(--error)] md:px-6">
            加载失败：{error}
          </div>
        )}
        {!listReady && !error ? (
          <div className="grid flex-1 place-items-center py-20 text-[color:var(--muted-foreground)]">加载中…</div>
        ) : (
          <>
            <DeskTable
              items={listReady ? items : []}
              scrollRef={listRef}
              loading={loading}
              onOpen={openDrawer}
              onQuick={onCall}
              onDial={onDial}
              onChangeStage={handleChangeStage}
            />
            <DeskCardList items={listReady ? items : []} loading={loading} onOpen={openDrawer} onQuick={onCall} onDial={onDial} />
          </>
        )}
        <footer className="mt-auto flex h-[44px] shrink-0 items-center justify-between border-t border-[var(--card-border)] bg-[var(--background)] px-4 text-[12px] text-[color:var(--muted-foreground)] md:px-6">
          <span className="tnum">
            {listReady && <>共 {total} 位{total>0 && ` · 第 ${from}–${to} 位`}</>}
          </span>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              className={`${btn} crm-control--icon`}
              aria-label="上一页"
              disabled={!listReady || offset===0}
              onClick={() => onListChange({...location,offset:Math.max(0,offset-PAGE_SIZE)})}
            >
              <ChevronLeft className="size-4" />
            </button>
            <button
              type="button"
              className={`${btn} crm-control--icon`}
              aria-label="下一页"
              disabled={!listReady || offset+PAGE_SIZE>=total}
              onClick={() => onListChange({...location,offset:offset+PAGE_SIZE})}
            >
              <ChevronRight className="size-4" />
            </button>
          </div>
        </footer>
      </div>

      <CustomerDrawer
        customer={drawerCustomer}
        open={showDetail}
        pointer={customerId !== null && pointerEntry === customerId}
        backLabel={backLabel}
        onClose={onCloseCustomer}
        onQuick={onCall}
        onDial={onDial}
        onUpdateField={updateCustomerField}
        onDeleteCustomer={deleteCustomer}
        sync={syncStatus}
        kjgxState={kjgxState}
        onToast={onToast}
        onChanged={() => setReloadKey((k) => k + 1)}
        refreshSignal={drawerTick+revision}
        onOpenMemo={onOpenMemo} onCalendar={onCalendar} onCampaign={onCampaign}
      />
    </div>
  );
}
