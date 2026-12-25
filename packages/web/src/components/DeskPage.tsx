import { phoneRestriction } from '@insurance-crm/shared';
import { deskStorageKey, hasCallDraftContent, isAppointmentDraft, saveOrigin, type CallDraft } from '../lib/call-queue.js';
import { beijingTime } from '../lib/campaign-workflow.js';
import { customerNumber } from '../lib/customer-identity.js';
import type { CallProgress } from '../lib/useCallQueue.js';
import { batchKey, directDial, readAnchor, readAnchorPosition, rememberAnchor, markProgress, readProgress, rowState, nextRow, nextCustomerAfterDelete } from '../lib/desk-progress.js';
import { DeskBatch } from './DeskBatch.js';
import { NewCustomer } from './NewCustomer.js';
import { ageFromBirthday, aggregateCallStats, EMPTY_CALL_STATS, type Customer, type DeskCustomer, type DeskResponse, type FollowupView, type WechatTouchScenario } from '@insurance-crm/shared';
import { ChevronLeft, ChevronRight, X } from 'lucide-react';
import { type RefObject, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ApiUnauthorizedError, type Customer360Response, type SyncStatusResponse, api, req } from '../api.js';
import { DEFAULT_FILTERS, type DeskFilters, deskEmptyState, saveFilters, toDeskParams } from '../lib/desk-filters.js';
import type { DeskLocation } from '../lib/workspace-navigation.js';
import { RAPPORT_LABEL } from '../lib/format.js';
import type { KjgxState } from '../lib/kjgx.js';
import { pushToast } from '../lib/toast-bus.js';
import type { PersonRef } from './CustomerPicker.js';
import { btn } from '../lib/ui.js';
import { CustomerDrawer, type ProfileDraft, type ProfileTab } from './CustomerDrawer.js';
import { DeskCardList } from './DeskCardList.js';
import { DeskTable, useMobileDesk, type QuickOutcome } from './DeskTable.js';
import { SavedScreenings } from './SavedScreenings.js';
import { FilterBar } from './FilterBar.js';

