import { createContext, useContext } from 'react';
import { ArrowLeft } from 'lucide-react';
import { useI18n } from '../../i18n';

export interface InboxPosition {
  workspaceId: string;
  itemId: string;
  planId?: string;
  query: string;
  scope: string;
  index: number;
  scrollTop: number;
}

export const InboxReturnContext = createContext<{
  position: InboxPosition;
  open: () => void;
  dismiss: () => void;
} | null>(null);

export function BackToInbox({ workspaceId, itemId, beforeLeave, onLeave }: {
  workspaceId: string;
  itemId: string;
  beforeLeave?: () => void;
  onLeave?: (open: () => void) => void;
}) {
  const back = useContext(InboxReturnContext);
  const { t } = useI18n();
  if (back?.position.workspaceId !== workspaceId || back.position.itemId !== itemId) return null;
  return (
    <button type="button" data-testid="back-to-inbox" title={t('inbox.back')} aria-label={t('inbox.back')}
      onPointerDown={beforeLeave}
      onClick={event => {
        event.stopPropagation();
        if (onLeave) onLeave(back.open);
        else back.open();
      }}
      className="focus-ring inline-flex min-h-6 shrink-0 items-center gap-1 rounded-md px-1 text-[0.6875rem] font-medium text-[var(--accent-fg)] hover:bg-[var(--accent-soft)]">
      <ArrowLeft className="size-3.5" aria-hidden />
      <span className="hidden @[30rem]:inline">{t('inbox.short')}</span>
    </button>
  );
}
