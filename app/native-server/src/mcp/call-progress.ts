/**
 * Per-call MCP `notifications/progress` reporter.
 *
 * Emits a 30 s heartbeat (`running, <N> s`) and trailing-edge throttled explicit
 * step/wait updates while a tool call is running so MCP clients keep their idle
 * timers reset during long calls. No-op when the caller supplied no progress token.
 */

export const PROGRESS_HEARTBEAT_MS = 30_000;
export const PROGRESS_REPORT_MIN_INTERVAL_MS = 1_000;

export type ProgressToken = string | number;

export interface ProgressNotification {
  method: 'notifications/progress';
  params: {
    progressToken: ProgressToken;
    progress: number;
    total?: number;
    message?: string;
  };
}

export type ProgressSender = (notification: ProgressNotification) => Promise<void> | void;

export interface CallProgress {
  start(): void;
  report(message: string): void;
  stop(): void;
}

export interface CallProgressOptions {
  progressToken?: unknown;
  sendNotification?: ProgressSender;
}

/** Accept finite numeric (including 0) or non-empty string progress tokens. */
export function normalizeProgressToken(token: unknown): ProgressToken | null {
  if (typeof token === 'number') {
    return Number.isFinite(token) ? token : null;
  }
  if (typeof token === 'string') {
    return token.length > 0 ? token : null;
  }
  return null;
}

export const NOOP_CALL_PROGRESS: CallProgress = {
  start() {},
  report() {},
  stop() {},
};

/** Build a per-call progress reporter; returns `NOOP_CALL_PROGRESS` without token or sender. */
export function createCallProgress(options: CallProgressOptions = {}): CallProgress {
  const token = normalizeProgressToken(options.progressToken);
  const sendNotification = options.sendNotification;
  if (token === null || typeof sendNotification !== 'function') {
    return NOOP_CALL_PROGRESS;
  }

  let stopped = false;
  let started = false;
  let startedAt = 0;
  let progress = 0;
  let lastReportAt: number | null = null;
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  let trailingTimer: ReturnType<typeof setTimeout> | null = null;
  let pendingMessage: string | null = null;

  const emit = (message: string): void => {
    if (stopped) return;
    progress += 1;
    try {
      Promise.resolve(
        sendNotification({
          method: 'notifications/progress',
          params: {
            progressToken: token,
            progress,
            message,
          },
        }),
      ).catch(() => {});
    } catch {
      // Never propagate send failures into the tool call.
    }
  };

  return {
    start() {
      if (stopped || started) return;
      started = true;
      startedAt = Date.now();
      heartbeatTimer = setInterval(() => {
        const elapsedSec = Math.max(1, Math.round((Date.now() - startedAt) / 1000));
        emit(`running, ${elapsedSec} s`);
      }, PROGRESS_HEARTBEAT_MS);
      heartbeatTimer.unref?.();
    },

    report(message: string) {
      if (stopped) return;
      const trimmed = message.trim();
      if (!trimmed) return;
      const now = Date.now();
      if (lastReportAt === null || now - lastReportAt >= PROGRESS_REPORT_MIN_INTERVAL_MS) {
        if (trailingTimer !== null) {
          clearTimeout(trailingTimer);
          trailingTimer = null;
        }
        pendingMessage = null;
        lastReportAt = now;
        emit(trimmed);
        return;
      }
      pendingMessage = trimmed;
      if (trailingTimer === null) {
        const delayMs = Math.max(0, PROGRESS_REPORT_MIN_INTERVAL_MS - (now - lastReportAt));
        trailingTimer = setTimeout(() => {
          trailingTimer = null;
          if (stopped || pendingMessage === null) return;
          const nextMsg = pendingMessage;
          pendingMessage = null;
          lastReportAt = Date.now();
          emit(nextMsg);
        }, delayMs);
        trailingTimer.unref?.();
      }
    },

    stop() {
      if (stopped) return;
      stopped = true;
      pendingMessage = null;
      if (heartbeatTimer !== null) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
      if (trailingTimer !== null) {
        clearTimeout(trailingTimer);
        trailingTimer = null;
      }
    },
  };
}

/** Build a `CallProgress` from an MCP SDK request handler `extra` bag. */
export function createCallProgressFromExtra(extra?: {
  _meta?: { progressToken?: unknown };
  sendNotification?: ProgressSender;
}): CallProgress {
  return createCallProgress({
    progressToken: extra?._meta?.progressToken,
    sendNotification: extra?.sendNotification,
  });
}
