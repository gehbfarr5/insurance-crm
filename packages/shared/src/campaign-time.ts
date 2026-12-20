import type { Campaign } from './schemas.js';

type Schedule = Pick<Campaign, 'event_date' | 'status'>;
export type CampaignFact = 'attended' | 'not_attended' | 'review';
const dayInShanghai = (ms: number) => Math.floor((ms + 8 * 3600_000) / 86400_000);

// Early arrivals may check in on the local day. CRM campaigns have no end
// time, so neither the phase label nor the server guesses when they ended.
export function campaignPhase(event: Schedule, now = Date.now()) {
  const start = Date.parse(event.event_date ?? '');
  if (!Number.isFinite(start)) return 'unscheduled';
  if (dayInShanghai(start) < dayInShanghai(now)) return 'past';
  if (now >= start) return 'started';
  return dayInShanghai(start) === dayInShanghai(now) ? 'arrival' : 'upcoming';
}

export function campaignFactBlock(event: Schedule, fact: CampaignFact, now = Date.now()): string | null {
  if (event.status === 'cancelled' || event.status === 'archived') return '场次已取消或归档，不能登记出席或会后沟通';
  if (event.status === 'draft') return '请先确认场次并结束草稿状态';
  const phase = campaignPhase(event, now);
  if (phase === 'unscheduled') return '请先在编辑场次中补全开场时间';
  if (phase === 'upcoming') return '尚未到活动当天，可先编辑邀约、记录会前沟通或退出本场';
  if (phase === 'arrival' && fact !== 'attended') return '现在可登记现场早到，开场后才能登记未到场和会后沟通';
  return null;
}

export function isNextCampaign(source: Pick<Campaign, 'id' | 'event_date'>,
  target: Schedule & Pick<Campaign, 'id'>, now = Date.now()) {
  const start = Date.parse(target.event_date ?? '');
  return source.id !== target.id && (target.status === 'active' || target.status === 'draft')
    && start > now && start > Date.parse(source.event_date ?? '');
}
