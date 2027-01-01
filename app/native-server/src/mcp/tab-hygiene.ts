/**
 * Bridge-wide tab hygiene: per-profile idle close settings, Chrome run-id
 * invalidation, one shared sweep timer, session-close grace, and user-safe
 * auto-closing.
 */

import { forgetDriverProfile, forgetDriverTab, holdRetiringTab } from './tab-admission';
import { randomUUID } from 'node:crypto';
import { NativeMessageType, type TabHygieneSettingPayload } from '@mokuhub/mokutab-shared';
import { profileActivity } from '../server/profile-activity';
import { profileRegistry, type ProfileRegistry } from '../server/profile-registry';
import { viewerStreamManager } from '../server/viewer-stream';
import {
  DEFAULT_IDLE_CLOSE_MINUTES,
  SESSION_CLOSE_GRACE_MS,
  bridgeLeases,
  bridgeTrackedTabs,
  normalizeIdleCloseMinutes,
} from './tab-leases';

/** If the user accessed the tab more than this long after last_used, forget it. */
export const USER_VISIT_SLOP_MS = 60_000;

const profileIdleMinutes = new Map<string, number | null>();
const profileRunIds = new Map<string, string>();

/**
 * This bridge process's run id, sent in the TAB_HYGIENE_SET answer. An extension
 * that sees it change knows the leases it served are gone (a restart) and hands
 * their tabs back to the person.
 */
export const BRIDGE_RUN_ID = randomUUID();

/**
 * Releases that could not be delivered because the profile was disconnected,
 * per profile, with the Chrome run id their tab ids belong to.
 */
const pendingReleases = new Map<string, { runId: string | undefined; tabIds: Set<number> }>();

function queueRelease(profile: string, tabId: number): void {
  const runId = profileRunIds.get(profile);
  let entry = pendingReleases.get(profile);
  if (!entry || entry.runId !== runId) {
    entry = { runId, tabIds: new Set() };
    pendingReleases.set(profile, entry);
  }
  entry.tabIds.add(tabId);
}

/**
 * Deliver the releases queued while the profile was away, once it reports the
 * Chrome run they belong to. After a Chrome restart those tab ids name other
 * tabs, so the queue is dropped instead.
 */
function flushPendingReleases(profile: string, runId: string): void {
  const entry = pendingReleases.get(profile);
  if (!entry) return;
  pendingReleases.delete(profile);
  if (entry.runId === undefined || entry.runId !== runId) return;
  for (const tabId of entry.tabIds) void releaseTabToPerson(profile, tabId);
}

/** Test seam: the tab ids queued for a profile. */
export function pendingReleasesFor(profile: string): number[] {
  return [...(pendingReleases.get(profile)?.tabIds ?? [])];
}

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

/**
 * Record the profile's current Chrome run id (`chrome.storage.session`). When a
 * profile reconnects with a new run id (Chrome restarted), forget all leases and
 * tracked tabs for that profile without closing any restored user tabs.
 */
export function updateProfileRunId(profile: string, runId: string): boolean {
  const previous = profileRunIds.get(profile);
  profileRunIds.set(profile, runId);
  if (previous !== undefined && previous !== runId) {
    forgetDriverProfile(profile);
    const droppedLeases = bridgeLeases.dropProfile(profile);
    const droppedTracked = bridgeTrackedTabs.dropProfile(profile);
    if (droppedLeases || droppedTracked) scheduleBridgeSweep();
    return true;
  }
  return false;
}

/** Configure a profile's idle auto-close minutes (5..1440, or null/0 for Off). */
export function setProfileIdleMinutes(
  profile: string,
  minutes: number | null,
  now = Date.now(),
): number | null {
  const hadPrevious = profileIdleMinutes.has(profile);
  const previous = getProfileIdleMinutes(profile);
  const normalized = normalizeIdleCloseMinutes(minutes);
  profileIdleMinutes.set(profile, normalized);
  if (previous !== normalized) {
    // Refresh last_used when the setting changes (e.g. Off -> On or shorter timeout)
    // so existing entries do not trigger a burst of immediate closes.
    bridgeLeases.touchProfile(profile, now);
    bridgeTrackedTabs.touchProfile(profile, now);
    stopBridgeSweepTimer();
    scheduleBridgeSweep(now);
  } else if (!hadPrevious) {
    scheduleBridgeSweep(now);
  }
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
  profileRunIds.clear();
  pendingReleases.clear();
}

