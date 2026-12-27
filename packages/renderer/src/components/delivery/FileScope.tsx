import { useEffect, useRef, useState } from 'react';
import { Search } from 'lucide-react';
import { validOrderPath, type WorkspaceConfig } from '@24hours/shared';
import { apiClient } from '../../api/client';
import { useI18n } from '../../i18n';
import { field, small } from './styles';

export function FileScope({ ws, prefix, value, update, invalid, testId = 'compose-files', protectedFiles = false }: {
  testId?: string; protectedFiles?: boolean;
  ws: WorkspaceConfig; prefix?: string; value: string; update: (value: string) => void; invalid?: string;
}) {
  const { t } = useI18n();
  const input = useRef<HTMLTextAreaElement>(null);
  const [matches, setMatches] = useState<string[]>([]);
  const [unavailable, setUnavailable] = useState(false);
  const term = value.split('\n').at(-1)?.trim() ?? '';
  const query = prefix && term.startsWith(prefix) ? term.slice(prefix.length) : term;
  useEffect(() => {
    setMatches([]);
    setUnavailable(false);
    if (prefix === undefined || query.length < 2 || query.length > 512) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void apiClient.searchWorkspaceFiles(ws.id, { q: query, limit: 6, signal: controller.signal }).then(response => {
        if (controller.signal.aborted || response.workspaceId !== ws.id || response.query !== query) return;
        const used = new Set(value.split('\n').map(line => line.trim()));
        setMatches(response.matches.map(m => prefix + m.path).filter(file => !used.has(file) && validOrderPath(file)));
      }).catch(() => { if (!controller.signal.aborted) setUnavailable(true); });
    }, 180);
    return () => { controller.abort(); clearTimeout(timer); };
  }, [ws.id, prefix, query, value]);
  return <div className="space-y-1.5">
    <label className="flex flex-col gap-1.5">
      <span>{t(protectedFiles ? 'order.criterion.protected' : 'order.compose.files')}</span>
      <textarea rows={2} ref={input} className={field + ' font-mono-code'} value={value}
        aria-invalid={!!invalid} aria-describedby={invalid} data-testid={testId} spellCheck={false} placeholder={t('order.compose.filesHint')}
        onChange={e => update(e.target.value)} />
    </label>
    {unavailable && <p role="status" className={small}>{t('order.compose.fileError')}</p>}
    {!!matches.length && <div role="group" aria-label={t('order.compose.pick')}
      className="divide-y divide-[var(--border-subtle)] rounded-md border border-[var(--border-default)] bg-[var(--bg-app)]">
      {matches.map(file => <button key={file} type="button" data-testid={protectedFiles ? testId + '-pick' : 'compose-file'}
        onClick={() => { update(value.slice(0, value.lastIndexOf('\n') + 1) + file + '\n'); input.current?.focus(); }}
        className="focus-ring-inset flex min-h-8 w-full items-center gap-2 px-2.5 py-1 text-left hover:bg-[var(--bg-hover)] pointer-coarse:min-h-10">
        <Search aria-hidden className="size-3 shrink-0 text-[var(--text-muted)]" /><code className="min-w-0">{file}</code>
      </button>)}
    </div>}
  </div>;
}
