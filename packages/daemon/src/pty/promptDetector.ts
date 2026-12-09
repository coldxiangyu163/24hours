import { stripAnsi } from '@24hours/shared';

const RECENT_PROMPT_TEXT_LIMIT = 2_400;
const RECENT_PROMPT_MAX_LINES = 40;
const MAX_ACTIVE_PROMPT_TRAILING_CONTENT_LINES = 12;

// eslint-disable-next-line no-control-regex
export const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/g;
// eslint-disable-next-line no-control-regex
const NON_NEWLINE_CONTROL_CHARS_RE = /[\x00-\x08\x0b-\x0c\x0e-\x1f\x7f]/g;
// Matches literal newlines OR CSI cursor positioning/movement (CUP/HVP, CHA, CUU/CUD/CNL/CPL, CUF/CUB).
// eslint-disable-next-line no-control-regex
const CSI_CURSOR_OR_NEWLINE_RE = /\r\n|\r|\n|\x1b\[(\d*)(?:;(\d*))?([HfABCDEFG])/g;
// eslint-disable-next-line no-control-regex
export const HAS_CSI_CURSOR_RE = /\x1b\[\d*(?:;\d*)?[HfABCDEFG]/;
// eslint-disable-next-line no-control-regex
export const CSI_ERASE_LINE_RE = /\x1b\[(?:0?K|2K)/;

const TRUST_PROMPT_DETAIL = 'Trust folder prompt awaiting confirmation';
const TOOL_PERMISSION_PROMPT_DETAIL = 'Tool permission prompt awaiting confirmation';
export const AUTH_LOGIN_PROMPT_DETAIL = 'CLI sign-in / authentication prompt awaiting input';

type PromptKind = 'trust' | 'permission' | 'auth';

interface PromptHeaderMatch {
  kind: PromptKind;
  detail: string;
  isOptionPairFirst?: boolean;
  isAuthOptionPairFirst?: boolean;
  requiresAuthEvidence?: boolean;
}

const CLOSED_BOX_LINE_RE = /^([│┃║|])(.*)\1$/;
const SINGLE_SIDED_QUOTE_PREFIX_RE = /^[│┃║┆┇┊┋▏▎▍▌|]/;
const MARKDOWN_QUOTE_PREFIX_RE = /^>\s*/;
const NON_PROMPT_LIST_OR_CODE_PREFIX_RE =
  /^(?:[-*•●◦▪▸▹→]\s+|\+\s+|@@\s|\d+\s*[:|]\s|\/\/|\/\*|(?:const|let|var|return|expect|it|test|describe|import|export|function)\b)/i;
const REGEX_LITERAL_RE = /\/[^/\s][^/]{2,}\/[gimsuy]*/;
const PURE_BOX_OR_DIVIDER_RE = /^[\s╭╮╰╯┌┐└┘├┤┬┴┼─━═│┃║=·\-*_]+$/;

const TRUST_PROMPT_LINE_RE =
  /^(?:[?？]\s+)?do you trust the (?:contents of this project|files in this folder)\?(?:\s*(?:\[[^\]]{1,24}\]|\([^)]{1,24}\)))?$/i;
const PERMISSION_REQUESTING_LINE_RE =
  /^(?:[?？]\s+)?requesting permission for:\s*\S.{0,240}$/i;
const PERMISSION_RUN_CMD_LINE_RE =
  /^(?:[?？]\s+)?run this command\?(?:\s*(?:\[[^\]]{1,24}\]|\([^)]{1,24}\)))?$/i;
