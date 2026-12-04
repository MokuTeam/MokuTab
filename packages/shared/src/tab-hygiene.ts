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

export const MAX_KEEP_PATTERNS = 50;
export const MAX_KEEP_PATTERN_LENGTH = 200;

/** Why tab hygiene must leave a tab open: the user pinned it, or its URL is on the keep list. */
export type TabKeepReason = 'pinned' | 'url_pattern';

/**
 * Normalize the per-profile keep list ("Never close tabs matching"): accepts
 * the textarea text or a stored array, one pattern per line. Trims each line,
 * drops blank lines and `#` comments, drops patterns over 200 characters and
 * anything past the first 50.
 */
export function normalizeKeepPatterns(raw: unknown): string[] {
  let lines: unknown[];
  if (typeof raw === 'string') lines = raw.split(/\r?\n/);
  else if (Array.isArray(raw)) lines = raw;
  else return [];
  const out: string[] = [];
  for (const line of lines) {
    if (typeof line !== 'string') continue;
    const pattern = line.trim();
    if (pattern === '' || pattern.startsWith('#')) continue;
    if (pattern.length > MAX_KEEP_PATTERN_LENGTH) continue;
    out.push(pattern);
    if (out.length >= MAX_KEEP_PATTERNS) break;
  }
  return out;
}

/** The URL without its scheme, with the host lower-cased (path, query and hash keep their case). */
function keepSubject(url: string): string {
  const bare = url.trim().replace(/^[a-z][a-z0-9+.-]*:\/\//i, '');
  const end = bare.search(/[/?#]/);
  const host = end === -1 ? bare : bare.slice(0, end);
  return host.toLowerCase() + (end === -1 ? '' : bare.slice(end));
}

/** `*` matches any run of characters; iterative so a hostile pattern cannot backtrack. */
function globMatch(pattern: string, subject: string): boolean {
  let p = 0;
  let s = 0;
  let star = -1;
  let resume = 0;
  while (s < subject.length) {
    if (p < pattern.length && pattern[p] === '*') {
      star = p++;
      resume = s;
    } else if (p < pattern.length && pattern[p] === subject[s]) {
      p++;
      s++;
    } else if (star !== -1) {
      p = star + 1;
      s = ++resume;
    } else {
      return false;
    }
  }
  while (p < pattern.length && pattern[p] === '*') p++;
  return p === pattern.length;
}

/**
 * Whether a tab's current URL matches a keep pattern. The URL is compared
 * without its scheme (host, path, query and hash); the host part is
 * case-insensitive, the rest is exact.
 */
export function matchesKeepPattern(url: unknown, patterns: readonly string[]): boolean {
  if (typeof url !== 'string' || url.trim() === '' || patterns.length === 0) return false;
  const subject = keepSubject(url);
  return patterns.some((pattern) => {
    const trimmed = pattern.trim();
    return trimmed !== '' && globMatch(keepSubject(trimmed), subject);
  });
}
