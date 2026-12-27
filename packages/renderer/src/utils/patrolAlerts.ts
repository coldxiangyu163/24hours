import type { AlertKind } from '@24hours/shared';
import type { TranslationKey, TranslationParams } from '../i18n';

export function patrolAlertText(
  alert: { kind: AlertKind; title: string; message: string },
  t: (key: TranslationKey, params?: TranslationParams) => string,
) {
  const prefix = 'Patrol actions paused: ';
  if (alert.kind !== 'patrol_triggered' || !alert.title.startsWith(prefix)) return alert;
  return { title: t('patrols.held.title', { name: alert.title.slice(prefix.length) }), message: t('patrols.preview.held') };
}
