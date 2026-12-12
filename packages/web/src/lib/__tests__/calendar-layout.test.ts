import type { CalendarEntry } from '@insurance-crm/shared';
import { describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { WorkCalendar } from '../../components/WorkCalendar.js';
import { calendarDays, calendarPeriod, calendarTotals, positionCalendarEvents } from '../calendar-layout.js';
import { dayOffset } from '../today-date.js';

const monday = '2026-12-14';
const week = Array.from({length:7},(_,i)=>dayOffset(monday,i));
function event(id:string,start:string,end:string,patch:Partial<CalendarEntry>={}):CalendarEntry {
  return {id,uid:id,calendar_id:'test',etag:null,start,end,title:'会议',location:'',description:'',
    status:'confirmed',all_day:false,editable:false,...patch};
}
function slot(id:string,start:string,end:string) {
  return event(id,monday+'T'+start+':00+08:00',monday+'T'+end+':00+08:00');
}
describe('工作日历',()=>{
  const noop = () => {};
  const props = {anchor:monday,direction:0,readOnly:false,dayAgenda:null,status:'暂未更新',select:noop,onOpen:noop,
    onMode:noop,onCampaign:noop};
  it('renders seven time lanes and a live time marker with cancellations kept off the axis',()=>{
    vi.useFakeTimers({toFake:['Date']});
    try {
      vi.setSystemTime(new Date('2026-12-14T13:46:00+08:00'));
      const events=[slot('a','09:00','10:00'),slot('b','09:30','11:00'),
        {...slot('c','10:00','10:30'),status:'cancelled'},event('all',monday,week[1],{all_day:true})];
      const html=renderToStaticMarkup(createElement(WorkCalendar,{...props,mode:'周',days:week,live:true,events}));
      expect(html.match(/class="wc-lane"/g)).toHaveLength(7);
      expect(html.match(/class="wc-block"/g)).toHaveLength(2);
      expect(html).toContain('当前时间 13:46');
      expect(html).toContain('已取消 1 项');
      expect(html).toContain('当天议程');
    } finally { vi.useRealTimers(); }
  });
  it('renders the seven-column month and no false empty confirmation for an offline calendar',()=>{
    const days=Array.from({length:42},(_,i)=>dayOffset('2026-11-30',i));
    const html=renderToStaticMarkup(createElement(WorkCalendar,{...props,mode:'月',days,live:false,events:[]}));
    expect(html.match(/class="wc-weekday"/g)).toHaveLength(7);
    expect(html.match(/class="wc-cell"/g)).toHaveLength(35);
    expect(html).toContain('空档待核实');
    expect(html).not.toContain('当天没有已约日程');
    expect(html).not.toContain('本月共');
  });
  it('splits at Shanghai midnight without changing the original recurrence or duplicating the total',()=>{
    const crossing = event('a','2026-12-14T15:00:00Z','2026-12-14T17:30:00Z',{recurrence_id:'14'});
    const repeat = {...slot('a','11:00','11:30'),recurrence_id:'15'};
    const days = calendarDays(week,[crossing,crossing,repeat]);
    expect(days[0].rows[1]).toMatchObject({start:1380,end:1440,label:'23:00–次日'});
    expect(days[1].rows[0]).toMatchObject({start:0,end:90,label:'前日续–01:30'});
    expect(days[1].rows[0].event).toBe(crossing);
    expect(calendarTotals(days)).toEqual({scheduled:2,cancelled:0});
  });
  it('keeps all-day and cancelled events off the timeline and excludes the ending date',()=>{
    const all = event('all','2026-12-12','2026-12-16',{all_day:true});
    const cancelled = {...slot('other','09:00','09:30'),status:'cancelled'};
    const days = calendarDays(week,[cancelled,all]);
    expect(days.map(d=>d.rows.length)).toEqual([2,1,0,0,0,0,0]);
    expect(positionCalendarEvents(days[0].rows)).toHaveLength(0);
    expect(calendarTotals(days)).toEqual({scheduled:1,cancelled:1});
    expect(calendarTotals(days,'2027-01')).toEqual({scheduled:0,cancelled:0});
  });
  it('recycles free columns transitively and restores full width at touching boundaries',()=>{
    const [day] = calendarDays(week,[slot('a','09:00','10:00'),slot('b','09:30','11:00'),
      slot('c','10:00','10:30'),slot('d','10:15','10:30'),slot('e','11:00','11:30')]);
    const blocks = positionCalendarEvents(day.rows);
    expect(blocks.map(b=>[b.column,b.columns])).toEqual([[0,3],[1,3],[0,3],[2,3],[0,1]]);
    expect(blocks[0].top).toBe(37.5);
    expect(blocks[0].bottom).toBeCloseTo(58.3333);
  });
  it('clips multi-day events and excludes out-of-range and malformed times',()=>{
    const days = calendarDays(week,[event('a','2026-12-13T16:00:00Z','2026-12-20T16:00:00Z'),
      event('b','2026-12-20T16:00:00Z','2026-12-20T17:00:00Z'),slot('invalid','12:00','11:00')]);
    expect(days.every(d=>d.rows.length===1)).toBe(true);
    expect(calendarTotals(days)).toEqual({scheduled:1,cancelled:0});
  });
  it('moves the anchor through leap months, year transitions and five rapid weekly steps',()=>{
    expect(calendarPeriod('2024-01-31','月',1)).toBe('2024-02-29');
    expect(calendarPeriod('2026-03-31','月',-1)).toBe('2026-02-28');
    expect(calendarPeriod('2026-12-15','月',1)).toBe('2027-01-15');
    expect(calendarPeriod('2026-12-31','日',1)).toBe('2027-01-01');
    let day=monday;
    for(let i=0;i<5;i++) day=calendarPeriod(day,'周',1);
    expect(day).toBe('2027-01-18');
  });
});
