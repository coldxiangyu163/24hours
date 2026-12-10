// 规范页的展示分区：代码与差异是真实组件；提示、卡片、列表行、徽标这类展示组件待建。
import { UnifiedDiffViewer, type UnifiedDiffHunk } from '../components/common/UnifiedDiffViewer';
import { Faint, Row, Section, type SectionEntry } from './kit';

const DIFF: SectionEntry = { id: 'diff', title: '代码与差异', doc: '代码差异与终端', Demo: DiffDemo };

export const displaySections: readonly SectionEntry[] = [
  { id: 'notice', title: '行内提示与横幅', doc: '行内提示与横幅待建-uinoticeuibanner' },
  { id: 'card', title: '卡片', doc: '卡片待建-uicard' },
  { id: 'list-row', title: '列表行与树', doc: '列表行与树待建-uilist-row' },
  { id: 'badge', title: '徽标', doc: '徽标与胶囊待建-uibadge' },
  { id: 'empty-state', title: '空状态', doc: '空状态待建-uiempty-state' },
  { id: 'spinner', title: '加载', doc: '加载待建-uispinner' },
  { id: 'page-header', title: '页头与分组标题', doc: '页头与分组标题待建-uipage-headeruisection-label' },
  DIFF,
];

const HUNKS: UnifiedDiffHunk[] = [
  {
    header: '@@ -12,6 +12,7 @@ export function formatDuration(ms: number) {',
    lines: [
      { kind: 'context', content: '  const seconds = Math.round(ms / 1000);', oldLineNumber: 12, newLineNumber: 12 },
      { kind: 'del', content: "  if (seconds < 60) return seconds + 's';", oldLineNumber: 13 },
      { kind: 'add', content: '  if (seconds < 60) return `${seconds} 秒`;', newLineNumber: 13 },
      { kind: 'add', content: '  // 一分钟以上按分钟显示', newLineNumber: 14 },
      { kind: 'context', content: '  const minutes = Math.floor(seconds / 60);', oldLineNumber: 14, newLineNumber: 15 },
      { kind: 'context', content: '  return `${minutes} 分钟`;', oldLineNumber: 15, newLineNumber: 16 },
      { kind: 'context', content: '}', oldLineNumber: 16, newLineNumber: 17 },
      { kind: 'meta', content: 'No newline at end of file' },
    ],
  },
];

function DiffDemo() {
  return (
    <Section
      entry={DIFF}
      source="src/components/common/UnifiedDiffViewer.tsx"
      note="代码区背景和增删行令牌待建；自动换行和展开折叠是真实交互，文案来自 i18n。"
    >
      <Row label="工具栏">
        <div className="min-w-0 flex-1">
          <UnifiedDiffViewer
            hunks={HUNKS}
            fileKey="design-wide"
            testId="design-diff-wide"
            showToolbar
            collapsible
            truncated
            truncatedMessage="差异太长，只显示前 200 行"
          />
        </div>
      </Row>
      <Row label="窄容器">
        <div className="w-72 min-w-0">
          <UnifiedDiffViewer hunks={HUNKS} fileKey="design-narrow" testId="design-diff-narrow" />
        </div>
        <Faint>不到 22rem 时只留一列行号</Faint>
      </Row>
    </Section>
  );
}