const PERMISSION_WANT_PROCEED_LINE_RE =
  /^(?:[?？]\s+)?do you want to (?:proceed|run this command|allow(?:\s+[^`'/]{1,120})?)\??(?:\s*(?:\[[^\]]{1,24}\]|\([^)]{1,24}\)))?$/i;
const PERMISSION_ALLOW_ONCE_ALWAYS_LINE_RE =
  /^(?:(?:[❯>›●○◉•]\s*)?(?:\d+[.)]\s*)?)?allow once\b.{0,40}\ballow always\b.{0,40}$/i;
const PERMISSION_ALLOW_ONCE_OPTION_RE =
  /^(?:(?:[❯>›●○◉•]\s*)?(?:\d+[.)]\s*)?)?allow once\b.{0,30}$/i;
const PERMISSION_ALLOW_ALWAYS_OPTION_RE =
  /^(?:(?:[❯>›●○◉•]\s*)?(?:\d+[.)]\s*)?)?allow always\b.{0,30}$/i;

const AUTH_SELECT_METHOD_LINE_RE =
  /^(?:[?？]\s+)?(?:(?:select|choose|pick)\s+(?:a\s+|an\s+|your\s+)?(?:login|log-in|sign-in|sign\s+in|auth|authentication)\s+(?:method|option|mode|provider)|how\s+would\s+you\s+like\s+to\s+(?:authenticate|sign\s+in|log\s+in)(?:\s+(?:for\s+this\s+project|to\s+[^`'"/]{1,40}))?)\s*[:?？]?$/i;
const AUTH_NOT_SIGNED_IN_LINE_RE =
  /^(?:welcome to [a-z0-9 ._()-]{1,40}[.!]\s+)?(?:you are (?:currently )?not (?:signed|logged) in|not (?:signed|logged) in|authentication required|sign[- ]?in required|login required|session expired[,!.]?\s+(?:please\s+)?(?:sign|log)\s*in(?:\s+again)?|please\s+(?:sign|log)\s*in\s+to\s+continue|sign in with [a-z0-9 ._+-]{2,30}\s+to\s+(?:use|continue)(?:\s+[^`'"/]{0,60})?)[.!]?$/i;
const AUTH_INPUT_PROMPT_LINE_RE =
  /^(?:[?？]\s+)?(?:(?:enter|paste)\s+(?:the\s+|your\s+)?(?:authorization|auth|verification|one-time|device|login|sign[- ]?in)\s+code(?:\s+here)?(?:\s+if\s+prompted)?\s*[:>❯›?]|paste\s+code\s+here\s+if\s+prompted\s*[:>❯›?]?|(?:enter|paste)\s+(?:your\s+)?(?:(?:gemini|openai|anthropic|claude|google|openrouter|provider)\s+)?api\s+key(?:\s*\([^)]{1,80}\))?(?:\s+and\s+press\s+enter)?\s*[:>❯›?]|enter\s+(?:your\s+)?google\s+cloud\s+project(?:\s+id)?\s*[:>❯›?])$/i;
const AUTH_INPUT_PROMPT_WITH_VALUE_RE =
  /^(?:[?？]\s+)?(?:(?:enter|paste)\s+(?:the\s+|your\s+)?(?:authorization|auth|verification|one-time|device|login|sign[- ]?in)\s+code(?:\s+here)?(?:\s+if\s+prompted)?\s*[:>❯›?]|paste\s+code\s+here\s+if\s+prompted\s*[:>❯›?]|(?:enter|paste)\s+(?:your\s+)?(?:(?:gemini|openai|anthropic|claude|google|openrouter|provider)\s+)?api\s+key(?:\s*\([^)]{1,80}\))?(?:\s+and\s+press\s+enter)?\s*[:>❯›?]|enter\s+(?:your\s+)?google\s+cloud\s+project(?:\s+id)?\s*[:>❯›?])\s+\S.{0,200}$/i;
const MASKED_SECRET_ECHO_RE = /^[•●*·]{2,128}$/;
const AUTH_WAITING_BROWSER_LINE_RE =
  /^(?:waiting\s+for\s+(?:auth|authentication|login|sign[- ]?in|authorization|browser\s+(?:auth|authentication|login|sign[- ]?in))(?:\.{0,3}|…)?(?:\s*\([^)]{1,60}\))?|press\s+enter\s+to\s+(?:open\s+(?:the\s+|your\s+)?browser(?:\s+to\s+(?:sign\s+in|log\s+in|authenticate))?|(?:sign\s+in|log\s+in|authenticate)(?:\s+in\s+(?:the\s+|your\s+)?browser)?)[.!]?)$/i;
const AUTH_URL_OR_DEVICE_HEADER_RE =
  /^(?:(?:please\s+)?(?:open|visit)\s+(?:this|the\s+following)\s+(?:url|link)\s+(?:in\s+your\s+browser\s+)?to\s+(?:sign\s+in|log\s+in|authenticate|authorize)(?:\s+[^`'"/]{0,40})?[:.]?|browser\s+didn't\s+open\?\s+(?:use|open|visit)\s+the\s+(?:url|link)\s+below\s+to\s+(?:sign\s+in|log\s+in|authenticate)(?:\s*\([^)]{1,30}\))?[:.]?|if\s+(?:the\s+|your\s+)?(?:browser|link)\s+didn't\s+open(?:\s+automatically)?,?\s*(?:(?:open|visit)\s+(?:this|the\s+following)\s+(?:url|link)(?:\s+to\s+(?:sign\s+in|log\s+in|authenticate|authorize))?|visit(?:\s+this\s+(?:url|link))?)[:.]?|finish\s+signing\s+in\s+via\s+your\s+browser[.!]?|follow\s+these\s+steps\s+to\s+(?:sign\s+in|log\s+in|authenticate)(?:\s+[^`'"/]{0,60})?[:.]?)$/i;

const MODAL_AUTH_CHOICE_LABEL_RE =
  /^(?:(?:sign\s+in|log\s*in|authenticate|connect)\s+with\s+[a-z0-9._+-]+(?:\s+[a-z0-9._+-]+){0,3}|(?:use|provide|enter|paste|set)\s+(?:a\s+|an\s+|your\s+(?:own\s+)?)?(?:google\s+cloud(?:\s+project)?|gcp\s+project|(?:gemini|openai|anthropic|claude|google|openrouter|provider|own)?\s*api\s+key|vertex\s+ai|aws\s+bedrock|oauth|device\s+code|sso|browser(?:\s+login)?|token|subscription)|google\s+oauth|google\s+cloud(?:\s+project)?|vertex\s+ai|aws\s+bedrock|anthropic\s+console(?:\s+account)?|claude\s+(?:account(?:\s+with\s+subscription)?|pro|max|subscription|console)|chatgpt(?:\s+(?:account|subscription|plus|pro))?|openai(?:\s+(?:account|api\s+key))?|gemini\s+api\s+key|device\s+code|browser\s+(?:login|sign[- ]?in|auth)|api\s+key|oauth|sso)(?:\s*\([^)]{1,36}\))?$/i;
const MODAL_AUTH_NUMBERED_OPTION_RE = new RegExp(
  `^\\d+[.)]\\s+${MODAL_AUTH_CHOICE_LABEL_RE.source.slice(1)}`,
  'i',
);
const MODAL_AUTH_SELECTOR_OPTION_RE = new RegExp(
  `^(?:[❯>›○◉]\\s*(?:\\d+[.)]\\s+)?|●\\s*\\d+[.)]\\s+)${MODAL_AUTH_CHOICE_LABEL_RE.source.slice(1)}`,
  'i',
);
const AUTH_URL_LINE_RE = /^https?:\/\/\S+$/i;
const AUTH_WRAPPED_URL_CONT_RE = /^[A-Za-z0-9._~:/?#[\]@!$&'()*+,;=%-]{12,}$/;
const AUTH_DEVICE_CODE_LINE_RE =
  /^(?:(?:(?:one-time|verification|device|user|auth(?:orization)?)\s+)?code\s*:\s*[A-Z0-9]{3,8}(?:-[A-Z0-9]{3,8})+|[A-Z0-9]{4,5}-[A-Z0-9]{4,5})$/i;
const AUTH_CONTINUATION_LINE_RE =
  /^(?:(?:\d+[.)]\s+)?(?:open|visit)\s+(?:this|the\s+following)\s+(?:url|link)\b.{0,100}|(?:\d+[.)]\s+)?enter\s+(?:this|the)\s+(?:one-time|verification|device|auth(?:orization)?)\s+code\b.{0,80}|opening\s+(?:the\s+|your\s+)?browser\b.{0,80}|(?:please\s+)?complete\s+(?:auth|authentication|login|sign[- ]?in)\b.{0,80}|terms\s+of\s+service(?:s)?\s+and\s+privacy\s+notice\b.{0,60}|(?:pro,\s*max\b|api\s+usage\s+billing\b|pay[- ]as[- ]you[- ]go\b|billed\s+based\s+on\s+api\s+usage\b|or\s+connect\s+an\s+api\s+key\b|please\s+enter\s+your\s+(?:[a-z]+\s+)?api\s+key\b).{0,100})$/i;
const FENCE_OPEN_RE = /^(`{3,}|~{3,})(.*)$/;
const ACTIVE_RADIO_CHECKBOX_RE = /^(?:\[[xX*]\]|\([*•●]\))\s+\S/;

const IDLE_INPUT_PROMPT_ONLY_RE = /^[>❯›»]$/;
const IDLE_INPUT_PLACEHOLDER_RE =
  /^(?:(?:[>❯›»]\s+)?(?:type (?:a |your )?(?:message|prompt|command)|ask (?:anything|a question|claude|codex|gemini|antigravity|opencode|kimi)|send a message|enter (?:a )?(?:message|prompt)|press enter to send|\/help\s+for\s+commands|请输入|输入消息|输入提示|输入指令)|[>❯›»]\s+(?:try\s+["'“]|message\s+(?:claude|codex|gemini|antigravity|opencode|kimi|\.\.\.|…)|what would you like))/i;

const MODAL_CHOICE_KEYWORD_PREFIX_RE =
  /^(?:yes|no|allow|always|deny|reject|cancel|trust|don't|do not|exit|quit|approve|skip|proceed|run|once|confirm|abort|continue|enable|disable|accept|decline|是|否|允许|拒绝|信任|取消)\b/i;
const MODAL_SELECTED_NUMBERED_OPTION_RE = /^[❯>›●○◉]\s*\d+[.)]\s+\S/;
const MODAL_PLAIN_NUMBERED_OPTION_RE =
  /^\d+[.)]\s+(?:yes|no|allow|always|deny|reject|cancel|trust|don't|do not|exit|quit|approve|skip|proceed|run|once|confirm|abort|continue|enable|disable|accept|decline|是|否|允许|拒绝|信任|取消)\b/i;
const MODAL_SELECTOR_OPTION_RE =
  /^[❯>›●○◉]\s*(?:yes|no|allow|always|deny|reject|cancel|trust|don't|do not|exit|quit|approve|skip|proceed|run|once|confirm|abort|continue|enable|disable|accept|decline|是|否|允许|拒绝|信任|取消)\b/i;
const MODAL_PLAIN_OPTION_RE =
  /^(?:yes(?:,?\s+(?:i trust this folder|i trust this project|trust (?:this|parent) folder|proceed|run(?: this)? command|allow(?:\s+once|\s+always)?|trust))?|no(?:,?\s+(?:exit|cancel|don't trust|do not trust))?|allow\s+(?:once|always)|deny|reject|cancel|exit|trust(?:\s+this\s+(?:folder|project))?|don't\s+trust|\[[yYnN]\/[yYnN]\]|\([yYnN]\/[yYnN]\)|\(yes\/no\))$/i;
const MODAL_HINT_LINE_RE =
  /^(?:(?:press\s+|use\s+)?enter\s+to\s+(?:confirm|select|continue|submit|open(?:\s+\S+)?)|(?:press\s+)?esc(?:ape)?(?:\s+or\s+ctrl\+c)?\s+to\s+(?:cancel|exit|dismiss)|(?:use\s+)?(?:↑\/↓|up\/down|arrow\s+keys?)\s+to\s+(?:navigate|select|move)|tab\s+to\s+(?:switch|cycle)|space\s+to\s+toggle|(?:press\s+)?ctrl\+c\s+to\s+(?:cancel|exit))(?:\s*(?:[·•|,-]|and|or)\s*(?:(?:press\s+|use\s+)?enter\s+to\s+\S+(?:\s+\S+)?|(?:press\s+)?esc(?:ape)?(?:\s+or\s+ctrl\+c)?\s+to\s+\S+(?:\s+\S+)?|(?:↑\/↓|up\/down|arrow\s+keys?)\s+to\s+\S+(?:\s+\S+)?|tab\s+to\s+\S+(?:\s+\S+)?|(?:press\s+)?ctrl\+c\s+to\s+\S+(?:\s+\S+)?))*$/i;
const COMPACT_PERMISSION_HINT_SEGMENT_PATTERN =
  '(?:(?:↑/↓|up/down)\\s+(?:to\\s+)?navigate|tab\\s+(?:to\\s+)?amend|ctrl\\+g\\s+(?:to\\s+)?edit/expand\\s+command)';
const COMPACT_PERMISSION_HINT_LINE_RE = new RegExp(
  `^${COMPACT_PERMISSION_HINT_SEGMENT_PATTERN}(?:\\s*[·•|]\\s*${COMPACT_PERMISSION_HINT_SEGMENT_PATTERN})*$`,
  'i',
);
const MODAL_PATH_LINE_RE = /^(?:~\/|\/|[A-Za-z]:\\|\.\.?\/)\S+$/;
const MODAL_META_FIELD_RE =
  /^(?:folder|directory|workspace|project|path|command|tool|action|target|cwd|working directory)\s*:\s*\S/i;
const MODAL_TRUST_DISCLAIMER_RE =
  /^(?:(?:claude(?:\s+code)?|codex|gemini(?:\s+cli)?|opencode|antigravity|trusting\s+this\s+(?:folder|project|directory))\s+(?:may|can|will|allows?)\s+|accessing\s+(?:workspace|folder|directory|project)\s*:)/i;

export const PURE_CLOCK_RE = /^\d{1,2}:\d{2}(?::\d{2})?$/;
export const PUA_ICON_RE = /[\uE000-\uF8FF\u{F0000}-\u{FFFFD}]/gu;
const HAS_PUA_ICON_RE = /[\uE000-\uF8FF\u{F0000}-\u{FFFFD}]/u;
export const BOX_DRAWING_NO_PIPE_RE = /[\u2500-\u2501\u2504-\u257F]/g;
export const LEADING_ASSISTANT_BULLET_RE = /^[●•◆◇]\s/;
// Decorative glyphs used in interactive TUI footers/status bars (never assistant bullets `●`/`•`).
const TUI_FOOTER_GLYPH_CLASS =
  '⏵▸▹▶›»⏸⏱⚡💡ⓘℹ◉◎○◌◐◑◒◓⬢⎇⑂◫⟲↻⤵⤴⚙\u{1F4C1}\u{1F333}\u{1FA99}\u{1F4B2}\u{1F4BE}\u{1F465}\u{1F9E0}\uFE0F';
const LEADING_TUI_FOOTER_GLYPH_RE = new RegExp(`^[${TUI_FOOTER_GLYPH_CLASS}\\s]+`, 'u');
const TRAILING_TUI_FOOTER_GLYPH_RE = new RegExp(`[${TUI_FOOTER_GLYPH_CLASS}\\s]+$`, 'u');
const HAS_TUI_BRANCH_ICON_RE = /[\u2442\u2387\u{1F4C1}\u{1F333}]/u;
const HAS_TUI_MODEL_OR_PROVIDER_ICON_RE = /[\u25C9\u25CE\u25CB\u25CC\u25D0-\u25D3\u2B22\u26A1]/u;
const STANDALONE_TUI_BRAND_ICON_RE = /^π$/u;

const TUI_TIP_LINE_RE =
  /^tip:\s+.*(?:(?:^|\s)\/[a-z][a-z0-9_-]*\b|\b(?:ctrl|alt|cmd|meta|opt|shift)\s*\+|\b(?:shift\+tab|esc(?:ape)?)\b|\?\s+for\b|--[a-z][a-z0-9-]*|\b(?:shortcuts|plan mode|auto-accept|approval mode)\b)/i;

const KEY_SPEC_PATTERN =
  '(?:\\?|(?:(?:ctrl|alt|cmd|meta|opt|shift)\\s*\\+\\s*)+(?:[a-z0-9]|tab|enter|return|esc|escape|space|up|down|left|right)|(?:esc(?:ape)?|tab|enter|return)(?:\\s+(?:twice|again))?)';
const SHORTCUT_HINT_RE = new RegExp(
  `^(?:press\\s+)?${KEY_SPEC_PATTERN}\\s+(?:again\\s+)?(?:to|for)\\s+[a-z0-9/-]+(?:\\s+[a-z0-9/-]+){0,4}$`,
  'i',
);

const RESETS_IN_RE =
  /^(?:resets?|renews?|refreshes?)\s+(?:in\s+)?\d+\s*[dhms](?:\s*\d+\s*[dhms])*$/i;
const BARE_TELEMETRY_PREFIX_RE =
  /^(?:context(?:\s+left)?|ctx|tokens?|quota|usage|limit|resets?(?:\s+in)?|cost|spend)\s*:$/i;
const COMPOUND_DURATION_RE = /^(?:\d+\s*[dh]\s*\d+\s*[hm](?:\s*\d+\s*[ms])?|\d+\s*m\s*\d+\s*s)$/i;

const STRONG_MODE_SEGMENT_RE =
  /^(?:accept[- ]edits?(?:\s+on|\s+off)?|accepting\s+edits?|auto[- ]accept(?:\s+edits?)?(?:\s+on|\s+off)?|auto[- ]approve(?:\s+on|\s+off)?|auto[- ]edit(?:\s+on|\s+off)?|review[- ]edits?|ask[- ]before[- ]edits?|bypass\s+permissions(?:\s+on|\s+off)?|dangerously\s+skip\s+permissions|full[- ]auto|yolo(?:\s+mode)?|plan\s+mode(?:\s+on|\s+off)?|normal\s+mode|edit\s+mode|build\s+mode|agent\s+mode|ask\s+mode|default\s+mode|safe\s+mode|no\s+sandbox|sandbox(?:\s+on|\s+off)?|workspace-write|read-only|danger-full-access)$/i;
const SUPPORTING_MODE_SEGMENT_RE = /^(?:plan|build|edit|agent|ask|normal|insert|vim|code)$/i;

const STRONG_EFFORT_SEGMENT_RE =
  /^(?:xhigh|effort:\s*(?:xhigh|high|medium|med|low|minimal|max|auto|off)|reasoning:\s*(?:xhigh|high|medium|med|low|minimal|max|auto|off)|thinking:\s*(?:xhigh|high|medium|med|low|minimal|max|auto|on|off))$/i;
const SUPPORTING_EFFORT_SEGMENT_RE = /^(?:high|medium|med|low|minimal|max|auto)$/i;

const EXPLICIT_MODEL_LABEL_RE =
  /^(?:model:\s*[a-z0-9._:/+-]+(?:\s+[a-z0-9._:/+-]+){0,3}|(?:anthropic|openai|google|deepseek|xai|meta|mistral|qwen|moonshot|zhipu|minimax)\/[a-z0-9._:-]+)$/i;
const MODEL_NAME_SEGMENT_RE =
  /^(?:(?:gemini|claude|gpt|codex|opus|sonnet|haiku|deepseek|qwen|kimi|glm|minimax|llama|grok|mistral|o[134](?:-mini|-pro)?)(?:[-.\s/][a-z0-9._+-]+){0,4})$/i;

const METRIC_LABEL_TOKENS = new Set([
  'context',
  'ctx',
  'left',
  'remaining',
  'used',
  'free',
  'until',
  'auto-compact',
  'autocompact',
  'compact',
  'tokens',
  'token',
  'tok',
  'quota',
  'usage',
  'limit',
  'limits',
  'cost',
  'rate',
  'in',
  'out',
  'input',
  'output',
  'cached',
  'cache',
  'total',
  'session',
  'weekly',
  'daily',
  'window',
  'resets',
  'reset',
  'renews',
  'gemini',
  'claude',
  'gpt',
  'codex',
  'openai',
  'anthropic',
  'google',
  'opus',
  'sonnet',
  'haiku',
  'deepseek',
  'qwen',
  'kimi',
  'glm',
  'minimax',
  'pro',
  'flash',
]);

const NAMED_METRIC_LABEL_TOKENS = new Set([
  'context',
  'ctx',
  'tokens',
  'token',
  'tok',
  'quota',
  'usage',
  'limit',
  'limits',
  'cost',
  'cached',
  'cache',
  'auto-compact',
  'autocompact',
]);

const METRIC_PCT_TOKEN_RE = /^[~≈]?\d+(?:\.\d+)?%$/;
const METRIC_SCALED_RATIO_TOKEN_RE =
  /^[~≈]?(?:\d+(?:[.,]\d+)?[kKmMbB]\/\d+(?:[.,]\d+)?[kKmMbB]?|\d+(?:[.,]\d+)?%?\/\d+(?:[.,]\d+)?[kKmMbB])$/;
const METRIC_PLAIN_RATIO_TOKEN_RE = /^[~≈]?\d+(?:[.,]\d+)?\/\d+(?:[.,]\d+)?$/;
const METRIC_KM_TOKEN_RE = /^[~≈↑↓↗↘]?\d+(?:[.,]\d+)?[kKmMbB]$/;
const METRIC_DURATION_TOKEN_RE = /^\d+[dhms](?:\d+[dhms])*$/i;
const METRIC_COST_TOKEN_RE = /^\$\d+(?:\.\d+)?$/;
const METRIC_BAR_TOKEN_RE = /^[█▓▒░▆▅▄▃▂▁■□▪▫▰▱↑↓↗↘←→~≈-]+$/;
const METRIC_PLAIN_INT_RE = /^[↑↓]?\d{1,3}(?:,\d{3})*$/;
const SUPPORTING_PROVIDER_SEGMENT_RE =
  /^(?:chatgpt(?:\s+(?:plus|pro|team|enterprise))?|openai|anthropic|claude\s+(?:pro|max|api|code)|google(?:\s+(?:ai|cloud|gemini))?|vertex(?:\s+ai)?|bedrock|aws\s+bedrock|(?:github\s+)?copilot|openrouter|groq|xai|deepseek|moonshot|zhipu|minimax|mistral|ollama|lm\s*studio|azure(?:\s+openai)?|fireworks|together|cerebras|antigravity|\(sub\))$/i;
const ROOTED_PATH_SEGMENT_RE = /^[^\s/\\():;?!—–]+(?: [^\s/\\():;?!—–]+){0,3}$/;
const PLAIN_BRANCH_OR_RELPATH_RE =
  /^[a-zA-Z0-9._-]+(?:\/[a-zA-Z0-9._-]+){0,4}\*?(?:\s*\([a-zA-Z0-9._/@-]+\*?\)|\s+(?:[+*~?!±↑↓]\d*|[+-]\d+)){0,4}$/;
const TRAILING_BRANCH_META_RE =
  /(?:\s*\([a-zA-Z0-9._/@-]+\*?\)|\s+(?:[+*~?!±↑↓]\d*|[+-]\d+)){1,4}$/;

function isSupportingRootedPath(candidate: string): boolean {
  if (!candidate || candidate.length > 240) return false;
  if (candidate === '~') return true;

  let rest: string;
  let allowSingleSegmentSpaces = true;
  if (candidate.startsWith('~/') || candidate.startsWith('~\\')) {
    rest = candidate.slice(2);
  } else if (/^[A-Za-z]:[\\/]/.test(candidate)) {
    rest = candidate.slice(3);
  } else if (candidate.startsWith('…/') || candidate.startsWith('…\\')) {
    rest = candidate.slice(2);
  } else if (candidate.startsWith('.../') || candidate.startsWith('...\\')) {
    rest = candidate.slice(4);
  } else if (candidate.startsWith('/')) {
    rest = candidate.slice(1);
    // Reject single-slash command prose like `/help shows available commands` while
    // allowing single-segment `/tmp` or multi-segment `/Volumes/Work/My Projects/24hours`.
    allowSingleSegmentSpaces = false;
  } else {
    return false;
  }

  if (!rest) return candidate !== '/';
  const normalized = rest.replace(/[\\/]+$/, '');
  if (!normalized) return true;
  const parts = normalized.split(/[\\/]/);
  if (parts.length > 24) return false;
  if (parts.length === 1 && !allowSingleSegmentSpaces && parts[0]!.includes(' ')) {
    return false;
  }
  return parts.every((part) => part.length > 0 && ROOTED_PATH_SEGMENT_RE.test(part));
}

function isSupportingBranchOrPathSegment(segment: string): boolean {
  if (PLAIN_BRANCH_OR_RELPATH_RE.test(segment)) return true;
  const withoutTrailingBranchMeta = segment.replace(TRAILING_BRANCH_META_RE, '').trim();
  return (
    isSupportingRootedPath(segment) ||
    (withoutTrailingBranchMeta !== segment && isSupportingRootedPath(withoutTrailingBranchMeta))
  );
}

function isMetricLabelToken(rawToken: string): { isLabel: boolean; isNamedMetric: boolean } {
  const cleaned = rawToken.replace(/:$/, '').toLowerCase();
  if (!cleaned) return { isLabel: false, isNamedMetric: false };
  const parts = cleaned.split('/');
  if (parts.every((part) => METRIC_LABEL_TOKENS.has(part))) {
    return {
      isLabel: true,
      isNamedMetric: parts.some((part) => NAMED_METRIC_LABEL_TOKENS.has(part)),
    };
  }
  return { isLabel: false, isNamedMetric: false };
}

function isQuotaOrMetricSegment(segment: string): boolean {
  if (RESETS_IN_RE.test(segment)) return true;
  if (BARE_TELEMETRY_PREFIX_RE.test(segment)) return true;
  const unwrapped = segment
    .replace(/\(([^()]*)\)/g, ' $1 ')
    .replace(/(\d(?:[.,]\d+)?(?:[kKmMbB]|%)?)\s*\/\s*(\d(?:[.,]\d+)?[kKmMbB]?)/g, '$1/$2')
    .replace(/\s+/g, ' ')
    .trim();
  if (!unwrapped) return false;

  const tokens = unwrapped.split(' ');
  let hasStrongMetricValue = false;
  let hasNamedMetricLabel = false;
  let hasPlainNumeric = false;
  let hasDuration = false;

  for (const token of tokens) {
    if (
      METRIC_PCT_TOKEN_RE.test(token) ||
      METRIC_SCALED_RATIO_TOKEN_RE.test(token) ||
      METRIC_COST_TOKEN_RE.test(token) ||
      COMPOUND_DURATION_RE.test(token) ||
      PURE_CLOCK_RE.test(token)
    ) {
      hasStrongMetricValue = true;
      continue;
    }
    if (METRIC_KM_TOKEN_RE.test(token)) {
      hasStrongMetricValue = true;
      continue;
    }
    if (METRIC_DURATION_TOKEN_RE.test(token)) {
      hasDuration = true;
      continue;
    }
    if (METRIC_BAR_TOKEN_RE.test(token)) {
      continue;
    }
    if (METRIC_PLAIN_RATIO_TOKEN_RE.test(token) || METRIC_PLAIN_INT_RE.test(token)) {
      hasPlainNumeric = true;
      continue;
    }
    const labelInfo = isMetricLabelToken(token);
    if (labelInfo.isLabel) {
      if (labelInfo.isNamedMetric) hasNamedMetricLabel = true;
      continue;
    }
    return false;
  }

  return hasStrongMetricValue || (hasNamedMetricLabel && (hasPlainNumeric || hasDuration));
}

function isShortcutHintSegment(segment: string): boolean {
  const parts = segment
    .split(/\s*,\s*/)
    .map((p) => p.trim())
    .filter(Boolean);
  return parts.length > 0 && parts.every((part) => SHORTCUT_HINT_RE.test(part));
}

export type StatusSegmentKind =
  | 'strong'
  | 'model'
  | 'effort'
  | 'mode'
  | 'provider'
  | 'branch'
  | 'icon'
  | 'none';

export function classifyTuiStatusSegment(rawSegment: string): StatusSegmentKind {
  const trimmedRaw = rawSegment.trim();
  if (!trimmedRaw) return 'none';
  const segment = trimmedRaw
    .replace(LEADING_TUI_FOOTER_GLYPH_RE, '')
    .replace(TRAILING_TUI_FOOTER_GLYPH_RE, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!segment) return 'icon';
  if (STANDALONE_TUI_BRAND_ICON_RE.test(segment)) return 'icon';

  // Check trailing parenthesized chrome hint, e.g. `bypass permissions on (shift+tab to cycle)`
  const parenMatch = /^(.+?)\s*\(([^()]+)\)$/.exec(segment);
  if (parenMatch) {
    const base = parenMatch[1]!.trim();
    const inner = parenMatch[2]!.trim();
    const innerIsChrome =
      isShortcutHintSegment(inner) ||
      RESETS_IN_RE.test(inner) ||
      isQuotaOrMetricSegment(inner) ||
      STRONG_EFFORT_SEGMENT_RE.test(inner) ||
      SUPPORTING_EFFORT_SEGMENT_RE.test(inner) ||
      /^see\s+\/[a-z0-9_-]+$/i.test(inner);
    if (innerIsChrome) {
      const baseKind = classifyTuiStatusSegment(base);
      if (baseKind !== 'none') return 'strong';
    }
  }

  if (
    isShortcutHintSegment(segment) ||
    RESETS_IN_RE.test(segment) ||
    COMPOUND_DURATION_RE.test(segment) ||
    PURE_CLOCK_RE.test(segment) ||
    STRONG_MODE_SEGMENT_RE.test(segment) ||
    STRONG_EFFORT_SEGMENT_RE.test(segment) ||
    EXPLICIT_MODEL_LABEL_RE.test(segment) ||
    isQuotaOrMetricSegment(segment)
  ) {
    return 'strong';
  }
  if (MODEL_NAME_SEGMENT_RE.test(segment)) return 'model';
  if (SUPPORTING_EFFORT_SEGMENT_RE.test(segment)) return 'effort';
  if (SUPPORTING_MODE_SEGMENT_RE.test(segment)) return 'mode';
  if (SUPPORTING_PROVIDER_SEGMENT_RE.test(segment)) return 'provider';
  if (isSupportingBranchOrPathSegment(segment)) return 'branch';
  return 'none';
}

/**
 * Recognizes non-substantive TUI idle bottom-bar / footer / status redraws across interactive
 * Agent CLIs (shortcut hints, Tip lines, mode/model/effort footers, quota/context/token/countdown
 * bars, omp Unicode/NerdFont status lines, and Nerd-Font/PUA status cells) while never matching
 * genuine assistant output.
 */
export function isTuiIdleStatusChromeLine(cleanedLine: string): boolean {
  const trimmed = cleanedLine.trim();
  if (!trimmed) return false;
  if (LEADING_ASSISTANT_BULLET_RE.test(trimmed)) return false;

  const hadPuaIcon = HAS_PUA_ICON_RE.test(trimmed);
  const hadBranchIcon = HAS_TUI_BRANCH_ICON_RE.test(trimmed);
  const hadModelOrProviderIcon = HAS_TUI_MODEL_OR_PROVIDER_ICON_RE.test(trimmed);

  const stripped = trimmed
    .replace(BOX_DRAWING_NO_PIPE_RE, ' ')
    .replace(PUA_ICON_RE, ' ')
    .replace(/^[>❯$#%│┃|\s]+/, '')
    .replace(/[│┃|\s]+$/, '')
    .trim();

  if (!stripped) return hadPuaIcon;

  const collapsed = stripped
    .replace(LEADING_TUI_FOOTER_GLYPH_RE, '')
    .replace(TRAILING_TUI_FOOTER_GLYPH_RE, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!collapsed) return hadPuaIcon;

  if (TUI_TIP_LINE_RE.test(collapsed)) return true;

  // Split status bar cells across pipe/dot delimiters and wide horizontal column gaps (`  `).
  const segments = stripped
    .split(/\s*[│┃|·]\s*|\s+•\s+|\s{2,}/)
    .map((seg) => seg.trim())
    .filter(Boolean);
  if (segments.length === 0) return false;

  const kinds = segments.map(classifyTuiStatusSegment);
  if (kinds.includes('none')) return false;

  if (kinds.length === 1) {
    const only = kinds[0]!;
    if (only === 'strong') return true;
    if (
      hadPuaIcon &&
      (only === 'model' ||
        only === 'effort' ||
        only === 'mode' ||
        only === 'provider' ||
        only === 'branch')
    ) {
      return true;
    }
    if (only === 'branch' && hadBranchIcon) return true;
    if ((only === 'model' || only === 'provider') && hadModelOrProviderIcon) return true;
    return false;
  }

  if (kinds.includes('strong')) return true;
  const hasModel = kinds.includes('model');
  const hasEffortOrMode = kinds.includes('effort') || kinds.includes('mode');
  const hasProvider = kinds.includes('provider');
  if (hasModel && (hasEffortOrMode || hasProvider)) return true;
  if ((hadPuaIcon || hadModelOrProviderIcon) && (hasModel || hasProvider)) return true;
  if ((hadPuaIcon || hadBranchIcon) && kinds.includes('branch')) return true;
  return false;
}

interface UnwrappedBoxLine {
  text: string;
  isBoxed: boolean;
  isUnicodeBoxed: boolean;
}

function unwrapClosedBoxLine(rawLine: string): UnwrappedBoxLine | null {
  const trimmed = rawLine.trim();
  if (!trimmed) return null;
  const closedMatch = CLOSED_BOX_LINE_RE.exec(trimmed);
  if (closedMatch) {
    const border = closedMatch[1]!;
    const inner = closedMatch[2]!;
    // Reject Markdown tables (`| col1 | col2 |`) with interior ASCII pipes
    if (border === '|' && inner.includes('|')) {
      return null;
    }
    const unwrapped = inner.trim();
    return unwrapped ? { text: unwrapped, isBoxed: true, isUnicodeBoxed: border !== '|' } : null;
  }
  // Reject single-sided vertical bar quotes / log gutters (`│ ...`, `┃ ...`, `| ...`)
  if (SINGLE_SIDED_QUOTE_PREFIX_RE.test(trimmed)) {
    return null;
  }
  return { text: trimmed, isBoxed: false, isUnicodeBoxed: false };
}

interface FenceState {
  char: '`' | '~';
  len: number;
}

function updateFenceState(
  rawLine: string,
  current: FenceState | null,
): { next: FenceState | null; isFenceLine: boolean } {
  const trimmed = rawLine.trim();
  if (!trimmed) return { next: current, isFenceLine: false };
  const match = FENCE_OPEN_RE.exec(trimmed);
  if (!match) return { next: current, isFenceLine: false };
  const marker = match[1]!;
  const rest = match[2]!.trim();
  const char = marker[0] as '`' | '~';
  const len = marker.length;

  if (current) {
    if (char === current.char && len >= current.len && rest.length === 0) {
      return { next: null, isFenceLine: true };
    }
    return { next: current, isFenceLine: false };
  }

  // Opening backtick fence cannot contain backticks in its info string (rejects inline ```code```)
  if (char === '`' && rest.includes('`')) {
    return { next: null, isFenceLine: false };
  }
  return { next: { char, len }, isFenceLine: true };
}

function computeTrailingFenceState(text: string): FenceState | null {
  if (!text) return null;
  let activeFence: FenceState | null = null;
  for (const line of text.split('\n')) {
    activeFence = updateFenceState(line, activeFence).next;
  }
  return activeFence;
}

function isActiveInteractiveAuthEvidenceLine(
  trimmed: string,
  unwrapped: UnwrappedBoxLine | null,
  collapsed: string,
): boolean {
  if (!collapsed) return false;
  if (
    !collapsed.startsWith('○') &&
    (MODAL_SELECTED_NUMBERED_OPTION_RE.test(collapsed) ||
      MODAL_AUTH_SELECTOR_OPTION_RE.test(collapsed) ||
      MODAL_SELECTOR_OPTION_RE.test(collapsed) ||
      ACTIVE_RADIO_CHECKBOX_RE.test(collapsed))
  ) {
    return true;
  }
  if (unwrapped?.isUnicodeBoxed && isInteractivePromptOptionLine(trimmed, true)) {
    return true;
  }
  if (
    isModalHintLine(collapsed) ||
    AUTH_URL_LINE_RE.test(collapsed) ||
    AUTH_DEVICE_CODE_LINE_RE.test(collapsed) ||
    AUTH_INPUT_PROMPT_LINE_RE.test(collapsed) ||
    AUTH_WAITING_BROWSER_LINE_RE.test(collapsed)
  ) {
    return true;
  }
  return false;
}

interface ParsedAuthOption {
  selected: boolean;
  usesAngleBracketSelector: boolean;
  numbered: boolean;
  optionNumber: number | null;
}

function isModalHintLine(collapsed: string, permissionPicker = false): boolean {
  const inner =
    collapsed.startsWith('(') && collapsed.endsWith(')')
      ? collapsed.slice(1, -1).trim()
      : collapsed;
  // Compact agy key labels require permission picker context before extending a prompt.
  return (
    MODAL_HINT_LINE_RE.test(inner) ||
    (permissionPicker && COMPACT_PERMISSION_HINT_LINE_RE.test(inner))
  );
}

function parseAuthOptionCandidate(rawLine: string): ParsedAuthOption | null {
  const unwrapped = unwrapClosedBoxLine(rawLine);
  if (!unwrapped) return null;
  const collapsed = unwrapped.text.replace(/\s+/g, ' ').trim();
  if (!collapsed || collapsed.length > 100 || collapsed.includes('`')) return null;
  if (REGEX_LITERAL_RE.test(collapsed)) return null;

  const selMatch = /^([❯>›●○◉])\s*(?:(\d+)[.)]\s+)?(\S.*)$/.exec(collapsed);
  if (selMatch) {
    const glyph = selMatch[1]!;
    const numStr = selMatch[2];
    const label = selMatch[3]!.trim();
    // Assistant prose bullets commonly start with `● `; require numbered `● 1. ...` for `●`.
    if (glyph === '●' && numStr === undefined) return null;
    if (!MODAL_AUTH_CHOICE_LABEL_RE.test(label)) return null;
    return {
      selected: glyph !== '○',
      usesAngleBracketSelector: glyph === '>',
      numbered: numStr !== undefined,
      optionNumber: numStr ? Number.parseInt(numStr, 10) : null,
    };
  }

  const numMatch = /^(\d+)[.)]\s+(\S.*)$/.exec(collapsed);
  if (numMatch) {
    const label = numMatch[2]!.trim();
    if (!MODAL_AUTH_CHOICE_LABEL_RE.test(label)) return null;
    return {
      selected: false,
      usesAngleBracketSelector: false,
      numbered: true,
      optionNumber: Number.parseInt(numMatch[1]!, 10),
    };
  }

  if (MODAL_AUTH_CHOICE_LABEL_RE.test(collapsed)) {
    return {
      selected: false,
      usesAngleBracketSelector: false,
      numbered: false,
      optionNumber: null,
    };
  }

  return null;
}

function isPrecededByMarkdownBlockquote(lines: readonly string[], index: number): boolean {
  for (let i = index - 1; i >= 0; i -= 1) {
    const trimmed = lines[i]!.trim();
    if (!trimmed || PURE_BOX_OR_DIVIDER_RE.test(trimmed)) continue;
    const unwrapped = unwrapClosedBoxLine(trimmed);
    if (!unwrapped) return false;
    const collapsed = unwrapped.text.replace(/\s+/g, ' ').trim();
    return (
      MARKDOWN_QUOTE_PREFIX_RE.test(collapsed) && !MODAL_SELECTED_NUMBERED_OPTION_RE.test(collapsed)
    );
  }
  return false;
}

function matchPromptHeaderLine(rawLine: string): PromptHeaderMatch | null {
  const unwrapped = unwrapClosedBoxLine(rawLine);
  if (!unwrapped) return null;
  const collapsed = unwrapped.text.replace(/\s+/g, ' ').trim();
  if (!collapsed) return null;
  if (REGEX_LITERAL_RE.test(collapsed)) return null;
  if (collapsed.startsWith('`') || collapsed.startsWith('"') || collapsed.startsWith("'")) {
    return null;
  }

  // Interactive auth selector rows (e.g. `> 1. Google OAuth`, `● 1. Login with Google`,
  // or unselected `1. Google OAuth` paired with `> 2. Use a Google Cloud project`) are verified
  // as a single-selection option pair in `findLastPromptMatchInLines`.
  const authOption = parseAuthOptionCandidate(rawLine);
  if (authOption) {
    return {
      kind: 'auth',
      detail: AUTH_LOGIN_PROMPT_DETAIL,
      isAuthOptionPairFirst: true,
    };
  }

  if (NON_PROMPT_LIST_OR_CODE_PREFIX_RE.test(collapsed)) return null;

  // Option-picker lines may carry a leading selector (`>` / `❯`) on the option row itself,
  // while question lines must never start with a Markdown blockquote `>`.
  if (PERMISSION_ALLOW_ONCE_ALWAYS_LINE_RE.test(collapsed) && !collapsed.includes('`')) {
    return { kind: 'permission', detail: TOOL_PERMISSION_PROMPT_DETAIL };
  }
  if (PERMISSION_ALLOW_ONCE_OPTION_RE.test(collapsed) && !collapsed.includes('`')) {
    return {
      kind: 'permission',
      detail: TOOL_PERMISSION_PROMPT_DETAIL,
      isOptionPairFirst: true,
    };
  }

  if (MARKDOWN_QUOTE_PREFIX_RE.test(collapsed)) return null;

  if (TRUST_PROMPT_LINE_RE.test(collapsed)) {
    return { kind: 'trust', detail: TRUST_PROMPT_DETAIL };
  }
  if (
    PERMISSION_REQUESTING_LINE_RE.test(collapsed) ||
    PERMISSION_RUN_CMD_LINE_RE.test(collapsed) ||
    PERMISSION_WANT_PROCEED_LINE_RE.test(collapsed)
  ) {
    return { kind: 'permission', detail: TOOL_PERMISSION_PROMPT_DETAIL };
  }
  if (AUTH_INPUT_PROMPT_LINE_RE.test(collapsed) || AUTH_WAITING_BROWSER_LINE_RE.test(collapsed)) {
    return { kind: 'auth', detail: AUTH_LOGIN_PROMPT_DETAIL };
  }
  if (
    AUTH_SELECT_METHOD_LINE_RE.test(collapsed) ||
    AUTH_NOT_SIGNED_IN_LINE_RE.test(collapsed) ||
    AUTH_URL_OR_DEVICE_HEADER_RE.test(collapsed)
  ) {
    return {
      kind: 'auth',
      detail: AUTH_LOGIN_PROMPT_DETAIL,
      requiresAuthEvidence: true,
    };
  }
  return null;
}

export function isIdleInputBarLine(rawLine: string): boolean {
  const trimmed = rawLine.trim();
  if (!trimmed) return false;
  const stripped = trimmed
    .replace(/^[│┃║|]\s*/, '')
    .replace(/\s*[│┃║|]$/, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!stripped) return false;
  if (IDLE_INPUT_PROMPT_ONLY_RE.test(stripped)) return true;
  if (IDLE_INPUT_PLACEHOLDER_RE.test(stripped)) return true;
  return false;
}

export function endsWithIdleInputBar(cleanText: string): boolean {
  if (!cleanText) return false;
  const lines = cleanText.split(/\r\n|\r|\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const trimmed = lines[i]!.trim();
    if (!trimmed || PURE_BOX_OR_DIVIDER_RE.test(trimmed)) continue;
    if (isIdleInputBarLine(trimmed)) return true;
    if (isTuiIdleStatusChromeLine(trimmed)) continue;
    const unwrapped = unwrapClosedBoxLine(trimmed);
    if (unwrapped && isTuiIdleStatusChromeLine(unwrapped.text)) continue;
    return false;
  }
  return false;
}

export function isInteractivePromptOptionLine(rawLine: string, authContext = false): boolean {
  const unwrapped = unwrapClosedBoxLine(rawLine);
  if (!unwrapped) return false;
  const collapsed = unwrapped.text.replace(/\s+/g, ' ').trim();
  if (!collapsed || collapsed.length > 100) return false;
  if (MODAL_SELECTED_NUMBERED_OPTION_RE.test(collapsed)) return true;
  if (MODAL_PLAIN_NUMBERED_OPTION_RE.test(collapsed)) return true;
  if (MODAL_SELECTOR_OPTION_RE.test(collapsed)) return true;
  if (MODAL_PLAIN_OPTION_RE.test(collapsed)) return true;
  if (MODAL_AUTH_NUMBERED_OPTION_RE.test(collapsed)) return true;
  if (MODAL_AUTH_SELECTOR_OPTION_RE.test(collapsed)) return true;
  if (authContext && MODAL_AUTH_CHOICE_LABEL_RE.test(collapsed)) return true;
  if (PERMISSION_ALLOW_ONCE_ALWAYS_LINE_RE.test(collapsed)) return true;
  if (PERMISSION_ALLOW_ONCE_OPTION_RE.test(collapsed)) return true;
  if (PERMISSION_ALLOW_ALWAYS_OPTION_RE.test(collapsed)) return true;
  // Bracketed radio/checkbox choice inside modal, e.g. `[x] Yes` / `( ) No`
  const radioMatch = /^(?:\[[ xX*]\]|\([ *•●]\))\s+(\S.*)$/.exec(collapsed);
  if (
    radioMatch &&
    (MODAL_CHOICE_KEYWORD_PREFIX_RE.test(radioMatch[1]!) ||
      (authContext && MODAL_AUTH_CHOICE_LABEL_RE.test(radioMatch[1]!)))
  ) {
    return true;
  }
  return false;
}

function isInteractivePromptContinuationLine(
  rawLine: string,
  options: { authContext?: boolean; prevWasAuthUrl?: boolean; permissionPicker?: boolean } = {},
): boolean {
  const trimmed = rawLine.trim();
  if (!trimmed) return true;
  if (PURE_BOX_OR_DIVIDER_RE.test(trimmed)) return true;
  if (isIdleInputBarLine(trimmed)) return false;
  if (isTuiIdleStatusChromeLine(trimmed)) return true;

  const unwrapped = unwrapClosedBoxLine(trimmed);
  if (!unwrapped) {
    // Allow closed-empty or pure box-border lines; single-sided prose/quotes are not modal continuation
    return false;
  }
  const collapsed = unwrapped.text.replace(/\s+/g, ' ').trim();
  if (!collapsed || PURE_BOX_OR_DIVIDER_RE.test(collapsed)) return true;
  if (isTuiIdleStatusChromeLine(collapsed)) return true;
  if (isInteractivePromptOptionLine(trimmed, options.authContext)) return true;
  if (isModalHintLine(collapsed, options.permissionPicker)) return true;
  if (MODAL_PATH_LINE_RE.test(collapsed)) return true;
  if (MODAL_META_FIELD_RE.test(collapsed)) return true;
  if (MODAL_TRUST_DISCLAIMER_RE.test(collapsed)) return true;
  if (options.authContext) {
    if (AUTH_URL_LINE_RE.test(collapsed)) return true;
    if (options.prevWasAuthUrl && AUTH_WRAPPED_URL_CONT_RE.test(collapsed)) return true;
    if (AUTH_DEVICE_CODE_LINE_RE.test(collapsed)) return true;
    if (AUTH_CONTINUATION_LINE_RE.test(collapsed)) return true;
    if (AUTH_NOT_SIGNED_IN_LINE_RE.test(collapsed)) return true;
    if (AUTH_URL_OR_DEVICE_HEADER_RE.test(collapsed)) return true;
    if (AUTH_INPUT_PROMPT_WITH_VALUE_RE.test(collapsed)) return true;
  }
  const nestedHeader = matchPromptHeaderLine(trimmed);
  if (nestedHeader && !nestedHeader.isOptionPairFirst && !nestedHeader.isAuthOptionPairFirst) {
    return true;
  }
  return false;
}

interface MatchedPromptLocation {
  index: number;
  kind: PromptKind;
  detail: string;
  requiresAuthEvidence?: boolean;
}

function findLastPromptMatchInLines(lines: readonly string[]): MatchedPromptLocation | null {
  let matched: MatchedPromptLocation | null = null;
  let activeFence: FenceState | null = null;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const fence = updateFenceState(line, activeFence);
    activeFence = fence.next;
    if (fence.isFenceLine || activeFence !== null) {
      continue;
    }
    const hit = matchPromptHeaderLine(line);
    if (!hit) continue;
    if (hit.isOptionPairFirst) {
      // Require an adjacent `Allow always` option line within the next 2 non-empty lines
      let foundAlways = false;
      let checked = 0;
      for (let j = i + 1; j < lines.length && checked < 2; j += 1) {
        if (updateFenceState(lines[j]!, null).isFenceLine) break;
        const nextLine = lines[j]!.trim();
        if (!nextLine || PURE_BOX_OR_DIVIDER_RE.test(nextLine)) continue;
        checked += 1;
        const unwrapped = unwrapClosedBoxLine(nextLine);
        const collapsed = unwrapped?.text.replace(/\s+/g, ' ').trim() ?? '';
        if (collapsed && PERMISSION_ALLOW_ALWAYS_OPTION_RE.test(collapsed)) {
          foundAlways = true;
          break;
        }
      }
      if (!foundAlways) continue;
    }
    if (hit.isAuthOptionPairFirst) {
      const optA = parseAuthOptionCandidate(line);
      if (!optA) continue;
      // Reject `> 1. Google OAuth` when it immediately continues a Markdown blockquote (`> ...`)
      if (optA.usesAngleBracketSelector && isPrecededByMarkdownBlockquote(lines, i)) {
        continue;
      }
      // Require an adjacent sibling auth choice within the next 2 non-empty lines where
      // EXACTLY ONE option carries an active TUI cursor (rejecting both plain Markdown lists
      // with zero cursors and multi-line `> ` Markdown blockquotes with two cursors).
      let foundAuthSibling = false;
      let checked = 0;
      for (let j = i + 1; j < lines.length && checked < 2; j += 1) {
        if (updateFenceState(lines[j]!, null).isFenceLine) break;
        const nextLine = lines[j]!.trim();
        if (!nextLine || PURE_BOX_OR_DIVIDER_RE.test(nextLine)) continue;
        checked += 1;
        const optB = parseAuthOptionCandidate(nextLine);
        if (!optB) continue;
        const exactlyOneSelected = optA.selected !== optB.selected;
        const compatibleNumbering =
          optA.numbered === optB.numbered &&
          (!optA.numbered ||
            (optA.optionNumber !== null &&
              optB.optionNumber !== null &&
              optB.optionNumber === optA.optionNumber + 1));
        if (exactlyOneSelected && compatibleNumbering) {
          foundAuthSibling = true;
          break;
        }
      }
      if (!foundAuthSibling) continue;
    }
    matched = {
      index: i,
      kind: hit.kind,
      detail: hit.detail,
      requiresAuthEvidence: hit.requiresAuthEvidence,
    };
  }
  return matched;
}

