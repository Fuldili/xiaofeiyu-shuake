import type { ErrorCode } from '@cp/shared';

export class CoreError extends Error {
  readonly code: ErrorCode;
  readonly hint?: string;

  constructor(code: ErrorCode, message: string, hint?: string) {
    super(message);
    this.name = 'CoreError';
    this.code = code;
    this.hint = hint;
  }
}

export function asCoreError(e: unknown): CoreError {
  if (e instanceof CoreError) return e;
  const msg = e instanceof Error ? e.message : String(e);
  return new CoreError('INTERNAL', msg);
}
