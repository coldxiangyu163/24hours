import agyColorUrl from '../../assets/cli-icons/agy-color.svg';
import claudeColorUrl from '../../assets/cli-icons/claude-color.svg';
import codexColorUrl from '../../assets/cli-icons/codex-color.svg';
import geminiColorUrl from '../../assets/cli-icons/gemini-color.svg';
import { BrandIcon } from './BrandIcon';

export type CliBrandId =
  | 'claude'
  | 'codex'
  | 'opencode'
  | 'agy'
  | 'omp'
  | 'pi'
  | 'gemini'
  | 'shell'
  | '24hours'
  | 'universal';

export type CliBrandIconSize = 'xs' | 'sm' | 'md' | 'lg';
export type CliBrandIconStatus = 'none' | 'detected' | 'missing' | 'warning';

export interface CliBrandIconProps {
  id: string;
  size?: CliBrandIconSize;
  framed?: boolean;
  status?: CliBrandIconStatus;
  className?: string;
  title?: string;
}

// 图标 12、14、16、20，用 rem 随界面字号缩放
const SIZE_CLASS: Record<CliBrandIconSize, string> = {
  xs: 'size-3',
  sm: 'size-3.5',
  md: 'size-4',
  lg: 'size-5',
};

const FRAME_SIZE_CLASS: Record<CliBrandIconSize, string> = {
  xs: 'size-5 rounded-md',
  sm: 'size-6 rounded-md',
  md: 'size-8 rounded-lg',
  lg: 'size-9 rounded-lg',
};

const COLOR_ICON_URLS: Readonly<Partial<Record<CliBrandId, string>>> = {
  claude: claudeColorUrl,
  codex: codexColorUrl,
  agy: agyColorUrl,
  gemini: geminiColorUrl,
};

/**
 * Full-bleed solid tile marks read visually larger than line/silhouette marks at 100%,
 * so we optically scale them to 84% inside the unified icon slot.
 */
const FULL_BLEED_TILE_IDS: ReadonlySet<CliBrandId> = new Set(['codex', 'gemini']);

// 未安装没有状态色，和 StatusDot 的 neutral 一样用最弱的文字色
const STATUS_DOT_CLASS: Record<Exclude<CliBrandIconStatus, 'none'>, string> = {
  detected: 'bg-[var(--ok-dot)]',
  missing: 'bg-[var(--text-faint)]',
  warning: 'bg-[var(--warn-dot)]',
};

// 单色字形的尺寸写在行内样式里：图标放进 Button、ListboxOption 这类给后代 svg 统一定尺寸的组件时，保持自己的大小
const GLYPH_FULL = { width: '100%', height: '100%' } as const;
const GLYPH_INSET = { width: '88%', height: '88%' } as const;

export function normalizeCliBrandId(rawId: string | undefined | null): CliBrandId {
  const key = (rawId ?? '').trim().toLowerCase();
  if (key === 'claude' || key === 'claude-code' || key === 'claudecode') return 'claude';
  if (key === 'codex' || key === 'codex-cli') return 'codex';
  if (key === 'opencode') return 'opencode';
  if (key === 'agy' || key === 'antigravity') return 'agy';
  if (key === 'omp' || key === 'oh-my-pi') return 'omp';
  if (key === 'pi' || key === 'pi-agent') return 'pi';
  if (key === 'gemini' || key === 'gemini-cli' || key === 'geminicli') return 'gemini';
  if (key === 'shell' || key === 'bash' || key === 'zsh' || key === 'powershell') return 'shell';
  if (key === '24hours' || key === '24h') return '24hours';
  if (key === 'universal' || key === 'agents') return 'universal';
  return 'shell';
}

export function resolveSkillBrandId(agentLabel: string, rootPath?: string): CliBrandId {
  const combined = `${agentLabel} ${rootPath ?? ''}`.toLowerCase();
  if (combined.includes('claude')) return 'claude';
  if (combined.includes('codex')) return 'codex';
  if (combined.includes('opencode')) return 'opencode';
  if (
    combined.includes('antigravity') ||
    combined.includes('/.agy') ||
    combined.includes('.agy/') ||
    /\bagy\b/.test(combined)
  ) {
    return 'agy';
  }
  if (combined.includes('gemini')) return 'gemini';
  if (combined.includes('.omp') || /\bomp\b/.test(combined) || combined.includes('oh my pi')) {
    return 'omp';
  }
  if (combined.includes('.pi/') || /\bpi\b/.test(combined)) return 'pi';
  if (combined.includes('24h')) return '24hours';
  return 'universal';
}

export function isFullBleedTileBrand(id: CliBrandId): boolean {
  return FULL_BLEED_TILE_IDS.has(id);
}

