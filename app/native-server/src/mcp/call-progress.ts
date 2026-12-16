/**
 * Per-call MCP `notifications/progress` reporter.
 *
 * Emits a 30 s heartbeat (`running, <N> s`) and throttled explicit step/wait
 * updates while a tool call is running so MCP clients keep their idle timers
 * reset during long calls. No-op when the caller supplied no progress token.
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
  heartbeatMs?: number;
  minReportIntervalMs?: number;
  now?: () => number;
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

  const heartbeatMs = options.heartbeatMs ?? PROGRESS_HEARTBEAT_MS;
  const minReportIntervalMs = options.minReportIntervalMs ?? PROGRESS_REPORT_MIN_INTERVAL_MS;
  const now = options.now ?? Date.now;

  let stopped = false;
  let started = false;
  let startedAt = 0;
  let progress = 0;
  let lastReportAt: number | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;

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
      startedAt = now();
      timer = setInterval(() => {
        const elapsedSec = Math.max(1, Math.round((now() - startedAt) / 1000));
        emit(`running, ${elapsedSec} s`);
      }, heartbeatMs);
      timer.unref?.();
    },

    report(message: string) {
      if (stopped) return;
      const trimmed = message.trim();
      if (!trimmed) return;
      const t = now();
      if (lastReportAt !== null && t - lastReportAt < minReportIntervalMs) {
        return;
      }
      lastReportAt = t;
      emit(trimmed);
    },

    stop() {
      if (stopped) return;
      stopped = true;
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
    },
  };
}

/** Build a `CallProgress` from an MCP SDK request handler `extra` bag. */
export function createCallProgressFromExtra(
  extra?: { _meta?: { progressToken?: unknown }; sendNotification?: ProgressSender },
  fallbackToken?: unknown,
): CallProgress {
  return createCallProgress({
    progressToken: extra?._meta?.progressToken ?? fallbackToken,
    sendNotification: extra?.sendNotification,
  });
}
