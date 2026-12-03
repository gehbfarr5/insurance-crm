import { AnimatePresence, motion } from 'motion/react';

/** Restrained productivity easing curve: crisp deceleration, zero bounce. */
const EASE_OUT = [0.2, 0, 0, 1] as const;

export function Segmented<T extends string>({
  value,
  options,
  onChange,
  label,
}: {
  value: T;
  options: ReadonlyArray<{ value: T; label: string; count?: number }>;
  onChange: (v: T) => void;
  label: string;
}) {
  return (
    <div
      role="radiogroup"
      aria-label={label}
      className="crm-segmented"
      onKeyDown={event => {
        const step = event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? -1 : 1;
        const current = options.findIndex(option => option.value === value);
        const next = event.key === 'Home' ? 0 : event.key === 'End' ? options.length - 1
          : (current + step + options.length) % options.length;
        const option = options[next];
        if (!option || !['Home', 'End', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) return;
        event.preventDefault();
        onChange(option.value);
        event.currentTarget.querySelectorAll('button')[next]?.focus();
      }}
    >
      {options.map(option => (
        <button
          key={option.value}
          type="button"
          role="radio"
          aria-checked={option.value === value}
          tabIndex={option.value === value ? 0 : -1}
          onClick={() => onChange(option.value)}
          className="crm-choice"
        >
          {option.label}
          {option.count !== undefined && <span className="tnum">{option.count}</span>}
        </button>
      ))}
    </div>
  );
}

/** Calm numeric update without bouncy slot-machine overshoots. */
export function RollingNumber({ value }: { value: number }) {
  return (
    <span className="tnum relative inline-flex items-center align-middle">
      <AnimatePresence mode="popLayout" initial={false}>
        <motion.span
          key={value}
          initial={{ y: 3, opacity: 0.45 }}
          animate={{ y: 0, opacity: 1 }}
          exit={{ y: -3, opacity: 0 }}
          transition={{ duration: 0.14, ease: EASE_OUT }}
          className="inline-block"
        >
          {value}
        </motion.span>
      </AnimatePresence>
    </span>
  );
}
