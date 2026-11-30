/**
 * Bridge-wide tab hygiene: per-profile idle close settings, one shared sweep
 * timer, session-close grace, and user-safe auto-closing.
 */

import { NativeMessageType } from '@mokuhub/mokutab-shared';
import { profileRegistry } from '../server/profile-registry';
import {
  DEFAULT_IDLE_CLOSE_MINUTES,
  SESSION_CLOSE_GRACE_MS,
  bridgeLeases,
  bridgeTrackedTabs,
  normalizeIdleCloseMinutes,
} from './tab-leases';

const profileIdleMinutes = new Map<string, number | null>();

let sweepTimer: NodeJS.Timeout | null = null;
let sweepScheduledAt: number | null = null;

/** Stop the bridge sweep timer when nothing is pending. */
export function stopBridgeSweepTimer(): void {
  if (sweepTimer) {
    clearTimeout(sweepTimer);
    sweepTimer = null;
  }
  sweepScheduledAt = null;
}

/** Whether the single bridge sweep timer is currently armed (test seam). */
export function hasActiveSweepTimer(): boolean {
  return sweepTimer !== null;
}

/** Configure a profile's idle auto-close minutes (5..1440, or null for Off). */
export function setProfileIdleMinutes(profile: string, minutes: number | null): number | null {
  const normalized = normalizeIdleCloseMinutes(minutes);
  profileIdleMinutes.set(profile, normalized);
  scheduleBridgeSweep();
  return normalized;
}

/** Read a profile's idle auto-close minutes (defaults to 30 before extension reports). */
export function getProfileIdleMinutes(profile: string): number | null {
  return profileIdleMinutes.has(profile)
    ? profileIdleMinutes.get(profile)!
    : DEFAULT_IDLE_CLOSE_MINUTES;
}

/** Idle timeout in milliseconds for `profile`, or null when auto-close is Off. */
export function getProfileIdleMs(profile: string): number | null {
  const minutes = getProfileIdleMinutes(profile);
  return minutes === null ? null : minutes * 60_000;
}

export function clearProfileIdleMinutes(): void {
  profileIdleMinutes.clear();
}

/**
 * Arm or stop the one bridge-wide sweep timer according to the earliest
 * lease or tracked-tab deadline. Stops immediately when nothing is tracked.
 */
export function scheduleBridgeSweep(now = Date.now()): void {
  const leaseDue = bridgeLeases.nextDeadline(getProfileIdleMs);
  const trackedDue = bridgeTrackedTabs.nextDeadline(getProfileIdleMs);
  let nextDue: number | null = null;
  if (leaseDue !== null && trackedDue !== null) nextDue = Math.min(leaseDue, trackedDue);
  else nextDue = leaseDue ?? trackedDue;

  if (nextDue === null) {
    stopBridgeSweepTimer();
    return;
  }

  if (sweepTimer && sweepScheduledAt !== null && sweepScheduledAt <= nextDue) {
    return;
  }

  stopBridgeSweepTimer();
  sweepScheduledAt = nextDue;
  const delayMs = Math.max(0, nextDue - now);
  sweepTimer = setTimeout(() => {
    sweepTimer = null;
    sweepScheduledAt = null;
    void sweepBridgeTabs();
  }, delayMs);
  sweepTimer.unref?.();
}

/**
 * Safely close a tab for hygiene: never closes a leased tab, a gone tab, or
 * the active tab of a focused Chrome window (user is looking at it).
 */
export async function safeAutoCloseTab(profile: string, tabId: number): Promise<boolean> {
  if (!profileRegistry.getConnectedProfiles().includes(profile)) return false;
  if (bridgeLeases.findByTab(profile, tabId)) return false;

  try {
    const info = await profileRegistry.sendRequest(
      profile,
      { tabId },
      NativeMessageType.AGENT_TAB_INFO,
      10_000,
    );
    if (info?.status !== 'success' || !info?.data) return false;
    if (info.data.exists === false) return false;
    if (info.data.active === true && info.data.window_focused === true) return false;
    if (bridgeLeases.findByTab(profile, tabId)) return false;

    const reply = await profileRegistry.sendRequest(
      profile,
      { tabId, skip_if_focused: true },
      NativeMessageType.AGENT_TAB_CLOSE,
      15_000,
    );
    return reply?.status === 'success' && reply?.data?.skipped !== 'active_focused';
  } catch {
    return false;
  }
}

/**
 * Expire and close any lease (non-adopted) or tracked tab past its profile's
 * idle timeout or session-close grace, then update the sweep timer.
 */
export async function sweepBridgeTabs(now = Date.now()): Promise<void> {
  const expiredLeases = bridgeLeases.takeExpired(now, getProfileIdleMs);
  const expiredTracked = bridgeTrackedTabs.takeExpired(now, getProfileIdleMs);
  scheduleBridgeSweep(now);

  const targets = new Map<string, { profile: string; tabId: number }>();
  for (const lease of expiredLeases) {
    if (!lease.adopted) {
      targets.set(`${lease.profile}:${lease.tabId}`, {
        profile: lease.profile,
        tabId: lease.tabId,
      });
    }
  }
  for (const tracked of expiredTracked) {
    if (!bridgeLeases.findByTab(tracked.profile, tracked.tabId)) {
      targets.set(`${tracked.profile}:${tracked.tabId}`, {
        profile: tracked.profile,
        tabId: tracked.tabId,
      });
    }
  }

  if (targets.size === 0) return;
  await Promise.all([...targets.values()].map((t) => safeAutoCloseTab(t.profile, t.tabId)));
}

/**
 * Mark an MCP session closed: its leases and tracked tabs receive a short
 * grace period before being swept (adopted leases are forgotten without close).
 */
export function markSessionClosed(sessionKey: string, now = Date.now()): void {
  const graceUntil = now + SESSION_CLOSE_GRACE_MS;
  const hadLeases = bridgeLeases.markSessionClosed(sessionKey, graceUntil);
  const hadTracked = bridgeTrackedTabs.markSessionClosed(sessionKey, graceUntil);
  if (hadLeases || hadTracked) {
    scheduleBridgeSweep(now);
  }
}

/** Reset all bridge-wide tab hygiene state (tests). */
export function resetBridgeTabHygiene(): void {
  stopBridgeSweepTimer();
  bridgeLeases.clear();
  bridgeTrackedTabs.clear();
  clearProfileIdleMinutes();
}
