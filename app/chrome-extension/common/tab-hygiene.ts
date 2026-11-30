import type { TabHygieneSettingPayload } from '@mokuhub/mokutab-shared';
import { STORAGE_KEYS } from './constants';

export const DEFAULT_TAB_IDLE_CLOSE_MINUTES = 30;
export const MIN_TAB_IDLE_CLOSE_MINUTES = 5;
export const MAX_TAB_IDLE_CLOSE_MINUTES = 1440;

export type TabIdleCloseMinutes = number | null;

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
  onStorageChanged: StorageChangedEventLike;
  push: (payload: TabHygieneSettingPayload) => Promise<unknown>;
}

/**
 * Normalize a stored or user-entered idle close value.
 * `null`, `0`, or `'off'` disables auto-closing; missing or non-numeric values
 * fall back to 30 minutes; numbers are rounded and clamped to 5..1440.
 */
export function normalizeTabIdleCloseMinutes(raw: unknown): TabIdleCloseMinutes {
  if (raw === null || raw === 0) return null;
  if (typeof raw === 'string') {
    const trimmed = raw.trim().toLowerCase();
    if (trimmed === 'off') return null;
    if (trimmed === '') return DEFAULT_TAB_IDLE_CLOSE_MINUTES;
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed)) return DEFAULT_TAB_IDLE_CLOSE_MINUTES;
    if (parsed === 0) return null;
    return Math.min(
      MAX_TAB_IDLE_CLOSE_MINUTES,
      Math.max(MIN_TAB_IDLE_CLOSE_MINUTES, Math.round(parsed)),
    );
  }
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    return DEFAULT_TAB_IDLE_CLOSE_MINUTES;
  }
  return Math.min(
    MAX_TAB_IDLE_CLOSE_MINUTES,
    Math.max(MIN_TAB_IDLE_CLOSE_MINUTES, Math.round(raw)),
  );
}

/** Read this profile's idle tab auto-close minutes (default 30, or null for Off). */
export async function readTabIdleCloseMinutes(
  storage: Pick<TabHygieneStorageArea, 'get'>,
): Promise<TabIdleCloseMinutes> {
  try {
    const result = await storage.get([STORAGE_KEYS.TAB_IDLE_CLOSE_MINUTES]);
    return normalizeTabIdleCloseMinutes(result?.[STORAGE_KEYS.TAB_IDLE_CLOSE_MINUTES]);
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
  return normalized;
}

/**
 * Sync the profile's idle tab setting to the bridge on connect and on every
 * chrome.storage.local change. Errors (disconnected or older bridge) are swallowed
 * so background listeners never raise unhandled rejections.
 */
export function createTabHygieneSync(deps: TabHygieneSyncDeps) {
  let active = false;

  const pushValue = async (minutes: TabIdleCloseMinutes): Promise<void> => {
    try {
      await deps.push({ idle_close_minutes: minutes });
    } catch {
      // Disconnected or older bridge; the next connect will push again.
    }
  };

  const listener = (changes: Record<string, { newValue?: unknown }>, areaName: string) => {
    if (areaName !== 'local') return;
    if (!(STORAGE_KEYS.TAB_IDLE_CLOSE_MINUTES in changes)) return;
    const minutes = normalizeTabIdleCloseMinutes(
      changes[STORAGE_KEYS.TAB_IDLE_CLOSE_MINUTES]?.newValue,
    );
    void pushValue(minutes);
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
    async pushCurrent(): Promise<void> {
      const minutes = await readTabIdleCloseMinutes(deps.storage);
      await pushValue(minutes);
    },
  };
}
