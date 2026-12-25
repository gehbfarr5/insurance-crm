import { describe, expect, it } from 'vitest';
import {
  aggregateCallStats,
  buildWechatTouchDraft,
  CALL_FILTERS,
  customerSalutation,
  defaultWechatScenario,
  INTERACTION_OUTCOMES,
} from '../index.js';

describe('L-03 shared stats and WeChat touch templates', () => {
  it('exposes messaged outcome and objective call filters', () => {
    expect(INTERACTION_OUTCOMES).toContain('messaged');
    expect(CALL_FILTERS).toContain('no_answer_2plus');
    expect(CALL_FILTERS).toContain('wechat_only');
  });

  it('computes consecutive_no_answer from newest call backward', () => {
    const stats = aggregateCallStats([
      { id: '1', customer_id: 'a', occurred_at: '2026-12-20T09:00:00Z', outcome: 'no_answer', summary: 'old miss' },
      { id: '2', customer_id: 'a', occurred_at: '2026-12-21T09:00:00Z', outcome: 'connected', summary: 'talked' },
      { id: '3', customer_id: 'a', occurred_at: '2026-12-22T09:00:00Z', outcome: 'no_answer', summary: 'miss 1' },
      { id: '4', customer_id: 'a', occurred_at: '2026-12-23T09:00:00Z', outcome: 'no_answer', summary: 'miss 2' },
      { id: '5', customer_id: 'b', occurred_at: '2026-12-22T09:00:00Z', outcome: 'no_answer', summary: 'old miss' },
      { id: '6', customer_id: 'b', occurred_at: '2026-12-23T09:00:00Z', outcome: 'connected', summary: 'latest ok' },
      { id: '7', customer_id: 'c', occurred_at: '2026-12-21T09:00:00Z', outcome: 'no_answer', summary: 'm1' },
      { id: '8', customer_id: 'c', occurred_at: '2026-12-22T09:00:00Z', outcome: 'no_answer', summary: 'm2' },
      { id: '9', customer_id: 'c', occurred_at: '2026-12-23T09:00:00Z', outcome: 'no_answer', summary: 'm3' },
    ]);

    expect(stats.get('a')?.consecutive_no_answer).toBe(2);
    expect(stats.get('a')?.call_count).toBe(4);
    expect(stats.get('b')?.consecutive_no_answer).toBe(0);
    expect(stats.get('c')?.consecutive_no_answer).toBe(3);
  });

  it('handles compound Chinese surnames and genders safely', () => {
    expect(customerSalutation('王建国', '男')).toBe('王先生，您好');
    expect(customerSalutation('李梅', '女')).toBe('李女士，您好');
    expect(customerSalutation('欧阳敏', '女')).toBe('欧阳女士，您好');
    expect(customerSalutation('司马迁', '未知')).toBe('司马老师，您好');
    expect(customerSalutation('  ')).toBe('您好');
  });

  it('builds deterministic templates without fabricating scores or leaking PII', () => {
    const missed = buildWechatTouchDraft({
      name: '示例甲',
      gender: '女',
      scenario: 'missed_call',
      consecutiveNoAnswer: 2,
    });
    expect(missed).toContain('示女士，您好');
    expect(missed).toContain('没接通');

    const invite = buildWechatTouchDraft({
      name: '示例乙',
      gender: '男',
      scenario: 'campaign_invite',
      campaign: {
        name: '健康科普茶话会',
        event_date: '2026-12-28T06:00:00.000Z',
        location: '某活动中心',
      },
    });
    expect(invite).toContain('健康科普茶话会');
    expect(invite).toContain('12月28日 14:00');
    expect(invite).toContain('某活动中心');

    const orphanService = buildWechatTouchDraft({
      name: '示例丙',
      gender: '女',
      scenario: 'service_check',
      isOrphan: true,
    });
    expect(orphanService).toContain('原有保单');

    const recap = buildWechatTouchDraft({
      name: '示例丁',
      gender: '男',
      scenario: 'post_call_recap',
      followupTitle: '发活动地址',
      followupDue: '12-27 10:00',
    });
    expect(recap).toContain('发活动地址');
    expect(recap).toContain('12-27 10:00');
  });

  it('selects sensible default scenario objectively', () => {
    expect(defaultWechatScenario({ consecutiveNoAnswer: 2 })).toBe('missed_call');
    expect(defaultWechatScenario({ lastCallOutcome: 'no_answer' })).toBe('missed_call');
    expect(defaultWechatScenario({ consecutiveNoAnswer: 0, hasActiveCampaign: true })).toBe('campaign_invite');
    expect(defaultWechatScenario({ consecutiveNoAnswer: 0, hasActiveCampaign: false })).toBe('service_check');
  });
});
