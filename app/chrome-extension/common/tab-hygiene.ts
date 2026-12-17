import {
  DEFAULT_IDLE_CLOSE_MINUTES,
  MAX_IDLE_CLOSE_MINUTES,
  MIN_IDLE_CLOSE_MINUTES,
  normalizeIdleCloseMinutes,
  normalizeKeepPatterns,
  type IdleCloseMinutes,
  type TabHygieneSettingPayload,
} from '@mokuhub/mokutab-shared';
import { STORAGE_KEYS } from './constants';

export const DEFAULT_TAB_IDLE_CLOSE_MINUTES = DEFAULT_IDLE_CLOSE_MINUTES;
export const MIN_TAB_IDLE_CLOSE_MINUTES = MIN_IDLE_CLOSE_MINUTES;
export const MAX_TAB_IDLE_CLOSE_MINUTES = MAX_IDLE_CLOSE_MINUTES;

export type TabIdleCloseMinutes = IdleCloseMinutes;
export const normalizeTabIdleCloseMinutes = normalizeIdleCloseMinutes;

export interface TabHygieneStorageArea {
  get(keys: string | string[]): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
}

export interface StorageChangedEventLike {
  addListener(
    listener: (changes: Record<string, { newValue?: unknown }>, areaName: string) => void,
  ): void;
  removeListener(
    listener: (changes: Record<string, { newValue?: unknown }>, areaName: string) => void,
  ): void;
}

export interface TabHygieneSyncDeps {
  storage: Pick<TabHygieneStorageArea, 'get'>;
  sessionStorage?: TabHygieneStorageArea;
  onStorageChanged: StorageChangedEventLike;
  push: (payload: TabHygieneSettingPayload) => Promise<unknown>;
}

let cachedIdleCloseMinutes: TabIdleCloseMinutes = DEFAULT_TAB_IDLE_CLOSE_MINUTES;
let fallbackBrowserRunId: string | null = null;

/** Latest idle-close setting known in this worker (defaults to 30). */
export function getCachedTabIdleCloseMinutes(): TabIdleCloseMinutes {
  return cachedIdleCloseMinutes;
}

export function setCachedTabIdleCloseMinutes(value: TabIdleCloseMinutes): void {
  cachedIdleCloseMinutes = value;
}

/** Read this profile's idle tab auto-close minutes (default 30, or null for Off). */
export async function readTabIdleCloseMinutes(
  storage: Pick<TabHygieneStorageArea, 'get'>,
): Promise<TabIdleCloseMinutes> {
  try {
    const result = await storage.get([STORAGE_KEYS.TAB_IDLE_CLOSE_MINUTES]);
    const normalized = normalizeTabIdleCloseMinutes(result?.[STORAGE_KEYS.TAB_IDLE_CLOSE_MINUTES]);
    cachedIdleCloseMinutes = normalized;
    return normalized;
  } catch {
    return DEFAULT_TAB_IDLE_CLOSE_MINUTES;
  }
}

/** Persist this profile's idle tab auto-close setting in chrome.storage.local. */
export async function writeTabIdleCloseMinutes(
  storage: Pick<TabHygieneStorageArea, 'set'>,
  value: TabIdleCloseMinutes,
): Promise<TabIdleCloseMinutes> {
  const normalized = normalizeTabIdleCloseMinutes(value);
  await storage.set({ [STORAGE_KEYS.TAB_IDLE_CLOSE_MINUTES]: normalized });
  cachedIdleCloseMinutes = normalized;
  return normalized;
}

/** Read this profile's keep list (URL patterns tab hygiene never closes; empty by default). */
export async function readTabKeepPatterns(
  storage: Pick<TabHygieneStorageArea, 'get'>,
): Promise<string[]> {
  try {
    const result = await storage.get([STORAGE_KEYS.TAB_KEEP_PATTERNS]);
    return normalizeKeepPatterns(result?.[STORAGE_KEYS.TAB_KEEP_PATTERNS]);
  } catch {
    return [];
  }
}

/** Persist this profile's keep list (normalized: comments, blanks and over-limit lines dropped). */
export async function writeTabKeepPatterns(
  storage: Pick<TabHygieneStorageArea, 'set'>,
  value: unknown,
): Promise<string[]> {
  const normalized = normalizeKeepPatterns(value);
  await storage.set({ [STORAGE_KEYS.TAB_KEEP_PATTERNS]: normalized });
  return normalized;
}

/**
 * Random per-Chrome-process id stored in chrome.storage.session so it survives
 * service-worker restarts but resets whenever Chrome restarts.
 */
export async function getOrCreateBrowserRunId(
  sessionStorage?: TabHygieneStorageArea,
): Promise<string> {
  if (sessionStorage) {
    try {
      const stored = await sessionStorage.get([STORAGE_KEYS.BROWSER_RUN_ID]);
      const existing = stored?.[STORAGE_KEYS.BROWSER_RUN_ID];
      if (typeof existing === 'string' && existing.trim() !== '') {
        fallbackBrowserRunId = existing;
        return existing;
      }
      const created = crypto.randomUUID();
      fallbackBrowserRunId = created;
      await sessionStorage.set({ [STORAGE_KEYS.BROWSER_RUN_ID]: created });
      return created;
    } catch {
      // Fall back to worker-scoped id when session storage is unavailable.
    }
  }
  if (!fallbackBrowserRunId) fallbackBrowserRunId = crypto.randomUUID();
  return fallbackBrowserRunId;
}

/**
 * Sync the profile's idle tab setting (and browser run id on connect) to the
 * bridge on connect and on every chrome.storage.local change. Errors are
 * swallowed so background listeners never raise unhandled rejections.
 */
export function createTabHygieneSync(deps: TabHygieneSyncDeps) {
  let active = false;

  const pushPayload = async (payload: TabHygieneSettingPayload): Promise<unknown> => {
    try {
      return await deps.push(payload);
    } catch {
      // Disconnected or older bridge; the next connect will push again.
      return undefined;
    }
  };

  const listener = (changes: Record<string, { newValue?: unknown }>, areaName: string) => {
    if (areaName !== 'local') return;
    if (!(STORAGE_KEYS.TAB_IDLE_CLOSE_MINUTES in changes)) return;
    const minutes = normalizeTabIdleCloseMinutes(
      changes[STORAGE_KEYS.TAB_IDLE_CLOSE_MINUTES]?.newValue,
    );
    cachedIdleCloseMinutes = minutes;
    void pushPayload({ idle_close_minutes: minutes });
  };

  return {
    start(): void {
      if (active) return;
      active = true;
      deps.onStorageChanged.addListener(listener);
    },
    stop(): void {
      if (!active) return;
      active = false;
      deps.onStorageChanged.removeListener(listener);
    },
    /** Push on connect; resolves the bridge's answer (undefined when it failed). */
    async pushCurrent(): Promise<unknown> {
      const minutes = await readTabIdleCloseMinutes(deps.storage);
      const runId = deps.sessionStorage
        ? await getOrCreateBrowserRunId(deps.sessionStorage)
        : undefined;
      return pushPayload({
        idle_close_minutes: minutes,
        ...(runId ? { browser_run_id: runId } : {}),
      });
    },
  };
}
