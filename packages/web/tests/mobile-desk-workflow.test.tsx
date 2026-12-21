import { Children, isValidElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CustomerSchema, EMPTY_CALL_STATS, type DeskCustomer } from '@insurance-crm/shared';
import { api, req } from '../src/api.js';
import { CallRecorder } from '../src/components/CallRecorder.js';
import { ReviewInbox } from '../src/components/ReviewInbox.js';
import {
  callStorageKey,
  changeCall,
  hasCallDraftContent,
  isBlockingCallDraft,
  newCall,
  type CallDraft,
} from '../src/lib/call-queue.js';
import { DEFAULT_FILTERS } from '../src/lib/desk-filters.js';
import { nextCustomerAfterDelete, rowState } from '../src/lib/desk-progress.js';
import {
  dismissToast,
  pushToast,
  subscribeToasts,
  triggerToastAction,
  type ToastEntry,
} from '../src/lib/toast-bus.js';
import { useCallQueue } from '../src/lib/useCallQueue.js';

vi.mock('../src/api.js', async (orig) => {
  const real = await orig<typeof import('../src/api.js')>();
  return {
    ...real,
    req: vi.fn(),
    api: { ...real.api, getCustomer360: vi.fn() },
  };
});

vi.mock('../src/lib/call-contact.js', () => ({
  useCallContact: (person?: { id: string; name: string; phone?: string }) => ({
    customer: person,
    number: person?.phone,
    review: { blocked: false },
    restriction: null,
    loading: false,
    blocked: false,
  }),
}));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

const origin = { filters: DEFAULT_FILTERS, offset: 0, screening: null };

function makeCustomer(id: string, name: string, phone = '13800000001'): DeskCustomer {
  return {
    ...CustomerSchema.parse({
      id,
      name,
      tags: [],
      primary_phone: phone,
      created_at: '2026-12-10T00:00:00Z',
      updated_at: '2026-12-10T00:00:00Z',
    }),
    ...EMPTY_CALL_STATS,
    age: null,
    id_no: null,
  };
}

function findButtonByAriaLabel(
  node: ReactNode,
  label: string,
): { onClick?: () => void; ariaLabel?: string } | undefined {
  for (const child of Children.toArray(node)) {
    if (!isValidElement<{ children?: ReactNode; onClick?: () => void; 'aria-label'?: string }>(child)) continue;
    if (child.type === 'button' && child.props['aria-label'] === label) {
      return { onClick: child.props.onClick, ariaLabel: child.props['aria-label'] };
    }
    const nested = findButtonByAriaLabel(child.props.children, label);
    if (nested) return nested;
  }
}

describe('客户详情删除后的连续流转 (nextCustomerAfterDelete)', () => {
  const a = makeCustomer(crypto.randomUUID(), '客户甲', '13800000001');
  const b = makeCustomer(crypto.randomUUID(), '客户乙', '13800000002');
  const c = makeCustomer(crypto.randomUUID(), '客户丙', '13800000003');

  it('删除中间或首位客户时切到下一位客户', () => {
    expect(nextCustomerAfterDelete([a, b, c], a.id, 0, 50, 3, false)).toEqual({ kind: 'customer', customer: b });
    expect(nextCustomerAfterDelete([a, b, c], b.id, 0, 50, 3, false)).toEqual({ kind: 'customer', customer: c });
  });

  it('删除本页最后一位且有下一页时自动翻到下一页', () => {
    expect(nextCustomerAfterDelete([a, b, c], c.id, 0, 3, 10, false)).toEqual({ kind: 'page', direction: 1 });
  });

  it('删除最后一位且无下一页时切到上一位客户', () => {
    expect(nextCustomerAfterDelete([a, b, c], c.id, 0, 50, 3, false)).toEqual({ kind: 'customer', customer: b });
  });

  it('删除后续页唯一客户时回到上一页', () => {
    expect(nextCustomerAfterDelete([c], c.id, 50, 50, 51, false)).toEqual({ kind: 'page', direction: -1 });
  });

  it('仅剩唯一客户或独立详情入口时返回上级页面', () => {
    expect(nextCustomerAfterDelete([a], a.id, 0, 50, 1, false)).toEqual({ kind: 'close' });
    expect(nextCustomerAfterDelete([a, b, c], b.id, 0, 50, 3, true)).toEqual({ kind: 'close' });
  });
});

