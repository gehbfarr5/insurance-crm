import { describe, expect, it } from 'vitest';
import { campaignFactBlock, campaignPhase, isNextCampaign } from '../campaign-time.js';

describe('attendance and review windows in Shanghai', () => {
  const event = {id:'a', status:'active', event_date:'2026-12-26T14:00:00+08:00'} as const;
  const before = Date.parse('2026-12-25T15:59:59.999Z');
  const start = Date.parse(event.event_date);

  it('distinguishes midnight, early check-in, opening and historical records', () => {
    expect(campaignPhase(event,before)).toBe('upcoming');
    expect(campaignFactBlock(event,'attended',before)).toBeTruthy();
    expect(campaignPhase(event,before+1)).toBe('arrival');
    expect(campaignFactBlock(event,'attended',before+1)).toBeNull();
    for (const fact of ['not_attended','review'] as const) {
      expect(campaignFactBlock(event,fact,start-1)).toBeTruthy();
      expect(campaignFactBlock(event,fact,start)).toBeNull();
    }
    expect(campaignPhase(event,start+86400_000)).toBe('past');
    expect(campaignFactBlock({...event,status:'completed'},'review',start+86400_000)).toBeNull();
    for (const status of ['draft','cancelled','archived'] as const) {
      expect(campaignFactBlock({...event,status},'attended',start)).toBeTruthy();
      expect(campaignFactBlock({...event,status},'review',start)).toBeTruthy();
    }
    expect(campaignFactBlock({...event,event_date:null},'review',start)).toBeTruthy();
  });

  it('only offers a different scheduled, future, later campaign', () => {
    const next = {...event,id:'b',event_date:'2026-12-27T14:00:00+08:00'};
    expect(isNextCampaign(event,next,start)).toBe(true);
    for(const target of [event,{...event,id:'b'},{...next,status:'archived' as const},
      {...next,event_date:null},{...next,event_date:'2026-11-28T15:00:00+08:00'}]) {
      expect(isNextCampaign(event,target,before)).toBe(false);
    }
    expect(isNextCampaign(event,next,Date.parse(next.event_date))).toBe(false);
  });
});
