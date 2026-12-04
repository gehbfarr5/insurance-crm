import { Loader2, Send, SendHorizontal } from 'lucide-react';

export function AgentSendButton({
  variant = 'hero',
  ready,
  busy = false,
  disabled = false,
  title = '发送 (Enter)',
  ariaLabel = '发送',
  onClick,
}: {
  variant?: 'hero' | 'docked';
  ready: boolean;
  busy?: boolean;
  disabled?: boolean;
  title?: string;
  ariaLabel?: string;
  onClick?: () => void;
}) {
  const isHero = variant === 'hero';
  return (
    <button
      type={onClick ? 'button' : 'submit'}
      className={`ac-send-btn ${isHero ? 'ac-send-btn--hero' : 'ac-send-btn--docked'}`}
      data-send="true"
      data-hero={isHero ? 'true' : undefined}
      data-ready={ready ? 'true' : 'false'}
      disabled={disabled || busy}
      title={title}
      aria-label={ariaLabel}
      onClick={onClick}
    >
      {busy ? (
        <Loader2 size={isHero ? 15 : 14} strokeWidth={2} className="animate-spin" aria-hidden="true" />
      ) : isHero ? (
        <Send size={15} strokeWidth={2} aria-hidden="true" />
      ) : (
        <SendHorizontal size={14} strokeWidth={2} aria-hidden="true" />
      )}
    </button>
  );
}
