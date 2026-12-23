import { readFileSync } from 'node:fs';
import { freemem } from 'node:os';
import { posix } from 'node:path';
import { CORE_TOOL_NAMES } from '@mokuhub/mokutab-shared';
import { readEnv } from '../env';
import { profileRegistry } from '../server/profile-registry';
import { bridgeLeases, bridgeTrackedTabs } from './tab-leases';

const MIB = 1024 * 1024;
const MAX_TABS = 'MOKUTAB_MAX_AGENT_TABS';
const MIN_MEMORY = 'MOKUTAB_MIN_FREE_MEMORY_MB';

function positiveInteger(value: string | undefined): number | null {
  const raw = value?.trim() ?? '';
  const count = Number(raw);
  return /^\d+$/.test(raw) && Number.isSafeInteger(count) && count > 0 ? count : null;
}

const warnedSettings = new Set<string>();

function setting(name: string): number | null {
  const value = readEnv(name);
  const parsed = positiveInteger(value);
  if (parsed === null && value?.trim() && value.trim() !== '0' && !warnedSettings.has(name)) {
    warnedSettings.add(name);
    console.warn(`[TabAdmission] Invalid ${name} value ${JSON.stringify(value)}. Limit disabled.`);
  }
  return parsed;
}

function bytes(value: string | undefined): number {
  const raw = value?.trim() ?? '';
  const parsed = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(parsed)) {
    throw new Error('Invalid memory reading');
  }
  return parsed;
}

function mountPath(value: string): string {
  return value.replace(/\\([0-7]{3})/g, (_, octal) => String.fromCharCode(parseInt(octal, 8)));
}

