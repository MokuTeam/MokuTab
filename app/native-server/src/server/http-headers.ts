/** Return true when a request header value is `"1"` or `"true"` (case-insensitive, trimmed). */
export function isTruthyHeaderValue(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const normalized = value.trim().toLowerCase();
  return normalized === '1' || normalized === 'true';
}
