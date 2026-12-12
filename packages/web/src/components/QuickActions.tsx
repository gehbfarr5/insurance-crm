import {btn, btnSoft} from '../lib/ui.js';

export type QuickOutcome = 'no_answer' | 'rejected' | 'invited';

function QuickButton({
  label,
  tone,
  onClick,
}: {
  label: string;
  tone: 'ghost' | 'danger' | 'primary';
  onClick: () => void;
}) {
  const cls = tone === 'primary' ? btnSoft : tone === 'danger'
    ? `${btn} hover:border-[var(--error-border)] hover:bg-[var(--error-bg)] hover:text-[color:var(--error)]`
    : btn;
  return (
    <button
      type="button"
      onClick={(e) => {
        e.stopPropagation();
        onClick();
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
      <QuickButton label="未接" tone="ghost" onClick={() => onQuick('no_answer')} />
      <QuickButton label="拒绝本次" tone="danger" onClick={() => onQuick('rejected')} />
      <QuickButton label="已邀约" tone="primary" onClick={() => onQuick('invited')} />
    </div>
  );
}
