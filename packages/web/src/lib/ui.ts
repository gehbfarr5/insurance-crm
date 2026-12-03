export const btn = 'touch-action crm-control';
export const btnPrimary = `${btn} crm-control--primary`;
export const btnSoft = `${btn} crm-control--soft`;
export const btnGhost = `${btn} crm-control--ghost`;
export const inputCls = 'crm-field';
export const selectCls = 'crm-field';
export const chipCls = (active: boolean) => `${active ? btnSoft : btn} h-7`;

export type BadgeTone = 'neutral' | 'success' | 'warning' | 'error' | 'info';

const BADGE_TONES: Record<BadgeTone, string> = {
  neutral: 'border-[var(--card-border)] bg-[var(--secondary)] text-[color:var(--secondary-foreground)]',
  success: 'border-[var(--success-border)] bg-[var(--success-bg)] text-[color:var(--success)]',
  warning: 'border-[var(--warning-border)] bg-[var(--warning-bg)] text-[color:var(--warning)]',
  error: 'border-[var(--error-border)] bg-[var(--error-bg)] text-[color:var(--error)]',
  info: 'border-[var(--info-border)] bg-[var(--info-bg)] text-[color:var(--info)]',
};

export function badgeCls(tone: BadgeTone = 'neutral'): string {
  return `inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[13px] font-medium leading-tight whitespace-nowrap ${BADGE_TONES[tone]}`;
}
