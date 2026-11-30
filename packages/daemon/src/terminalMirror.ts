import { SerializeAddon } from '@xterm/addon-serialize';
import xtermHeadless, { type Terminal } from '@xterm/headless';

const MIRROR_SCROLLBACK_LINES = 1_000;
const SNAPSHOT_WAIT_MS = 1_000;
const MAX_DEFERRED_OUTPUT_CHARS = 50_000_000;

export interface PaneSnapshot {
  data: string;
  seq: number;
  cols: number;
  rows: number;
}

type MirrorOperation =
  | { type: 'write'; data: string; seq: number }
  | { type: 'resize'; cols: number; rows: number }
  | { type: 'snapshot'; targetSeq: number; finish: (snapshot: PaneSnapshot | null) => void };

export class TerminalMirror {
  private terminal: { instance: Terminal; serializer: SerializeAddon } | undefined;
  private parsedSeq: number;
  private writtenSeq: number;
  private readonly queue: MirrorOperation[] = [];
  private queueHead = 0;
  private deferredChars = 0;

  constructor(cols: number, rows: number, previousSeq: number) {
    const instance = new xtermHeadless.Terminal({ cols, rows, allowProposedApi: true, scrollback: MIRROR_SCROLLBACK_LINES });
    const serializer = new SerializeAddon();
    try {
      instance.loadAddon(serializer);
    } catch (error) {
      instance.dispose();
      throw error;
    }
    this.terminal = { instance, serializer };
    // The new screen starts empty, with all output from the previous process behind it.
    this.parsedSeq = this.writtenSeq = previousSeq;
  }

  write(data: string, seq: number): void {
    if (!this.terminal || !data.length) return;
    if (this.queueHead === this.queue.length) {
      this.writeChunk(data, seq);
      return;
    }
    this.deferredChars += data.length;
    if (this.deferredChars > MAX_DEFERRED_OUTPUT_CHARS) {
      this.dispose();
      return;
    }
    this.queue.push({ type: 'write', data, seq });
  }

  resize(cols: number, rows: number): void {
    if (!this.terminal) return;
    if (this.queueHead === this.queue.length && this.parsedSeq === this.writtenSeq) {
      this.resizeTerminal(cols, rows);
    } else {
      this.queue.push({ type: 'resize', cols, rows });
    }
  }

  snapshot(targetSeq: number): Promise<PaneSnapshot | null> {
    if (!this.terminal) return Promise.resolve(null);
    if (this.queueHead === this.queue.length && this.parsedSeq >= targetSeq) {
      return Promise.resolve(this.capture());
    }

    return new Promise((resolve) => {
      const operation: MirrorOperation = {
        type: 'snapshot', targetSeq,
        finish: (snapshot) => {
          clearTimeout(timer);
          resolve(snapshot);
        },
      };
      const timer = setTimeout(() => {
        const index = this.queue.indexOf(operation, this.queueHead);
        if (index !== -1) this.queue.splice(index, 1);
        resolve(null);
      }, SNAPSHOT_WAIT_MS);
      timer.unref();
      this.queue.push(operation);
    });
  }

  dispose(): void {
    const terminal = this.terminal;
    this.terminal = undefined;
    for (let i = this.queueHead; i < this.queue.length; i++) {
      const operation = this.queue[i]!;
      if (operation.type === 'snapshot') operation.finish(null);
    }
    this.queue.length = 0;
    this.queueHead = 0;
    this.deferredChars = 0;
    terminal?.instance.dispose();
  }

  private writeChunk(data: string, seq: number): void {
    if (!this.terminal) return;
    this.writtenSeq = seq;
    try {
      this.terminal.instance.write(data, () => {
        if (!this.terminal) return;
        this.parsedSeq = seq;
        if (seq === this.writtenSeq && this.queueHead < this.queue.length) {
          // Run resize and serialization after xterm finishes its parser callback.
          queueMicrotask(() => this.drain());
        }
      });
    } catch {
      // Keep the raw PTY stream usable if the mirror cannot accept more writes.
      this.dispose();
    }
  }

  private drain(): void {
    while (this.terminal && this.queueHead < this.queue.length) {
      const operation = this.queue[this.queueHead]!;
      if (operation.type !== 'write' && this.parsedSeq < this.writtenSeq) break;
      if (operation.type === 'snapshot' && this.parsedSeq < operation.targetSeq) break;
      this.queueHead++;
      switch (operation.type) {
        case 'write':
          this.deferredChars -= operation.data.length;
          this.writeChunk(operation.data, operation.seq);
          break;
        case 'resize':
          this.resizeTerminal(operation.cols, operation.rows);
          break;
        case 'snapshot':
          operation.finish(this.capture());
          break;
      }
    }
    if (this.queueHead === this.queue.length) {
      this.queue.length = 0;
      this.queueHead = 0;
    } else if (this.queueHead >= 256) {
      this.queue.splice(0, this.queueHead);
      this.queueHead = 0;
    }
  }

  private resizeTerminal(cols: number, rows: number): void {
    try {
      this.terminal?.instance.resize(cols, rows);
    } catch {
      this.dispose();
    }
  }

  private capture(): PaneSnapshot | null {
    if (!this.terminal) return null;
    const { instance, serializer } = this.terminal;
    try {
      return { data: serializer.serialize(), seq: this.parsedSeq, cols: instance.cols, rows: instance.rows };
    } catch {
      return null;
    }
  }
}
