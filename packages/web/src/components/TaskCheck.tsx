// Adapted from Bencho Checklist. Copyright (c) 2026 Lorenzo Cabra.
// MIT license distributed in public/licenses/bencho-checklist.txt.
interface TaskCheckProps {
  done: boolean;
  disabled: boolean;
  label: string;
  onComplete: () => void;
}

export function TaskCheck({ done, disabled, label, onComplete }: TaskCheckProps) {
  return (
    <button
      type="button"
      className="crm-task-check"
      aria-label={label}
      aria-pressed={done}
      disabled={disabled || done}
      onClick={onComplete}
    >
      <span className="crm-task-box" aria-hidden="true">
        <span className="crm-task-fill" />
        <svg viewBox="0 0 24 24">
          <path
            d="M6 12.4 L10.3 16.7 L18 7.6"
            pathLength={1}
            strokeDasharray={1}
            strokeDashoffset={done ? 0 : 1}
          />
        </svg>
      </span>
    </button>
  );
}
