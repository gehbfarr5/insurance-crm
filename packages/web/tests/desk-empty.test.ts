import { describe, expect, it } from 'vitest';
import { DEFAULT_FILTERS, deskEmptyState, toDeskParams } from '../src/lib/desk-filters.js';

describe('客户筛选为空时的下一步', () => {
  it('有其他匹配时只切换视图，保留关键词、排序与业务筛选', () => {
    const filters = { ...DEFAULT_FILTERS, view: 'contacted', contactFrom:'2026-11-01', contactThrough:'2026-11-02',
      gender: '女', minAge: '50', query: '示例', callFilter: 'exclude_rejected', sortBy: 'age', sortDir: 'asc' } as const;
    const { title, action } = deskEmptyState(filters, 2);
    expect(title).toBe('当前视图没有匹配的客户');
    expect(action?.label).toBe('在「全部」中查看 2 位');
    const next = { ...filters, ...action?.patch };
    expect(next).toEqual({ ...filters, view: 'all', contactFrom: undefined, contactThrough: undefined });
    expect(toDeskParams(next, 0, 50)).toMatchObject({ gender:'女', min_age:50, query:'示例', call_filter:'exclude_rejected', sort_by:'age', sort_dir:'asc' });
  });

  it('没有跨视图匹配时优先清空关键词，保留原跟进范围', () => {
    const filters = { ...DEFAULT_FILTERS, view: 'overdue', query: '示例', maxWan:'0' } as const;
    for (const all of [0, undefined]) {
      expect(deskEmptyState(filters, all).action?.patch).toEqual({ query: '' });
    }
    expect(deskEmptyState({ ...DEFAULT_FILTERS, maxWan:'0' }, 0).action?.patch).toEqual(DEFAULT_FILTERS);
  });

  it('未限制条件时不引导重复重置，单独调整排序也不会改变人数', () => {
    expect(deskEmptyState(DEFAULT_FILTERS, 0)).toEqual({ title:'暂无客户' });
    expect(deskEmptyState({ ...DEFAULT_FILTERS, query:'  ', sortBy:'age' }).action).toBeUndefined();
  });
});
