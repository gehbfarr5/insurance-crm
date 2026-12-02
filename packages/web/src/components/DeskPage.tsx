import { ageFromBirthday, aggregateCallStats, EMPTY_CALL_STATS, type Customer, type DeskCustomer, type DeskResponse, type FollowupView } from '@insurance-crm/shared';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiUnauthorizedError, type SyncStatusResponse, api, req } from '../api.js';
import { DEFAULT_FILTERS, type DeskFilters, loadFilters, saveFilters, toDeskParams } from '../lib/desk-filters.js';
import { RAPPORT_LABEL } from '../lib/format.js';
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
  syncStatus,
  screeningFocus,
  onToast,
  onUnauthorized, active, focus, onOpenMemo, onCalendar, onCampaign, onCall, onDial, revision,
}: {
  screeningFocus: {id:string;name:string} | null;
  active:boolean; focus:{id:string; sequence:number} | null; revision:number;
  onOpenMemo:(person:PersonRef)=>void; onCalendar:()=>void; onCampaign:(id:string)=>void;
  onCall:(c:PersonRef | null,outcome?:QuickOutcome)=>void; onDial:(c:PersonRef)=>boolean;
  syncStatus: SyncStatusResponse | null;
  onToast: (msg: string) => void;
  onUnauthorized: () => void;
}) {
  const [filters, setFilters] = useState<DeskFilters>(loadFilters);
  const [snapshot,setSnapshot]=useState<{id:string;name:string}|null>(null);
  const [loaded, setLoaded]=useState<{filters:DeskFilters; key:string}|null>(null);
  useEffect(()=>{
    if (screeningFocus) {setSnapshot(screeningFocus); setOffset(0);}
  },[screeningFocus]);
  const [offset, setOffset] = useState(0);
  const [items, setItems] = useState<DeskCustomer[]>([]);
  const [total, setTotal] = useState(0);
  const [viewCounts, setViewCounts] = useState<Record<FollowupView, number> | undefined>(undefined);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [drawerTick, setDrawerTick] = useState(0);
  const [selected, setSelected] = useState<DeskCustomer | null>(null);
  const [drawerOpen, setDrawerOpen] = useState(false);

  const reqRef = useRef(0);

  useEffect(() => {
    saveFilters(filters);
  }, [filters]);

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
        setLoaded(!snapshot && res.selection_key ? {filters,key:res.selection_key} : null);
        setTotal(res.total);
        if (res.view_counts) setViewCounts(res.view_counts);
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
  }, [active, filters, snapshot, offset, reloadKey, onUnauthorized, revision]);

  const patchFilters = useCallback((patch: Partial<DeskFilters>) => {
    setFilters((f) => ({ ...f, ...patch }));
    setOffset(0);
  }, []);

  useEffect(() => {
    if (!focus) return;
    let current=true;
    api.getCustomer360(focus.id).then(d=>{
      if (!current) return;
      const stats=aggregateCallStats(d.interactions.filter(i=>i.channel==='phone')).get(d.customer.id) ?? EMPTY_CALL_STATS;
      setSelected({...d.customer,...stats,age:ageFromBirthday(d.customer.birthday,d.customer.age_override),id_no:d.customer.id_no??null});
      setDrawerOpen(true);
    }).catch(e=>{ if(current) onToast(e instanceof Error?e.message:String(e)); });
    return ()=>{current=false;};
  },[focus,onToast]);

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
      setDrawerOpen(false);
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
    [items, total, onToast],
  );

  const openDrawer = (c: DeskCustomer) => {
    setSelected(c);
    setDrawerOpen(true);
  };

  const drawerCustomer = selected ? (items.find((x) => x.id === selected.id) ?? selected) : null;
  const from = total === 0 ? 0 : offset + 1;
  const to = Math.min(offset + PAGE_SIZE, total);

  return (
    <div data-detail={drawerOpen && active ? 'open' : undefined} className="crm-desk flex min-h-[calc(100dvh-3rem)] flex-col bg-[var(--background)] md:h-[calc(100dvh-3rem)] md:bg-[var(--card)]">
      <div className="crm-desk-header"><div><h1>客户</h1></div>
        <div className="crm-actions"><button className={btn} onClick={()=>onCall(null)}>记通话</button></div></div>
      {!snapshot && <FilterBar
        filters={filters}
        total={total}
        viewCounts={viewCounts}
        onChange={patchFilters}
        onReset={() => patchFilters({ ...DEFAULT_FILTERS })}
      />}
      <SavedScreenings current={snapshot} filters={filters} total={total}
        selectionKey={!loading && !error && loaded?.filters===filters ? loaded.key : null}
        onOpen={item=>{setSnapshot(item);setOffset(0);setItems([]);setLoaded(null);}}
        onRefresh={()=>setReloadKey(k=>k+1)} onToast={onToast} />
      {error && (
        <div role="alert" className="border-b border-[var(--card-border)] px-4 py-2 text-[color:var(--error)] md:px-6">
          加载失败：{error}
        </div>
      )}
      {loading && items.length === 0 ? (
        <div className="grid flex-1 place-items-center py-20 text-[color:var(--muted-foreground)]">加载中…</div>
      ) : (
        <>
          <DeskTable
            items={items}
            loading={loading}
            onOpen={openDrawer}
            onQuick={onCall}
            onDial={onDial}
            onChangeStage={handleChangeStage}
          />
          <DeskCardList items={items} loading={loading} onOpen={openDrawer} onQuick={onCall} onDial={onDial} />
        </>
      )}
      <footer className="mt-auto flex items-center justify-between border-t border-[var(--card-border)] bg-[var(--card)] px-4 pb-[calc(0.625rem+env(safe-area-inset-bottom))] pt-2.5 text-[13px] text-[color:var(--muted-foreground)] md:px-6 md:py-2.5">
        <span className="tnum">
          共 {total} 位{total > 0 && ` · 第 ${from}–${to} 位`}
        </span>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            className={`${btn} w-8 px-0`}
            aria-label="上一页"
            disabled={offset === 0}
            onClick={() => setOffset(Math.max(0, offset - PAGE_SIZE))}
          >
            <ChevronLeft className="size-4" />
          </button>
          <button
            type="button"
            className={`${btn} w-8 px-0`}
            aria-label="下一页"
            disabled={offset + PAGE_SIZE >= total}
            onClick={() => setOffset(offset + PAGE_SIZE)}
          >
            <ChevronRight className="size-4" />
          </button>
        </div>
      </footer>

      <CustomerDrawer
        customer={drawerCustomer}
        open={drawerOpen && active}
        onClose={() => {if (active) setDrawerOpen(false);}}
        onQuick={onCall}
        onDial={onDial}
        onUpdateField={updateCustomerField}
        onDeleteCustomer={deleteCustomer}
        sync={syncStatus}
        onToast={onToast}
        onChanged={() => setReloadKey((k) => k + 1)}
        refreshSignal={drawerTick+revision}
        onOpenMemo={onOpenMemo} onCalendar={onCalendar} onCampaign={onCampaign}
      />
    </div>
  );
}
