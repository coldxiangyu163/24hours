import { useEffectEvent, useLayoutEffect } from 'react';
import { useAppStore } from '../../store/appStore';

export function useSettingsDraftGuard(dirty: boolean, discard: () => void) {
  const discardDraft = useEffectEvent(discard);
  useLayoutEffect(() => {
    if (!dirty) return;
    const { setSettingsGuardrailsDirty } = useAppStore.getState();
    setSettingsGuardrailsDirty(true);
    // Reset before the pending action opens another editor in the same section.
    const unsubscribe = useAppStore.subscribe((state, previous) => {
      if (state.guardrailsDiscardSeq !== previous.guardrailsDiscardSeq) discardDraft();
    });
    return () => {
      unsubscribe();
      setSettingsGuardrailsDirty(false);
    };
  }, [dirty]);
}
