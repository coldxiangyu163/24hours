import { parseExternalPrUrl, type ScheduleExternalPrReviewResponse, type TaskResponse } from '@24hours/shared';
import { apiClient, ApiClientError } from '../../api/client';
import { translate } from '../../i18n/translate';
import type { TranslationKey } from '../../i18n';
import {
  applyReceiptUpdate,
  buildHandoffDeliveryToast,
  displayedWorkspaceId,
  getErrorMessage,
  isDisplayedWorkspace,
  mergeTaskUpdate,
  recordTaskChange,
  syncState,
  upsertHandoffState,
} from '../syncRuntime';
import type { AppSliceCreator, AppState } from '../types';

const PR_SCHEDULE_ERRORS: Readonly<Partial<Record<string, TranslationKey>>> = {
  EXTERNAL_PR_REVIEW_TEAM_REQUIRED: 'board.externalPr.teamRequired',
  EXTERNAL_PR_GITHUB_FAILED: 'board.externalPr.syncFailed',
  GH_AUTH_REQUIRED: 'board.externalPr.ghAuthRequired',
  GH_CLI_NOT_FOUND: 'board.externalPr.ghCliRequired',
};

export type BoardSlice = Pick<
  AppState,
  | 'boardFilterPreset'
  | 'selectedTaskId'
  | 'taskDrawerRequest'
  | 'consumeTaskDrawerRequest'
  | 'tasks'
  | 'handoffs'
  | 'handoffsTotal'
  | 'setSelectedTaskId'
  | 'openBoardWithFilters'
  | 'consumeBoardFilterPreset'
  | 'scheduleExternalPrReview'
  | 'loadMoreHandoffs'
  | 'createTask'
  | 'updateTask'
  | 'deleteTask'
  | 'transferTask'
  | 'handoffTask'
  | 'recordReview'
>;

function removeDisplayedTask(state: AppState, workspaceId: string, taskId: string) {
  const summary = state.workspaceSummaries[workspaceId];
  const history = summary?.taskHistory;
  return {
    tasks: state.tasks.filter(task => task.id !== taskId),
    selectedTaskId: state.selectedTaskId === taskId ? null : state.selectedTaskId,
    ...(summary && history?.some(task => task.id === taskId) && {
      workspaceSummaries: {
        ...state.workspaceSummaries,
        [workspaceId]: { ...summary, taskHistory: history.filter(task => task.id !== taskId) },
      },
    }),
  };
}

