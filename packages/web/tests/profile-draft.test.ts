import { describe, expect, it, vi } from 'vitest';
import { ProfileDraft } from '../src/lib/profile-draft.js';

describe('客户档案内的跟进和原通话草稿', () => {
  function workspace() {
    const drafts = new Map<string, ProfileDraft>();
    const open = (id: string) => drafts.get(id) ?? new ProfileDraft(drafts, id);
    return { drafts, open };
  }

  it('切换档案不会混用正文，删除最后一项时释放工作区的草稿提示', () => {
    const { drafts, open } = workspace();
    const a = open('a');
    a.edit('note', '', 'visit');
    expect(drafts.size).toBe(0);
    a.edit('note', '甲客户回访', 'visit');
    a.edit('call:one', '原通话补充');
    open('b').edit('note', '乙客户的沟通');
    expect(open('a').snapshot().get('note')).toEqual({ text: '甲客户回访', kind: 'visit' });
    expect(open('b').snapshot().has('call:one')).toBe(false);
    a.edit('note', '', 'visit');
    expect(drafts.has('a')).toBe(true);
    a.edit('call:one', '');
    expect([...drafts.keys()]).toEqual(['b']);
  });

  it.each(['note', 'call:first'] as const)('%s 重回客户时收到迟到的回执，重试使用同一请求号', key => {
    const { drafts, open } = workspace();
    const a = open('a');
    a.edit(key, '第一项');
    const first = a.begin(key)!;
    expect(first.requestId).toBeTruthy();
    const reopened = open('a');
    expect(reopened.begin(key)).toBeUndefined();
    const refresh = vi.fn();
    const unsubscribe = reopened.subscribe(refresh);
    a.finish(key, first, 'uncertain');
    expect(refresh).toHaveBeenCalledOnce();
    reopened.edit(key, '不应覆盖');
    const retry = reopened.begin(key)!;
    expect(retry).toMatchObject({ requestId: first.requestId, text: '第一项', sending: true });
    a.finish(key, first, 'saved');
    expect(reopened.snapshot().get(key)).toBe(retry);
    unsubscribe();
    reopened.finish(key, retry, 'rejected');
    reopened.edit(key, '禁止覆盖未核对内容');
    const afterRateLimit = reopened.begin(key)!;
    expect(afterRateLimit).toMatchObject({ requestId: first.requestId, text: '第一项' });
    reopened.finish(key, afterRateLimit, 'saved');
    expect(drafts.size).toBe(0);
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it('明确拒绝后可更正再提交，不影响另一通的原编号', () => {
    const { open } = workspace();
    const draft = open('a');
    draft.edit('call:first', '上午的通话');
    draft.edit('call:second', '下午的通话');
    const a = draft.begin('call:first')!;
    draft.finish('call:first', a, 'uncertain');
    const b = draft.begin('call:second')!;
    draft.finish('call:second', b, 'rejected');
    draft.edit('call:second', '更正下午的通话');
    const corrected = draft.begin('call:second')!;
    expect(corrected.requestId).not.toBe(b.requestId);
    expect(corrected.text).toBe('更正下午的通话');
    expect(draft.snapshot().get('call:first')).toMatchObject({ requestId: a.requestId, text: '上午的通话' });
  });
});
