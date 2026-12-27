import type { AlertKind } from '@24hours/shared';
import type { TranslationKey, TranslationParams } from '../i18n';

export function alertText(
  alert: { kind: AlertKind; title: string; message: string },
  t: (key: TranslationKey, params?: TranslationParams) => string,
) {
  // Only translate known daemon templates. Keep user-authored titles, names
  // and summaries verbatim, including when reading older stored alerts.
  const ready = 'Ready to merge: ';
  if (alert.kind === 'merge_ready' && alert.title.startsWith(ready)) {
    const title = t('notif.readyToMergeTitle', { task: alert.title.slice(ready.length) });
    const approval = /^(Approved|Direct acceptance|Advisor review\/verification gate satisfied) by (.+?) at SHA ([a-f0-9]{8})(?: \((.+)\))?\.$/s.exec(alert.message);
    if (approval) {
      const [, kind, name, sha, summary] = approval;
      const key = kind === 'Approved' ? 'notif.approved' : kind === 'Direct acceptance' ? 'notif.direct' : 'notif.advisor';
      return { title, message: t(key, { name, sha }) + (summary ? ' ' + summary : '') };
    }
    const simple = /^Approved by (.+)\.$/s.exec(alert.message);
    if (simple) return { title, message: t('notif.approvedBy', { name: simple[1] }) };
    const requirement = /^Feedback requirement resolved(?:; adaptive merge gate satisfied)? at (?:reviewed )?SHA ([a-f0-9]{8})\.$/.exec(alert.message);
    if (requirement) return { title, message: t('notif.requirementMet', { sha: requirement[1] }) };
    const adaptive = /^Adaptive merge gate satisfied(?: via approval handoff)?(?:; approved by (.+?))? at SHA ([a-f0-9]{8})(?: \((.+)\))?\.$/s.exec(alert.message);
    if (adaptive) return { title, message: (adaptive[1]
      ? t('notif.approved', { name: adaptive[1], sha: adaptive[2] }) : t('notif.gateReady', { sha: adaptive[2] })) +
      (adaptive[3] ? ' ' + adaptive[3] : '') };
    return { title, message: alert.message };
  }
  const prefix = 'Patrol actions paused: ';
  if (alert.kind !== 'patrol_triggered' || !alert.title.startsWith(prefix)) return alert;
  return { title: t('patrols.held.title', { name: alert.title.slice(prefix.length) }), message: t('patrols.preview.held') };
}