export function appendRecentPromptText(prev: string, chunkText: string): string {
  if (!chunkText) return prev;
  let combined = prev ? `${prev}${chunkText}` : chunkText;
  let discardedPrefix = '';
  const lines = combined.split('\n');
  if (lines.length > RECENT_PROMPT_MAX_LINES) {
    const cutIdx = lines.length - RECENT_PROMPT_MAX_LINES;
    discardedPrefix = lines.slice(0, cutIdx).join('\n');
    combined = lines.slice(cutIdx).join('\n');
  }
  if (combined.length > RECENT_PROMPT_TEXT_LIMIT) {
    const rawCutPos = combined.length - RECENT_PROMPT_TEXT_LIMIT;
    const cut = combined.slice(rawCutPos);
    const firstNewline = cut.indexOf('\n');
    if (firstNewline >= 0 && firstNewline < cut.length - 1) {
      const charCutPos = rawCutPos + firstNewline + 1;
      discardedPrefix = discardedPrefix
        ? `${discardedPrefix}\n${combined.slice(0, charCutPos)}`
        : combined.slice(0, charCutPos);
      combined = cut.slice(firstNewline + 1);
    } else {
      discardedPrefix = discardedPrefix
        ? `${discardedPrefix}\n${combined.slice(0, rawCutPos)}`
        : combined.slice(0, rawCutPos);
      combined = cut;
    }
  }
  if (discardedPrefix) {
    const openFenceAtCut = computeTrailingFenceState(discardedPrefix);
    if (openFenceAtCut) {
      combined = `${openFenceAtCut.char.repeat(openFenceAtCut.len)}\n${combined}`;
    }
  }
  return combined;
}

