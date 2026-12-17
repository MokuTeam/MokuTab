import type { ToolResult } from '@/common/tool-handler';

export const HELD_BY_PERSON_CODE = 'held_by_person';
export const HELD_BY_PERSON_MESSAGE = 'a person has control of this tab; retry later';

/**
 * Tabs currently held by a viewer in this profile. Updated by VIEWER_SET_HELD
 * messages from the bridge and by the heldTabs array attached to CALL_TOOL.
 */
const heldTabs = new Set<number>();
const holdStartListeners: Array<(tabId: number) => void> = [];

/**
 * Called (synchronously) each time a tab that was not held becomes held, from
 * either path: a viewer hold or the heldTabs list on a tool call. The tab
 * stops being agent-owned for as long as the hold lasts.
 */
export function onHoldStart(listener: (tabId: number) => void): void {
  holdStartListeners.push(listener);
}

function notifyHoldStart(tabId: number): void {
  for (const listener of holdStartListeners) {
    try {
      listener(tabId);
    } catch {
      /* a listener must not break the hold */
    }
  }
}

export function setHeldTabs(tabIds: unknown): void {
  const before = new Set(heldTabs);
  heldTabs.clear();
  if (!Array.isArray(tabIds)) return;
  for (const id of tabIds) {
    if (typeof id === 'number' && Number.isInteger(id) && id >= 0) {
      heldTabs.add(id);
    }
  }
  for (const id of heldTabs) {
    if (!before.has(id)) notifyHoldStart(id);
  }
}

export function markTabHeld(tabId: number, held: boolean): void {
  if (typeof tabId !== 'number' || !Number.isInteger(tabId) || tabId < 0) return;
  if (held) {
    if (heldTabs.has(tabId)) return;
    heldTabs.add(tabId);
    notifyHoldStart(tabId);
  } else {
    heldTabs.delete(tabId);
  }
}

export function clearHeldTabs(): void {
  heldTabs.clear();
}

export function isHeldTab(tabId: number | undefined | null): boolean {
  return typeof tabId === 'number' && heldTabs.has(tabId);
}

export function hasHeldTabs(): boolean {
  return heldTabs.size > 0;
}

export function heldByPersonErrorPayload(): { error: { code: string; message: string } } {
  return {
    error: {
      code: HELD_BY_PERSON_CODE,
      message: HELD_BY_PERSON_MESSAGE,
    },
  };
}

export const TAKEN_BY_PERSON_CODE = 'taken_by_person';
export const TAKEN_BY_PERSON_MESSAGE =
  "a person took this tab (Cancel on Chrome's debugging bar or a drag out of the agents window); open a new tab";

export function takenByPersonErrorPayload(): { error: { code: string; message: string } } {
  return { error: { code: TAKEN_BY_PERSON_CODE, message: TAKEN_BY_PERSON_MESSAGE } };
}

export function takenByPersonToolResult(): ToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(takenByPersonErrorPayload()) }],
    isError: true,
  };
}

export function heldByPersonToolResult(): ToolResult {
  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify(heldByPersonErrorPayload()),
      },
    ],
    isError: true,
  };
}
