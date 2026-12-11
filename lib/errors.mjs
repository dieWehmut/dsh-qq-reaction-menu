export const ErrorCodes = Object.freeze({
  CONFIG: 'CONFIG',
  GATEWAY: 'GATEWAY',
  ALLOWLIST: 'ALLOWLIST',
  MENU: 'MENU',
  STATE: 'STATE',
  PROCESS: 'PROCESS',
});

export class ReactionMenuError extends Error {
  constructor(code, message, options) {
    super(message, options);
    this.name = 'ReactionMenuError';
    this.code = code;
  }
}

/** Tool boundary: never leak tokens, raw upstream payloads, or stack traces. */
export function failure(code, message) {
  return { ok: false, code, message };
}

export function toFailure(error, fallback = ErrorCodes.PROCESS) {
  if (error instanceof ReactionMenuError) return failure(error.code, error.message);
  const code = error?.code && ErrorCodes[error.code] ? error.code : fallback;
  const message = typeof error?.message === 'string' && error.message ? error.message : '操作失败';
  return failure(code, message);
}
