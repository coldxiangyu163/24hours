/**
 * Pure helpers for generating concise, technical Merge Gate commit messages
 * and validating human-edited custom merge commit messages.
 */

export type MergeCommitMessageHintReason = 'overlong' | 'multiline' | 'colloquial';

export interface MergeCommitMessageHint {
  reasons: MergeCommitMessageHintReason[];
  originalLength: number;
}

export interface RecommendedMergeCommitMessageInput {
  sourceBranch: string;
  taskTitle: string;
  taskSeq?: number;
  taskId?: string;
  branchCommitSubjects?: string[];
  maxLength?: number;
}

export type MergeCommitMessageValidationResult =
  | { ok: true; message: string }
  | { ok: false; error: string };

/** Standard single-line Git subject width target for recommended merge commits. */
export const MAX_MERGE_COMMIT_SUBJECT_LENGTH = 72;

/** Upper bound accepted by `maxLength` overrides for recommended merge subjects. */
export const MAX_MERGE_COMMIT_SUBJECT_LIMIT = 100;

/** Minimum length override supported when building a recommended merge subject. */
export const MIN_MERGE_COMMIT_SUBJECT_LENGTH = 24;

/** Title length threshold above which a task title is flagged as overlong for a commit subject. */
export const TASK_TITLE_OVERLONG_THRESHOLD = 72;

/** Maximum length allowed for a custom (single-line or multi-line) merge commit message. */
export const MAX_MERGE_COMMIT_MESSAGE_LENGTH = 4096;

/** Disallowed control characters in custom commit messages (permits \t, \n, \r). */
const DISALLOWED_CUSTOM_CONTROL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;

/** All C0/C1 control characters removed from auto-generated single-line subjects. */
const ALL_CONTROL_CHARS_RE = /[\u0000-\u001F\u007F-\u009F]+/g;

const EN_COLLOQUIAL_START_RE =
  /^(?:hey|hi|hello|yo|please|pls|plz|can\s+you|could\s+you|would\s+you|help\s+me|urgent|asap|quick\s+fix|just)\b/i;

const EN_COLLOQUIAL_BODY_RE =
  /\b(?:please|pls|plz|thanks|thank\s+you|thx|asap|tbh|btw|idk|lol|wtf|omg)\b/i;

const ZH_COLLOQUIAL_START_RE =
  /^(?:麻烦|劳烦|请你|请|先帮我|再帮我|帮我|帮忙|能不能|能否|可以帮|我想|我要|咱们|咱|赶紧|快点|顺便|随便|试着)/;

const ZH_COLLOQUIAL_BODY_RE =
  /(?:帮我|麻烦|劳烦|能不能|顺便|赶紧|快点|修一下|改一下|看一下|看下|弄一下|搞一下|试一下|谢谢|感谢|拜托|辛苦了|麻烦了|怎么回事)/;

const ZH_COLLOQUIAL_TRAILING_PARTICLE_RE = /[吧啊呢哈呀哦嘛][\s!?！？。.~～]*$/;

const CHAT_PUNCTUATION_RE = /[!?！？]{2,}|[?？!！]\s*$/;

const EN_STRIP_LEADING_RE =
  /^(?:hey|hi|hello|yo|please|pls|plz|can\s+you|could\s+you|would\s+you|help\s+me|urgent|asap|quick\s+fix|just)\b[\s,，:：!-]*/i;

const ZH_STRIP_LEADING_RE =
  /^(?:麻烦|劳烦|请你|请|先帮我|再帮我|帮我|帮忙|能不能|能否|可以帮|赶紧|快点|顺便|随便|试着)[\s,，:：]*/;

const EN_STRIP_TRAILING_RE =
  /(?:[\s,，;；]+\b(?:please|pls|plz|thanks|thank\s+you|thx|asap|tbh|btw)\b|[!?！？~～]+)\s*$/i;

const ZH_STRIP_TRAILING_RE =
  /(?:[\s,，;；]*(?:谢谢|感谢|拜托|麻烦了|辛苦了)|[吧啊呢哈呀哦嘛]|[\s,，;；]*[!?！？~～]+)\s*$/;