describe('补录草稿分级与防误触拦截', () => {
  const person = { id: crypto.randomUUID(), name: '张女士', phone: '13800001111' };
  const customer = makeCustomer(person.id, person.name, person.phone);

  it('未动过的拨号草稿和空白记通话不拦截、不污染行状态', () => {
    const fromDial: CallDraft = { ...newCall(person, '', origin), fromDial: true };
    const blank: CallDraft = newCall(person, '', origin);

    expect(hasCallDraftContent(fromDial)).toBe(false);
    expect(isBlockingCallDraft(fromDial)).toBe(false);
    expect(rowState(customer, {}, [fromDial])).toBe('');

    expect(hasCallDraftContent(blank)).toBe(false);
    expect(isBlockingCallDraft(blank)).toBe(false);
  });

  it('仅快捷点过结果但无实质内容的草稿可收起暂存，但不硬拦截重拨或改记', () => {
    const bareNoAnswer = newCall(person, 'no_answer', origin);
    expect(hasCallDraftContent(bareNoAnswer)).toBe(true);
    expect(isBlockingCallDraft(bareNoAnswer)).toBe(false);
  });

  it('已有备注、场次、待办、预约或未确认回执的草稿持续受保护', () => {
    const withSummary = { ...newCall(person, 'connected', origin), summary: '下周三面谈' };
    const withPending = { ...newCall(person, 'no_answer', origin), pending: true, requestId: crypto.randomUUID() };
    const withFuture = changeCall(newCall(person, '', origin), {
      occurred: new Date(Date.now() + 86_400_000).toISOString(),
    });

    for (const draft of [withSummary, withPending, withFuture]) {
      expect(hasCallDraftContent(draft)).toBe(true);
      expect(isBlockingCallDraft(draft)).toBe(true);
    }
  });

  it('CallRecorder 空白草稿点 X 静默关闭，有结果或内容的草稿点 X 保留稍后补录', () => {
    const closeEmpty = vi.fn();
    const emptyDraft = newCall(person, '', origin);
    function EmptyProbe() {
      const tree = CallRecorder({ draft: emptyDraft, onChange: vi.fn(), onClose: closeEmpty, onSaved: vi.fn() });
      const btn = findButtonByAriaLabel(tree, '关闭');
      expect(btn).toBeDefined();
      btn?.onClick?.();
      return null;
    }
    renderToStaticMarkup(<EmptyProbe />);
    expect(closeEmpty).toHaveBeenCalledWith(emptyDraft, false, false, true);

    const closeFilled = vi.fn();
    const noAnswerDraft = newCall(person, 'no_answer', origin);
    function FilledProbe() {
      const tree = CallRecorder({ draft: noAnswerDraft, onChange: vi.fn(), onClose: closeFilled, onSaved: vi.fn() });
      const btn = findButtonByAriaLabel(tree, '收起并稍后补录');
      expect(btn).toBeDefined();
      btn?.onClick?.();
      return null;
    }
    renderToStaticMarkup(<FilledProbe />);
    expect(closeFilled).toHaveBeenCalledWith(noAnswerDraft, false, false, false);
  });

  it('useCallQueue：重载不自动弹非待核对草稿，仅自动弹未确认回执', () => {
    const deferred = { ...newCall(person, 'connected', origin), summary: '稍后再填' };
    const storageMap = new Map<string, string>([[callStorageKey, JSON.stringify([deferred])]]);
    vi.stubGlobal('sessionStorage', {
      getItem: (k: string) => storageMap.get(k) ?? null,
      setItem: (k: string, v: string) => storageMap.set(k, v),
      removeItem: (k: string) => storageMap.delete(k),
    });

    let q1!: ReturnType<typeof useCallQueue>;
    function Probe1() {
      q1 = useCallQueue();
      return null;
    }
    renderToStaticMarkup(<Probe1 />);
    expect(q1.showCall).toBe(false);
    expect(q1.call).toBeNull();
    expect(q1.callDrafts).toHaveLength(1);

    const pending = { ...deferred, id: crypto.randomUUID(), pending: true, requestId: crypto.randomUUID() };
    storageMap.set(callStorageKey, JSON.stringify([deferred, pending]));
    let q2!: ReturnType<typeof useCallQueue>;
    function Probe2() {
      q2 = useCallQueue();
      return null;
    }
    renderToStaticMarkup(<Probe2 />);
    expect(q2.showCall).toBe(true);
    expect(q2.call?.id).toBe(pending.id);
  });

  it('useCallQueue：未动拨号草稿不拦截再次记通话或重拨，且 10 分钟内沿用拨号时刻', async () => {
    const occurred = new Date(Date.now() - 2 * 60_000).toISOString();
    const untouchedDial: CallDraft = { ...newCall(person, '', origin), occurred, fromDial: true };
    const storageMap = new Map<string, string>([[callStorageKey, JSON.stringify([untouchedDial])]]);
    vi.stubGlobal('sessionStorage', {
      getItem: (k: string) => storageMap.get(k) ?? null,
      setItem: (k: string, v: string) => storageMap.set(k, v),
      removeItem: (k: string) => storageMap.delete(k),
    });
    vi.stubGlobal('document', { visibilityState: 'visible' });
    vi.stubGlobal('window', {
      history: { state: { crmWorkspaceEntry: 'e1' } },
      location: { href: '' },
    });

    let q!: ReturnType<typeof useCallQueue>;
    function Probe() {
      q = useCallQueue();
      return null;
    }
    renderToStaticMarkup(<Probe />);

    // Tapping "未接" directly on the customer does NOT get blocked and keeps dial occurred timestamp
    q.startCall(person, 'no_answer', origin);
    const saved = JSON.parse(storageMap.get(callStorageKey) ?? '[]') as CallDraft[];
    expect(saved).toHaveLength(1);
    expect(saved[0]!.outcome).toBe('no_answer');
    expect(saved[0]!.occurred).toBe(occurred);
    expect(saved[0]!.fromDial).toBeUndefined();

    // Silent discard of empty draft clears storage completely
    const empty = newCall(person, '', origin);
    storageMap.set(callStorageKey, JSON.stringify([empty]));
    renderToStaticMarkup(<Probe />);
    q.closeCall(empty, false, false, true);
    expect(storageMap.has(callStorageKey)).toBe(false);

    // dismissDraft refuses pending receipts but removes normal deferred drafts
    const pending = { ...newCall(person, 'connected', origin), summary: '待核对', pending: true };
    const normal = { ...newCall(person, 'connected', origin), summary: '可放弃' };
    storageMap.set(callStorageKey, JSON.stringify([pending, normal]));
    renderToStaticMarkup(<Probe />);
    q.dismissDraft(pending.id);
    q.dismissDraft(normal.id);
    const afterDismiss = JSON.parse(storageMap.get(callStorageKey) ?? '[]') as CallDraft[];
    expect(afterDismiss.map((d) => d.id)).toEqual([pending.id]);
  });

  it('useCallQueue：重拨时仅拦截实质草稿，不拦截未动过的拨号草稿', async () => {
    const untouchedDial: CallDraft = { ...newCall(person, '', origin), fromDial: true };
    const storageMap = new Map<string, string>([[callStorageKey, JSON.stringify([untouchedDial])]]);
    const dialed: string[] = [];
    vi.stubGlobal('sessionStorage', {
      getItem: (k: string) => storageMap.get(k) ?? null,
      setItem: (k: string, v: string) => storageMap.set(k, v),
      removeItem: (k: string) => storageMap.delete(k),
    });
    vi.stubGlobal('document', { visibilityState: 'visible' });
    vi.stubGlobal('window', {
      history: { state: { crmWorkspaceEntry: 'e2' } },
      location: { set href(v: string) { dialed.push(v); } },
    });
    vi.mocked(api.getCustomer360).mockResolvedValueOnce({
      customer: { ...person, primary_phone: person.phone, status: 'active', tags: [] },
    } as never);
    vi.mocked(req).mockResolvedValueOnce({ owners: [person] });

    let q!: ReturnType<typeof useCallQueue>;
    function Probe() {
      q = useCallQueue();
      return null;
    }
    renderToStaticMarkup(<Probe />);

    q.dial(person, origin);
    await vi.waitFor(() => expect(dialed).toEqual(['tel:' + person.phone]));
    const afterDial = JSON.parse(storageMap.get(callStorageKey) ?? '[]') as CallDraft[];
    expect(afterDial).toHaveLength(1);
    expect(afterDial[0]!.fromDial).toBe(true);
    expect(afterDial[0]!.id).not.toBe(untouchedDial.id);
  });

  it('ReviewInbox 隐藏未动过的拨号草稿，仅为非待核对草稿提供一键放弃', () => {
    const untouchedDial: CallDraft = { ...newCall({ id: 'c1', name: '误触甲' }, '', origin), fromDial: true };
    const deferred: CallDraft = { ...newCall({ id: 'c2', name: '暂存乙' }, 'connected', origin), summary: '聊了重疾' };
    const pending: CallDraft = {
      ...newCall({ id: 'c3', name: '回执丙' }, 'no_answer', origin),
      pending: true,
      requestId: crypto.randomUUID(),
    };
    const html = renderToStaticMarkup(
      <ReviewInbox
        callDrafts={[untouchedDial, deferred, pending]}
        onResume={vi.fn()}
        onDismissDraft={vi.fn()}
        onChanged={vi.fn()}
        onToast={vi.fn()}
        onSettings={vi.fn()}
        onCustomer={vi.fn()}
      />,
    );
    expect(html).not.toContain('误触甲');
    expect(html).toContain('暂存乙');
    expect(html).toContain('回执丙');
    // Only the non-pending deferred draft gets the 放弃草稿 action
    expect(html.match(/放弃草稿/g)?.length).toBe(1);
  });
});

