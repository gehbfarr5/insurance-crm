import { describe, expect, it, afterEach, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { type DeskCustomer, EMPTY_CALL_STATS, CustomerSchema } from '@insurance-crm/shared';
import { DeskTable, DialLink } from '../src/components/DeskTable.js';
import { DeskCardList } from '../src/components/DeskCardList.js';
import { directDial, nextRow, readAnchorPosition, rememberAnchor, rowState } from '../src/lib/desk-progress.js';
import { DEFAULT_FILTERS } from '../src/lib/desk-filters.js';

const row=(position:number,review?:DeskCustomer['phone_review']):DeskCustomer=>({
  ...CustomerSchema.parse({id:crypto.randomUUID(),name:'演示'+position,primary_phone:'13800000'+String(position).padStart(3,'0'),
    created_at:'2026-12-11T15:00:00Z',updated_at:'2026-12-11T15:00:00Z'}),
  ...EMPTY_CALL_STATS,age:null,id_no:null,original_position:position,phone_review:review,
});

afterEach(()=>vi.unstubAllGlobals());

it('名单将拟预约草稿与已有待办的时间分开标注',()=>{
  const person={...row(3),next_action_at:'2026-12-18T06:10:00Z'};
  const html=renderToStaticMarkup(<DeskCardList items={[person]} anchor={null} states={new Map([[person.id,'拟预约']])}
    unavailable={[]} onContinue={vi.fn()} loading={false} onOpen={vi.fn()} onQuick={vi.fn()} onDial={vi.fn(()=>false)}/>);
  expect(html).toContain('有预约草稿');
  expect(html).toContain('已有待办 · <span class="whitespace-nowrap">2026-12-18 14:10</span>');
  expect(html).toMatch(/aria-describedby="[^"]+-status [^"]+-plan"/);
});

describe('T12 · 固定名单的复核与占位',()=>{
  it.each(['changed','unknown'] as const)('用户核对 %s 号码前不会进入拨号流程',review=>{
    const customer=row(39,review);
    const confirm=vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true);
    vi.stubGlobal('window',{confirm});
    const onDial=vi.fn(()=>false);
    const button=DialLink({customer,onDial});
    expect(button.type).toBe('button');
    expect(button.props.href).toBeUndefined();
    const e={stopPropagation:vi.fn()};
    button.props.onClick(e);
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining(customer.primary_phone!));
    expect(onDial).not.toHaveBeenCalled();
    button.props.onClick(e);
    expect(onDial).toHaveBeenCalledTimes(1);
    expect(onDial).toHaveBeenCalledWith(customer);
    expect(directDial(customer)).toBe(false);
    expect(rowState(customer,{},[])).toBe('待核号');
    const paused={...customer,tags:['仅微信']};
    expect(DialLink({customer:paused,onDial}).props.onClick).toBeUndefined();
    expect(rowState(paused,{},[])).toBe('不可拨');
  });

  it('实时筛选移除已拨行、排序把第 50 位移至页首时不倒回首行',()=>{
    const old=Array.from({length:50},(_,i)=>row(i+1));
    const last=old[49]!, first=old[0]!, second=old[1]!;
    const moved=[last,...old.slice(0,49)];
    expect(nextRow(moved,last.id,{},[],{index:49,previousId:old[48]!.id})).toBeNull();
    expect(nextRow(old.slice(1),first.id,{},[],{index:0,nextId:second.id})).toBe(second);
    expect(nextRow(old.slice(1),first.id,{},[],{index:0})).toBe(second);
    expect(nextRow([row(1),row(3,'changed'),row(4)],'archived',{},[],{index:1,originalPosition:2})?.original_position).toBe(4);
    expect(nextRow([first,{...second,tags:['暂停电话']},last],first.id,{},[],{index:0,nextId:second.id})).toBe(last);
  });

  it('表格和列表同序呈现归档客户，归档占位可重新定位，连续处理跳过改号',()=>{
    vi.stubGlobal('localStorage',{getItem:()=>null});
    const before=row(37), changed=row(39,'changed'), next=row(40);
    const items=[before,changed,next];
    const props={items,unavailable:[38],onContinue:vi.fn(),anchor:null,states:new Map(),loading:false,
      onDial:vi.fn(()=>false),onOpen:vi.fn(),onQuick:vi.fn()};
    for(const markup of [
      renderToStaticMarkup(<DeskCardList {...props}/>),
      renderToStaticMarkup(<DeskTable {...props} scrollRef={null} hidden={[]} onChangeStage={vi.fn()}/>),
    ]) {
      const gap=markup.indexOf('data-unavailable-position="38"');
      expect(gap).toBeGreaterThan(markup.indexOf('演示37'));
      expect(gap).toBeLessThan(markup.indexOf('演示39'));
      expect(markup).toContain('跳到下一位');
      expect(markup).toContain('改号核对');
      expect(markup).not.toContain('tel:');
      expect(markup).not.toContain(changed.primary_phone);
    }
    expect(nextRow(items,before.id,{},[])).toEqual(next);
    const memory=new Map<string,string>();
    vi.stubGlobal('sessionStorage',{setItem:(k:string,v:string)=>memory.set(k,v),getItem:(k:string)=>memory.get(k)});
    const location={filters:DEFAULT_FILTERS,offset:0,screening:{id:crypto.randomUUID(),name:'演示批次'}};
    const archived=row(38);
    rememberAnchor(location,archived.id,archived.original_position);
    expect(readAnchorPosition(location,archived.id)).toBe(38);
    expect(readAnchorPosition(location,before.id)).toBeUndefined();
    expect(readAnchorPosition({...location,offset:50},archived.id)).toBeUndefined();
  });
});