function extractAngleBracketOptionNumber(rawLine: string): number | null {
  const unwrapped = unwrapClosedBoxLine(rawLine);
  if (!unwrapped) return null;
  const collapsed = unwrapped.text.replace(/\s+/g, ' ').trim();
  const match = /^>\s*(\d+)[.)]\s+\S/.exec(collapsed);
  return match ? Number.parseInt(match[1]!, 10) : null;
}

function hasValidSelectedNumberedOption(lines: readonly string[]): boolean {
  let hasSelected = false;
  let prevAngleNum: number | null = null;
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || PURE_BOX_OR_DIVIDER_RE.test(trimmed)) continue;
    // Never cross a Markdown code fence boundary when scanning trailing modal lines
    if (updateFenceState(rawLine, null).isFenceLine) {
      break;
    }
    const unwrapped = unwrapClosedBoxLine(trimmed);
    const collapsed = unwrapped?.text.replace(/\s+/g, ' ').trim() ?? '';
    const angleNum = extractAngleBracketOptionNumber(trimmed);
    if (angleNum !== null) {
      if (prevAngleNum !== null && angleNum > prevAngleNum) {
        // Consecutive ascending `> 1.` / `> 2.` lines indicate a Markdown blockquote, not a TUI cursor
        return false;
      }
      prevAngleNum = angleNum;
    } else {
      prevAngleNum = null;
    }
    if (collapsed && !collapsed.startsWith('○') && MODAL_SELECTED_NUMBERED_OPTION_RE.test(collapsed)) {
      hasSelected = true;
    }
  }
  return hasSelected;
}

