import type {
  AdapterId,
  AgentLanguage,
  MergeAuthority,
  PanePromptMode,
  PaneRole,
  ReviewMode,
  VerifyCommandConfig,
  WorkspaceConfig,
} from './domain.js';
import type {
  CreatePaneRequest,
  CreateWorkspaceRequest,
  UpdatePaneRequest,
  UpdateWorkspaceRequest,
} from './api.js';

export const TEAM_DRAFT_SECTIONS = [
  'team',
  'guidance',
  'git',
  'verify',
  'review',
  'merge',
] as const;
export type TeamDraftSectionId = (typeof TEAM_DRAFT_SECTIONS)[number];
export type TeamDraftGapField = TeamDraftSectionId | 'patrol' | 'general';
export type TeamDraftMode = 'create' | 'update';

export interface TeamDraftGap {
  code: string;
  field: TeamDraftGapField;
  message: string;
  detail?: string;
}

export interface TeamDraftClient {
  id: AdapterId;
  name: string;
  version?: string;
  supportsReadOnly: boolean;
}

export interface TeamDraftPane {
  key: string;
  existingPaneId?: string;
  name: string;
  role: PaneRole;
  adapterId?: AdapterId;
  model?: string;
  order: number;
  tab?: string;
  persistent?: boolean;
  autoRestart?: boolean;
}

export interface TeamDraftRolePrompt {
  paneKey: string;
  promptMode: PanePromptMode;
  systemPrompt?: string;
}

export interface TeamDraftGuidance {
  projectGuidance: string;
  inheritGlobalGuidance: boolean;
  agentLanguage: AgentLanguage;
  rolePrompts: TeamDraftRolePrompt[];
}

export interface TeamDraftGit {
  defaultBranch: string;
  worktreeEnabled: boolean;
}

export interface TeamDraftVerify {
  commands: VerifyCommandConfig[];
}

export interface TeamDraftReview {
  reviewMode: ReviewMode;
  maxReviewRounds: number;
}

export interface TeamDraftMerge {
  mergeAuthority: MergeAuthority;
}

export type TeamDraftPatrolReasonCode =
  | 'brief-requests-monitoring'
  | 'no-monitoring-requested';

export interface TeamDraftPatrolAdvice {
  recommended: boolean;
  reasonCode: TeamDraftPatrolReasonCode;
  reason: string;
  advisoryOnly: true;
  existingEnabledCount: number;
}

export interface TeamDraftEvidence {
  repoPath: string;
  repoRoot?: string;
  repoConfigPath?: string;
  repoConfigRevision?: string;
  hasRepoConfig: boolean;
  repoConfigHasExecFields: boolean;
  repoConfigTrusted?: boolean;
  existingGuidanceFiles: string[];
  recommendedVerifyCommands: string[];
  detectedClients: TeamDraftClient[];
  existingPaneCount: number;
  existingPatrolEnabledCount: number;
}

export interface TeamDraftBinding {
  mode: TeamDraftMode;
  repoPath: string;
  workspaceId?: string;
  workspaceUpdatedAt?: string;
  repoConfigRevision?: string | null;
}

export interface TeamDraftGeneratorInfo {
  adapterId: AdapterId;
  adapterName: string;
  model?: string;
}

export type TeamDraftSelection = Record<TeamDraftSectionId, boolean>;

export interface TeamDraftUpdatePlan {
  workspacePatch: UpdateWorkspaceRequest;
  paneUpdates: Array<{ paneId: string; payload: UpdatePaneRequest }>;
  paneCreates: CreatePaneRequest[];
  paneDeletes: string[];
}

export interface ApplyTeamDraftRequest {
  applyId: string;
  draft: TeamDraft;
  selection: TeamDraftSelection;
}

export interface ApplyTeamDraftResponse {
  workspace: WorkspaceConfig;
  appliedSections: TeamDraftSectionId[];
  alreadyApplied?: boolean;
}

export interface TeamDraft {
  draftId: string;
  name: string;
  generatedAt: string;
  mode: TeamDraftMode;
  workspaceId?: string;
  repoPath: string;
  brief: string;
  binding: TeamDraftBinding;
  generator: TeamDraftGeneratorInfo;
  evidence: TeamDraftEvidence;
  gaps: TeamDraftGap[];
  team: { panes: TeamDraftPane[] };
  guidance: TeamDraftGuidance;
  git: TeamDraftGit;
  verify: TeamDraftVerify;
  review: TeamDraftReview;
  merge: TeamDraftMerge;
  patrol: TeamDraftPatrolAdvice;
}

export interface GenerateTeamDraftRequest {
  brief: string;
  repoPath?: string;
  workspaceId?: string;
}

export interface GenerateTeamDraftResponse {
  draft: TeamDraft;
}
