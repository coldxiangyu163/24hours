export interface ArbitratedPtySize {
  cols: number;
  rows: number;
}

interface ClientPaneViewport {
  cols?: number;
  rows?: number;
  active: boolean;
  lastActiveSeq: number;
}

interface PaneViewportState {
  activeOwnerId?: string;
  clients: Map<string, ClientPaneViewport>;
}

function hasValidSize(
  entry: ClientPaneViewport | undefined,
): entry is ClientPaneViewport & ArbitratedPtySize {
  return entry !== undefined && entry.cols !== undefined && entry.rows !== undefined;
}

/**
 * Arbitrates PTY resize ownership across multiple WebSocket clients attached to the same pane.
 *
 * Only the single active owner drives the underlying PTY grid dimensions:
 * - Background/inactive clients (`active: false`) never trigger PTY resizes.
 * - Hiding a pane or switching tabs (`active: false`) keeps ownership sticky on the current owner
 *   instead of immediately reassigning to another idle client and firing spurious SIGWINCH redraws.
 * - A second active client with different dimensions records its viewport without fighting the
 *   current owner; ownership transfers cleanly ONLY on explicit `claim: true` resize/visibility,
 *   human typing (`pty:input`), or when the current owner unsubscribes or disconnects.
 * - Single-client and legacy messages without `active` remain 100% backwards compatible.
 */
export class PaneResizeArbitrator {
  private readonly panes = new Map<string, PaneViewportState>();
  private seq = 0;

  private getOrCreatePane(paneId: string): PaneViewportState {
    let state = this.panes.get(paneId);
    if (!state) {
      state = { clients: new Map() };
      this.panes.set(paneId, state);
    }
    return state;
  }

  private getOrCreateClient(state: PaneViewportState, clientId: string, active: boolean): ClientPaneViewport {
    let entry = state.clients.get(clientId);
    if (!entry) {
      entry = { active, lastActiveSeq: 0 };
      state.clients.set(clientId, entry);
    }
    return entry;
  }

  private hasOwner(state: PaneViewportState): boolean {
    if (!state.activeOwnerId) return false;
    const owner = state.clients.get(state.activeOwnerId);
    return Boolean(owner && hasValidSize(owner));
  }

  private hasOtherActiveClient(state: PaneViewportState, clientId: string): boolean {
    for (const [otherId, entry] of state.clients) {
      if (otherId !== clientId && entry.active) {
        return true;
      }
    }
    return false;
  }

  private electActiveOwner(state: PaneViewportState): ArbitratedPtySize | null {
    let bestId: string | undefined;
    let bestEntry: (ClientPaneViewport & ArbitratedPtySize) | undefined;

    for (const [clientId, entry] of state.clients) {
      if (!entry.active || !hasValidSize(entry)) continue;
      if (!bestEntry || entry.lastActiveSeq >= bestEntry.lastActiveSeq) {
        bestId = clientId;
        bestEntry = entry;
      }
    }

    if (bestId && bestEntry) {
      state.activeOwnerId = bestId;
      return { cols: bestEntry.cols, rows: bestEntry.rows };
    }

    state.activeOwnerId = undefined;
    return null;
  }

  handleResize(
    paneId: string,
    clientId: string,
    cols: number,
    rows: number,
    active = true,
    claim = false,
    prefit = false,
  ): ArbitratedPtySize | null {
    const state = this.getOrCreatePane(paneId);
    const entry = this.getOrCreateClient(state, clientId, active);
    entry.cols = cols;
    entry.rows = rows;
    entry.active = active;

    if (!active) {
      if (!prefit) {
        return null;
      }
      // Settled offscreen pre-fit NEVER marks the client active and NEVER preempts
      // another client's ownership or active view. It applies ONLY when this client
      // already owns the pane (and no other client is active) OR when no client owns
      // the pane and no other client is active.
      const otherClientActive = this.hasOtherActiveClient(state, clientId);
      if (state.activeOwnerId === clientId && !otherClientActive) {
        return { cols, rows };
      }
      if (!this.hasOwner(state) && !otherClientActive) {
        return { cols, rows };
      }
      return null;
    }

    entry.lastActiveSeq = ++this.seq;
    if (state.activeOwnerId === clientId) {
      return { cols, rows };
    }
    if ((!this.hasOwner(state) || claim) && hasValidSize(entry)) {
      state.activeOwnerId = clientId;
      return { cols: entry.cols, rows: entry.rows };
    }
    return null;
  }

