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

  /**
   * Run one MCP tool call inside its own AsyncLocalStorage call scope, stamping
   * every profile the call sent to with the finish timestamp when it completes.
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
          const prev = this.lastCallAt.get(profile);
          if (prev === undefined || finishedAt > prev) {
            this.lastCallAt.set(profile, finishedAt);
          }
        }
      }
    }
  }

  /**
   * Record that an outgoing message was actually sent to `profile`'s extension
   * socket during the current MCP tool call (ignored outside a call scope).
   */
  public noteSent(profile: string): void {
    const rec = activeCall.getStore();
    if (!rec || rec.closed) return;
    rec.profiles.add(profile);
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
