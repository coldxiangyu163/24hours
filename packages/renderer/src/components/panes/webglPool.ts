export const MAX_ACTIVE_WEBGL_CONTEXTS = 8;

export interface WebglPoolAcquireOptions {
  visible: boolean;
  evict: () => void;
  onAtlasInvalidated?: () => void;
}

interface WebglPoolEntry {
  visible: boolean;
  evict: () => void;
  onAtlasInvalidated?: () => void;
}

/**
 * Bounded LRU pool for xterm.js WebGL contexts.
 *
 * Keeps recently used WebGL contexts resident across tab, view, workspace, and
 * window visibility switches (eliminating DOM -> WebGL rebuild flicker and
 * Windows HiDPI glyph rescaling churn) while staying safely below Chromium's
 * per-page 16-context ceiling.
 */
export class WebglContextPool {
  private readonly entries = new Map<string, WebglPoolEntry>();
  private readonly availabilityListeners = new Set<() => void>();

  constructor(private readonly maxContexts: number = MAX_ACTIVE_WEBGL_CONTEXTS) {}

  get capacity(): number {
    return this.maxContexts;
  }

  get size(): number {
    return this.entries.size;
  }

  has(id: string): boolean {
    return this.entries.has(id);
  }

  getActiveIds(): string[] {
    return Array.from(this.entries.keys());
  }

  /**
   * Acquires or refreshes a WebGL slot for `id`.
   *
   * If the pool is at capacity, evicts the least-recently-used invisible pane
   * (invoking its `evict` callback so it degrades cleanly to DOM). If every
   * active slot is currently visible, returns `false` so the caller stays on
   * DOM fallback without thrashing visible panes.
   */
  acquire(id: string, options: WebglPoolAcquireOptions): boolean {
    if (this.maxContexts <= 0) return false;

    const existing = this.entries.get(id);
    if (existing) {
      const becameInvisible = existing.visible && !options.visible;
      if (!existing.visible && !options.visible) {
        existing.evict = options.evict;
        existing.onAtlasInvalidated = options.onAtlasInvalidated;
        return true;
      }
      this.entries.delete(id);
      this.entries.set(id, {
        visible: options.visible,
        evict: options.evict,
        onAtlasInvalidated: options.onAtlasInvalidated,
      });
      if (becameInvisible) {
        this.notifySlotAvailable();
      }
      return true;
    }

    while (this.entries.size >= this.maxContexts) {
      const victim = this.findLeastRecentlyUsedInvisible();
      if (!victim) {
        return false;
      }
      const [victimId, victimEntry] = victim;
      this.entries.delete(victimId);
      try {
        victimEntry.evict();
      } catch {
        // Ignore eviction errors from already-disposed addons.
      }
    }

    this.entries.set(id, {
      visible: options.visible,
      evict: options.evict,
      onAtlasInvalidated: options.onAtlasInvalidated,
    });
    return true;
  }

  /**
   * Updates visibility and promotes an active slot to most-recently-used.
   * Promoting on visible -> hidden and hidden -> visible ensures a pane the user
   * just left is evicted last, while leaving already-invisible entries untouched
   * so `document.hidden` round-trips never scramble LRU order by mount order.
   */
  touch(id: string, visible: boolean): boolean {
    const existing = this.entries.get(id);
    if (!existing) return false;
    if (!existing.visible && !visible) {
      return true;
    }
    const becameInvisible = existing.visible && !visible;
    this.entries.delete(id);
    this.entries.set(id, {
      visible,
      evict: existing.evict,
      onAtlasInvalidated: existing.onAtlasInvalidated,
    });
    if (becameInvisible) {
      this.notifySlotAvailable();
    }
    return true;
  }

  /**
   * Releases a slot explicitly (unmount, DOM mode switch, context loss, or
   * failed addon construction). When `evict` is supplied, only releases if it
   * still matches the registered callback to protect against stale cleanups.
   */
  release(id: string, evict?: () => void): boolean {
    const existing = this.entries.get(id);
    if (!existing) return false;
    if (evict !== undefined && existing.evict !== evict) {
      return false;
    }
    this.entries.delete(id);
    this.notifySlotAvailable();
    return true;
  }

  /**
   * Evicts every resident WebGL context (e.g. when PTY streaming is explicitly
   * suspended by the system).
   */
  evictAll(): void {
    const snapshot = Array.from(this.entries.values());
    this.entries.clear();
    for (const entry of snapshot) {
      try {
        entry.evict();
      } catch {
        // Ignore eviction errors from already-disposed addons.
      }
    }
    if (snapshot.length > 0) {
      this.notifySlotAvailable();
    }
  }

  /**
   * Returns true if another pane can currently acquire a WebGL slot (either
   * under capacity or able to evict an invisible LRU entry).
   */
  hasEvictableOrFreeSlot(): boolean {
    return (
      this.maxContexts > 0 &&
      (this.entries.size < this.maxContexts || this.findLeastRecentlyUsedInvisible() !== null)
    );
  }

  /**
   * Subscribes to notifications whenever a WebGL slot frees up or becomes
   * evictable (released, evicted all, or transitioned from visible to invisible).
   */
  onSlotAvailable(listener: () => void): () => void {
    this.availabilityListeners.add(listener);
    return () => {
      this.availabilityListeners.delete(listener);
    };
  }

  /**
   * Coordinates `@xterm/addon-webgl`'s process-global shared `TextureAtlas` cache.
   * Calling `term.clearTextureAtlas()` wipes shared atlas pages in-place while only
   * resetting the caller's own WebGL render model; sibling resident panes sharing
   * that atlas must rebuild their local glyph vertex buffers to avoid garbled glyphs.
   */
  notifyTextureAtlasCleared(sourceId?: string): void {
    for (const [id, entry] of this.entries.entries()) {
      if (id === sourceId) continue;
      try {
        entry.onAtlasInvalidated?.();
      } catch {
        // Ignore invalidation errors from tearing-down terminals.
      }
    }
  }

  /** Clears pool tracking without invoking eviction callbacks (for unit tests). */
  reset(): void {
    this.entries.clear();
    this.availabilityListeners.clear();
  }

  private notifySlotAvailable(): void {
    if (this.availabilityListeners.size === 0) return;
    for (const listener of Array.from(this.availabilityListeners)) {
      try {
        listener();
      } catch {
        // Ignore listener errors.
      }
    }
  }

  private findLeastRecentlyUsedInvisible(): [string, WebglPoolEntry] | null {
    for (const pair of this.entries.entries()) {
      if (!pair[1].visible) {
        return pair;
      }
    }
    return null;
  }
}

export const webglContextPool = new WebglContextPool(MAX_ACTIVE_WEBGL_CONTEXTS);
