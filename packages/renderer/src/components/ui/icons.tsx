import { forwardRef, type ComponentPropsWithoutRef, type ForwardRefExoticComponent, type RefAttributes } from 'react';
import { HugeiconsIcon, type IconSvgElement } from '@hugeicons/react';
import {
  Activity01Icon,
  Alert02Icon,
  AlertCircleIcon,
  ArchiveArrowUpIcon,
  ArchiveIcon as ArchiveData,
  ArrowDataTransferHorizontalIcon,
  ArrowDown01Icon,
  ArrowDown02Icon,
  ArrowExpand01Icon,
  ArrowLeft02Icon,
  ArrowReloadHorizontalIcon,
  ArrowRight01Icon,
  ArrowRight02Icon,
  ArrowShrink02Icon,
  ArrowTurnBackwardIcon,
  ArrowUp01Icon,
  ArrowUp02Icon,
  ArrowUpDownIcon,
  ArrowUpRight01Icon,
  Attachment01Icon,
  BookOpen01Icon,
  Cancel01Icon,
  CancelCircleIcon,
  CheckListIcon,
  CheckmarkCircle02Icon,
  ChipIcon as ChipData,
  CircleDotIcon,
  Clock01Icon,
  CompassIcon,
  ComputerIcon,
  ComputerTerminal02Icon,
  Copy01Icon,
  Delete02Icon,
  Download04Icon,
  FileDiffIcon,
  File02Icon,
  FileSearchIcon,
  FileUploadIcon as FileUploadData,
  FilterHorizontalIcon,
  Flag02Icon,
  FlashIcon as FlashData,
  FloppyDiskIcon,
  Folder01Icon,
  FolderGitIcon,
  FolderOpenIcon as FolderOpenData,
  FolderSyncIcon as FolderSyncData,
  GitBranchIcon,
  GitCommitIcon,
  GitCompareIcon,
  GitMergeIcon,
  GitPullRequestIcon,
  Globe02Icon,
  Image01Icon,
  InboxIcon as InboxData,
  InformationCircleIcon,
  KanbanIcon,
  KeyboardIcon as KeyboardData,
  Layers01Icon,
  Layout2RowIcon,
  LayoutTwoColumnIcon,
  LeftToRightListBulletIcon,
  Link01Icon,
  LinkSquare02Icon,
  Logout03Icon,
  Menu01Icon,
  MinusSignIcon,
  Moon02Icon,
  MoreHorizontalIcon,
  Notification01Icon,
  Notification03Icon,
  PaintBoardIcon,
  PencilEdit02Icon,
  PinIcon as PinData,
  PinOffIcon,
  PlayIcon as PlayData,
  PlusSignIcon,
  Radar01Icon,
  RefreshIcon as RefreshData,
  Rocket01Icon,
  Search01Icon,
  SearchRemoveIcon,
  SecurityCheckIcon,
  SecurityWarningIcon,
  SentIcon,
  ServerStack01Icon,
  Settings02Icon,
  Shield01Icon,
  SidebarLeftIcon,
  SlidersHorizontalIcon,
  SparklesIcon as SparklesData,
  SquareLock02Icon,
  StopIcon as StopData,
  Sun03Icon,
  Tag01Icon,
  TaskDone01Icon,
  TextBoldIcon,
  TextFontIcon,
  TextItalicIcon,
  TextWrapIcon,
  Tick02Icon,
  TickDouble02Icon,
  TranslateIcon,
  UngroupIcon as UngroupData,
  UnfoldMoreIcon,
  UserGroupIcon,
  ViewIcon,
  ViewOffIcon,
  Wrench01Icon,
} from '@hugeicons/core-free-icons';

// 全应用图标的唯一来源，规则见 docs/design-system.md「图标」。
// 取自 Hugeicons 免费款（Stroke Rounded，MIT），描边用图标自带的 1.5，不另传 strokeWidth。
// 一个用途一个名字：页面只用这里导出的组件，尺寸写 size-3 / size-3.5 / size-4；按钮里的图标由 Button 统一尺寸。
// 运行、等待这类状态不用这里的图标，用 status-glyph.tsx 的 StatusGlyph。

// 不接受 strokeWidth：描边统一用图标自带的 1.5
export type IconProps = Omit<ComponentPropsWithoutRef<'svg'>, 'children' | 'strokeWidth'>;
export type IconComponent = ForwardRefExoticComponent<IconProps & RefAttributes<SVGSVGElement>>;

function defineIcon(name: string, data: IconSvgElement): IconComponent {
  const Icon = forwardRef<SVGSVGElement, IconProps>(function Icon(props, ref) {
    // 有读屏名称时作为图片读出，否则对读屏隐藏
    const labelled = props['aria-label'] !== undefined || props['aria-labelledby'] !== undefined;
    return (
      <HugeiconsIcon
        ref={ref}
        icon={data}
        data-icon={name}
        {...(labelled ? { role: 'img' } : { 'aria-hidden': true })}
        {...props}
      />
    );
  });
  Icon.displayName = name;
  return Icon;
}

