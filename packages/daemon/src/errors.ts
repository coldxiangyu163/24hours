export class DaemonHttpError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly details?: unknown;

  constructor(statusCode: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = 'DaemonHttpError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

export function taskTransferConflict(
  reason: 'dirty' | 'ahead' | 'in_use' | 'unverifiable',
  message: string,
): DaemonHttpError {
  return new DaemonHttpError(409, 'TASK_TRANSFER_HAS_CODE_CHANGES', message, { reason });
}
