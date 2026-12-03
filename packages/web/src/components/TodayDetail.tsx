import { useEffect, useId, useRef, useState, type MouseEvent, type ReactNode } from 'react';
import { X } from 'lucide-react';
import { useDialogControl } from '../lib/dialog.js';

export function TodayDetail({ title, children, onClose, trigger, pointer }: {
  title: string;
  children: ReactNode;
  onClose: () => void;
  trigger: HTMLElement | null;
  pointer: boolean;
}) {
  const titleId = useId();
  const { ref, close } = useDialogControl(true, onClose, false, true);
  const originalTrigger = useRef(trigger);
  const [animate] = useState(pointer);
  const exit = useRef<Animation | null>(null);

  useEffect(() => () => {
    exit.current?.cancel();
    const target = originalTrigger.current;
    requestAnimationFrame(() => {
      if (target?.isConnected && target.getClientRects().length && !document.querySelector('dialog[open]')) {
        target.focus({ preventScroll: true });
      }
    });
  }, []);

  function pressClose(event: MouseEvent<HTMLButtonElement>) {
    const dialog = ref.current;
    if (!dialog || typeof dialog.animate !== 'function' || event.detail === 0 ||
      matchMedia('(prefers-reduced-motion: reduce)').matches) {
      close();
      return;
    }
    if (exit.current) return;
    const style = getComputedStyle(dialog);
    const animation = dialog.animate([
      { opacity: style.opacity, transform: style.transform },
      { opacity: 0, transform: style.getPropertyValue('--today-displacement').trim() },
    ], { duration: 130, easing: style.getPropertyValue('--ui-ease').trim(), fill: 'forwards' });
    exit.current = animation;
    void animation.finished.then(close, () => { /* Cancelled when keyboard navigation removes the detail. */ });
  }

  return <dialog ref={ref} className="today-detail" aria-labelledby={titleId} data-pointer={animate || undefined}>
    <div className="today-detail-shell">
      <header>
        <h2 id={titleId}>{title}</h2>
        <button className="crm-control crm-control--ghost crm-control--icon" aria-label="关闭详情" onClick={pressClose}>
          <X size={19} absoluteStrokeWidth aria-hidden="true" />
        </button>
      </header>
      <div className="today-detail-content">{children}</div>
    </div>
  </dialog>;
}
