import type { IntakeResult, PlanStep } from '@24hours/shared';
import { useI18n } from '../../i18n';
import { amber, small } from './styles';

export function StepDetails({ result, step }: { result: IntakeResult; step: Omit<PlanStep, 'dependsOn'> }) {
  const { t } = useI18n();
  const member = (id: string) => {
    const pane = result.participants?.find(p => p.id === id);
    if (!pane) return id;
    const duplicate = result.participants?.some(other => other.id !== id && other.name === pane.name);
    return <span title={id}><span className="font-medium text-[var(--text-primary)]">{pane.name}</span>
      <span className={small}>{' · '}{[pane.adapterId, pane.model, duplicate ? id : undefined].filter(Boolean).join(' · ')}</span>
    </span>;
  };
  return <>
    <dl className="grid grid-cols-[min(5.5rem,28%)_minmax(0,1fr)] items-baseline gap-x-3 gap-y-2 @max-[18rem]:grid-cols-1 @max-[18rem]:gap-y-0.5 @max-[18rem]:[&>dd+dt]:mt-1.5">
      <dt className={small}>{t('order.owner')}</dt><dd>{member(step.developerPaneId)}</dd>
      <dt className={small}>{t('order.review')}</dt><dd>{step.reviewerPaneIds.map(id => <p key={id}>{member(id)}</p>)}</dd>
      {step.advisorPaneId && <><dt className={small}>{t('order.synthesis')}</dt><dd>{member(step.advisorPaneId)}</dd></>}
      <dt className={small}>{t('order.files')}</dt><dd>{step.allowedPaths.map(path => <code className="block" key={path}>{path}</code>)}</dd>
    </dl>
    <div className="space-y-1.5 border-t border-[var(--border-subtle)] pt-2">
      <h4 className={small}>{t('order.criteria')}</h4>
      {step.acceptance.map(c => <div key={c.id}>
        <p>{c.description}</p>
        <p className={small}>{result.checks?.find(check => check.id === c.checkId)?.name ?? t('order.intake.checks')} · <code>{c.checkId}</code></p>
        {c.metric && <div className="mt-1.5 space-y-1 rounded-md bg-[var(--bg-surface)] p-2">
          <p className="font-medium text-[var(--text-primary)]"><code>{c.metric.key}</code> {c.metric.comparison === 'at_most' ? '≤' : '≥'} {c.metric.target} {c.metric.unit}</p>
          <p className={small}>{t('order.metric.controls')}</p>
          {c.metric.testFiles.map(file => {
            const item = result.controls?.find(entry => entry.orderId === step.externalId && entry.criterionId === c.id && entry.path === file);
            return <div key={file} className="flex flex-wrap items-baseline justify-between gap-x-2">
              <code>{file}</code>
              {item?.blob ? <code className={small} title={item.blob}>{item.blob.slice(0, 8)}</code>
                : <span className={amber}>{t(item ? 'order.criterion.atStart' : 'order.criterion.notChecked')}</span>}
            </div>;
          })}
        </div>}
      </div>)}
    </div>
  </>;
}
