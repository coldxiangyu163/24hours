import { alertText } from '../../utils/alertText';
import { isCandidateReady } from '../../utils/taskFeedback';
import { translate } from '../../i18n/translate';
import {
  DESKTOP_NOTIFY_ALERT_KINDS,
  applyAlertToSummary,
  applyWorkspaceConfig,
  chooseWorkspaceConfig,
  dismissAlertNotices,
  emitDesktopNotification,
  isDisplayedWorkspace,
  latestPatrolStats,
  loadWorkspaceList,
  patchWarmWorkspaceSnapshot,
  recordWorkspaceDeletion,
  recordTaskChange,
  retainTaskHead,
  recordAlertMutation,
  removeWorkspace,
  removeWorkspaceSummaryTask,
  selectWorkspaceIfEmpty,
  syncState,
  toTrackedTaskFlags,
  toWorkspaceTaskSummaries,
  trimAlertWindow,
  upsertHandoffState,
  reflectDelivery,
  upsertPatrolRunState,
  upsertWorkspaceSummaryTask,
  withoutPaneIds,
} from '../syncRuntime';
import type { AppSliceCreator, AppState, RendererWorkspaceSummary } from '../types';

export type WsSyncSlice = Pick<
  AppState,
  'wsStatus' | '_wsNeedsResync' | 'setWsStatus' | 'handleWsEvent'
>;

