export const DEFAULT_IDLE_CLOSE_MINUTES = 30;
export const MIN_IDLE_CLOSE_MINUTES = 5;
export const MAX_IDLE_CLOSE_MINUTES = 1440;

export type IdleCloseMinutes = number | null;

/**
 * Normalize an idle tab auto-close setting (minutes 5..1440, or null for Off).
 * `null`, `0`, and `'off'` all disable auto-closing (`null`). Missing or
 * invalid values fall back to 30 minutes.
 */
export function normalizeIdleCloseMinutes(raw: unknown): IdleCloseMinutes {
  if (raw === null || raw === 0) return null;
  if (typeof raw === 'string') {
    const trimmed = raw.trim().toLowerCase();
    if (trimmed === 'off') return null;
    if (trimmed === '') return DEFAULT_IDLE_CLOSE_MINUTES;
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed)) return DEFAULT_IDLE_CLOSE_MINUTES;
    if (parsed === 0) return null;
    return Math.min(MAX_IDLE_CLOSE_MINUTES, Math.max(MIN_IDLE_CLOSE_MINUTES, Math.round(parsed)));
  }
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    return DEFAULT_IDLE_CLOSE_MINUTES;
  }
  return Math.min(MAX_IDLE_CLOSE_MINUTES, Math.max(MIN_IDLE_CLOSE_MINUTES, Math.round(raw)));
}