/** Wire extension -> bridge tab hygiene settings sync. */
export function installTabHygieneSync(deps: { registry?: ProfileRegistry } = {}): void {
  const registry = deps.registry ?? profileRegistry;
  registry.setRequestHandler(
    NativeMessageType.TAB_HYGIENE_SET,
    (payload: TabHygieneSettingPayload, profile: string) => {
      const raw = payload?.idle_close_minutes;
      if (raw !== null && (typeof raw !== 'number' || !Number.isFinite(raw))) {
        throw new Error('idle_close_minutes must be a number (5 to 1440, or 0 for Off) or null');
      }
      const runId =
        typeof payload?.browser_run_id === 'string' ? payload.browser_run_id.trim() : '';
      if (runId !== '') {
        updateProfileRunId(profile, runId);
        flushPendingReleases(profile, runId);
      }
      return {
        idle_close_minutes: setProfileIdleMinutes(profile, raw),
        bridge_run_id: BRIDGE_RUN_ID,
      };
    },
  );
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
  sweepTimer = profileActivity.exit(() =>
    setTimeout(() => {
      sweepTimer = null;
      sweepScheduledAt = null;
      void sweepBridgeTabs();
    }, delayMs),
  );
  sweepTimer.unref?.();
}

type AutoCloseOutcome = 'closed' | 'forget' | 'retry';

/** How long an awaited release notice may hold up chrome_release_tab. */
export const RELEASE_NOTICE_TIMEOUT_MS = 3_000;

/**
 * Tell the profile's extension that no agent holds `tabId` any more although
 * the tab stays open (AGENT_TAB_RELEASE): the extension stops treating it as an
 * agent tab and disarms its beforeunload guard, so the person who works in it
 * gets the page's own "Leave site?" prompts again. Skipped while another lease
 * holds the tab. Best effort and never throws: an older extension answers
 * "unknown request type" at once (one from before that answer existed times
 * out). A profile that is away gets the release when it reconnects in the same
 * Chrome run.
 */
export async function releaseTabToPerson(
  profile: string,
  tabId: number,
  timeoutMs = RELEASE_NOTICE_TIMEOUT_MS,
): Promise<boolean> {
  if (bridgeLeases.findByTab(profile, tabId)) return false;
  forgetDriverTab(profile, tabId);
  if (!profileRegistry.getConnectedProfiles().includes(profile)) {
    queueRelease(profile, tabId);
    return false;
  }
  try {
    const reply = await profileRegistry.sendRequest(
      profile,
      { tabId },
      NativeMessageType.AGENT_TAB_RELEASE,
      timeoutMs,
    );
    return reply?.status === 'success' && reply?.data?.released === true;
  } catch {
    // Dropped mid-call: deliver it on the reconnect.
    if (!profileRegistry.getConnectedProfiles().includes(profile)) queueRelease(profile, tabId);
    return false;
  }
}

/**
 * Safely close a tab for hygiene:
 * - `'forget'` when already gone, leased, pinned or on the profile's keep list
 *   (also when the close itself answers `skipped: 'kept'`), or visited by the
 *   user after the agent
 * - `'retry'` when disconnected, errored/timed out, active+focused, or an older
 *   extension lacks `window_focused` on a tracked tab (re-queued with fresh `last_used`)
 * - `'closed'` when closed cleanly.
 */
export async function safeAutoCloseTab(
  profile: string,
  tabId: number,
  options: { kind: 'lease' | 'tracked'; lastUsed: number },
): Promise<AutoCloseOutcome> {
  if (!profileRegistry.getConnectedProfiles().includes(profile)) return 'retry';
  if (bridgeLeases.findByTab(profile, tabId)) return 'forget';
  if (viewerStreamManager.isHeld(profile, tabId)) return 'retry';

  try {
    const info = await profileRegistry.sendRequest(
      profile,
      { tabId },
      NativeMessageType.AGENT_TAB_INFO,
      10_000,
    );
    if (info?.status !== 'success' || !info?.data) return 'retry';
    if (info.data.exists === false) return 'forget';
    // Pinned tabs and the profile's keep list are never closed. An older
    // extension sends neither field and keeps today's behaviour.
    if (info.data.keep === 'pinned' || info.data.keep === 'url_pattern') return 'forget';
    // Chrome sets window.focused to false whenever another OS app is foreground;
    // last_accessed catches user visits to the tab even when Chrome is not focused.
    if (
      typeof info.data.last_accessed === 'number' &&
      info.data.last_accessed > options.lastUsed + USER_VISIT_SLOP_MS
    ) {
      return 'forget';
    }
    if (info.data.active === true && info.data.window_focused === true) return 'retry';
    // Bridge 2.5 + extension 2.4: older extensions omit window_focused and ignore
    // skip_if_focused, so fail closed for tracked tabs to protect user tabs.
    if (options.kind === 'tracked' && typeof info.data.window_focused !== 'boolean') {
      return 'retry';
    }
    if (bridgeLeases.findByTab(profile, tabId)) return 'forget';
    if (viewerStreamManager.isHeld(profile, tabId)) return 'retry';

    const reply = await profileRegistry.sendRequest(
      profile,
      { tabId, skip_if_focused: true, skip_if_kept: true },
      NativeMessageType.AGENT_TAB_CLOSE,
      15_000,
    );
    // Pinned or matched between the info call and the close: stop tracking.
    if (reply?.status === 'success' && reply?.data?.skipped === 'kept') return 'forget';
    if (
      reply?.status !== 'success' ||
      reply?.data?.skipped === 'active_focused' ||
      reply?.data?.skipped === 'held'
    ) {
      return 'retry';
    }
    // A page that asked to stay kept the tab open: it goes to the person.
    if (reply?.data?.gone === false) return 'forget';
    return 'closed';
  } catch {
    return 'retry';
  }
}

