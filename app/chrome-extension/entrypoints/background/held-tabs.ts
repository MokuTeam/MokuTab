import type { ToolResult } from '@/common/tool-handler';

export const HELD_BY_PERSON_CODE = 'held_by_person';
export const HELD_BY_PERSON_MESSAGE = 'a person has control of this tab; retry later';

/**
 * Tabs currently held by a viewer in this profile. Updated by VIEWER_SET_HELD
 * messages from the bridge and by the heldTabs array attached to CALL_TOOL.
 */
const heldTabs = new Set<number>();

export function setHeldTabs(tabIds: unknown): void {
  heldTabs.clear();
  if (!Array.isArray(tabIds)) return;
  for (const id of tabIds) {
    if (typeof id === 'number' && Number.isInteger(id) && id >= 0) {
      heldTabs.add(id);
    }
  }
}

export function markTabHeld(tabId: number, held: boolean): void {
  if (typeof tabId !== 'number' || !Number.isInteger(tabId) || tabId < 0) return;
  if (held) heldTabs.add(tabId);
  else heldTabs.delete(tabId);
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