export function memoryHeadroomMb(
  platform = process.platform,
  read = (file: string) => readFileSync(file, 'utf8'),
  free = freemem,
): number | null {
  let host: number | undefined;
  try {
    if (platform === 'win32') {
      const available = free();
      return Number.isFinite(available) && available >= 0 ? Math.floor(available / MIB) : null;
    }
    if (platform !== 'linux') return null;
    host = bytes(/^MemAvailable:\s+(\d+)\s+kB$/m.exec(read('/proc/meminfo'))?.[1]) * 1024;
    const cgroup = /^0::(\/.*)$/m.exec(read('/proc/self/cgroup'))?.[1];
    if (!cgroup) return Math.floor(host / MIB);

    // Prefer a mount exposing the hierarchy root so ancestor limits are visible.
    const mounts = read('/proc/self/mountinfo')
      .split('\n')
      .flatMap((line) => {
        const [mount, filesystem] = line.split(' - ');
        if (!filesystem?.startsWith('cgroup2 ')) return [];
        const [, , , root, directory] = mount.split(' ');
        if (!root || !directory) return [];
        return [{ root: mountPath(root), directory: mountPath(directory) }];
      });
    const mount = mounts
      .filter(({ root }) => root === '/' || cgroup === root || cgroup.startsWith(root + '/'))
      .sort((a, b) => a.root.length - b.root.length)[0];
    if (!mount) return Math.floor(host / MIB);
    const directory = posix.resolve(mount.directory);
    let group = posix.join(directory, cgroup.slice(mount.root.length));
    if (posix.relative(directory, group).split('/')[0] === '..') return Math.floor(host / MIB);
    let available = host;
    for (;;) {
      let max = 'max';
      try {
        max = read(posix.join(group, 'memory.max')).trim();
      } catch (error) {
        // A level without a memory controller file has no limit of its own.
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      if (max !== 'max') {
        const current = bytes(read(posix.join(group, 'memory.current')));
        const inactive = bytes(
          /^inactive_file\s+(\d+)$/m.exec(read(posix.join(group, 'memory.stat')))?.[1],
        );
        available = Math.min(available, bytes(max) - (current - inactive));
      }
      if (group === directory) break;
      group = posix.dirname(group);
    }
    return Math.floor(available / MIB);
  } catch {
    return host === undefined ? null : Math.floor(host / MIB);
  }
}

let inFlight = 0;
const driverTabs = new Map<string | null, Map<number, object>>();

export function recordDriverTab(profile: string | null, tabId: number): void {
  const tabs = driverTabs.get(profile) ?? new Map<number, object>();
  tabs.set(tabId, {});
  driverTabs.set(profile, tabs);
}

export function forgetDriverTab(profile: string | null, tabId: number): void {
  const tabs = driverTabs.get(profile);
  tabs?.delete(tabId);
  if (tabs?.size === 0) driverTabs.delete(profile);
}

export const PROFILE_DISCONNECT_GRACE_MS = 2 * 60_000;
const disconnectedAt = new Map<string, number>();
profileRegistry.onDeregister((profile) => disconnectedAt.set(profile, Date.now()));
profileRegistry.onRegister((profile) => disconnectedAt.delete(profile));

const missingLeases = new WeakSet<object>();
const replacements = new Map<string | null, Set<number>>();
const retiringTabs = new Map<string, Map<number, { pending: number }>>();

function profileCounts(profile: string | null): boolean {
  const since = profile === null ? undefined : disconnectedAt.get(profile);
  return since === undefined || Date.now() - since < PROFILE_DISCONNECT_GRACE_MS;
}

function countedTabs() {
  const profiles = new Map<string | null, Set<number>>();
  const add = (profile: string | null, id: number) => {
    const ids = profiles.get(profile) ?? new Set<number>();
    ids.add(id);
    profiles.set(profile, ids);
  };
  for (const lease of bridgeLeases.agentLeases()) {
    if (profileCounts(lease.profile) && !missingLeases.has(lease)) add(lease.profile, lease.tabId);
  }
  for (const tab of bridgeTrackedTabs.all()) {
    if (profileCounts(tab.profile)) add(tab.profile, tab.tabId);
  }
  for (const [profile, tabs] of driverTabs) {
    if (!profileCounts(profile)) continue;
    for (const id of tabs.keys()) add(profile, id);
  }
  return profiles;
}

function count(): number {
  const profiles = countedTabs();
  for (const [profile, ids] of retiringTabs) {
    if (!profileCounts(profile)) continue;
    const tabs = profiles.get(profile) ?? new Set<number>();
    for (const id of ids.keys()) tabs.add(id);
    profiles.set(profile, tabs);
  }
  for (const [profile, ids] of replacements) {
    const tabs = profiles.get(profile) ?? new Set<number>();
    for (const id of ids) tabs.add(id);
    profiles.set(profile, tabs);
  }
  let total = inFlight;
  for (const ids of profiles.values()) total += ids.size;
  return total;
}

/** Keep retiring tabs counted through asynchronous cleanup, even after removing their ownership. */
export function holdRetiringTab(tab: { profile: string; tabId: number }): () => void {
  if (missingLeases.has(tab)) return () => undefined;
  const { profile, tabId } = tab;
  const ids = retiringTabs.get(profile) ?? new Map<number, { pending: number }>();
  const entry = ids.get(tabId) ?? { pending: 0 };
  entry.pending++;
  ids.set(tabId, entry);
  retiringTabs.set(profile, ids);
  return () => {
    entry.pending--;
    if (!entry.pending && ids.get(tabId) === entry) forgetRetiringTab(profile, tabId);
  };
}

function forgetRetiringTab(profile: string, id: number): void {
  const tabs = retiringTabs.get(profile);
  tabs?.delete(id);
  if (tabs?.size === 0) retiringTabs.delete(profile);
}

function tabRemovals(profile: string | null, id: number): Array<() => boolean> {
  const removals: Array<() => boolean> = [];
  if (profile !== null) {
    const lease = bridgeLeases.findByTab(profile, id);
    if (lease && (!lease.adopted || lease.adoptedTracked) && !missingLeases.has(lease)) {
      removals.push(() => {
        if (bridgeLeases.get(lease.lease) !== lease || missingLeases.has(lease)) return false;
        missingLeases.add(lease);
        return true;
      });
    }
    const tracked = bridgeTrackedTabs.get(profile, id);
    if (tracked) {
      removals.push(
        () =>
          bridgeTrackedTabs.get(profile, id) === tracked && bridgeTrackedTabs.untrack(profile, id),
      );
    }
  }
  const driver = driverTabs.get(profile)?.get(id);
  if (driver) {
    removals.push(() => {
      if (driverTabs.get(profile)?.get(id) !== driver) return false;
      forgetDriverTab(profile, id);
      return true;
    });
  }
  return removals;
}

/** Keep the target's slot occupied if its ownership disappears during navigation. */
export function reserveTabReplacement(profile: string | null, id: number) {
  if (!setting(MAX_TABS) && !setting(MIN_MEMORY)) return;
  if (replacements.get(profile)?.has(id) || !countedTabs().get(profile)?.has(id)) return;
  const ids = replacements.get(profile) ?? new Set<number>();
  const removals = tabRemovals(profile, id);
  const serial = profile === null ? undefined : profileRegistry.getConnectionSerial(profile);
  ids.add(id);
  replacements.set(profile, ids);
  return {
    refusal: memoryRefusal(setting(MIN_MEMORY)),
    replaced: () => {
      for (const remove of removals) remove();
      if (profile !== null && profileRegistry.getConnectionSerial(profile) === serial) {
        forgetRetiringTab(profile, id);
      }
    },
    release: () => {
      ids.delete(id);
      if (!ids.size) replacements.delete(profile);
    },
  };
}

export function tabAdmissionInfo() {
  const max_agent_tabs = setting(MAX_TABS);
  const min_free_memory_mb = setting(MIN_MEMORY);
  return max_agent_tabs || min_free_memory_mb
    ? { max_agent_tabs, min_free_memory_mb, agent_tabs: count() }
    : undefined;
}

/** Forget driver-owned tabs when Chrome reports a new run. */
export function forgetDriverProfile(profile: string | null): void {
  driverTabs.delete(profile);
}

type TabExists = (profile: string | null, tabId: number) => Promise<boolean | undefined>;
let checking: Promise<boolean> | undefined;

/** Collapse concurrent cap misses into one round of read-only existence checks. */
export function recheckAgentTabs(exists: TabExists): Promise<boolean> {
  if (checking) return checking;
  const checks = [...countedTabs()].flatMap(([profile, tabs]) =>
    [...tabs].map(async (id) => {
      // Snapshot ownership before the asynchronous probe.
      const removals = tabRemovals(profile, id);
      try {
        if ((await exists(profile, id)) !== false) return false;
        return removals.map((forget) => forget()).some(Boolean);
      } catch {
        return false;
      }
    }),
  );
  checking = Promise.all(checks)
    .then((dropped) => dropped.some(Boolean))
    .finally(() => {
      checking = undefined;
    });
  return checking;
}

// Held while an open is waiting for its reply, or ownership is being retired.
export function holdTabSlots(slots = 1): () => void {
  inFlight += slots;
  return () => {
    inFlight -= slots;
  };
}

const RETRY =
  'Nothing was opened. Release tabs with chrome_release_tab, reuse a lease, ' +
  'run checks one after another, or retry later.';

export function reserveAgentTab(slots = 1): {
  refusal?: string;
  release?: () => void;
  atCap?: true;
} {
  const max = setting(MAX_TABS);
  const floor = setting(MIN_MEMORY);
  if (max === null && floor === null) return {};
  if (max !== null) {
    const open = count();
    if (open + slots > max) {
      const batch = slots > 1 ? ` Requested ${slots} tabs.` : '';
      return {
        atCap: true,
        refusal: `TabLimit: ${open} open or pending, limit ${max}.${batch} ${RETRY}`,
      };
    }
  }
  const refusal = memoryRefusal(floor);
  return refusal ? { refusal } : { release: holdTabSlots(slots) };
}

function memoryRefusal(floor: number | null): string | undefined {
  if (floor === null) return;
  const headroom = memoryHeadroomMb();
  if (headroom !== null && headroom < floor) {
    return `LowMemory: ${headroom} MB headroom, floor ${floor} MB. ${RETRY}`;
  }
}

const BROWSER = CORE_TOOL_NAMES.BROWSER;

// These tools can use an existing tab, or create one after an extension-side
// lookup. In particular, navigate can fall back when an explicit tab is gone.
export function mayOpenBrowserTab(name: string, args: Record<string, unknown> = {}): boolean {
  if (name === BROWSER.NAVIGATE) {
    return !!args.url && !args.refresh && args.url !== 'back' && args.url !== 'forward';
  }
  return (
    !!args.url &&
    typeof args.tabId !== 'number' &&
    (name === BROWSER.WEB_FETCHER ||
      name === BROWSER.CONSOLE ||
      (name === BROWSER.NETWORK_CAPTURE && args.action === 'start') ||
      name === BROWSER.NETWORK_CAPTURE_START ||
      name === BROWSER.NETWORK_DEBUGGER_START)
  );
}

export const CONDITIONAL_TAB_TOOL = '__mokutab_conditional_tab_tool';