export const createWsSyncSlice: AppSliceCreator<WsSyncSlice> = (set, get) => ({
  wsStatus: 'disconnected',
  _wsNeedsResync: false,

  setWsStatus: (wsStatus) => {
    const prevStatus = get().wsStatus;
    const prevNeedsResync = get()._wsNeedsResync;

    if (wsStatus === 'reconnecting') {
      set({ wsStatus, _wsNeedsResync: true });
      const { webAuthSession } = get();
      if (
        prevStatus !== 'reconnecting' &&
        webAuthSession?.webUiEnabled &&
        webAuthSession.authRequired &&
        webAuthSession.authenticated &&
        !syncState.sessionExpiryHandling
      ) {
        void get().fetchAuthSession();
      }
      return;
    }

    if (wsStatus === 'disconnected') {
      const leavingConnected = prevStatus === 'connected';
      set({ wsStatus, _wsNeedsResync: prevNeedsResync || leavingConnected });
      return;
    }

    if (wsStatus === 'connecting') {
      set({ wsStatus });
      return;
    }

    // wsStatus === 'connected'
    const shouldRefresh =
      prevStatus !== 'connected' &&
      (prevStatus === 'reconnecting' || prevStatus === 'disconnected' || prevNeedsResync);

    set({ wsStatus, _wsNeedsResync: false });

    if (shouldRefresh) void loadWorkspaceList('reconnect');
  },

  handleWsEvent: (event) => {
    if (!('workspaceId' in event) || event.type === 'pty:data') return;
    if (event.type === 'workspace:updated') {
      const { workspaceId, action, workspace } = event;
      if (action === 'deleted') {
        recordWorkspaceDeletion(workspaceId);
        void removeWorkspace(workspaceId);
        return;
      }
      const seq = ++syncState.workspaceEventSeq;
      if (action === 'created') syncState.workspaceDeletedSeq.delete(workspaceId);
      if (syncState.workspaceDeletedSeq.has(workspaceId)) return;
      if (workspace) {
        const state = get();
        const current = state.workspaces.find((item) => item.id === workspaceId);
        const chosen = chooseWorkspaceConfig(current, workspace, seq);
        if (chosen !== current) {
          syncState.workspaceMutationSeq.set(workspaceId, seq);
          set(applyWorkspaceConfig(state, chosen));
        }
        if (action === 'created') void selectWorkspaceIfEmpty(workspaceId);
      } else {
        syncState.workspaceMutationSeq.set(workspaceId, seq);
        void get()
          .refreshWorkspaceSummaries()
          .then(() => {
            if (action === 'created') void selectWorkspaceIfEmpty(workspaceId);
          });
      }
      return;
    }
    const { activeWorkspaceId, activeWorkspace, loadingSnapshot } = get();
    const switching = loadingSnapshot && activeWorkspace?.id !== activeWorkspaceId;
    const isForDisplay = switching
      ? event.workspaceId === activeWorkspace?.id
      : Boolean(activeWorkspaceId) && event.workspaceId === activeWorkspaceId;

    switch (event.type) {
      case 'pty:status': {
        const seq = ++syncState.workspaceEventSeq;
        if (syncState.workspaceDeletedSeq.has(event.workspaceId)) return;
        // A status can precede the first list response for its workspace.
        syncState.paneStatusMutationSeq.set(event.paneId, seq);
        const receivingState = get();
        const affectsDisplay = isForDisplay && isDisplayedWorkspace(receivingState, event.workspaceId);
        const prevActivePane = affectsDisplay
          ? receivingState.panes.find((p) => p.paneId === event.paneId)
          : undefined;
        const prevSummaryPane = receivingState.workspaceSummaries[event.workspaceId]?.panes?.find(
          (p) => p.paneId === event.paneId,
        );
        const prevStatus = prevActivePane?.status ?? prevSummaryPane?.status;
        const now = Date.now();

        set((state) => {
          const existingSummary = state.workspaceSummaries[event.workspaceId];
          if (!existingSummary) syncState.syntheticTaskSummaryWorkspaces.add(event.workspaceId);
          const prevSummaryPanes = existingSummary?.panes ?? [];
          const nextSummaryPanes = prevSummaryPanes.some((p) => p.paneId === event.paneId)
            ? prevSummaryPanes.map((p) => (p.paneId === event.paneId ? event.state : p))
            : [...prevSummaryPanes, event.state];

          const nextSummaries: Record<string, RendererWorkspaceSummary> = {
            ...state.workspaceSummaries,
            [event.workspaceId]: {
              ...existingSummary,
              runningPaneCount: nextSummaryPanes.filter((p) => p.status !== 'exited').length,
              openTaskCount: existingSummary?.openTaskCount ?? 0,
              enabledPatrolCount: existingSummary?.enabledPatrolCount ?? 0,
              panes: nextSummaryPanes,
            },
          };

          const statusChanged =
            prevStatus !== event.state.status || state.paneStatusSince[event.paneId] === undefined;
          const nextSince = statusChanged
            ? { ...state.paneStatusSince, [event.paneId]: now }
            : state.paneStatusSince;

          if (!affectsDisplay) {
            const warmWorkspaceSnapshots = patchWarmWorkspaceSnapshot(
              state.warmWorkspaceSnapshots,
              event.workspaceId,
              (entry) => {
                const exists = entry.panes.some((p) => p.paneId === event.paneId);
                const warmPanes = exists
                  ? entry.panes.map((p) => (p.paneId === event.paneId ? event.state : p))
                  : [...entry.panes, event.state];
                let warmUnseen = entry.unseenCompletedPaneIds;
                const nextStatus = event.state.status;
                if (prevStatus === 'working' && (nextStatus === 'done' || nextStatus === 'idle')) {
                  if (!warmUnseen.includes(event.paneId)) {
                    warmUnseen = [...warmUnseen, event.paneId];
                  }
                } else if (nextStatus !== 'done' && nextStatus !== 'idle') {
                  warmUnseen = withoutPaneIds(warmUnseen, [event.paneId]);
                }
                return {
                  ...entry,
                  panes: warmPanes,
                  unseenCompletedPaneIds: warmUnseen,
                };
              },
            );
            return {
              workspaceSummaries: nextSummaries,
              warmWorkspaceSnapshots,
              paneStatusSince: nextSince,
            };
          }

          const exists = state.panes.some((p) => p.paneId === event.paneId);
          const panes = exists
            ? state.panes.map((p) => (p.paneId === event.paneId ? event.state : p))
            : [...state.panes, event.state];
          if (prevActivePane?.activeTaskId !== event.state.activeTaskId) {
            nextSummaries[event.workspaceId] = {
              ...nextSummaries[event.workspaceId],
              tasks: toWorkspaceTaskSummaries(state.tasks, panes),
            };
          }

          let nextUnseen = state.unseenCompletedPaneIds;
          const nextStatus = event.state.status;
          if (prevStatus === 'working' && (nextStatus === 'done' || nextStatus === 'idle')) {
            const viewingPane =
              state.activeView === 'panes' &&
              (state.focusedPaneId === event.paneId || state.splitComparePaneId === event.paneId);
            if (!viewingPane && !nextUnseen.includes(event.paneId)) {
              nextUnseen = [...nextUnseen, event.paneId];
            }
          } else if (nextStatus !== 'done' && nextStatus !== 'idle') {
            nextUnseen = withoutPaneIds(nextUnseen, [event.paneId]);
          }

          return {
            panes,
            workspaceSummaries: nextSummaries,
            paneStatusSince: nextSince,
            unseenCompletedPaneIds: nextUnseen,
          };
        });

        if (
          !affectsDisplay &&
          event.state.activeTaskId &&
          prevSummaryPane?.activeTaskId !== event.state.activeTaskId &&
          receivingState.workspaceSummaries[event.workspaceId]?.tasks !== undefined &&
          !receivingState.workspaceSummaries[event.workspaceId]!.tasks!.some(
            (item) => item.id === event.state.activeTaskId,
          )
        ) {
          void get().refreshWorkspaceSummaries();
        }

        if (event.state.status === 'waiting_input' && prevStatus !== 'waiting_input') {
          const locale = get().locale;
          emitDesktopNotification(
            translate(locale, 'notif.paneWaitingInputTitle', { name: event.state.name }),
            event.state.statusDetail || translate(locale, 'notif.paneWaitingInputFallbackBody'),
            {
              workspaceId: event.workspaceId,
              paneId: event.paneId,
              view: 'panes',
            },
            `waiting_input:${event.paneId}`,
            (target) => get().handleNotificationTarget(target),
          );
        } else if (event.state.status === 'blocked' && prevStatus !== 'blocked') {
          const locale = get().locale;
          emitDesktopNotification(
            translate(locale, 'notif.paneBlockedTitle', { name: event.state.name }),
            event.state.statusDetail || translate(locale, 'notif.paneBlockedFallbackBody'),
            {
              workspaceId: event.workspaceId,
              paneId: event.paneId,
              view: 'panes',
            },
            `blocked:${event.paneId}`,
            (target) => get().handleNotificationTarget(target),
          );
        }
        break;
      }

      case 'board:updated': {
        if (syncState.workspaceDeletedSeq.has(event.workspaceId)) return;
        let receivedTask = event.task;
        if (event.reason === 'task_deleted' && event.taskId) {
          recordTaskChange(event.workspaceId, event.taskId, null);
          dismissAlertNotices(get(), a => a.workspaceId === event.workspaceId && a.taskId === event.taskId);
        } else if (event.task) {
          const tasks = isForDisplay ? get().tasks : get().warmWorkspaceSnapshots[event.workspaceId]?.tasks;
          const previous = tasks?.find(t => t.id === event.task!.id);
          if (previous && previous.updatedAt > event.task.updatedAt) return;
          receivedTask = retainTaskHead(previous, event.task);
          recordTaskChange(event.workspaceId, receivedTask.id, receivedTask);
          if (!isCandidateReady(receivedTask)) {
            const taskId = receivedTask.id;
            dismissAlertNotices(get(), a => a.workspaceId === event.workspaceId && a.taskId === taskId && a.kind === 'merge_ready');
          }
        }
        if (!isForDisplay) {
          const refreshingSwitchingTarget = switching && event.workspaceId === activeWorkspaceId;
          if (refreshingSwitchingTarget) {
            void get().refreshActiveWorkspace();
          }
          const hasTaskBaseline =
            get().workspaceSummaries[event.workspaceId] !== undefined &&
            !syncState.syntheticTaskSummaryWorkspaces.has(event.workspaceId);
          if (event.reason === 'task_deleted' && event.taskId) {
            const taskMap = syncState.trackedWorkspaceTasks.get(event.workspaceId);
            const prev = taskMap?.get(event.taskId);
            if (prev) taskMap?.delete(event.taskId);
            const deleteSeq = ++syncState.workspaceEventSeq;
            syncState.workspaceTaskSummaryMutationSeq.set(event.workspaceId, deleteSeq);
            if (prev?.synced && hasTaskBaseline) {
              syncState.workspaceTaskMutationSeq.set(event.workspaceId, deleteSeq);
              set((state) => {
                const existing = state.workspaceSummaries[event.workspaceId];
                const nextOpen = Math.max(0, (existing?.openTaskCount ?? 0) - (prev.open ? 1 : 0));
                const nextReady = Math.min(
                  nextOpen,
                  Math.max(0, (existing?.readyTaskCount ?? 0) - (prev.ready ? 1 : 0)),
                );
                const nextSummaryTasks = removeWorkspaceSummaryTask(existing?.tasks, event.taskId!);
                return {
                  workspaceSummaries: {
                    ...state.workspaceSummaries,
                    [event.workspaceId]: {
                      ...existing,
                      runningPaneCount: existing?.runningPaneCount ?? 0,
                      enabledPatrolCount: existing?.enabledPatrolCount ?? 0,
                      openTaskCount: nextOpen,
                      readyTaskCount: nextReady,
                      ...(nextSummaryTasks === undefined ? {} : { tasks: nextSummaryTasks }),
                      taskHistory: existing?.taskHistory?.filter(t => t.id !== event.taskId),
                    },
                  },
                  warmWorkspaceSnapshots: patchWarmWorkspaceSnapshot(
                    state.warmWorkspaceSnapshots,
                    event.workspaceId,
                    (entry) => ({
                      ...entry,
                      tasks: entry.tasks.filter((t) => t.id !== event.taskId),
                    }),
                  ),
                };
              });
            } else {
              set((state) => {
                const existing = state.workspaceSummaries[event.workspaceId];
                const warmWorkspaceSnapshots = patchWarmWorkspaceSnapshot(
                  state.warmWorkspaceSnapshots,
                  event.workspaceId,
                  (entry) => ({
                    ...entry,
                    tasks: entry.tasks.filter((t) => t.id !== event.taskId),
                  }),
                );
                if (!existing?.tasks && !existing?.taskHistory && warmWorkspaceSnapshots === state.warmWorkspaceSnapshots) {
                  return state;
                }
                return {
                  ...(existing?.tasks || existing?.taskHistory
                    ? {
                        workspaceSummaries: {
                          ...state.workspaceSummaries,
                          [event.workspaceId]: {
                            ...existing,
                            tasks: removeWorkspaceSummaryTask(existing.tasks, event.taskId!),
                            taskHistory: existing.taskHistory?.filter(t => t.id !== event.taskId),
                          },
                        },
                      }
                    : {}),
                  warmWorkspaceSnapshots,
                };
              });
              if (!refreshingSwitchingTarget) {
                void get().refreshWorkspaceSummaries();
              }
            }
          } else if (receivedTask) {
            const updated = receivedTask;
            let taskMap = syncState.trackedWorkspaceTasks.get(event.workspaceId);
            if (!taskMap) {
              taskMap = new Map();
              syncState.trackedWorkspaceTasks.set(event.workspaceId, taskMap);
            }
            const prev = taskMap.get(updated.id);
            const wasReady = prev ? prev.ready : false;
            const flagSeq = ++syncState.workspaceEventSeq;
            const canApplyIncremental =
              hasTaskBaseline && (Boolean(prev?.synced) || event.reason === 'task_created');
            const nextFlags = toTrackedTaskFlags(updated, flagSeq, canApplyIncremental);
            taskMap.set(updated.id, nextFlags);
            syncState.workspaceTaskSummaryMutationSeq.set(event.workspaceId, flagSeq);

            if (canApplyIncremental) {
              syncState.workspaceTaskMutationSeq.set(event.workspaceId, flagSeq);
              set((state) => {
                const existing = state.workspaceSummaries[event.workspaceId];
                const prevOpen = existing?.openTaskCount ?? 0;
                const prevReady = existing?.readyTaskCount ?? 0;
                const openDelta = prev?.synced
                  ? (nextFlags.open ? 1 : 0) - (prev.open ? 1 : 0)
                  : nextFlags.open
                    ? 1
                    : 0;
                const readyDelta = prev?.synced
                  ? (nextFlags.ready ? 1 : 0) - (prev.ready ? 1 : 0)
                  : nextFlags.ready
                    ? 1
                    : 0;
                const nextOpen = Math.max(0, prevOpen + openDelta);
                const nextReady = Math.min(nextOpen, Math.max(0, prevReady + readyDelta));

                return {
                  workspaceSummaries: {
                    ...state.workspaceSummaries,
                    [event.workspaceId]: {
                      ...existing,
                      runningPaneCount: existing?.runningPaneCount ?? 0,
                      enabledPatrolCount: existing?.enabledPatrolCount ?? 0,
                      openTaskCount: nextOpen,
                      readyTaskCount: nextReady,
                      tasks: upsertWorkspaceSummaryTask(existing?.tasks, updated, existing?.panes),
                    },
                  },
                  warmWorkspaceSnapshots: patchWarmWorkspaceSnapshot(
                    state.warmWorkspaceSnapshots,
                    event.workspaceId,
                    (entry) => {
                      const exists = entry.tasks.some((t) => t.id === updated.id);
                      return {
                        ...entry,
                        tasks: exists
                          ? entry.tasks.map((t) => (t.id === updated.id ? updated : t))
                          : [updated, ...entry.tasks],
                      };
                    },
                  ),
                };
              });
            } else {
              set((state) => {
                const existing = state.workspaceSummaries[event.workspaceId];
                if (!existing) syncState.syntheticTaskSummaryWorkspaces.add(event.workspaceId);
                return {
                  workspaceSummaries: {
                    ...state.workspaceSummaries,
                    [event.workspaceId]: {
                      ...existing,
                      runningPaneCount: existing?.runningPaneCount ?? 0,
                      openTaskCount: existing?.openTaskCount ?? 0,
                      enabledPatrolCount: existing?.enabledPatrolCount ?? 0,
                      tasks: upsertWorkspaceSummaryTask(existing?.tasks, updated, existing?.panes),
                    },
                  },
                  warmWorkspaceSnapshots: patchWarmWorkspaceSnapshot(
                    state.warmWorkspaceSnapshots,
                    event.workspaceId,
                    (entry) => {
                      const exists = entry.tasks.some((t) => t.id === updated.id);
                      return {
                        ...entry,
                        tasks: exists
                          ? entry.tasks.map((t) => (t.id === updated.id ? updated : t))
                          : [updated, ...entry.tasks],
                      };
                    },
                  ),
                };
              });
              if (!refreshingSwitchingTarget) {
                // Prior state unknown/unsynced or baseline not loaded yet: avoid fabricating counts
                // or raising workspaceTaskMutationSeq, and sync authoritative counts from the server.
                void get().refreshWorkspaceSummaries();
              }
            }

            if (nextFlags.ready && !wasReady) {
              const locale = get().locale;
              const prefix = typeof updated.seq === 'number' ? `#${updated.seq} ` : '';
              emitDesktopNotification(
                translate(locale, 'notif.readyToMergeTitle', {
                  task: `${prefix}${updated.title}`,
                }),
                updated.conclusion || translate(locale, 'notif.readyToMergeFallbackBody'),
                {
                  workspaceId: event.workspaceId,
                  taskId: updated.id,
                  view: 'board',
                },
                `merge_ready:${updated.id}`,
                (target) => get().handleNotificationTarget(target),
              );
            }
          }
          break;
        }

        if (event.reason === 'task_deleted' && event.taskId) {
          syncState.trackedWorkspaceTasks.get(event.workspaceId)?.delete(event.taskId);
          const deleteSeq = ++syncState.workspaceEventSeq;
          syncState.workspaceTaskMutationSeq.set(event.workspaceId, deleteSeq);
          syncState.workspaceTaskSummaryMutationSeq.set(event.workspaceId, deleteSeq);
          set((state) => {
            const nextTasks = state.tasks.filter((t) => t.id !== event.taskId);
            const existing = state.workspaceSummaries[event.workspaceId];
            return {
              tasks: nextTasks,
              selectedTaskId:
                state.selectedTaskId === event.taskId ? null : state.selectedTaskId,
              ...(existing
                ? {
                    workspaceSummaries: {
                      ...state.workspaceSummaries,
                      [event.workspaceId]: {
                        ...existing,
                        taskHistory: existing.taskHistory?.filter(t => t.id !== event.taskId),
                        openTaskCount: nextTasks.filter((t) => !t.archived && t.status !== 'done')
                          .length,
                        readyTaskCount: nextTasks.filter(isCandidateReady).length,
                        tasks: toWorkspaceTaskSummaries(nextTasks, state.panes),
                      },
                    },
                  }
                : {}),
            };
          });
        } else if (receivedTask) {
          const updated = receivedTask;
          const prevTask = get().tasks.find((t) => t.id === updated.id);
          let taskMap = syncState.trackedWorkspaceTasks.get(event.workspaceId);
          if (!taskMap) {
            taskMap = new Map();
            syncState.trackedWorkspaceTasks.set(event.workspaceId, taskMap);
          }
          const flagSeq = ++syncState.workspaceEventSeq;
          taskMap.set(updated.id, toTrackedTaskFlags(updated, flagSeq));
          syncState.workspaceTaskMutationSeq.set(event.workspaceId, flagSeq);
          syncState.workspaceTaskSummaryMutationSeq.set(event.workspaceId, flagSeq);
          set((state) => {
            const exists = state.tasks.some((t) => t.id === updated.id);
            const nextTasks = exists
              ? state.tasks.map((t) => (t.id === updated.id ? updated : t))
              : [updated, ...state.tasks];
            const existing = state.workspaceSummaries[event.workspaceId];
            return {
              tasks: nextTasks,
              ...(existing
                ? {
                    workspaceSummaries: {
                      ...state.workspaceSummaries,
                      [event.workspaceId]: {
                        ...existing,
                        openTaskCount: nextTasks.filter((t) => !t.archived && t.status !== 'done')
                          .length,
                        readyTaskCount: nextTasks.filter(isCandidateReady).length,
                        tasks: toWorkspaceTaskSummaries(nextTasks, state.panes),
                      },
                    },
                  }
                : {}),
            };
          });
          if (
            isCandidateReady(updated) &&
            !(prevTask && isCandidateReady(prevTask))
          ) {
            const locale = get().locale;
            const prefix = typeof updated.seq === 'number' ? `#${updated.seq} ` : '';
            emitDesktopNotification(
              translate(locale, 'notif.readyToMergeTitle', {
                task: `${prefix}${updated.title}`,
              }),
              updated.conclusion || translate(locale, 'notif.readyToMergeFallbackBody'),
              {
                workspaceId: event.workspaceId,
                taskId: updated.id,
                view: 'board',
              },
              `merge_ready:${updated.id}`,
              (target) => get().handleNotificationTarget(target),
            );
          }
        } else if (!switching) {
          void get().refreshActiveWorkspace();
        }
        break;
      }

      case 'handoff:created': {
        const state = get();
        const toasts = reflectDelivery(state.toasts, event.handoff, state);
        if (toasts !== state.toasts) set({ toasts });
        if (!isForDisplay) {
          if (switching && event.workspaceId === activeWorkspaceId) {
            void get().refreshActiveWorkspace();
          }
          if (get().warmWorkspaceSnapshots[event.workspaceId]) {
            set((state) => ({
              warmWorkspaceSnapshots: patchWarmWorkspaceSnapshot(
                state.warmWorkspaceSnapshots,
                event.workspaceId,
                (entry) => ({
                  ...entry,
                  ...upsertHandoffState(entry, event.handoff, { serverTotal: event.total }),
                  patrolStats24h: latestPatrolStats(entry.patrolStats24h, event.patrolStats24h),
                }),
              ),
            }));
          }
          return;
        }
        const h = event.handoff;
        set((state) => ({
          ...upsertHandoffState(state, h, { serverTotal: event.total }),
          patrolStats24h: latestPatrolStats(state.patrolStats24h, event.patrolStats24h),
        }));
        break;
      }

      case 'patrol:run': {
        const { run, patrolStats24h } = event;
        if (!isForDisplay) {
          if (switching && event.workspaceId === activeWorkspaceId) {
            void get().refreshActiveWorkspace();
          }
          if (get().warmWorkspaceSnapshots[event.workspaceId]) {
            set((state) => ({
              warmWorkspaceSnapshots: patchWarmWorkspaceSnapshot(
                state.warmWorkspaceSnapshots,
                event.workspaceId,
                (entry) => {
                  if (!entry.patrols.some((patrol) => patrol.id === run.patrolId)) return entry;
                  return { ...entry, ...upsertPatrolRunState(entry, run, patrolStats24h) };
                },
              ),
            }));
          }
          return;
        }
        if (!get().patrols.some((patrol) => patrol.id === run.patrolId)) return;
        set((state) => upsertPatrolRunState(state, run, patrolStats24h));
        break;
      }

      case 'patrol:updated': {
        if (!isForDisplay) {
          if (switching && event.workspaceId === activeWorkspaceId) {
            void get().refreshActiveWorkspace();
          }
          if (get().warmWorkspaceSnapshots[event.workspaceId]) {
            set((state) => ({
              warmWorkspaceSnapshots: patchWarmWorkspaceSnapshot(
                state.warmWorkspaceSnapshots,
                event.workspaceId,
                (entry) => {
                  if (event.action === 'deleted') {
                    return {
                      ...entry,
                      patrols: entry.patrols.filter((p) => p.id !== event.patrolId),
                      recentPatrolRuns: entry.recentPatrolRuns.filter(
                        (r) => r.patrolId !== event.patrolId,
                      ),
                      patrolStats24h: latestPatrolStats(entry.patrolStats24h, event.patrolStats24h),
                    };
                  }
                  if (event.patrol) {
                    const updatedPatrol = event.patrol;
                    const exists = entry.patrols.some((p) => p.id === updatedPatrol.id);
                    return {
                      ...entry,
                      patrols: exists
                        ? entry.patrols.map((p) =>
                            p.id === updatedPatrol.id ? updatedPatrol : p,
                          )
                        : [...entry.patrols, updatedPatrol],
                    };
                  }
                  return entry;
                },
              ),
            }));
          }
          return;
        }
        if (event.action === 'deleted') {
          set((state) => ({
            patrols: state.patrols.filter((p) => p.id !== event.patrolId),
            recentPatrolRuns: state.recentPatrolRuns.filter(
              (run) => run.patrolId !== event.patrolId,
            ),
            patrolStats24h: latestPatrolStats(state.patrolStats24h, event.patrolStats24h),
          }));
        } else if (event.patrol) {
          const updatedPatrol = event.patrol;
          set((state) => {
            const exists = state.patrols.some((p) => p.id === updatedPatrol.id);
            return {
              patrols: exists
                ? state.patrols.map((p) => (p.id === updatedPatrol.id ? updatedPatrol : p))
                : [...state.patrols, updatedPatrol],
            };
          });
        } else if (!switching) {
          void get().refreshActiveWorkspace();
        }
        break;
      }

      case 'alert:created': {
        if (syncState.workspaceDeletedSeq.has(event.workspaceId)) return;
        const alert = event.alert;
        if (!alert.acknowledged && alert.kind === 'merge_ready' && alert.taskId) {
          const tasks = isForDisplay ? get().tasks : get().warmWorkspaceSnapshots[event.workspaceId]?.tasks;
          const current = tasks?.find(task => task.id === alert.taskId);
          if (current && (current.mergedSha || current.archived || current.status === 'done' ||
              current.updatedAt > alert.createdAt && !isCandidateReady(current))) break;
        }
        const cached = isForDisplay ? get().alerts : get().workspaceSummaries[event.workspaceId]?.alerts;
        if (alert.workspaceId !== event.workspaceId || cached?.some(a => a.id === alert.id && a.acknowledged) ||
            !recordAlertMutation(alert)) break;
        if (!isForDisplay && switching && event.workspaceId === activeWorkspaceId) {
          void get().refreshActiveWorkspace();
        }
        set((state) => {
          const existingSummary = state.workspaceSummaries[event.workspaceId];
          if (!existingSummary) syncState.syntheticTaskSummaryWorkspaces.add(event.workspaceId);
          const nextSummaries = {
            ...state.workspaceSummaries,
            [event.workspaceId]: applyAlertToSummary(existingSummary, alert, 'created'),
          };
          if (!isForDisplay) {
            return {
              workspaceSummaries: nextSummaries,
              warmWorkspaceSnapshots: patchWarmWorkspaceSnapshot(
                state.warmWorkspaceSnapshots,
                event.workspaceId,
                (entry) => ({
                  ...entry,
                  alerts: trimAlertWindow([
                    alert,
                    ...entry.alerts.filter((a) => a.id !== alert.id),
                  ]),
                }),
              ),
            };
          }
          return {
            alerts: trimAlertWindow([alert, ...state.alerts.filter((a) => a.id !== alert.id)]),
            workspaceSummaries: nextSummaries,
          };
        });
        if (alert.acknowledged) break;
        const copy = alertText(alert, (key, params) => translate(get().locale, key, params));
        const dedupKey =
          alert.kind === 'review_escalated' && alert.taskId
            ? `escalation:${alert.taskId}`
            : alert.kind === 'patrol_triggered' && alert.patrolId
              ? `patrol:${alert.patrolId}`
              : `alert:${alert.id}`;
        // The active drawer already presents the result of resolving feedback.
        // Keep the alert and OS notification, without stacking a duplicate toast.
        const drawer = get().visibleTaskDrawer;
        const inOpenTask = isForDisplay && ((get().activeView === 'board' && get().selectedTaskId === alert.taskId) ||
          drawer?.workspaceId === alert.workspaceId && drawer.taskId === alert.taskId);
        if (!(inOpenTask && alert.kind === 'merge_ready' && alert.taskId)) get().pushToast({
          title: copy.title,
          description: copy.message,
          alert,
          tone:
            alert.severity === 'critical' || alert.severity === 'error'
              ? 'error'
              : alert.severity === 'warning'
                ? 'warning'
                : 'info',
          dedupKey,
        });
        if (DESKTOP_NOTIFY_ALERT_KINDS.has(alert.kind)) {
          const notifDedupKey =
            alert.kind === 'merge_ready' && alert.taskId
              ? `merge_ready:${alert.taskId}`
              : alert.kind === 'human_input_needed' && alert.paneId
                ? `waiting_input:${alert.paneId}`
                : `alert:${alert.id}`;
          emitDesktopNotification(
            copy.title,
            copy.message,
            {
              workspaceId: alert.workspaceId,
              taskId: alert.taskId,
              paneId: alert.paneId,
              view: alert.taskId ? 'board' : alert.paneId ? 'panes' : undefined,
            },
            notifDedupKey,
            (target) => get().handleNotificationTarget(target),
          );
        }
        break;
      }

      case 'alert:updated': {
        if (syncState.workspaceDeletedSeq.has(event.workspaceId)) return;
        const updatedAlert = event.alert;
        if (updatedAlert.workspaceId !== event.workspaceId || !recordAlertMutation(updatedAlert)) break;
        if (updatedAlert.acknowledged) dismissAlertNotices(get(), a => a.id === updatedAlert.id);
        if (!isForDisplay && switching && event.workspaceId === activeWorkspaceId) {
          void get().refreshActiveWorkspace();
        }
        set((state) => {
          const existingSummary = state.workspaceSummaries[event.workspaceId];
          if (!existingSummary) syncState.syntheticTaskSummaryWorkspaces.add(event.workspaceId);
          const nextSummaries = {
            ...state.workspaceSummaries,
            [event.workspaceId]: applyAlertToSummary(existingSummary, updatedAlert, 'updated'),
          };
          if (!isForDisplay) {
            return {
              workspaceSummaries: nextSummaries,
              warmWorkspaceSnapshots: patchWarmWorkspaceSnapshot(
                state.warmWorkspaceSnapshots,
                event.workspaceId,
                (entry) => {
                  const exists = entry.alerts.some((a) => a.id === updatedAlert.id);
                  return {
                    ...entry,
                    alerts: exists
                      ? trimAlertWindow(
                          entry.alerts.map((a) => (a.id === updatedAlert.id ? updatedAlert : a)),
                        )
                      : trimAlertWindow([...entry.alerts, updatedAlert]),
                  };
                },
              ),
            };
          }
          const exists = state.alerts.some((a) => a.id === updatedAlert.id);
          return {
            alerts: exists
              ? trimAlertWindow(
                  state.alerts.map((a) => (a.id === updatedAlert.id ? updatedAlert : a)),
                )
              : trimAlertWindow([...state.alerts, updatedAlert]),
            workspaceSummaries: nextSummaries,
          };
        });
        break;
      }

      default:
        break;
    }
  },
});