const PAGE_SIZE = 50;
export function DeskPage({
  syncStatus, kjgxState, callDrafts, onResume, onDismissDraft, onDiscardCustomerDrafts, progress, onProgressHandled, onStepCustomer,
  location, listRef, onListReady, customerId, onCustomer, onCloseCustomer, onListChange, onScreening,
  entryId, standalone, profileDrafts, backToLive,
  onToast,
  onUnauthorized, active, onOpenMemo, onCalendar, onOpenTask, onCampaign, onCall, onDial, onCancelDial, onWechatTouch, revision,
}: {
  callDrafts: CallDraft[];
  onResume: (d:CallDraft)=>void;
  onDismissDraft?: (id:string)=>void;
  onDiscardCustomerDrafts?: (customerId:string)=>void;
  progress: CallProgress|null;
  onProgressHandled:(progress:CallProgress)=>void;
  onStepCustomer:(id:string|null,nextList?:DeskLocation)=>void;
  location: DeskLocation;
  listRef: RefObject<HTMLDivElement | null>;
  onListReady: () => void;
  customerId: string | null;
  onCustomer: (id: string, fromRow?: boolean, targetList?: DeskLocation) => void;
  onCloseCustomer: () => void;
  onListChange: (location: DeskLocation) => void;
  onScreening: (item: DeskLocation['screening']) => void;
  entryId: string;
  standalone: boolean;
  profileDrafts: Map<string, ProfileDraft>;
  backToLive: boolean;
  active:boolean; revision:number;
  onOpenMemo:(person:PersonRef)=>void; onCalendar:()=>void; onOpenTask?:(id:string)=>void; onCampaign:(id:string)=>void;
  onCancelDial:()=>void;
  onCall:(c:PersonRef | null,outcome?:QuickOutcome,cursor?:CallDraft['cursor'])=>void;
  onDial:(c:PersonRef,cursor?:CallDraft['cursor'])=>boolean;
  onWechatTouch?:(c:DeskCustomer,scenario?:WechatTouchScenario)=>void;
  syncStatus: SyncStatusResponse | null;
  kjgxState: KjgxState;
  onToast: (msg: string) => void;
  onUnauthorized: () => void;
}) {
  const {filters,offset,screening:snapshot,fromTodayQuery} = location;
  const [loaded, setLoaded] = useState<{ location: DeskLocation; revision: number; key?: string } | null>(null);
  const [items, setItems] = useState<DeskCustomer[]>([]);
  const [total, setTotal] = useState(0);
  const [viewCounts, setViewCounts] = useState<Record<FollowupView, number> | undefined>(undefined);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [drawerTick, setDrawerTick] = useState(0);
  const [selected, setSelected] = useState<DeskCustomer | null>(null);
  const tabs = useRef(new Map<string, { id: string; tab: ProfileTab }>());
  const savedTab = tabs.current.get(entryId);
  const [profileError, setProfileError] = useState<{ entry: string; id: string; message: string } | null>(null);
  const [direct, setDirect] = useState<{ id: string; row: DeskCustomer; detail: Customer360Response } | null>(null);
  const [pointerEntry, setPointerEntry] = useState<string | null>(null);

  const reqRef = useRef(0);
  const lastFilters = useRef(filters);
  const [participants,setParticipants]=useState<DeskCustomer[]|null>(null);
  const [newCustomer,setNewCustomer]=useState(false);
  const [presentation,setPresentation]=useState<'table'|'list'>(()=>window.matchMedia('(max-width:767px)').matches?'list':'table');
  const [hidden,setHidden]=useState<string[]>(()=>{
    try{const saved=JSON.parse(localStorage.getItem('crm.v2.hidden')??'[]');return Array.isArray(saved)?saved:[]}catch{return []}
  });
  function showColumns(cols:string[]){
    setHidden(cols);
    try{localStorage.setItem('crm.v2.hidden',JSON.stringify(cols))}catch{/* transient */}
  }
  const [original,setOriginal]=useState<{count:number;active:number;unavailable:number[]}|null>(null);
  const [anchor,setAnchor]=useState(()=>readAnchor(location));
  const [history,setHistory]=useState(readProgress);
  const [hide,setHide]=useState<Set<string>>(()=>new Set());
  const handled=useRef<CallProgress|null>(null);
  const pageStep=useRef<{
    destination:DeskLocation; direction:1|-1; eligibleOnly:boolean; customerId:string|null;
  }|null>(null);
  const wantedFocus=useRef<string|null>(anchor);
  const batch=batchKey(location);
  const states=new Map(items.map(c=>[c.id,rowState(c,history[batch],callDrafts)]));
  const scopeRef=useRef<HTMLDivElement>(null);
  const searchRef=useRef<HTMLInputElement>(null);
  function selectRow(c:DeskCustomer){
    rememberAnchor(location,c.id,c.original_position);
    setAnchor(c.id);
  }
  useLayoutEffect(()=>onCancelDial,[onCancelDial,active,customerId,location,items,revision,reloadKey,presentation,newCustomer,participants]);
  function cursorFor(c:DeskCustomer):CallDraft['cursor']{
    if (standalone) return;
    const index=visible.findIndex(row=>row.id===c.id);
    if(index<0)return;
    return {index,previousId:visible[index-1]?.id,originalPosition:c.original_position,nextId:nextRow(visible,c.id,history[batch],callDrafts)?.id};
  }
  const onDialCustomer=(c:DeskCustomer)=>{
    const inList = ready && visible.includes(c);
    if (!active || (customerId && customerId !== c.id) || phoneRestriction(c)
      || (standalone ? direct?.row !== c : !inList)) {
      onCancelDial();
      onToast('请先刷新名单，重新核对号码。');
      return false;
    }
    const cursor = cursorFor(c);
    if (cursor) selectRow(c);
    return onDial(c,cursor);
  };
  const onQuickCall=(c:DeskCustomer,o?:QuickOutcome)=>{
    const cursor = cursorFor(c);
    if (cursor) selectRow(c);
    onCall(c,o,cursor);
  };
  useEffect(()=>{
    if(!active || standalone)return;
    saveOrigin(deskStorageKey,location);
    const saved=readAnchor(location);
    setAnchor(saved);
    wantedFocus.current=saved;
  },[location,active,standalone]);
  useEffect(()=>{if(!active)setNewCustomer(false);setParticipants(null)},[active,location]);


  useEffect(() => {
    if (!fromTodayQuery) saveFilters(filters);
  }, [filters, fromTodayQuery]);

  useEffect(() => {
    const reqId = ++reqRef.current;
    if (!active || standalone) return;
    setLoading(true);
    setError(null);
    // Debounce filter edits only. Refreshes after a verified call and page
    // changes must not pay a typing delay before the next row is usable.
    const delay = !snapshot && lastFilters.current!==filters ? 180 : 0;
    lastFilters.current=filters;
    const t = window.setTimeout(async () => {
      try {
        const res = snapshot ? await req<DeskResponse>('api/v1/screenings/'+snapshot.id+'/customers?positions=original&offset='+offset+'&limit='+PAGE_SIZE)
          : await api.getDeskCustomers(toDeskParams(filters, offset, PAGE_SIZE));
        if (reqId !== reqRef.current) return;
        const fixed=snapshot && res.original_page;
        setItems(snapshot && !fixed ? res.items.map(c=>({...c,phone_review:'unknown' as const})) : res.items);
        setLoaded({location,revision,key:res.selection_key});
        setTotal(fixed ? res.original_total??res.total : res.total);
        setOriginal(snapshot?{count:res.original_total??res.total,active:res.total,
          unavailable:fixed?(res.unavailable_positions??[]).filter(n=>n>offset && n<=offset+PAGE_SIZE):[]}:null);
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
    }, delay);
    return () => window.clearTimeout(t);
  }, [active, standalone, location, filters, snapshot, offset, reloadKey, onUnauthorized, revision]);

  const listReady = loaded?.location===location;
  const ready = listReady && !loading && !error && loaded.revision===revision;
  const pending = !error && !ready;
  const visible=listReady?items.filter(c=>!hide.has(c.id)):[];
  function movePage(direction:1|-1,eligibleOnly:boolean){
    const destination={...location,offset:offset+direction*PAGE_SIZE};
    pageStep.current={destination,direction,eligibleOnly,customerId};
    onListChange(destination);
  }
  const detailOpen = Boolean(customerId && active);
  useLayoutEffect(()=>{
    if (active && !detailOpen && listReady) onListReady();
  },[active,detailOpen,listReady,onListReady]);

  useEffect(()=>{
    if(!progress || progress===handled.current)return;
    if (standalone && progress.next) return; // Await the original list after a restored draft.
    const origin=progress.draft.origin;
    const matching=active && origin && batchKey(origin)===batch && origin.offset===offset;
    // A restored draft can arrive in the same render as the list request.
    // Wait for that exact page (including a retry), then acknowledge it once.
    if(matching && progress.next && !ready)return;
    handled.current=progress;
    onProgressHandled(progress);
    const {draft,skipped,next}=progress;
    if(!draft.person || !draft.origin)return;
    const marked=markProgress(history,draft,skipped);
    setHistory(marked);saveOrigin('crm.v2.progress',marked);
    if(!matching || !ready)return;
    const id=draft.person.id;
    if(customerId && customerId!==id)return;
    const current=visible.find(c=>c.id===id);
    const target=next ? nextRow(visible,id,marked[batch],callDrafts,draft.cursor) : current;
    if(target){
      selectRow(target);
      wantedFocus.current=target.id;
      if(customerId && next)onStepCustomer(target.id);
    }else if(next){
      if(!current && !draft.cursor)onToast('这位客户已离开当前筛选结果，请核对后继续。');
      else if(offset+PAGE_SIZE<total)movePage(1,true);
      else onToast('已到本批末尾，可核对待补录或返回名单。');
    }
  },[progress,standalone,active,location,history,batch,visible,callDrafts,ready,customerId,offset,total,onProgressHandled,onListChange,onStepCustomer,onToast]);
  useLayoutEffect(()=>{
    const step=pageStep.current;
    if(step && (!active || step.destination!==location || step.customerId!==customerId)){
      pageStep.current=null;
      return;
    }
    if(!active || !ready)return;
    if(step){
      pageStep.current=null;
      const target=step.eligibleOnly ? visible.find(c=>directDial(c)&&!states.get(c.id))
        : step.direction===1 ? visible[0] : visible.at(-1);
      if(!target){
        if(step.direction===1 ? offset+PAGE_SIZE<total : offset>0)movePage(step.direction,step.eligibleOnly);
        else {
          if(customerId)onStepCustomer(null);
          onToast(step.eligibleOnly?'没有可继续拨打的客户。':'本页没有在档客户。');
        }
        return;
      }
      selectRow(target);
      wantedFocus.current=target.id;
      if(customerId)onStepCustomer(target.id);
    }
    if(!wantedFocus.current || detailOpen)return;
    // A saved position must not steal focus while a user is editing the same search again.
    if (scopeRef.current?.querySelector('.crm-desk-filters:focus-within')) {
      wantedFocus.current=null;
      return;
    }
    const id=wantedFocus.current;
    const position=readAnchorPosition(location,id);
    const el=[...(scopeRef.current?.querySelectorAll<HTMLElement>('[data-customer-id]')??[])].find(n=>n.dataset.customerId===id)
      ?? (position && scopeRef.current?.querySelector<HTMLElement>('[data-unavailable-position="'+position+'"]'));
    if(el){
      wantedFocus.current=null;
      el.scrollIntoView({block:'nearest',inline:'nearest'});
      el.querySelector<HTMLElement>('.desk-customer-name')?.focus({preventScroll:true});
    }
  });
  const listCustomer = !standalone && listReady ? items.find(row => row.id === customerId) : null;
  const profile = direct?.id === entryId && direct.row.id === customerId ? direct : null;
  const drawerCustomer = listCustomer ?? profile?.row ?? (!standalone && selected?.id === customerId ? selected : null);
  useEffect(() => {
    if (!active || !customerId || listCustomer) return;
    const ctrl = new AbortController();
    setProfileError(null);
    api.getCustomer360(customerId, undefined, ctrl.signal).then(d => {
      if (ctrl.signal.aborted) return;
      if (d.customer.id !== customerId) throw new Error('客户档案与所选客户不符，请重试。');
      const stats=aggregateCallStats(d.interactions.filter(i=>i.channel==='phone')).get(d.customer.id) ?? EMPTY_CALL_STATS;
      const wechatRows=d.interactions.filter(i=>i.channel==='wechat' && !i.record_kind);
      const row = {...d.customer,...stats,wechat_count:wechatRows.length,last_wechat_at:wechatRows[0]?.occurred_at??null,age:ageFromBirthday(d.customer.birthday,d.customer.age_override),id_no:d.customer.id_no??null};
      setDirect({id:entryId, row, detail:d});
    }).catch(e => {
      if (ctrl.signal.aborted) return;
      if (e instanceof ApiUnauthorizedError) return onUnauthorized();
      setProfileError({ entry: entryId, id: customerId, message: e instanceof Error ? e.message : String(e) });
    });
    return () => ctrl.abort();
  },[active,customerId,listCustomer,revision,reloadKey,onUnauthorized,entryId]);

  const updateCustomerField = useCallback(
    async (
      c: DeskCustomer,
      patch: Partial<Pick<Customer, 'rapport_tag' | 'visit_priority' | 'next_followup_at'>>,
      successText?: string,
    ) => {
      const prevRow = standalone ? c : items.find((x) => x.id === c.id) ?? c;
      const oldRequest=reqRef.current;
      setItems((curr) => curr.map((x) => (x.id === c.id ? { ...x, ...patch } : x)));
      try {
        const updated = await api.updateCustomer(c.id, { expected_version: prevRow.version, ...patch });
        setItems(curr => curr.map(x=>x.id===c.id && x.version<=updated.version ? {...x,...updated}:x));
        setSelected(x=>x?.id===c.id && x.version<=updated.version ? {...x,...updated}:x);
        setDrawerTick((t) => t + 1);
        setReloadKey((k) => k + 1);
        if (successText) onToast(successText);
      } catch (err) {
        if(reqRef.current===oldRequest)setItems(curr=>curr.map(x=>x.id===c.id&&x.version===prevRow.version?prevRow:x));
        setReloadKey(k=>k+1);
        onToast(`更新失败：${err instanceof Error ? err.message : String(err)}`);
      }
    },
    [items, standalone, onToast],
  );

  const handleChangeStage = useCallback(
    (c: DeskCustomer, tag: Customer['rapport_tag']) => {
      if (c.rapport_tag === tag) return;
      void updateCustomerField(c, { rapport_tag: tag }, `${c.name} 已设为「${RAPPORT_LABEL[tag]}」`);
    },
    [updateCustomerField],
  );

  const liveRef = useRef({ active, customerId, location, onStepCustomer, onCustomer, onDiscardCustomerDrafts, onToast });
  liveRef.current = { active, customerId, location, onStepCustomer, onCustomer, onDiscardCustomerDrafts, onToast };

  const deleteCustomer = useCallback(
    (c: DeskCustomer) => {
      const wasDetailOpen = Boolean(customerId === c.id && active);
      const wasStandalone = standalone;
      const originLocation = location;
      if (wasDetailOpen) {
        const nav = nextCustomerAfterDelete(visible, c.id, offset, PAGE_SIZE, total, standalone);
        if (nav.kind === 'customer') {
          selectRow(nav.customer);
          setSelected(nav.customer);
          wantedFocus.current = nav.customer.id;
          onStepCustomer(nav.customer.id);
        } else if (nav.kind === 'page') {
          movePage(nav.direction, false);
        } else {
          onCloseCustomer();
        }
      }
      setHide(curr => new Set(curr).add(c.id));
      pushToast({
        id: 'delete-customer:' + c.id,
        text: '即将删除客户「' + c.name + '」',
        durationMs: 5000,
        onUndo: () => {
          setHide(curr => { const next = new Set(curr); next.delete(c.id); return next; });
          if (wasDetailOpen) {
            const live = liveRef.current;
            pageStep.current = null;
            setSelected(c);
            rememberAnchor(originLocation, c.id, c.original_position);
            setAnchor(c.id);
            wantedFocus.current = c.id;
            if (!wasStandalone && live.active && live.customerId !== null) {
              live.onStepCustomer(
                c.id,
                live.location.offset !== originLocation.offset ? originLocation : undefined,
              );
            } else {
              live.onCustomer(c.id, !wasStandalone, !wasStandalone ? originLocation : undefined);
            }
          }
        },
        onExpire: () => {
          void api.getCustomer360(c.id).then(detail => {
            if (detail.customer.version !== c.version || detail.followups.some(f => f.status === 'open'))
              throw new Error('客户资料已变更或仍有未完成的待办，请核对后再删除。');
            return api.deleteCustomer(c.id);
          }).then(() => {
            setItems(curr => curr.filter(x => x.id !== c.id));
            setHide(curr => { const next = new Set(curr); next.delete(c.id); return next; });
            liveRef.current.onDiscardCustomerDrafts?.(c.id);
            liveRef.current.onToast('已删除客户记录。');
            setReloadKey(k => k + 1);
          }).catch(err => {
            setHide(curr => { const next = new Set(curr); next.delete(c.id); return next; });
            setReloadKey(k => k + 1);
            liveRef.current.onToast(err instanceof Error ? err.message : '删除客户失败');
          });
        },
      });
    },
    [active, customerId, location, offset, onCloseCustomer, onStepCustomer, standalone, total, visible],
  );
  const unavailable=snapshot && listReady && original ? original.unavailable : [];
  function continueAfter(position:number) {
    const target=visible.find(c=>(c.original_position??0)>position && directDial(c) && !states.get(c.id));
    if(target){
      selectRow(target);
      wantedFocus.current=target.id;
    }else if(offset+PAGE_SIZE<total){
      movePage(1,true);
    }else onToast('已到本批末尾，可核对待补录或返回名单。');
  }
  const currentIndex=visible.findIndex(c=>c.id===customerId);
  function step(amount:1|-1){
    if(!ready || pageStep.current || currentIndex<0)return;
    const target=visible[currentIndex+amount];
    if(target){
      selectRow(target);wantedFocus.current=target.id;onStepCustomer(target.id);
    }else if(amount===1 ? offset+PAGE_SIZE<total : offset>0){
      movePage(amount,false);
    }
  }
  const from = !listReady || total===0 ? 0 : offset+1;
  const to = listReady ? Math.min(offset+PAGE_SIZE,total) : 0;
  const openDrawer = (c: DeskCustomer, pointer: boolean) => {
    // A pointer press may leave focus on the list container, especially in WebKit.
    wantedFocus.current = c.id;
    selectRow(c);
    setSelected(c);
    setPointerEntry(pointer ? c.id : null);
    onCustomer(c.id, true);
  };
  const patchFilters = (patch: Partial<DeskFilters>) => onListChange({
    ...location, filters: {...filters,...patch}, offset: 0, fromTodayQuery: fromTodayQuery && {},
  });
  const empty = ready && !visible.length && !unavailable.length
    ? snapshot || total > 0 ? { title: '本页暂无在档客户', action: undefined } : deskEmptyState(filters, viewCounts?.all)
    : null;
  const emptyAction = empty?.action;
  const listMessage = error ? (
    <div className="crm-desk-message" role="alert">
      <strong>客户名单加载失败</strong>
      <span>{error}</span>
      <button type="button" className={btn} onClick={() => {
        (snapshot ? listRef.current : searchRef.current)?.focus({ preventScroll: true });
        setReloadKey(k=>k+1);
      }}>重试</button>
    </div>
  ) : empty && (
    <div className="crm-desk-message">
      <strong>{empty.title}</strong>
      {emptyAction && <button type="button" className={btn} onClick={() => {
        searchRef.current?.focus();
        patchFilters(emptyAction.patch);
      }}>{emptyAction.label}</button>}
    </div>
  );

  const showDetail = detailOpen && !(pageStep.current && error);
  const detailError = !listCustomer && profileError?.entry === entryId && profileError.id === customerId ? profileError.message : null;
  useEffect(() => {
    if (!showDetail || (drawerCustomer && !detailError)) return;
    const dismiss = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented && !e.isComposing && !document.querySelector('dialog[open]')) {
        e.preventDefault();
        onCloseCustomer();
      }
    };
    window.addEventListener('keydown', dismiss);
    return () => window.removeEventListener('keydown', dismiss);
  }, [showDetail, drawerCustomer, detailError, onCloseCustomer]);

  // Keep the tab order in sync with the visual order without remounting the filter editor.
  const mobile = useMobileDesk();
  // The table has more fields than a phone can present without a second
  // horizontal scroll surface. Keep the compact customer cards as the only
  // mobile presentation and retain the full table for desktop workflows.
  const effectivePresentation = mobile ? 'list' : presentation;
  const columns = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    const menu = columns.current;
    if (!menu || !active || detailOpen) return;
    const close = () => { menu.open = false; };
    const outside = (event: Event) => {
      if (menu.open && event.target instanceof Node && !menu.contains(event.target)) close();
    };
    const dismiss = (event: Event) => {
      if (!menu.open || event.defaultPrevented || document.querySelector('dialog[open]')) return;
      if (event instanceof KeyboardEvent && (event.key !== 'Escape' || event.isComposing)) return;
      event.preventDefault();
      close();
      menu.querySelector('summary')?.focus();
    };
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('focusin', outside, true);
    window.addEventListener('keydown', dismiss);
    window.addEventListener('crm:back', dismiss);
    return () => {
      close();
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('focusin', outside, true);
      window.removeEventListener('keydown', dismiss);
      window.removeEventListener('crm:back', dismiss);
    };
  }, [active, detailOpen, effectivePresentation]);
  const counts = <div key="counts" className="v2-view-counts" aria-label="客户工作概览">
    {([['all','符合条件'],['overdue','已逾期'],['today','今日跟进'],['next_week','下周联系']] as const).map(([key,label])=>
      <button key={key} type="button" aria-pressed={filters.view===key}
        onClick={()=>patchFilters({view:key,contactFrom:undefined,contactThrough:undefined})}>
        <span>{label}</span><strong>{ready && viewCounts?viewCounts[key]??'—':'—'}</strong>
      </button>)}
  </div>;
  const listProps = {
    scrollRef: listRef, anchor, states, onContinue: continueAfter, onOpen: openDrawer,
    onQuick: onQuickCall, onDial: onDialCustomer, onWechatTouch, message: listMessage, loading: pending,
    items: error ? [] : visible, unavailable: error ? [] : unavailable,
  };
  const focusFirst = active && !showDetail && !snapshot && ready && visible.length ? () => {
    // Only move focus to a name. Opening a profile stays a separate action.
    listRef.current?.querySelector<HTMLButtonElement>('[data-customer-id] .desk-customer-name')?.focus();
  } : undefined;
  const filterBar = <FilterBar key="filters"
    active={active && !showDetail}
    filters={filters}
    searchRef={searchRef}
    total={ready ? total : error ? 'error' : 'loading'}
    viewCounts={ready ? viewCounts : undefined}
    onFocusFirst={focusFirst}
    onChange={patchFilters}
    onReset={() => patchFilters(DEFAULT_FILTERS)}
  />;

  return (
    <div ref={scopeRef} className="crm-desk flex min-h-0 min-w-0 flex-1 flex-col bg-[var(--background)]">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col" hidden={showDetail}>
        <div className="crm-desk-header">
          <h1 className="sr-only">客户</h1>
          <div className="crm-actions">
            <div className="crm-segmented" aria-label="客户显示方式">
              {!mobile && <button aria-pressed={effectivePresentation==='table'} className="crm-choice" onClick={()=>setPresentation('table')}>表格</button>}
              <button aria-pressed={effectivePresentation==='list'} className="crm-choice" onClick={()=>setPresentation('list')}>列表</button>
            </div>
            {effectivePresentation==='table'&&<details ref={columns} className="v2-columns">
              <summary className={btn}>显示列</summary><div>
                <button className={btn} onClick={()=>showColumns(['总保费','沟通感受'])}>连续邀约</button>
                <button className={btn} onClick={()=>showColumns(['快捷登记','居住地区'])}>服务回访</button>
                {['居住地区','上次结果与备注','下次行动','有效联络','快捷登记','沟通感受','总保费'].map(name=>
                  <label key={name}><input type="checkbox" checked={!hidden.includes(name)} onChange={()=>{
                    const cols=hidden.includes(name)?hidden.filter(x=>x!==name):[...hidden,name];
                    showColumns(cols);
                  }}/>{name}</label>)}
              </div>
            </details>}
            <button className={btn} onClick={()=>setNewCustomer(true)}>新建客户</button>
            <button className="touch-action crm-control crm-control--primary" onClick={()=>onCall(null)}>记通话</button></div></div>
        {(()=>{const visibleDrafts=callDrafts.filter(d=>!d.fromDial||hasCallDraftContent(d));return visibleDrafts.length>0&&<div className="v2-drafts" aria-label="通话和预约草稿"><span>待处理 {visibleDrafts.length}</span>
          <div className="v2-call-drafts">
            {visibleDrafts.map(d=><span key={d.id} className="v2-call-draft-chip">
              <button type="button" className={btn} onClick={()=>onResume(d)}>
                <span>{d.person?.name??'待选客户'}{d.person && ' · '+customerNumber(d.person.id)} · {isAppointmentDraft(d)?'拟预约':d.pending?'待核对':'待补录'}</span>
                <span className="whitespace-nowrap">{beijingTime(d.occurred)} 北京</span>
              </button>
              {!d.pending && onDismissDraft && <button type="button" className="v2-draft-dismiss" aria-label={'放弃 '+(d.person?.name??'未命名')+' 草稿'} onClick={()=>onDismissDraft(d.id)}><X size={13}/></button>}
            </span>)}
          </div>
        </div>})()}
        {!snapshot && (mobile ? [filterBar, counts] : [counts, filterBar])}
        <SavedScreenings current={snapshot} backToLive={backToLive} filters={filters} total={ready ? total : undefined}
          selectionKey={ready && !snapshot ? loaded?.key ?? null : null}
          onConditions={value=>onListChange({...location,filters:value,offset:0,fromTodayQuery:undefined})}
          onBatch={ready&&visible.length?()=>setParticipants(visible):undefined}
          onOpen={onScreening}
          onRefresh={()=>setReloadKey(k=>k+1)} onToast={onToast} />
        {snapshot && listReady && original && <div className="v2-drafts">
          <span>原名单 {original.count} 位 · 当前在档 {original.active} 位</span>
          <span>本页可直拨 {visible.filter(directDial).length} 位</span>
          {visible.some(c=>c.phone_review && !phoneRestriction(c)) &&
            <span>本页待核号 {visible.filter(c=>c.phone_review && !phoneRestriction(c)).length} 位</span>}
        </div>}
        {listReady && fromTodayQuery?.selectionKey && loaded?.key !== fromTodayQuery.selectionKey && (
          <p role="status" className="px-4 py-2 text-[var(--muted-foreground)]">客户名单已更新，正在显示同一条件的当前结果。</p>
        )}
        {effectivePresentation==='table' ? <DeskTable {...listProps} hidden={hidden} onChangeStage={handleChangeStage} />
          : <DeskCardList {...listProps} />}
        <footer className="mt-auto flex h-[44px] shrink-0 items-center justify-between border-t border-[var(--card-border)] bg-[var(--background)] px-4 text-[12px] text-[color:var(--muted-foreground)] md:px-6">
          <span className="tnum" role="status">
            {pending ? '正在加载…' : ready && <>共 {total} 位{total>0 && ` · 第 ${from}–${to} 位`}</>}
          </span>
          {focusFirst && <span className="crm-desk-jump-hint" aria-hidden="true"><kbd>↓</kbd> 移到首位客户</span>}
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              className={`${btn} crm-control--icon`}
              aria-label="上一页"
              disabled={!ready || offset===0}
              onClick={() => onListChange({...location,offset:Math.max(0,offset-PAGE_SIZE)})}
            >
              <ChevronLeft className="size-4" />
            </button>
            <button
              type="button"
              className={`${btn} crm-control--icon`}
              aria-label="下一页"
              disabled={!ready || offset+PAGE_SIZE>=total}
              onClick={() => onListChange({...location,offset:offset+PAGE_SIZE})}
            >
              <ChevronRight className="size-4" />
            </button>
          </div>
        </footer>
      </div>

      {participants&&active&&<DeskBatch rows={participants} onClose={()=>setParticipants(null)} onSaved={msg=>{onToast(msg);setReloadKey(k=>k+1)}}/>}
      {newCustomer&&active&&<NewCustomer onClose={()=>setNewCustomer(false)} onOpen={id=>{setNewCustomer(false);onCustomer(id)}} onSaved={()=>setReloadKey(k=>k+1)}/>}
      {showDetail && !drawerCustomer && !detailError && <p className="p-4" role="status">正在打开客户档案…</p>}
      {showDetail && detailError && <div className="crm-actions p-4" role="alert">
        无法读取客户档案 · {detailError}
        <button type="button" className={btn} onClick={() => setReloadKey(k=>k+1)}>重试</button>
      </div>}
      <CustomerDrawer key={customerId??'empty'}
        previous={ready&&currentIndex>=0&&(currentIndex>0||offset>0)?()=>step(-1):undefined}
        next={ready&&currentIndex>=0&&(currentIndex+1<visible.length||offset+PAGE_SIZE<total)?()=>step(1):undefined}
        customer={drawerCustomer}
        open={showDetail && !detailError}
        pointer={customerId !== null && pointerEntry === customerId}
        standalone={standalone}
        initialDetail={profile?.detail}
        initialTab={savedTab?.id === customerId ? savedTab.tab : 'overview'}
        onTab={tab => { if (customerId) tabs.current.set(entryId,{id:customerId,tab}); }}
        drafts={profileDrafts}
        onClose={onCloseCustomer}
        onQuick={onQuickCall}
        onDial={onDialCustomer}
        onUpdateField={updateCustomerField}
        onDeleteCustomer={deleteCustomer}
        sync={syncStatus}
        kjgxState={kjgxState}
        onToast={onToast}
        onChanged={() => {setReloadKey(k=>k+1);setDrawerTick(k=>k+1)}}
        refreshSignal={drawerTick+revision}
        onOpenMemo={onOpenMemo} onCalendar={onCalendar} onOpenTask={onOpenTask} onCampaign={onCampaign}
      />
    </div>
  );
}
