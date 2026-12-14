import { AsyncLocalStorage } from 'async_hooks';

interface ActiveCallRecord {
  profiles: Set<string>;
  closed: boolean;
}

const activeCall = new AsyncLocalStorage<ActiveCallRecord>();

/**
 * In-memory, bridge-wide record of when each Chrome profile last served an MCP
 * tool call that sent at least one message to that profile's extension.
 */
export class ProfileActivity {
  private lastCallAt = new Map<string, number>();
  private now: () => number;
  private startedAt: number;

  constructor(now: () => number = Date.now) {
    this.now = now;
    this.startedAt = now();
  }

  private touch(profile: string, at: number): void {
    const prev = this.lastCallAt.get(profile);
    if (prev === undefined || at > prev) {
      this.lastCallAt.set(profile, at);
    }
  }

  /**
   * Run one MCP tool call inside its own AsyncLocalStorage call scope, stamping
   * every profile reached during the call with the finish timestamp when the
   * underlying handler completes (even if the caller cancelled while in flight).
   */
  public async trackCall<T>(fn: () => Promise<T>): Promise<T> {
    const rec: ActiveCallRecord = { profiles: new Set<string>(), closed: false };
    try {
      return await activeCall.run(rec, fn);
    } finally {
      rec.closed = true;
      if (rec.profiles.size > 0) {
        const finishedAt = this.now();
        for (const profile of rec.profiles) {
          this.touch(profile, finishedAt);
        }
      }
    }
  }

  /**
   * Record that an outgoing message was actually sent to `profile`'s extension
   * socket during the current MCP tool call, stamping `lastCallAt` at send time
   * so long in-flight calls do not look idle (ignored outside a call scope).
   */
  public noteSent(profile: string): void {
    const rec = activeCall.getStore();
    if (!rec || rec.closed) return;
    rec.profiles.add(profile);
    this.touch(profile, this.now());
  }

  /**
   * Run background work outside any active MCP tool call scope so sweeps,
   * timers, and background grouping never count toward profile activity.
   */
  public exit<T>(fn: () => T): T {
    return activeCall.exit(fn);
  }

  /** Return ISO timestamps for reached profiles (filtered by `allowed` if set). */
  public snapshot(allowed: readonly string[] | null = null): {
    last_call_at: Record<string, string>;
    last_call_since: string;
  } {
    const allowSet = allowed ? new Set(allowed) : null;
    const last_call_at: Record<string, string> = {};
    for (const profile of [...this.lastCallAt.keys()].sort()) {
      if (allowSet && !allowSet.has(profile)) continue;
      last_call_at[profile] = new Date(this.lastCallAt.get(profile)!).toISOString();
    }
    return {
      last_call_at,
      last_call_since: new Date(this.startedAt).toISOString(),
    };
  }

  /**
   * @internal
   * Test hook: reset recorded activity and replace clock / bridge start time.
   */
  public resetForTest(now: () => number = Date.now): void {
    this.now = now;
    this.lastCallAt.clear();
    this.startedAt = now();
  }
}

export const profileActivity = new ProfileActivity();

/** Header an HTTP MCP client sends on session creation to mark an inventory session. */
export const INVENTORY_SESSION_HEADER = 'x-mokutab-inventory';

/** Return true when `value` is `"1"` or `"true"` (case-insensitive, trimmed). */
export function isInventoryHeaderValue(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const normalized = value.trim().toLowerCase();
  return normalized === '1' || normalized === 'true';
}

/** Read whether a new HTTP MCP session asks for inventory mode via `x-mokutab-inventory`. */
export function requestedInventorySession(request: { headers?: Record<string, unknown> }): boolean {
  return isInventoryHeaderValue(request.headers?.[INVENTORY_SESSION_HEADER]);
}