const NON_TECHNICAL_COMMIT_SUBJECT_RE =
  /^(?:Merge\s+(?:branch|pull\s+request|remote-tracking\s+branch)|(?:fixup|squash|amend)!|wip\b|tmp\b)/i;

function sanitizeSingleLine(raw: string): string {
  return raw.replace(ALL_CONTROL_CHARS_RE, ' ').replace(/\s+/g, ' ').trim();
}

function isColloquialText(text: string): boolean {
  if (!text) return false;
  return (
    EN_COLLOQUIAL_START_RE.test(text) ||
    EN_COLLOQUIAL_BODY_RE.test(text) ||
    ZH_COLLOQUIAL_START_RE.test(text) ||
    ZH_COLLOQUIAL_BODY_RE.test(text) ||
    ZH_COLLOQUIAL_TRAILING_PARTICLE_RE.test(text) ||
    CHAT_PUNCTUATION_RE.test(text)
  );
}

function cleanTaskTitleLine(rawTitle: string): string {
  const lines = rawTitle.split(/\r?\n/);
  let firstLine = '';
  for (const line of lines) {
    const cleaned = sanitizeSingleLine(line);
    if (cleaned.length > 0) {
      firstLine = cleaned;
      break;
    }
  }
  if (!firstLine) return '';

  let text = firstLine;
  for (let i = 0; i < 6; i++) {
    const prev = text;
    text = text
      .replace(EN_STRIP_LEADING_RE, '')
      .replace(ZH_STRIP_LEADING_RE, '')
      .replace(EN_STRIP_TRAILING_RE, '')
      .replace(ZH_STRIP_TRAILING_RE, '')
      .trim();
    if (text === prev) break;
  }

  // Strip dangling punctuation left after removing conversational wrappers.
  text = text.replace(/^[,，;；:：\-–—]+\s*/, '').replace(/[\s,，;；:：\-–—]+$/, '').trim();
  return text;
}

function pickTechnicalBranchCommitSubject(subjects?: string[]): string | null {
  if (!Array.isArray(subjects) || subjects.length === 0) return null;
  for (const subject of subjects) {
    if (typeof subject !== 'string') continue;
    const firstLine = subject.split(/\r?\n/, 1)[0] ?? '';
    const cleaned = sanitizeSingleLine(firstLine);
    if (cleaned.length < 3) continue;
    if (NON_TECHNICAL_COMMIT_SUBJECT_RE.test(cleaned)) continue;
    if (isColloquialText(cleaned)) continue;
    return cleaned;
  }
  return null;
}

function truncateWithEllipsis(text: string, maxLen: number): string {
  if (maxLen <= 0) return '';
  if (text.length <= maxLen) return text;
  if (maxLen <= 3) return text.slice(0, maxLen);

  const keep = maxLen - 3;
  let slice = text.slice(0, keep);

  // Prefer breaking on a clean word or clause separator near the tail.
  const minBreak = Math.floor(keep * 0.65);
  const lastSpace = Math.max(
    slice.lastIndexOf(' '),
    slice.lastIndexOf('，'),
    slice.lastIndexOf(','),
    slice.lastIndexOf('；'),
    slice.lastIndexOf(';'),
    slice.lastIndexOf('、'),
  );
  if (lastSpace >= minBreak) {
    slice = slice.slice(0, lastSpace);
  }

  slice = slice.replace(/[\s,，;；:：\-–—/]+$/, '').trimEnd();
  if (!slice) {
    slice = text.slice(0, keep).trimEnd();
  }
  return `${slice}...`;
}

/**
 * Inspects a raw task title to determine whether it is overlong, multi-line,
 * or colloquial for direct use as a Git merge commit subject.
 */
export function analyzeTaskTitleForMergeCommit(title: string): MergeCommitMessageHint | null {
  const raw = typeof title === 'string' ? title : '';
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const reasons: MergeCommitMessageHintReason[] = [];
  if (/[\r\n]/.test(trimmed)) {
    reasons.push('multiline');
  }

  const collapsed = sanitizeSingleLine(trimmed);
  if (collapsed.length > TASK_TITLE_OVERLONG_THRESHOLD) {
    reasons.push('overlong');
  }

  const lines = trimmed.split(/\r?\n/).map((line) => sanitizeSingleLine(line));
  if (lines.some((line) => isColloquialText(line))) {
    reasons.push('colloquial');
  }

  if (reasons.length === 0) return null;
  return {
    reasons,
    originalLength: trimmed.length,
  };
}