function renderMonochromeGlyph(id: CliBrandId) {
  switch (id) {
    case 'opencode':
      return (
        <svg
          aria-hidden="true"
          viewBox="0 0 24 24"
          fill="currentColor"
          fillRule="evenodd"
          style={GLYPH_FULL}
          className="text-[var(--text-primary)] forced-colors:text-[CanvasText]"
        >
          <path d="M16 6H8v12h8V6zm4 16H4V2h16v20z" />
        </svg>
      );
    case 'omp':
      return (
        <svg
          aria-hidden="true"
          viewBox="12 16 40 40"
          fill="currentColor"
          fillRule="evenodd"
          style={GLYPH_FULL}
          className="text-[var(--text-primary)] forced-colors:text-[CanvasText]"
        >
          <path d="M14 16h36v8H40v32h-8V24h-6v22h-8V24h-4z" />
        </svg>
      );
    case 'pi':
      return (
        <svg
          aria-hidden="true"
          viewBox="0 0 24 24"
          fill="currentColor"
          fillRule="evenodd"
          style={GLYPH_INSET}
          className="text-[var(--text-primary)] forced-colors:text-[CanvasText]"
        >
          <path
            clipRule="evenodd"
            d="M1 1h16.5v11H12v5.5H6.5V23H1V1zm5.5 5.5V12H12V6.5H6.5z"
          />
          <path d="M17.5 12H23v11h-5.5V12z" />
        </svg>
      );
    case 'universal':
      return (
        <svg
          aria-hidden="true"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.9"
          strokeLinecap="round"
          strokeLinejoin="round"
          style={GLYPH_FULL}
          className="text-[var(--text-primary)] forced-colors:text-[CanvasText]"
        >
          <circle cx="12" cy="12" r="3" />
          <circle cx="5.5" cy="6.5" r="2" />
          <circle cx="18.5" cy="6.5" r="2" />
          <circle cx="12" cy="19.5" r="2" />
          <path d="M7.1 7.9 9.7 10.1" />
          <path d="M16.9 7.9 14.3 10.1" />
          <path d="M12 15v2.5" />
        </svg>
      );
    case 'shell':
    default:
      return (
        <svg
          aria-hidden="true"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          style={GLYPH_FULL}
          className="text-[var(--text-secondary)] forced-colors:text-[CanvasText]"
        >
          <polyline points="4 17 10 11 4 5" />
          <line x1="12" y1="19" x2="20" y2="19" />
        </svg>
      );
  }
}

/**
 * Unified CLI & Agent Skill brand icon:
 * - Color emblems (Claude Code, Codex, Antigravity, Gemini CLI) render via isolated static <img>
 *   assets so SVG <defs> IDs never collide across simultaneous instances.
 * - Monochrome marks (OpenCode, OMP, Pi, Shell, Universal) use currentColor inline SVGs, and
 *   24hours reuses the Night Watch brand mark, adapting seamlessly across all 7 themes & forced-colors.
 * - Full-bleed solid tiles (Codex, Gemini CLI) are optically scaled to 84% for consistent visual weight.
 */
export function CliBrandIcon({
  id,
  size = 'md',
  framed = false,
  status = 'none',
  className,
  title,
}: CliBrandIconProps) {
  const brandId = normalizeCliBrandId(id);
  const colorUrl = COLOR_ICON_URLS[brandId];
  const isTile = isFullBleedTileBrand(brandId);
  const renderMode = brandId === '24hours' ? 'mask' : colorUrl ? 'img' : 'svg';

  const glyph = (
    <span
      aria-hidden="true"
      data-cli-icon={brandId}
      data-render-mode={renderMode}
      data-optical-scale={isTile ? 'tile' : 'normal'}
      data-size={size}
      title={framed ? undefined : title}
      className={`inline-flex shrink-0 items-center justify-center select-none ${SIZE_CLASS[size]} ${
        !framed && className ? className : ''
      }`}
    >
      {brandId === '24hours' ? (
        <BrandIcon size="fill" />
      ) : colorUrl ? (
        <img
          src={colorUrl}
          alt=""
          draggable={false}
          style={isTile ? { width: '84%', height: '84%' } : undefined}
          className={`block object-contain ${isTile ? '' : 'h-full w-full'} ${
            brandId === 'codex'
              ? 'rounded-[3px] ring-1 ring-[var(--border-subtle)]'
              : ''
          }`}
        />
      ) : (
        renderMonochromeGlyph(brandId)
      )}
    </span>
  );

  if (!framed) {
    return glyph;
  }

  return (
    <span
      title={title}
      data-cli-icon-frame={brandId}
      className={`relative inline-flex shrink-0 items-center justify-center border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/75 forced-colors:border-[CanvasText] forced-colors:bg-[Canvas] forced-colors:opacity-100 ${
        FRAME_SIZE_CLASS[size]
      } ${className ?? ''}`}
    >
      {glyph}
      {status !== 'none' && (
        <span
          aria-hidden="true"
          data-cli-status-dot={status}
          className={`absolute -right-0.5 -bottom-0.5 size-2.5 rounded-full ring-2 ring-[var(--bg-surface)] forced-colors:border forced-colors:border-[CanvasText] ${STATUS_DOT_CLASS[status]}`}
        />
      )}
    </span>
  );
}
