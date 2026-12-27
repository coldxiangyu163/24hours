let requestCounter = 0;

export function nextClientRequestId(prefix: 'task' | 'batch' | 'feedback' | 'review' | 'draft' | 'note' | 'order' | 'plan'): string {
  requestCounter += 1;
  const randomPart =
    typeof globalThis.crypto?.randomUUID === 'function'
      ? globalThis.crypto.randomUUID().replace(/-/g, '')
      : `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
  return `${prefix}_${randomPart}_${requestCounter}`;
}
