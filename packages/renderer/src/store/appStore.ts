import { create } from 'zustand';
import {
  DEFAULT_DAEMON_URL,
  type Alert,
  type DaemonHealth,
  type HandoffEvent,
  type PaneRuntimeState,
  type Task,
  type WorkspaceConfig,
} from '@24hours/shared';

export interface AppState {
  daemonUrl: string;
  health: DaemonHealth | null;
  workspaces: WorkspaceConfig[];
  activeWorkspaceId: string | null;
  panes: PaneRuntimeState[];
  tasks: Task[];
  handoffs: HandoffEvent[];
  alerts: Alert[];
  setHealth: (health: DaemonHealth | null) => void;
  setActiveWorkspaceId: (workspaceId: string | null) => void;
}

const initialDaemonUrl =
  typeof window !== 'undefined' && window.twentyFourHours
    ? window.twentyFourHours.getDaemonUrl()
    : DEFAULT_DAEMON_URL;

export const useAppStore = create<AppState>((set) => ({
  daemonUrl: initialDaemonUrl,
  health: null,
  workspaces: [],
  activeWorkspaceId: null,
  panes: [],
  tasks: [],
  handoffs: [],
  alerts: [],
  setHealth: (health) => set({ health }),
  setActiveWorkspaceId: (activeWorkspaceId) => set({ activeWorkspaceId }),
}));
