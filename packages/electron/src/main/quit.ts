interface QuitCallbacks {
  shouldSkipConfirmation(): boolean;
  getActivePaneCount(): Promise<number | null>;
  confirmQuit(activePaneCount: number | null): Promise<boolean>;
  shutdown(): Promise<void>;
  quit(): void;
  exit(): void;
}

export function createQuitController(callbacks: QuitCallbacks) {
  let isConfirming = false;
  let isQuitting = false;
  let shutdownComplete = false;
  let exitAfterShutdown = false;

  async function requestQuit({ force = false, onQuit = callbacks.quit } = {}): Promise<void> {
    if (isQuitting || (isConfirming && !force)) return;

    if (!force && !callbacks.shouldSkipConfirmation()) {
      isConfirming = true;
      try {
        const count = await callbacks.getActivePaneCount();
        if (isQuitting || (count !== 0 && !(await callbacks.confirmQuit(count)))) return;
      } finally {
        isConfirming = false;
      }
      if (isQuitting) return;
    }

    isQuitting = true;
    try {
      await callbacks.shutdown();
    } finally {
      shutdownComplete = true;
      if (exitAfterShutdown) callbacks.exit();
    }
    if (!exitAfterShutdown) onQuit();
  }

  function requestExit(): void {
    if (exitAfterShutdown) return;
    exitAfterShutdown = true;
    if (shutdownComplete) {
      callbacks.exit();
    } else {
      void requestQuit({ force: true });
    }
  }

  return {
    requestQuit,
    requestExit,
    get isQuitting() {
      return isQuitting;
    },
    get shutdownComplete() {
      return shutdownComplete;
    },
  };
}
