import { describe, expect, test, vi } from 'vitest';
import { STORAGE_KEYS } from '@/common/constants';
import {
  DEFAULT_TAB_IDLE_CLOSE_MINUTES,
  MAX_TAB_IDLE_CLOSE_MINUTES,
  MIN_TAB_IDLE_CLOSE_MINUTES,
  createTabHygieneSync,
  normalizeTabIdleCloseMinutes,
  readTabIdleCloseMinutes,
  writeTabIdleCloseMinutes,
} from '@/common/tab-hygiene';

function memoryStorage(initial: Record<string, unknown> = {}) {
  const store: Record<string, unknown> = { ...initial };
  type Listener = (changes: Record<string, { newValue?: unknown }>, area: string) => void;
  let listeners: Listener[] = [];
  return {
    store,
    storage: {
      get: vi.fn(async (keys: string | string[]) => {
        const list = Array.isArray(keys) ? keys : [keys];
        return Object.fromEntries(list.filter((k) => k in store).map((k) => [k, store[k]]));
      }),
      set: vi.fn(async (items: Record<string, unknown>) => {
        const changes: Record<string, { newValue?: unknown }> = {};
        for (const [k, v] of Object.entries(items)) {
          store[k] = v;
          changes[k] = { newValue: v };
        }
        for (const l of listeners) l(changes, 'local');
      }),
    },
    onStorageChanged: {
      addListener: vi.fn((l: Listener) => {
        listeners.push(l);
      }),
      removeListener: vi.fn((l: Listener) => {
        listeners = listeners.filter((x) => x !== l);
      }),
    },
    emit(changes: Record<string, { newValue?: unknown }>, area = 'local') {
      for (const l of listeners) l(changes, area);
    },
  };
}

describe('tab hygiene extension setting', () => {
  test('normalizes default 30, clamps 5..1440, and maps null/off/0 to null', () => {
    expect(normalizeTabIdleCloseMinutes(undefined)).toBe(DEFAULT_TAB_IDLE_CLOSE_MINUTES);
    expect(normalizeTabIdleCloseMinutes('')).toBe(DEFAULT_TAB_IDLE_CLOSE_MINUTES);
    expect(normalizeTabIdleCloseMinutes(1)).toBe(MIN_TAB_IDLE_CLOSE_MINUTES);
    expect(normalizeTabIdleCloseMinutes(9999)).toBe(MAX_TAB_IDLE_CLOSE_MINUTES);
    expect(normalizeTabIdleCloseMinutes(12.4)).toBe(12);
    expect(normalizeTabIdleCloseMinutes(null)).toBeNull();
    expect(normalizeTabIdleCloseMinutes('off')).toBeNull();
    expect(normalizeTabIdleCloseMinutes(0)).toBeNull();
  });

  test('reads default 30 when unset and persists normalized values in chrome.storage.local', async () => {
    const mem = memoryStorage();
    expect(await readTabIdleCloseMinutes(mem.storage)).toBe(30);

    await writeTabIdleCloseMinutes(mem.storage, 2);
    expect(mem.store[STORAGE_KEYS.TAB_IDLE_CLOSE_MINUTES]).toBe(5);
    expect(await readTabIdleCloseMinutes(mem.storage)).toBe(5);

    await writeTabIdleCloseMinutes(mem.storage, null);
    expect(mem.store[STORAGE_KEYS.TAB_IDLE_CLOSE_MINUTES]).toBeNull();
    expect(await readTabIdleCloseMinutes(mem.storage)).toBeNull();
  });

  test('pushes current setting on connect and pushes updates on storage change', async () => {
    const mem = memoryStorage({ [STORAGE_KEYS.TAB_IDLE_CLOSE_MINUTES]: 45 });
    const push = vi.fn().mockResolvedValue({ idle_close_minutes: 45 });
    const sync = createTabHygieneSync({
      storage: mem.storage,
      onStorageChanged: mem.onStorageChanged,
      push,
    });
    sync.start();

    await sync.pushCurrent();
    expect(push).toHaveBeenCalledWith({ idle_close_minutes: 45 });

    await writeTabIdleCloseMinutes(mem.storage, 15);
    expect(push).toHaveBeenLastCalledWith({ idle_close_minutes: 15 });

    await writeTabIdleCloseMinutes(mem.storage, null);
    expect(push).toHaveBeenLastCalledWith({ idle_close_minutes: null });

    // Unrelated keys and sync storage area changes are ignored.
    push.mockClear();
    mem.emit({ [STORAGE_KEYS.TAB_IDLE_CLOSE_MINUTES]: { newValue: 20 } }, 'sync');
    mem.emit({ [STORAGE_KEYS.PROFILE_NAME]: { newValue: 'work' } }, 'local');
    expect(push).not.toHaveBeenCalled();

    // Disconnected bridge failures do not throw.
    push.mockRejectedValueOnce(new Error('not connected to the bridge'));
    await expect(sync.pushCurrent()).resolves.toBeUndefined();

    sync.stop();
    await writeTabIdleCloseMinutes(mem.storage, 10);
    expect(push).toHaveBeenCalledTimes(1);
  });
});