  handleVisibility(
    paneId: string,
    clientId: string,
    active: boolean,
    cols?: number,
    rows?: number,
    claim = false,
  ): ArbitratedPtySize | null {
    const state = this.getOrCreatePane(paneId);
    const entry = this.getOrCreateClient(state, clientId, active);
    const hasExplicitSize = cols !== undefined && rows !== undefined;
    if (hasExplicitSize) {
      entry.cols = cols;
      entry.rows = rows;
    }
    entry.active = active;

    if (!active) {
      return null;
    }

    entry.lastActiveSeq = ++this.seq;
    if (state.activeOwnerId === clientId) {
      return hasExplicitSize && hasValidSize(entry)
        ? { cols: entry.cols, rows: entry.rows }
        : null;
    }
    if ((!this.hasOwner(state) || claim) && hasValidSize(entry)) {
      state.activeOwnerId = clientId;
      return { cols: entry.cols, rows: entry.rows };
    }
    return null;
  }

  handleSubscribe(paneId: string, clientId: string, active = true): ArbitratedPtySize | null {
    return this.handleVisibility(paneId, clientId, active);
  }

  handleInput(paneId: string, clientId: string, fromHuman = true): ArbitratedPtySize | null {
    if (!fromHuman) return null;
    const state = this.panes.get(paneId);
    const entry = state?.clients.get(clientId);
    if (!state || !entry) return null;

    entry.active = true;
    entry.lastActiveSeq = ++this.seq;

    if (state.activeOwnerId === clientId) {
      return null;
    }
    if (!hasValidSize(entry)) {
      return null;
    }

    state.activeOwnerId = clientId;
    return { cols: entry.cols, rows: entry.rows };
  }

  handleUnsubscribe(paneId: string, clientId: string): ArbitratedPtySize | null {
    const state = this.panes.get(paneId);
    if (!state || !state.clients.delete(clientId)) {
      return null;
    }
    const wasOwner = state.activeOwnerId === clientId;
    if (state.clients.size === 0) {
      this.panes.delete(paneId);
      return null;
    }
    if (wasOwner) {
      return this.electActiveOwner(state);
    }
    return null;
  }

  removeClient(clientId: string): Array<{ paneId: string; size: ArbitratedPtySize }> {
    const handoffs: Array<{ paneId: string; size: ArbitratedPtySize }> = [];
    for (const paneId of Array.from(this.panes.keys())) {
      const size = this.handleUnsubscribe(paneId, clientId);
      if (size) {
        handoffs.push({ paneId, size });
      }
    }
    return handoffs;
  }

  removePane(paneId: string): void {
    this.panes.delete(paneId);
  }

  getActiveOwner(paneId: string): string | undefined {
    return this.panes.get(paneId)?.activeOwnerId;
  }

  /**
   * Returns client IDs currently viewing `paneId` (`active: true`), ordered from
   * most-recently-active to oldest, for secondary display-facts lookup when no owner is set.
   */
  getActiveClients(paneId: string): string[] {
    const state = this.panes.get(paneId);
    if (!state) return [];
    return Array.from(state.clients.entries())
      .filter(([, entry]) => entry.active)
      .sort((a, b) => b[1].lastActiveSeq - a[1].lastActiveSeq)
      .map(([clientId]) => clientId);
  }
}