// 加载转圈：和看板「工作中」的状态图形同一个造型（淡底环加一段弧），全应用只有这一种转圈。
// 用 24 的画布画，和其他图标同框；转动由调用方加 animate-spin，Spinner 已经带上。
const LOADING: IconSvgElement = [
  ['circle', { cx: '12', cy: '12', r: '8.5', stroke: 'currentColor', strokeOpacity: '0.25', strokeWidth: '2', key: '0' }],
  ['path', { d: 'M12 3.5a8.5 8.5 0 0 1 8.5 8.5', stroke: 'currentColor', strokeWidth: '2', strokeLinecap: 'round', key: '1' }],
];

// 动作
export const CloseIcon = defineIcon('CloseIcon', Cancel01Icon);
export const AddIcon = defineIcon('AddIcon', PlusSignIcon);
export const MinusIcon = defineIcon('MinusIcon', MinusSignIcon);
export const CheckIcon = defineIcon('CheckIcon', Tick02Icon);
export const CheckAllIcon = defineIcon('CheckAllIcon', TickDouble02Icon);
export const CopyIcon = defineIcon('CopyIcon', Copy01Icon);
export const EditIcon = defineIcon('EditIcon', PencilEdit02Icon);
export const DeleteIcon = defineIcon('DeleteIcon', Delete02Icon);
export const SaveIcon = defineIcon('SaveIcon', FloppyDiskIcon);
export const DownloadIcon = defineIcon('DownloadIcon', Download04Icon);
export const FileUploadIcon = defineIcon('FileUploadIcon', FileUploadData);
export const SendIcon = defineIcon('SendIcon', SentIcon);
export const SearchIcon = defineIcon('SearchIcon', Search01Icon);
export const SearchEmptyIcon = defineIcon('SearchEmptyIcon', SearchRemoveIcon);
export const FilterIcon = defineIcon('FilterIcon', FilterHorizontalIcon);
export const OptionsIcon = defineIcon('OptionsIcon', SlidersHorizontalIcon);
export const RefreshIcon = defineIcon('RefreshIcon', RefreshData);
export const ResetIcon = defineIcon('ResetIcon', ArrowTurnBackwardIcon);
export const RetryIcon = defineIcon('RetryIcon', ArrowReloadHorizontalIcon);
export const PlayIcon = defineIcon('PlayIcon', PlayData);
export const StopIcon = defineIcon('StopIcon', StopData);
export const MoreIcon = defineIcon('MoreIcon', MoreHorizontalIcon);
export const ExternalLinkIcon = defineIcon('ExternalLinkIcon', LinkSquare02Icon);
export const LinkIcon = defineIcon('LinkIcon', Link01Icon);
export const PinIcon = defineIcon('PinIcon', PinData);
export const UnpinIcon = defineIcon('UnpinIcon', PinOffIcon);
export const ShowIcon = defineIcon('ShowIcon', ViewIcon);
export const HideIcon = defineIcon('HideIcon', ViewOffIcon);
export const ExpandIcon = defineIcon('ExpandIcon', ArrowExpand01Icon);
export const ShrinkIcon = defineIcon('ShrinkIcon', ArrowShrink02Icon);
export const LogoutIcon = defineIcon('LogoutIcon', Logout03Icon);
export const AttachmentIcon = defineIcon('AttachmentIcon', Attachment01Icon);
export const WrapTextIcon = defineIcon('WrapTextIcon', TextWrapIcon);
export const SortIcon = defineIcon('SortIcon', ArrowUpDownIcon);
export const TransferIcon = defineIcon('TransferIcon', ArrowDataTransferHorizontalIcon);
export const UngroupIcon = defineIcon('UngroupIcon', UngroupData);
export const KeyboardIcon = defineIcon('KeyboardIcon', KeyboardData);

// 方向与布局
export const ChevronDownIcon = defineIcon('ChevronDownIcon', ArrowDown01Icon);
export const ChevronRightIcon = defineIcon('ChevronRightIcon', ArrowRight01Icon);
export const ChevronUpIcon = defineIcon('ChevronUpIcon', ArrowUp01Icon);
export const ChevronUpDownIcon = defineIcon('ChevronUpDownIcon', UnfoldMoreIcon);
export const ArrowRightIcon = defineIcon('ArrowRightIcon', ArrowRight02Icon);
export const ArrowLeftIcon = defineIcon('ArrowLeftIcon', ArrowLeft02Icon);
export const ArrowUpIcon = defineIcon('ArrowUpIcon', ArrowUp02Icon);
export const ArrowDownIcon = defineIcon('ArrowDownIcon', ArrowDown02Icon);
export const ArrowUpRightIcon = defineIcon('ArrowUpRightIcon', ArrowUpRight01Icon);
export const SidebarIcon = defineIcon('SidebarIcon', SidebarLeftIcon);
export const MenuIcon = defineIcon('MenuIcon', Menu01Icon);
export const ColumnsIcon = defineIcon('ColumnsIcon', LayoutTwoColumnIcon);
export const RowsIcon = defineIcon('RowsIcon', Layout2RowIcon);
export const LayersIcon = defineIcon('LayersIcon', Layers01Icon);
export const BoardIcon = defineIcon('BoardIcon', KanbanIcon);