function isHumanAuthInputEchoLine(
  rawLine: string,
  typedInput?: string,
  submittedInput?: string,
): boolean {
  const candidates = [typedInput?.trim() ?? '', submittedInput?.trim() ?? ''].filter(Boolean);
  if (candidates.length === 0) return false;
  const unwrapped = unwrapClosedBoxLine(rawLine);
  if (!unwrapped) return false;
  const collapsed = unwrapped.text.replace(/\s+/g, ' ').trim();
  if (!collapsed) return false;
  const strippedCursor = collapsed.replace(/^[❯>›]\s*/, '').trim();
  if (!strippedCursor) return false;

  if (MASKED_SECRET_ECHO_RE.test(strippedCursor)) {
    return true;
  }

  for (const candidate of candidates) {
    if (
      strippedCursor === candidate ||
      candidate.startsWith(strippedCursor) ||
      (candidate.length >= 2 &&
        (strippedCursor.endsWith(`: ${candidate}`) || strippedCursor.endsWith(`> ${candidate}`)))
    ) {
      return true;
    }
  }
  return false;
}

export interface PtyWaitingRecoveryOptions {
  typedAuthInput?: string;
  submittedAuthInput?: string;
}

export function classifyPtyWaitingRecovery(
  cleanPromptChunk: string,
  currentDetail?: string,
  options: PtyWaitingRecoveryOptions = {},
): 'idle' | 'working' | 'hold' {
  if (!cleanPromptChunk) return 'hold';
  const lines = cleanPromptChunk.split(/\r\n|\r|\n/);
  const lastPrompt = findLastPromptMatchInLines(lines);
  const relevantLines = lastPrompt ? lines.slice(lastPrompt.index + 1) : lines;
  const authContext =
    currentDetail === AUTH_LOGIN_PROMPT_DETAIL || lastPrompt?.kind === 'auth';
  const permissionPicker =
    currentDetail === TOOL_PERMISSION_PROMPT_DETAIL || lastPrompt?.kind === 'permission';
  const chunkHasSelectedNumbered = authContext && hasValidSelectedNumberedOption(relevantLines);

  let seenIdleInputBar = false;
  let seenSubstantive = false;
  let seenSubstantiveAfterIdle = false;
  let prevWasAuthUrl = false;

  for (const rawLine of relevantLines) {
    const trimmed = rawLine.trim();
    if (!trimmed || PURE_BOX_OR_DIVIDER_RE.test(trimmed)) {
      prevWasAuthUrl = false;
      continue;
    }
    if (isIdleInputBarLine(trimmed)) {
      seenIdleInputBar = true;
      seenSubstantiveAfterIdle = false;
      prevWasAuthUrl = false;
      continue;
    }
    const unwrapped = unwrapClosedBoxLine(trimmed);
    const collapsed = unwrapped?.text.replace(/\s+/g, ' ').trim() ?? '';
    if (
      isInteractivePromptContinuationLine(trimmed, { authContext, prevWasAuthUrl, permissionPicker })
    ) {
      prevWasAuthUrl =
        authContext &&
        Boolean(
          collapsed &&
            (AUTH_URL_LINE_RE.test(collapsed) ||
              (prevWasAuthUrl && AUTH_WRAPPED_URL_CONT_RE.test(collapsed))),
        );
      continue;
    }
    if (
      authContext &&
      isHumanAuthInputEchoLine(trimmed, options.typedAuthInput, options.submittedAuthInput)
    ) {
      prevWasAuthUrl = false;
      continue;
    }
    if (chunkHasSelectedNumbered) {
      const optNum = extractModalOptionNumber(trimmed);
      if (optNum !== null && optNum >= 1 && optNum <= 9) {
        prevWasAuthUrl = false;
        continue;
      }
    }
    prevWasAuthUrl = false;
    seenSubstantive = true;
    if (seenIdleInputBar) {
      seenSubstantiveAfterIdle = true;
    }
  }

  if (seenIdleInputBar && !seenSubstantiveAfterIdle) {
    return 'idle';
  }
  if (seenSubstantive) {
    return 'working';
  }
  return 'hold';
}