export const createBoardSlice: AppSliceCreator<BoardSlice> = (set, get) => ({
  boardFilterPreset: null,
  selectedTaskId: null,
  taskDrawerRequest: null,
  tasks: [],
  handoffs: [],
  handoffsTotal: null,

  setSelectedTaskId: (selectedTaskId, action) => {
    ++syncState.navigationSeq;
    set({
      selectedTaskId,
      taskDrawerRequest: selectedTaskId && action ? { taskId: selectedTaskId, action } : null,
    });
  },
  consumeTaskDrawerRequest: () => set({ taskDrawerRequest: null }),

  openBoardWithFilters: (filters) => {
    get().requestSettingsNavigation(() => {
      const wid = displayedWorkspaceId(get());
      if (!wid) return;
      ++syncState.navigationSeq;
      set((state) => ({
        activeView: 'board',
        boardFilterPreset: {
          workspaceId: wid,
          ...(filters.source !== undefined ? { source: filters.source } : {}),
          ...(filters.status !== undefined ? { status: filters.status } : {}),
          seq: (state.boardFilterPreset?.seq ?? 0) + 1,
        },
      }));
    });
  },

  consumeBoardFilterPreset: (seq) => {
    set((state) => (state.boardFilterPreset?.seq === seq ? { boardFilterPreset: null } : state));
  },

  loadMoreHandoffs: async (pageSize = 50) => {
    const wid = displayedWorkspaceId(get());
    if (!wid || syncState.loadMoreHandoffsInFlight.has(wid)) return { loaded: 0, hasMore: false };
    const reqTargetSeq = syncState.workspaceTargetSeq;
    const currentHandoffs = get().handoffs;
    const tailId = currentHandoffs[currentHandoffs.length - 1]?.id;
    syncState.loadMoreHandoffsInFlight.add(wid);
    try {
      const res = await apiClient.listHandoffs(
        wid,
        tailId ? { limit: pageSize, beforeId: tailId } : { limit: pageSize, offset: 0 },
      );
      if (reqTargetSeq !== syncState.workspaceTargetSeq || !isDisplayedWorkspace(get(), wid)) {
        return { loaded: 0, hasMore: false };
      }
      let newlyAdded = 0;
      let totalAfter = res.total;
      set((state) => {
        const existingIds = new Set(state.handoffs.map((item) => item.id));
        const appended = res.handoffs.filter((item) => !existingIds.has(item.id))
          .map(item => applyReceiptUpdate(item, state.receiptUpdates));
        newlyAdded = appended.length;
        const merged = appended.length > 0 ? [...state.handoffs, ...appended] : state.handoffs;
        const nextTotal =
          typeof res.total === 'number'
            ? Math.max(res.total, state.handoffsTotal ?? 0, merged.length)
            : state.handoffsTotal !== null
              ? Math.max(state.handoffsTotal, merged.length)
              : null;
        totalAfter = nextTotal ?? undefined;
        return {
          handoffs: merged,
          handoffsTotal: nextTotal,
        };
      });
      const currentLen = get().handoffs.length;
      const hasMore =
        typeof res.hasMore === 'boolean'
          ? res.hasMore
          : typeof totalAfter === 'number'
            ? currentLen < totalAfter
            : newlyAdded > 0 && res.handoffs.length >= pageSize;
      return { loaded: newlyAdded, hasMore };
    } finally {
      syncState.loadMoreHandoffsInFlight.delete(wid);
    }
  },

  createTask: async (payload, workspaceId) => {
    const openingWorkspaceId = displayedWorkspaceId(get());
    const wid = workspaceId ?? openingWorkspaceId;
    if (!wid) return null;
    try {
      const { task } = await apiClient.createTask(wid, payload);
      recordTaskChange(wid, task.id, task);
      const displayed = isDisplayedWorkspace(get(), wid);
      if (displayed) {
        set((state) => ({
          tasks: [task, ...state.tasks.filter((t) => t.id !== task.id)],
        }));
      }
      if (!displayed || openingWorkspaceId !== wid) void get().refreshWorkspaceSummaries();
      // Implicit callers may chain a handoff onto the currently displayed workspace.
      if (!displayed && !workspaceId) return null;
      get().pushToast({
        title: translate(get().locale, 'toast.task.createdTitle'),
        description: task.title,
        tone: 'success',
      });
      return task;
    } catch (err) {
      get().pushToast({
        title: translate(get().locale, 'toast.task.createFailed'),
        description: getErrorMessage(err),
        tone: 'error',
      });
      return null;
    }
  },

  scheduleExternalPrReview: async (workspaceId, payload) => {
    const updateBoard = ({ task, handoff }: Pick<ScheduleExternalPrReviewResponse, 'task' | 'handoff'>) => {
      if (isDisplayedWorkspace(get(), workspaceId)) {
        set((state) => {
          const current = state.tasks.find((item) => item.id === task.id);
          const handoffPatch = handoff && !state.handoffs.some((item) => item.id === handoff.id)
            ? upsertHandoffState(state, handoff, { isKnownNew: true }) : {};
          if (current && current.updatedAt > task.updatedAt) return handoffPatch;
          return { ...handoffPatch, tasks: [task, ...state.tasks.filter((item) => item.id !== task.id)] };
        });
      } else {
        void get().refreshWorkspaceSummaries();
      }
    };
    try {
      const result = await apiClient.scheduleExternalPrReview(workspaceId, payload);
      const { task, handoff } = result;
      updateBoard(result);
      if (handoff?.deliveryStatus === 'failed') {
        const { locale, pushToast } = get();
        pushToast({
          title: translate(locale, 'board.externalPr.advisorDeliveryFailed'),
          description: translate(locale, 'board.externalPr.advisorDeliveryRetry'),
          tone: 'warning',
        });
        return null;
      }
      return task;
    } catch (err) {
      const { locale, pushToast } = get();
      const code = err instanceof ApiClientError ? err.code : undefined;
      if (err instanceof ApiClientError && (code === 'EXTERNAL_PR_REMOTE_CLOSED' || code === 'EXTERNAL_PR_REMOTE_MERGED')) {
        const task = (err.details as Partial<TaskResponse> | undefined)?.task;
        if (task) updateBoard({ task });
        const key = code === 'EXTERNAL_PR_REMOTE_CLOSED' ? 'board.externalPr.remoteClosedNotice' : 'board.externalPr.remoteMergedNotice';
        pushToast({ title: translate(locale, key, { number: parseExternalPrUrl(payload.url)?.number ?? '' }), tone: 'warning' });
        return null;
      }
      const key = code ? PR_SCHEDULE_ERRORS[code] : undefined;
      pushToast({
        title: translate(locale, 'board.externalPr.scheduleFailed'),
        description: key ? translate(locale, key) : getErrorMessage(err),
        tone: 'error',
      });
      return null;
    }
  },

  updateTask: async (taskId, payload) => {
    const wid = displayedWorkspaceId(get());
    if (!wid) return null;
    const write = ++syncState.workspaceEventSeq;
    syncState.taskWriteSeq.set(taskId, write);
    try {
      const { task } = await apiClient.updateTask(wid, taskId, payload);
      if (!isDisplayedWorkspace(get(), wid)) return null;
      const current = get().tasks.find(t => t.id === taskId);
      if (current && (current.updatedAt > task.updatedAt || (current.updatedAt === task.updatedAt && syncState.taskWriteSeq.get(taskId) !== write))) return current;
      set((state) => ({ tasks: mergeTaskUpdate(state.tasks, task) }));
      return task;
    } catch (err) {
      get().pushToast({
        title: translate(get().locale, 'toast.task.updateFailed'),
        description: getErrorMessage(err),
        tone: 'error',
      });
      return null;
    } finally {
      if (syncState.taskWriteSeq.get(taskId) === write) syncState.taskWriteSeq.delete(taskId);
    }
  },

  deleteTask: async (taskId) => {
    const wid = displayedWorkspaceId(get());
    if (!wid) return;
    try {
      await apiClient.deleteTask(wid, taskId);
      recordTaskChange(wid, taskId, null);
      if (!isDisplayedWorkspace(get(), wid)) return;
      set((state) => removeDisplayedTask(state, wid, taskId));
      get().pushToast({
        title: translate(get().locale, 'toast.task.deletedTitle'),
        tone: 'info',
      });
    } catch (err) {
      get().pushToast({
        title: translate(get().locale, 'toast.task.deleteFailed'),
        description: getErrorMessage(err),
        tone: 'error',
      });
      throw err;
    }
  },

  transferTask: async (taskId, payload) => {
    const sourceWorkspaceId = displayedWorkspaceId(get());
    if (!sourceWorkspaceId) {
      throw new ApiClientError(404, 'WORKSPACE_NOT_FOUND', 'No workspace is selected.');
    }

    const result = await apiClient.transferTask(sourceWorkspaceId, taskId, payload);
    const { task, deletedSourceTaskId, handoff } = result;
    recordTaskChange(sourceWorkspaceId, deletedSourceTaskId, null);
    recordTaskChange(task.workspaceId, task.id, task);
    set((state) => {
      if (isDisplayedWorkspace(state, sourceWorkspaceId)) {
        return removeDisplayedTask(state, sourceWorkspaceId, deletedSourceTaskId);
      }
      if (isDisplayedWorkspace(state, task.workspaceId)) {
        return {
          tasks: [task, ...state.tasks.filter((item) => item.id !== task.id)],
          ...(handoff ? upsertHandoffState(state, handoff, { isKnownNew: true }) : {}),
        };
      }
      return state;
    });
    void get().refreshWorkspaceSummaries();

    const { locale, workspaces } = get();
    const workspace =
      workspaces.find((item) => item.id === task.workspaceId)?.name ?? task.workspaceId;
    get().pushToast({
      title: translate(locale, 'toast.task.transferredTitle', { workspace }),
      description: task.title,
      tone: 'success',
      dedupKey: `task-transfer:${task.id}`,
    });
    if (handoff && (handoff.writePending || handoff.deliveryStatus !== 'delivered')) {
      get().pushToast(
        buildHandoffDeliveryToast(locale, handoff, task.title, { isTaskHandoff: true }),
      );
    } else if (payload.dispatchToAdvisor && !handoff) {
      get().pushToast({
        title: translate(locale, 'toast.task.transferNotDispatched'),
        tone: 'warning',
      });
    }
    return result;
  },

  handoffTask: async (taskId, payload, workspaceId) => {
    const wid = workspaceId ?? displayedWorkspaceId(get());
    if (!wid) return false;
    try {
      const res = await apiClient.handoffTask(wid, taskId, payload);
      const displayed = isDisplayedWorkspace(get(), wid);
      if (displayed) {
        set((state) => ({
        tasks: mergeTaskUpdate(state.tasks, res.task),
          ...upsertHandoffState(state, res.handoff, { isKnownNew: true }),
        }));
      } else if (!workspaceId) {
        return false;
      }
      const toast = buildHandoffDeliveryToast(
        get().locale,
        res.handoff,
        res.handoff.message.slice(0, 100),
        {
          isTaskHandoff: true,
          escalated: res.escalated,
          manualEscalation: payload.kind === 'advisor_escalation',
        },
      );
      get().pushToast({
        ...toast,
        dedupKey:
          res.handoff.deliveryStatus === 'failed'
            ? `handoff-fail:${res.handoff.id}`
            : res.escalated
              ? `escalation:${taskId}`
              : `handoff:${res.handoff.id}`,
      });
      return res.handoff.deliveryStatus !== 'failed';
    } catch (err) {
      get().pushToast({
        title: translate(get().locale, 'toast.task.handoffFailed'),
        description: err instanceof ApiClientError && (err.code === 'PANE_TARGET_CHANGED' || err.code === 'PANE_NOT_FOUND')
          ? translate(get().locale, 'board.delivery.recipientChanged') : getErrorMessage(err),
        tone: 'error',
      });
      return false;
    }
  },

  recordReview: async (taskId, payload) => {
    const wid = displayedWorkspaceId(get());
    if (!wid) return false;
    try {
      const res = await apiClient.recordReview(wid, taskId, payload);
      if (!isDisplayedWorkspace(get(), wid)) return false;
      set((state) => ({
        tasks: mergeTaskUpdate(state.tasks, res.task),
        ...(res.handoff ? upsertHandoffState(state, res.handoff, { isKnownNew: true }) : {}),
      }));
      const locale = get().locale;
      const notifyFailed = res.handoff?.deliveryStatus === 'failed';
      const notifyQueued =
        res.handoff?.deliveryStatus === 'queued' ||
        res.handoff?.deliveryStatus === 'waiting_draft_shield' ||
        res.handoff?.deliveryStatus === 'waiting_idle';
      const escalatedWithoutAdvisor = res.escalated && !res.handoff;
      const decisionLabel =
        res.verdict.decision === 'approved'
          ? translate(locale, 'toast.review.decision.approved')
          : res.verdict.decision === 'changes_requested'
            ? translate(locale, 'toast.review.decision.changes_requested')
            : res.verdict.decision === 'escalated'
              ? translate(locale, 'toast.review.decision.escalated')
              : String(res.verdict.decision).replace('_', ' ');
      const queuedStatusLabel =
        res.handoff?.deliveryStatus === 'queued'
          ? translate(locale, 'toast.review.deliveryStatus.queued')
          : res.handoff?.deliveryStatus === 'waiting_draft_shield'
            ? translate(locale, 'toast.review.deliveryStatus.waiting_draft_shield')
            : res.handoff?.deliveryStatus === 'waiting_idle'
              ? translate(locale, 'toast.review.deliveryStatus.waiting_idle')
              : (res.handoff?.deliveryStatus.replace(/_/g, ' ') ?? '');
      get().pushToast({
        title: escalatedWithoutAdvisor
          ? translate(locale, 'toast.review.humanNeeded')
          : res.escalated
            ? translate(locale, 'toast.review.escalated')
            : translate(locale, 'toast.review.recorded', { decision: decisionLabel }),
        description: notifyFailed
          ? translate(locale, 'toast.review.notifyFailed', {
              reason:
                res.handoff?.deliveryError ||
                res.handoff?.error ||
                translate(locale, 'toast.review.paneMayBeStopped'),
            })
          : res.handoff?.writePending
            ? translate(locale, 'fmt.handoffDelivery.writing')
            : notifyQueued
              ? translate(locale, 'toast.review.notifyQueued', { status: queuedStatusLabel })
              : res.verdict.summary.slice(0, 90),
        tone: notifyFailed ? 'error' : res.escalated || notifyQueued ? 'warning' : 'success',
        dedupKey: res.escalated ? `escalation:${taskId}` : `review:${taskId}:${res.verdict.round}`,
      });
      return true;
    } catch (err) {
      get().pushToast({
        title: translate(get().locale, 'toast.review.recordFailed'),
        description: err instanceof ApiClientError && err.code === 'REVIEW_HEAD_CHANGED'
          ? translate(get().locale, 'board.drawer.verdict.changed') : getErrorMessage(err),
        tone: 'error',
      });
      return false;
    }
  },
});