/**
 * Builds a concise, single-line, control-char-free technical merge commit subject
 * bounded to `maxLength` (default 72, max 100) characters.
 */
export function buildRecommendedMergeCommitMessage(
  input: RecommendedMergeCommitMessageInput,
): string {
  const requestedMax =
    typeof input.maxLength === 'number' && Number.isFinite(input.maxLength)
      ? Math.floor(input.maxLength)
      : MAX_MERGE_COMMIT_SUBJECT_LENGTH;
  const maxLength = Math.max(
    MIN_MERGE_COMMIT_SUBJECT_LENGTH,
    Math.min(MAX_MERGE_COMMIT_SUBJECT_LIMIT, requestedMax),
  );

  const branch = sanitizeSingleLine(input.sourceBranch || '') || 'branch';
  const rawTitle = typeof input.taskTitle === 'string' ? input.taskTitle : '';
  const hint = analyzeTaskTitleForMergeCommit(rawTitle);
  const cleanedTitle = cleanTaskTitleLine(rawTitle);
  const branchSubject = pickTechnicalBranchCommitSubject(input.branchCommitSubjects);

  let summary = '';
  if (cleanedTitle.length >= 2) {
    summary =
      hint?.reasons.includes('colloquial') && branchSubject ? branchSubject : cleanedTitle;
  } else if (branchSubject) {
    summary = branchSubject;
  }

  if (!summary) {
    const seqSuffix =
      typeof input.taskSeq === 'number' && Number.isInteger(input.taskSeq) && input.taskSeq > 0
        ? ` (task ${input.taskSeq})`
        : '';
    const candidate = `Merge ${branch}${seqSuffix}`;
    if (candidate.length <= maxLength) {
      return candidate;
    }
    const maxBranch = maxLength - 'Merge '.length - seqSuffix.length;
    if (maxBranch >= 8) {
      return `Merge ${truncateWithEllipsis(branch, maxBranch)}${seqSuffix}`;
    }
    return truncateWithEllipsis(`Merge ${branch}`, maxLength);
  }

  const minSummaryBudget = Math.max(16, Math.floor(maxLength * 0.48));
  const maxBranchBudget = Math.max(10, maxLength - 'Merge : '.length - minSummaryBudget);

  let displayBranch = branch;
  if (displayBranch.length > maxBranchBudget) {
    const withoutPrefix = displayBranch.replace(/^24h\//, '');
    if (withoutPrefix.length > 0 && withoutPrefix.length <= maxBranchBudget) {
      displayBranch = withoutPrefix;
    } else {
      displayBranch = truncateWithEllipsis(withoutPrefix || displayBranch, maxBranchBudget);
    }
  }

  const prefix = `Merge ${displayBranch}: `;
  const summaryBudget = maxLength - prefix.length;
  const formattedSummary = truncateWithEllipsis(summary, summaryBudget);
  return sanitizeSingleLine(`${prefix}${formattedSummary}`).slice(0, maxLength);
}

/**
 * Validates and normalizes an explicitly supplied merge commit message.
 * Preserves normal single-line and multi-line messages while rejecting blank-only,
 * NUL/disallowed control characters, and overlong messages.
 */
export function normalizeCustomMergeCommitMessage(
  raw: string,
): MergeCommitMessageValidationResult {
  if (typeof raw !== 'string') {
    return {
      ok: false,
      error: 'commitMessage must be a string',
    };
  }
  if (DISALLOWED_CUSTOM_CONTROL_RE.test(raw)) {
    return {
      ok: false,
      error: 'commitMessage must not contain NUL or invalid control characters',
    };
  }
  const normalized = raw.replace(/\r\n?/g, '\n').trim();
  if (normalized.length === 0) {
    return {
      ok: false,
      error: 'commitMessage must not be empty or whitespace-only',
    };
  }
  if (normalized.length > MAX_MERGE_COMMIT_MESSAGE_LENGTH) {
    return {
      ok: false,
      error: `commitMessage must be at most ${MAX_MERGE_COMMIT_MESSAGE_LENGTH} characters`,
    };
  }
  return { ok: true, message: normalized };
}
