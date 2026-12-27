import { parseExternalPrUrl, type RecordReviewResponse, type ScheduleExternalPrReviewResponse, type TaskResponse } from '@24hours/shared';
import { apiClient, ApiClientError } from '../../api/client';
import { translate } from '../../i18n/translate';
import type { TranslationKey } from '../../i18n';
import {
  applyReceiptUpdate,
  buildHandoffDeliveryToast,
  latestHandoff,
  reviewDeliveryNotice,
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
  | 'checkReviewReceipt'
>;

function applyReviewReceipt(
  set: Parameters<AppSliceCreator<BoardSlice>>[0], state: AppState, res: RecordReviewResponse,
) {
  const handoff = res.handoff && latestHandoff(state, res.handoff);
  set(current => ({
    tasks: mergeTaskUpdate(current.tasks, res.task),
    ...(handoff ? upsertHandoffState(current, handoff, { isKnownNew: !res.recovered }) : {}),
  }));
  const { locale, pushToast } = state;
  const decision = translate(locale, `toast.review.decision.${res.verdict.decision}`);
  const title = res.recovered
    ? translate(locale, 'toast.review.recovered', { decision })
    : res.escalated
      ? translate(locale, handoff ? 'toast.review.escalated' : 'toast.review.humanNeeded')
      : translate(locale, 'toast.review.recorded', { decision });
  pushToast({
    title,
    ...(res.notificationUnconfirmed
      ? { description: translate(locale, 'toast.review.notificationUnknown'), tone: 'warning' as const }
      : reviewDeliveryNotice(locale, handoff, res.escalated, res.verdict.summary.slice(0, 90))),
    dedupKey: res.escalated ? `escalation:${res.task.id}` : `review:${res.task.id}:${res.verdict.round}`,
  });
}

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

  createTask: async (payload, workspaceId, feedback) => {
    const openingWorkspaceId = displayedWorkspaceId(get());
    const wid = workspaceId ?? openingWorkspaceId;
    if (!wid) return null;
    const targetSeq = syncState.workspaceTargetSeq;
    try {
      const { task: saved, recovered } = await apiClient.createTask(wid, payload);
      if (targetSeq !== syncState.workspaceTargetSeq || saved.workspaceId !== wid) return null;
      const displayed = isDisplayedWorkspace(get(), wid);
      const live = displayed && get().tasks.find(task => task.id === saved.id);
      const task = live && live.updatedAt > saved.updatedAt ? live : saved;
      recordTaskChange(wid, task.id, task);
      if (displayed) {
        set((state) => ({
          tasks: [task, ...state.tasks.filter((t) => t.id !== task.id)],
        }));
      }
      if (!displayed || openingWorkspaceId !== wid) void get().refreshWorkspaceSummaries();
      // Implicit callers may chain a handoff onto the currently displayed workspace.
      if (!displayed && !workspaceId) return null;
      if (feedback === 'inline') return task;
      get().pushToast({
        title: translate(get().locale, recovered ? 'toast.task.recovered' : 'toast.task.createdTitle'),
        description: task.title,
        tone: 'success',
      });
      return task;
    } catch (err) {
      if (targetSeq !== syncState.workspaceTargetSeq || feedback === 'inline') return null;
      get().pushToast({
        title: translate(get().locale, payload.clientRequestId && (!(err instanceof ApiClientError) ||
          err.status >= 500 || err.status === 408) ? 'toast.task.createUnknown' : 'toast.task.createFailed'),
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

    const targetSeq = syncState.workspaceTargetSeq;
    const result = await apiClient.transferTask(sourceWorkspaceId, taskId, payload);
    if (targetSeq !== syncState.workspaceTargetSeq) return result;
    const { task, deletedSourceTaskId } = result;
    const handoff = result.handoff && latestHandoff(get(), result.handoff);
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

  handoffTask: async (taskId, payload, workspaceId, feedback) => {
    const wid = workspaceId ?? displayedWorkspaceId(get());
    if (!wid) return false;
    const targetSeq = syncState.workspaceTargetSeq;
    try {
      const res = await apiClient.handoffTask(wid, taskId, payload);
      if (targetSeq !== syncState.workspaceTargetSeq) return false;
      const displayed = isDisplayedWorkspace(get(), wid);
      const handoff = latestHandoff(get(), res.handoff);
      if (displayed) {
        set((state) => ({
          tasks: mergeTaskUpdate(state.tasks, res.task),
          ...upsertHandoffState(state, handoff, { isKnownNew: true }),
        }));
      } else if (!workspaceId) {
        return false;
      }
      const accepted = handoff.deliveryStatus !== 'failed' && handoff.deliveryStatus !== 'cancelled' &&
        handoff.deliveryStatus !== 'unconfirmed';
      if (feedback === 'inline') return accepted;
      const toast = buildHandoffDeliveryToast(
        get().locale,
        handoff,
        res.task.title.slice(0, 100),
        {
          isTaskHandoff: true,
          escalated: res.escalated,
          manualEscalation: payload.kind === 'advisor_escalation',
        },
      );
      get().pushToast({
        ...toast,
        dedupKey:
          handoff.deliveryStatus === 'failed'
            ? `handoff-fail:${handoff.id}`
            : res.escalated
              ? `escalation:${taskId}`
              : `handoff:${handoff.id}`,
      });
      return accepted;
    } catch (err) {
      if (targetSeq !== syncState.workspaceTargetSeq || feedback === 'inline') return false;
      get().pushToast({
        title: translate(get().locale, 'toast.task.handoffFailed'),
        description: err instanceof ApiClientError && err.code === 'TASK_ALREADY_ROUTED'
          ? translate(get().locale, 'toast.task.routedAlready')
          : err instanceof ApiClientError && (err.code === 'PANE_TARGET_CHANGED' || err.code === 'PANE_NOT_FOUND')
          ? translate(get().locale, 'board.delivery.recipientChanged') : getErrorMessage(err),
        tone: 'error',
      });
      return false;
    }
  },

  checkReviewReceipt: async (taskId, requestId, signal) => {
    const wid = displayedWorkspaceId(get());
    if (!wid) return 'unconfirmed';
    const targetSeq = syncState.workspaceTargetSeq;
    const current = () => !signal.aborted && targetSeq === syncState.workspaceTargetSeq && isDisplayedWorkspace(get(), wid);
    try {
      const result = await apiClient.getReviewReceipt(wid, taskId, requestId, signal);
      if (!current()) return 'unconfirmed';
      applyReviewReceipt(set, get(), result);
      return 'recorded';
    } catch (err) {
      if (current() && err instanceof ApiClientError && err.code === 'REVIEW_RECEIPT_NOT_FOUND') return 'missing';
      return 'unconfirmed';
    }
  },

  recordReview: async (taskId, payload) => {
    const wid = displayedWorkspaceId(get());
    if (!wid) return false;
    const targetSeq = syncState.workspaceTargetSeq;
    try {
      const res = await apiClient.recordReview(wid, taskId, payload);
      if (targetSeq !== syncState.workspaceTargetSeq) return false;
      if (!isDisplayedWorkspace(get(), wid)) return false;
      applyReviewReceipt(set, get(), res);
      return true;
    } catch (err) {
      if (targetSeq !== syncState.workspaceTargetSeq) return false;
      if (err instanceof ApiClientError && err.code === 'REVIEW_RECEIPT_NOT_FOUND') return 'missing';
      if (err instanceof ApiClientError && err.code === 'REVIEW_RESULT_UNKNOWN') return 'unconfirmed';
      const code = err instanceof ApiClientError ? err.code : undefined;
      if (code === 'REVIEW_UPDATED' || code === 'PANE_TARGET_CHANGED') void get().refreshActiveWorkspace();
      const { locale, pushToast } = get();
      pushToast({
        title: translate(locale, 'toast.review.recordFailed'),
        description: code === 'REVIEW_HEAD_CHANGED' ? translate(locale, 'board.drawer.verdict.changed')
          : code === 'REVIEW_UPDATED' ? translate(locale, 'board.reviewRevision.changed')
          : code === 'PANE_TARGET_CHANGED' ? translate(locale, 'board.delivery.recipientChanged') : getErrorMessage(err),
        tone: 'error',
      });
      return false;
    }
  },
});
