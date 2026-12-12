import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { api } from '../src/api.js';
import { DEFAULT_FILTERS } from '../src/lib/desk-filters.js';
import { useCallQueue } from '../src/lib/useCallQueue.js';
import { useWorkspaceNavigation, type WorkspaceRoute } from '../src/lib/workspace-navigation.js';

vi.mock('../src/api.js', () => ({ api: { getCustomer360: vi.fn() } }));
vi.mock('../src/lib/toast-bus.js', () => ({ pushToast: vi.fn(), dismissToast: vi.fn() }));
afterEach(() => { vi.unstubAllGlobals(); vi.resetAllMocks(); });

const a = { id: 'a', name: '模拟甲', phone: '10000000001' };
const b = { id: 'b', name: '模拟乙', phone: '10000000002' };
const list = { filters: DEFAULT_FILTERS, offset: 0, screening: null };
const initial = { page: 'desk', list, customerId: a.id } as const;
type Result = Awaited<ReturnType<typeof api.getCustomer360>>;
function lookup(person = a, changes = {}) {
  let finish!: () => void;
  vi.mocked(api.getCustomer360).mockReturnValueOnce(new Promise<Result>(resolve => {
    finish = () => resolve({ customer: { ...person, primary_phone: person.phone,
      status: 'active', tags: [], ...changes } } as unknown as Result);
  }));
  return async () => { finish(); await new Promise(resolve => setTimeout(resolve, 0)); };
}

function harness() {
  const dialed: string[] = [];
  const storage = { setItem: vi.fn(), getItem: () => null };
  vi.stubGlobal('sessionStorage', storage);
  vi.stubGlobal('window', { history: { state: { crmWorkspaceEntry: 'same-entry' }, pushState: vi.fn() },
    location: { set href(value: string) { dialed.push(value); } } });
  vi.stubGlobal('document', { visibilityState: 'visible' });
  let queue!: ReturnType<typeof useCallQueue>;
  let nav!: ReturnType<typeof useWorkspaceNavigation>;
  function Probe() {
    queue = useCallQueue();
    nav = useWorkspaceNavigation(initial, queue.cancelDial);
    return null;
  }
  renderToStaticMarkup(<Probe />);
  return { queue, nav, dialed, storage };
}

describe('查号与工作区同步失效 · 仅模拟系统拨号', () => {
  it('甲慢乙快，旧响应即使不理会取消也不能建草稿或拨号', async () => {
    const { queue, nav, dialed, storage } = harness();
    const doneA = lookup(), doneB = lookup(b);
    queue.dial(a, list);
    nav.replace({ ...initial, customerId: b.id });
    queue.dial(b, list);
    await doneB(); await doneA();
    expect(dialed).toEqual(['tel:' + b.phone]);
    expect(storage.setItem).toHaveBeenCalledTimes(1);
    expect(JSON.parse(storage.setItem.mock.calls[0]![1])[0].person).toEqual(b);
  });
  const routes: WorkspaceRoute[] = [
    { ...initial, customerId: b.id },
    { ...initial, list: { ...list, screening: { id: 'second', name: '第二批' } } },
    { ...initial, list: { ...list, filters: { ...DEFAULT_FILTERS, query: '乙' } } },
    { page: 'assistant' },
  ];
  it.each(routes.map(route => [route] as const))('切换并返回仍拦截 %j', async route => {
    const { queue, nav, dialed, storage } = harness();
    const done = lookup();
    queue.dial(a, list); nav.replace(route); nav.replace(initial);
    await done();
    expect(dialed).toEqual([]);
    expect(storage.setItem).not.toHaveBeenCalled();
  });
  it('名单上连续点不同客户，最后一位有效，同人连点不重拨', async () => {
    const { queue, dialed } = harness();
    const first = lookup(), last = lookup(b);
    queue.dial(a, list); queue.dial(b, list); queue.dial(b, list);
    await first(); await last();
    expect(api.getCustomer360).toHaveBeenCalledTimes(2);
    expect(dialed).toEqual(['tel:' + b.phone]);
  });
  it.each([{ id: b.id }, { primary_phone: b.phone }, { tags: ['禁止联系'] }, { tags: ['仅微信'] },
    { status: 'archived' }])('回读客户变动后拦截 %j', async changes => {
    const { queue, dialed, storage } = harness();
    const done = lookup(a, changes); queue.dial(a, list); await done();
    expect(dialed).toEqual([]);
    expect(storage.setItem).not.toHaveBeenCalled();
  });
});