/**
 * Expire and close any lease (non-adopted) or tracked tab past its profile's
 * idle timeout or session-close grace, then update the sweep timer.
 * Entries whose close is skipped (active+focused, old extension, disconnected,
 * timeout/error) are put back with `last_used = now` instead of forgotten.
 */
export async function sweepBridgeTabs(now = Date.now()): Promise<void> {
  return profileActivity.exit(async () => {
    // A tab that a person has right now stays as it is, and its time starts again.
    const again = ({ grace_until }: { grace_until?: number }) =>
      grace_until === undefined ? undefined : now + SESSION_CLOSE_GRACE_MS;
    const expiredLeases = bridgeLeases.takeExpired(now, getProfileIdleMs).filter((lease) => {
      if (!viewerStreamManager.isHeld(lease.profile, lease.tabId)) return true;
      bridgeLeases.add({ ...lease, last_used: now, grace_until: again(lease) });
      return false;
    });
    const expiredTracked = bridgeTrackedTabs.takeExpired(now, getProfileIdleMs).filter((tab) => {
      if (!viewerStreamManager.isHeld(tab.profile, tab.tabId)) return true;
      bridgeTrackedTabs.restore(tab, now, again(tab));
      return false;
    });
    const releaseSlots = [
      ...expiredLeases.filter((lease) => !lease.adopted || lease.adoptedTracked),
      ...expiredTracked,
    ].map(holdRetiringTab);
    try {
      scheduleBridgeSweep(now);

      const tasks: Array<Promise<void>> = [];

      for (const lease of expiredLeases) {
        // Adopted tabs and Off profiles are forgotten without closing: the tab
        // stays open, so it goes back to the person.
        if (lease.adopted || getProfileIdleMs(lease.profile) === null) {
          tasks.push(releaseTabToPerson(lease.profile, lease.tabId).then(() => undefined));
          continue;
        }
        const runIdBefore = profileRunIds.get(lease.profile);
        tasks.push(
          safeAutoCloseTab(lease.profile, lease.tabId, {
            kind: 'lease',
            lastUsed: lease.last_used,
          }).then(async (outcome) => {
            // Forgotten with the tab open (pinned, kept, visited by the user).
            if (outcome === 'forget') await releaseTabToPerson(lease.profile, lease.tabId);
            if (outcome === 'closed') forgetDriverTab(lease.profile, lease.tabId);
            if (outcome !== 'retry') return;
            if (profileRunIds.get(lease.profile) !== runIdBefore) return;
            if (
              bridgeLeases.get(lease.lease) ||
              bridgeLeases.findByTab(lease.profile, lease.tabId)
            ) {
              return;
            }
            const retryAt = Date.now();
            const { grace_until: _grace, ...rest } = lease;
            bridgeLeases.add({ ...rest, last_used: retryAt });
            scheduleBridgeSweep(retryAt);
          }),
        );
      }

      for (const tracked of expiredTracked) {
        if (bridgeLeases.findByTab(tracked.profile, tracked.tabId)) continue;
        if (getProfileIdleMs(tracked.profile) === null) continue;
        const runIdBefore = profileRunIds.get(tracked.profile);
        tasks.push(
          safeAutoCloseTab(tracked.profile, tracked.tabId, {
            kind: 'tracked',
            lastUsed: tracked.last_used,
          }).then(async (outcome) => {
            if (outcome === 'forget') await releaseTabToPerson(tracked.profile, tracked.tabId);
            if (outcome === 'closed') forgetDriverTab(tracked.profile, tracked.tabId);
            if (outcome !== 'retry') return;
            if (profileRunIds.get(tracked.profile) !== runIdBefore) return;
            if (bridgeLeases.findByTab(tracked.profile, tracked.tabId)) return;
            const retryAt = Date.now();
            if (bridgeTrackedTabs.restore(tracked, retryAt)) {
              scheduleBridgeSweep(retryAt);
            }
          }),
        );
      }

      if (tasks.length > 0) await Promise.all(tasks);
    } finally {
      for (const release of releaseSlots) release();
    }
  });
}

/**
 * Mark an MCP session closed: its leases and tracked tabs receive a short
 * grace period before being swept (adopted leases and Off profiles are forgotten
 * without closing tabs).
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