// 反馈
export const WarningIcon = defineIcon('WarningIcon', Alert02Icon);
export const AlertIcon = defineIcon('AlertIcon', AlertCircleIcon);
export const InfoIcon = defineIcon('InfoIcon', InformationCircleIcon);
export const ErrorIcon = defineIcon('ErrorIcon', CancelCircleIcon);
export const SuccessIcon = defineIcon('SuccessIcon', CheckmarkCircle02Icon);
export const LoadingIcon = defineIcon('LoadingIcon', LOADING);
export const VerifiedIcon = defineIcon('VerifiedIcon', SecurityCheckIcon);
export const ShieldIcon = defineIcon('ShieldIcon', Shield01Icon);
export const ShieldWarningIcon = defineIcon('ShieldWarningIcon', SecurityWarningIcon);
export const BellIcon = defineIcon('BellIcon', Notification03Icon);
export const BellRingIcon = defineIcon('BellRingIcon', Notification01Icon);
export const LockIcon = defineIcon('LockIcon', SquareLock02Icon);
export const ActivityIcon = defineIcon('ActivityIcon', Activity01Icon);
export const ClockIcon = defineIcon('ClockIcon', Clock01Icon);

// 对象
export const BranchIcon = defineIcon('BranchIcon', GitBranchIcon);
export const MergeIcon = defineIcon('MergeIcon', GitMergeIcon);
export const PullRequestIcon = defineIcon('PullRequestIcon', GitPullRequestIcon);
export const IssueIcon = defineIcon('IssueIcon', CircleDotIcon);
export const FileReviewIcon = defineIcon('FileReviewIcon', FileSearchIcon);
export const CompareIcon = defineIcon('CompareIcon', GitCompareIcon);
export const CommitIcon = defineIcon('CommitIcon', GitCommitIcon);
export const RepositoryIcon = defineIcon('RepositoryIcon', FolderGitIcon);
export const FolderIcon = defineIcon('FolderIcon', Folder01Icon);
export const FolderOpenIcon = defineIcon('FolderOpenIcon', FolderOpenData);
export const FolderSyncIcon = defineIcon('FolderSyncIcon', FolderSyncData);
export const FileIcon = defineIcon('FileIcon', File02Icon);
export const DiffIcon = defineIcon('DiffIcon', FileDiffIcon);
export const TerminalIcon = defineIcon('TerminalIcon', ComputerTerminal02Icon);
export const GlobeIcon = defineIcon('GlobeIcon', Globe02Icon);
export const ServerIcon = defineIcon('ServerIcon', ServerStack01Icon);
export const ChipIcon = defineIcon('ChipIcon', ChipData);
export const MonitorIcon = defineIcon('MonitorIcon', ComputerIcon);
export const ImageIcon = defineIcon('ImageIcon', Image01Icon);
export const ArchiveIcon = defineIcon('ArchiveIcon', ArchiveData);
export const UnarchiveIcon = defineIcon('UnarchiveIcon', ArchiveArrowUpIcon);
export const ChecklistIcon = defineIcon('ChecklistIcon', CheckListIcon);
export const VerdictIcon = defineIcon('VerdictIcon', TaskDone01Icon);
export const DocsIcon = defineIcon('DocsIcon', BookOpen01Icon);
export const TeamIcon = defineIcon('TeamIcon', UserGroupIcon);
export const ToolsIcon = defineIcon('ToolsIcon', Wrench01Icon);
export const InboxIcon = defineIcon('InboxIcon', InboxData);
export const SettingsIcon = defineIcon('SettingsIcon', Settings02Icon);
export const TagIcon = defineIcon('TagIcon', Tag01Icon);
export const PriorityIcon = defineIcon('PriorityIcon', Flag02Icon);
export const MoonIcon = defineIcon('MoonIcon', Moon02Icon);
export const SunIcon = defineIcon('SunIcon', Sun03Icon);
export const ThemeIcon = defineIcon('ThemeIcon', PaintBoardIcon);
export const LanguageIcon = defineIcon('LanguageIcon', TranslateIcon);
export const FontIcon = defineIcon('FontIcon', TextFontIcon);
export const BoldIcon = defineIcon('BoldIcon', TextBoldIcon);
export const ItalicIcon = defineIcon('ItalicIcon', TextItalicIcon);
export const ListIcon = defineIcon('ListIcon', LeftToRightListBulletIcon);

// 角色与功能
export const PatrolIcon = defineIcon('PatrolIcon', Radar01Icon);
export const AdvisorIcon = defineIcon('AdvisorIcon', CompassIcon);
export const SparklesIcon = defineIcon('SparklesIcon', SparklesData);
export const FlashIcon = defineIcon('FlashIcon', FlashData);
export const RocketIcon = defineIcon('RocketIcon', Rocket01Icon);