function extractModalOptionNumber(rawLine: string): number | null {
  const unwrapped = unwrapClosedBoxLine(rawLine);
  if (!unwrapped) return null;
  const collapsed = unwrapped.text.replace(/\s+/g, ' ').trim();
  if (!collapsed || collapsed.length > 100) return null;
  const match = /^(?:[❯>›●○◉]\s*)?(\d+)[.)]\s+\S/.exec(collapsed);
  if (!match) return null;
  return Number.parseInt(match[1]!, 10);
}

/**
 * Line-aware, high-precision detector for interactive CLI trust-folder, tool-permission,
 * and sign-in/authentication prompts that block on human confirmation or input before continuing.
 *
 * Preserves line boundaries to distinguish real standalone or closed-border modals from
 * single-sided quotes (`│ ...`), prose/lists, code/diffs/regex literals, and historical prompt
 * lines already superseded by an idle input bar or substantive continuation output.
 */
export function detectInteractivePromptWaiting(cleanText: string): string | undefined {
  if (!cleanText) return undefined;
  const lines = cleanText.split(/\r\n|\r|\n/);
  const lastMatch = findLastPromptMatchInLines(lines);
  if (!lastMatch) return undefined;

  const isAuth = lastMatch.kind === 'auth';
  const trailingLines = lines.slice(lastMatch.index + 1);
  const trailingHasSelectedNumbered = isAuth && hasValidSelectedNumberedOption(trailingLines);
  const permissionPicker =
    lastMatch.kind === 'permission' && hasValidSelectedNumberedOption(trailingLines);
  let trailingContentCount = 0;
  let lastMatchedOptionNumber: number | null = null;
  let hasAuthEvidence = !lastMatch.requiresAuthEvidence;
  let prevWasAuthUrl = false;
  let prevAngleOptionNum: number | null = null;

  for (let i = 0; i < trailingLines.length; i += 1) {
    const rawLine = trailingLines[i]!;
    const trimmed = rawLine.trim();
    if (!trimmed || PURE_BOX_OR_DIVIDER_RE.test(trimmed)) {
      prevWasAuthUrl = false;
      continue;
    }
    if (updateFenceState(rawLine, null).isFenceLine) {
      // Real interactive CLI modals never open a Markdown code fence between header and options
      return undefined;
    }
    if (isIdleInputBarLine(trimmed)) {
      return undefined;
    }
    if (isTuiIdleStatusChromeLine(trimmed)) {
      prevWasAuthUrl = false;
      continue;
    }
    const unwrapped = unwrapClosedBoxLine(trimmed);
    const collapsed = unwrapped?.text.replace(/\s+/g, ' ').trim() ?? '';
    if (unwrapped && isTuiIdleStatusChromeLine(unwrapped.text)) {
      prevWasAuthUrl = false;
      continue;
    }
    const angleNum = extractAngleBracketOptionNumber(trimmed);
    if (angleNum !== null) {
      if (prevAngleOptionNum !== null && angleNum > prevAngleOptionNum) {
        // Reject multi-line `> 1. ...\n> 2. ...` Markdown blockquotes
        return undefined;
      }
      prevAngleOptionNum = angleNum;
    } else {
      prevAngleOptionNum = null;
    }
    if (
      isInteractivePromptContinuationLine(trimmed, {
        authContext: isAuth,
        prevWasAuthUrl,
        permissionPicker,
      })
    ) {
      const optNum = extractModalOptionNumber(trimmed);
      if (optNum !== null) {
        lastMatchedOptionNumber = optNum;
      }
      if (isAuth && isActiveInteractiveAuthEvidenceLine(trimmed, unwrapped, collapsed)) {
        hasAuthEvidence = true;
      }
      prevWasAuthUrl =
        isAuth &&
        Boolean(
          collapsed &&
            (AUTH_URL_LINE_RE.test(collapsed) ||
              (prevWasAuthUrl && AUTH_WRAPPED_URL_CONT_RE.test(collapsed))),
        );
      trailingContentCount += 1;
      if (trailingContentCount > MAX_ACTIVE_PROMPT_TRAILING_CONTENT_LINES) {
        return undefined;
      }
      continue;
    }
    prevWasAuthUrl = false;
    // Accept a short sequential numbered modal choice (e.g., Claude Code option `3. Type here...`
    // or unselected option `1. ...` above a selected `> 2. ...` choice in an auth selector).
    const seqOptNum = extractModalOptionNumber(trimmed);
    if (
      seqOptNum !== null &&
      ((lastMatchedOptionNumber !== null && seqOptNum === lastMatchedOptionNumber + 1) ||
        (trailingHasSelectedNumbered && seqOptNum >= 1 && seqOptNum <= 9))
    ) {
      lastMatchedOptionNumber = seqOptNum;
      trailingContentCount += 1;
      if (trailingContentCount > MAX_ACTIVE_PROMPT_TRAILING_CONTENT_LINES) {
        return undefined;
      }
      continue;
    }
    // Allow up to 2 short command/context preview lines immediately under a permission/auth header
    // ONLY when an explicit modal option/hint line follows them before any Markdown code fence.
    let remainingHasModalOption = false;
    for (let k = i + 1; k < trailingLines.length; k += 1) {
      const later = trailingLines[k]!;
      if (updateFenceState(later, null).isFenceLine) {
        break;
      }
      const laterUnwrapped = unwrapClosedBoxLine(later);
      const laterCollapsed = laterUnwrapped?.text.replace(/\s+/g, ' ').trim() ?? '';
      if (
        isInteractivePromptOptionLine(later, isAuth) ||
        (laterCollapsed.length > 0 && isModalHintLine(laterCollapsed))
      ) {
        remainingHasModalOption = true;
        break;
      }
    }
    if (
      remainingHasModalOption &&
      trailingContentCount < 2 &&
      unwrapped &&
      !LEADING_ASSISTANT_BULLET_RE.test(unwrapped.text) &&
      unwrapped.text.length <= 160
    ) {
      trailingContentCount += 1;
      continue;
    }
    return undefined;
  }

  if (!hasAuthEvidence) {
    return undefined;
  }
  return lastMatch.detail;
}