describe('非阻塞底部提示操作按钮与关闭回调 (toast-bus)', () => {
  it('点击操作按钮执行动作且不触发 onDismiss；手动关闭触发 onDismiss', () => {
    const seen: ToastEntry[][] = [];
    const unsub = subscribeToasts((items) => seen.push(items));
    const onAction = vi.fn();
    const onDismiss = vi.fn();

    const id1 = pushToast({
      id: 'dial-return:test-1',
      text: '刚拨打 张女士？',
      durationMs: 0,
      actions: [{ label: '登记通话', primary: true, onClick: onAction }],
      onDismiss,
    });
    triggerToastAction(id1, 0);
    expect(onAction).toHaveBeenCalledTimes(1);
    expect(onDismiss).not.toHaveBeenCalled();

    const id2 = pushToast({
      id: 'dial-return:test-2',
      text: '刚拨打 李先生？',
      durationMs: 0,
      onDismiss,
    });
    dismissToast(id2, true);
    expect(onDismiss).toHaveBeenCalledTimes(1);

    const id3 = pushToast({
      id: 'dial-return:test-3',
      text: '刚拨打 王先生？',
      durationMs: 0,
      onDismiss,
    });
    dismissToast(id3, false);
    expect(onDismiss).toHaveBeenCalledTimes(1);

    unsub();
  });
});
