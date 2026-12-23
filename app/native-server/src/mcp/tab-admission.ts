import { readFileSync } from 'node:fs';
import { freemem } from 'node:os';
import { posix } from 'node:path';
import { CORE_TOOL_NAMES } from '@mokuhub/mokutab-shared';
import { readEnv } from '../env';
import { bridgeLeases, bridgeTrackedTabs } from './tab-leases';

const MIB = 1024 * 1024;
const MAX_TABS = 'MOKUTAB_MAX_AGENT_TABS';
const MIN_MEMORY = 'MOKUTAB_MIN_FREE_MEMORY_MB';

function positiveInteger(value: string | undefined): number | null {
  const raw = value?.trim() ?? '';
  const count = Number(raw);
  return /^\d+$/.test(raw) && Number.isSafeInteger(count) && count > 0 ? count : null;
}

function setting(name: string): number | null {
  return positiveInteger(readEnv(name));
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
  try {
    if (platform === 'win32') {
      const available = free();
      return Number.isFinite(available) && available >= 0 ? Math.floor(available / MIB) : null;
    }
    if (platform !== 'linux') return null;
    const host = bytes(/^MemAvailable:\s+(\d+)\s+kB$/m.exec(read('/proc/meminfo'))?.[1]) * 1024;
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
    if (!mount) return null;
    const directory = posix.resolve(mount.directory);
    let group = posix.join(directory, cgroup.slice(mount.root.length));
    if (posix.relative(directory, group).split('/')[0] === '..') return null;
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
    return null;
  }
}

let inFlight = 0;
const driverTabs = new Map<string | null, Set<number>>();

export function recordDriverTab(profile: string | null, tabId: number): void {
  const tabs = driverTabs.get(profile) ?? new Set<number>();
  tabs.add(tabId);
  driverTabs.set(profile, tabs);
}

export function forgetDriverTab(profile: string | null, tabId: number): void {
  const tabs = driverTabs.get(profile);
  tabs?.delete(tabId);
  if (tabs?.size === 0) driverTabs.delete(profile);
}

function count(): number {
  let total = bridgeLeases.agentCount + bridgeTrackedTabs.size + inFlight;
  for (const [profile, tabs] of driverTabs) {
    for (const id of tabs) {
      const lease = profile === null ? undefined : bridgeLeases.findByTab(profile, id);
      if (
        profile === null ||
        (!bridgeTrackedTabs.has(profile, id) &&
          (!lease || (lease.adopted && !lease.adoptedTracked)))
      )
        total++;
    }
  }
  return total;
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

export function reserveAgentTab(slots = 1): { refusal?: string; release?: () => void } {
  const max = setting(MAX_TABS);
  const floor = setting(MIN_MEMORY);
  if (max === null && floor === null) return {};
  if (max !== null) {
    const open = count();
    if (open + slots > max) {
      const batch = slots > 1 ? ` Requested ${slots} tabs.` : '';
      return { refusal: `TabLimit: ${open} open or pending, limit ${max}.${batch} ${RETRY}` };
    }
  }
  if (floor !== null) {
    const headroom = memoryHeadroomMb();
    if (headroom !== null && headroom < floor) {
      return { refusal: `LowMemory: ${headroom} MB headroom, floor ${floor} MB. ${RETRY}` };
    }
  }
  return { release: holdTabSlots(slots) };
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
      name === BROWSER.NETWORK_CAPTURE_START ||
      name === BROWSER.NETWORK_DEBUGGER_START)
  );
}

export const CONDITIONAL_TAB_TOOL = '__mokutab_conditional_tab_tool';