/**
 * Normalizes terminal carriage-return (`\r`) spinner/progress overwrites and clear-line
 * sequences (`\x1b[2K`, `\x1b[K`) into the final visible line while keeping raw scrollback
 * lossless for xterm.js replay.
 */
export function collapseCarriageReturns(rawLine: string): string {
  if (!rawLine) return '';
  if (!rawLine.includes('\r')) {
    return stripAnsi(rawLine);
  }
  const segments = rawLine.split('\r');
  let result = '';
  for (const seg of segments) {
    const hasEraseLine = CSI_ERASE_LINE_RE.test(seg);
    const cleaned = stripAnsi(seg);
    if (cleaned.length > 0) {
      result = cleaned;
    } else if (hasEraseLine) {
      result = '';
    }
  }
  return result;
}

export function extractCleanPromptChunk(rawChunk: string): string {
  if (!rawChunk) return '';
  let currentRow: number | null = null;
  const withLayout = rawChunk.replace(
    CSI_CURSOR_OR_NEWLINE_RE,
    (match, p1: string | undefined, p2: string | undefined, cmd: string | undefined) => {
      if (!cmd) {
        if (match.includes('\n') && currentRow !== null) {
          currentRow += 1;
        }
        return '\n';
      }
      const n1 = p1 ? Number.parseInt(p1, 10) : 0;
      const n2 = p2 ? Number.parseInt(p2, 10) : 0;
      switch (cmd) {
        case 'H':
        case 'f': {
          const row = n1 > 0 ? n1 : 1;
          const col = n2 > 0 ? n2 : 1;
          if (currentRow !== null && row === currentRow && col > 1) {
            return '  ';
          }
          currentRow = row;
          return '\n';
        }
        case 'G': {
          const col = n1 > 0 ? n1 : 1;
          return col >= 2 ? '  ' : '\n';
        }
        case 'A':
        case 'F': {
          const delta = n1 > 0 ? n1 : 1;
          if (currentRow !== null) currentRow = Math.max(1, currentRow - delta);
          return '\n';
        }
        case 'B':
        case 'E': {
          const delta = n1 > 0 ? n1 : 1;
          if (currentRow !== null) currentRow += delta;
          return '\n';
        }
        case 'C': {
          const delta = n1 > 0 ? n1 : 1;
          return delta >= 2 ? '  ' : ' ';
        }
        case 'D':
          return '';
        default:
          return match;
      }
    },
  );
  return stripAnsi(withLayout)
    .replace(/\t/g, '  ')
    .replace(NON_NEWLINE_CONTROL_CHARS_RE, '');
}
