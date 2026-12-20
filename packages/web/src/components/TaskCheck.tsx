// Adapted from Bencho Checklist. Copyright (c) 2026 Lorenzo Cabra.
// MIT license distributed in public/licenses/bencho-checklist.txt.
import { LockKeyhole } from 'lucide-react';

interface TaskCheckProps {
  locked?: string;
  done: boolean;
  disabled: boolean;
  label: string;
  native?: boolean;
  onToggle: () => void;
}

export function TaskCheck({ done, disabled, label, native, onToggle, locked }: TaskCheckProps) {
  if (locked) return <span className="crm-task-lock" title={locked} role="img" aria-label={locked+' · '+label}>
    <LockKeyhole size={16} aria-hidden />
  </span>;
  const action=native
    ? (done?'预览恢复原提醒':'预览完成原提醒')
    : (done?'恢复为未完成':'完成 CRM 待办');
  return (
    <button
      type="button"
      className="crm-task-check"
      title={action}
      aria-label={action+' · '+label}
      aria-pressed={done}
      disabled={disabled}
      onClick={onToggle}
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
