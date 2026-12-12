import {btn, btnSoft} from '../lib/ui.js';

export type QuickOutcome = 'no_answer' | 'rejected' | 'invited';

function QuickButton({
  outcome,
  label,
  tone,
  onClick,
}: {
  outcome: QuickOutcome;
  label: string;
  tone: 'ghost' | 'danger' | 'primary';
  onClick: (outcome: QuickOutcome) => void;
}) {
  const cls = tone === 'primary' ? btnSoft : tone === 'danger'
    ? `${btn} hover:border-[var(--error-border)] hover:bg-[var(--error-bg)] hover:text-[color:var(--error)]`
    : btn;
  return (
    <button
      type="button"
      data-outcome={outcome}
      onClick={(e) => {
        e.stopPropagation();
        onClick(outcome);
      }}
      className={`${cls} h-7 shrink-0 px-2`}
    >
      {label}
    </button>
  );
}

export function QuickActions({ onQuick }: { onQuick: (o: QuickOutcome) => void }) {
  return (
    <div className="flex items-center gap-1">
      <QuickButton outcome="no_answer" label="未接" tone="ghost" onClick={onQuick} />
      <QuickButton outcome="rejected" label="拒绝本次" tone="danger" onClick={onQuick} />
      <QuickButton outcome="invited" label="已邀约" tone="primary" onClick={onQuick} />
    </div>
  );
}
