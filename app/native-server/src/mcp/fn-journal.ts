/**
 * Browser functions: in-memory session call journal.
 *
 * Records successful browser tool calls per MCP sessionKey so chrome_fn_draft
 * can turn a hand-driven flow into a function YAML draft. Everything stays in
 * memory (never written to disk) and is dropped when the session closes.
 *
 * Secret hygiene:
 * - Fill values, typed text, and dialog promptText are never stored in the
 *   journal; they become param slots replaced with placeholders during drafting.
 * - Navigate and result URLs strip basic-auth credentials and drop values of
 *   query/fragment parameters whose key looks secret.
 * - Calls carrying {vault.*} references are never journaled.
 */

import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { firstText, readContextBlock, splitSummaryAndJson } from './tool-result';

export const MAX_JOURNAL_ENTRIES = 300;
export const MAX_JOURNAL_BYTES = 2 * 1024 * 1024;
export const MAX_JOURNAL_AGE_MS = 4 * 60 * 60 * 1000;
export const MAX_JS_CODE_BYTES = 64 * 1024;

export const JOURNAL_REPLAYABLE_TOOLS: ReadonlySet<string> = new Set([
  'chrome_navigate',
  'chrome_javascript',
  'chrome_snapshot_wait_for',
  'chrome_click_element',
  'chrome_fill_or_select',
  'chrome_computer',
  'chrome_keyboard',
  'chrome_handle_dialog',
  'chrome_search_page',
  'chrome_find_elements',
]);

export const JOURNAL_NON_REPLAYABLE_TOOLS: ReadonlySet<string> = new Set([
  'chrome_snapshot_click',
  'chrome_snapshot_fill',
  'chrome_snapshot_fill_form',
  'chrome_act',
]);

export function isJournalableTool(name: string): boolean {
  return JOURNAL_REPLAYABLE_TOOLS.has(name) || JOURNAL_NON_REPLAYABLE_TOOLS.has(name);
}

export interface JournalParamSlot {
  path: Array<string | number>;
  targetHint?: string;
}

export interface JournalEntry {
  seq: number;
  ts: number;
  tool: string;
  profile: string | null;
  tabId: number | null;
  url?: string;
  args: Record<string, unknown>;
  paramSlots: JournalParamSlot[];
  nonReplayable?: boolean;
  truncated?: boolean;
  hadUids?: boolean;
}

export interface JournalRecordInput {
  tool: string;
  args: Record<string, unknown>;
  result: CallToolResult | undefined;
  profile: string | null;
  tabId: number | null;
}

export interface JournalFilter {
  from_seq?: number;
  to_seq?: number;
  tab_id?: number;
}

export interface SessionJournalOptions {
  maxEntries?: number;
  maxBytes?: number;
  maxAgeMs?: number;
  now?: () => number;
}

const ROUTING_AND_FILE_ARGS: ReadonlySet<string> = new Set([
  'tabId',
  'windowId',
  'lease',
  'profile',
  'out_file',
  'auto_file',
  'auto_file_threshold_chars',
  'no_inline',
  'rawOutput',
  'background',
  'newWindow',
  'width',
  'height',
  'includeSnapshot',
]);

const SECRET_QUERY_SUBSTRINGS = [
  'token',
  'key',
  'secret',
  'password',
  'pass',
  'auth',
  'code',
  'sig',
  'session',
  'otp',
] as const;

const VAULT_REF_PATTERN = /\{vault\.[a-z_][a-z0-9_]*\}/i;

export function containsVaultRef(value: unknown): boolean {
  if (typeof value === 'string') return VAULT_REF_PATTERN.test(value);
  if (Array.isArray(value)) return value.some((item) => containsVaultRef(item));
  if (value && typeof value === 'object') {
    return Object.values(value).some((item) => containsVaultRef(item));
  }
  return false;
}

function isSecretKey(rawKey: string): boolean {
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawKey.replace(/\+/g, ' '));
  } catch {
    decoded = rawKey;
  }
  const lower = decoded.toLowerCase();
  return SECRET_QUERY_SUBSTRINGS.some((sub) => lower.includes(sub));
}

function sanitizeQueryString(query: string): { value: string; changed: boolean } {
  if (!query) return { value: query, changed: false };
  let changed = false;
  const parts = query.split('&').map((part) => {
    if (!part) return part;
    const eq = part.indexOf('=');
    const key = eq >= 0 ? part.slice(0, eq) : part;
    if (isSecretKey(key)) {
      if (eq >= 0 && part.slice(eq + 1) !== '') {
        changed = true;
        return `${key}=`;
      }
    }
    return part;
  });
  return { value: changed ? parts.join('&') : query, changed };
}

function sanitizeHash(hash: string): { value: string; changed: boolean } {
  if (!hash || hash === '#') return { value: hash, changed: false };
  const body = hash.startsWith('#') ? hash.slice(1) : hash;
  const qIndex = body.indexOf('?');
  if (qIndex >= 0) {
    const query = body.slice(qIndex + 1);
    const cleaned = sanitizeQueryString(query);
    return cleaned.changed
      ? { value: `#${body.slice(0, qIndex + 1)}${cleaned.value}`, changed: true }
      : { value: hash, changed: false };
  }
  const eqIndex = body.indexOf('=');
  const slashIndex = body.indexOf('/');
  if (eqIndex >= 0 && (slashIndex < 0 || eqIndex < slashIndex)) {
    const cleaned = sanitizeQueryString(body);
    return cleaned.changed
      ? { value: `#${cleaned.value}`, changed: true }
      : { value: hash, changed: false };
  }
  return { value: hash, changed: false };
}

export function sanitizeUrl(raw: string): string {
  try {
    const parsed = new URL(raw);
    let changed = false;
    if (parsed.username || parsed.password) {
      parsed.username = '';
      parsed.password = '';
      changed = true;
    }
    const rawSearch = parsed.search.startsWith('?') ? parsed.search.slice(1) : '';
    const cleanedQuery = sanitizeQueryString(rawSearch);
    if (cleanedQuery.changed) {
      changed = true;
    }
    const cleanedHash = sanitizeHash(parsed.hash);
    if (cleanedHash.changed) {
      changed = true;
    }
    if (!changed) return raw;

    const originAndPath = `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
    const search = rawSearch ? `?${cleanedQuery.value}` : '';
    const hash = cleanedHash.value;
    return `${originAndPath}${search}${hash}`;
  } catch {
    const qIndex = raw.indexOf('?');
    if (qIndex < 0) return raw;
    const hIndex = raw.indexOf('#', qIndex);
    const query = hIndex >= 0 ? raw.slice(qIndex + 1, hIndex) : raw.slice(qIndex + 1);
    const hash = hIndex >= 0 ? raw.slice(hIndex) : '';
    const cleanedQuery = sanitizeQueryString(query);
    const cleanedHash = sanitizeHash(hash);
    if (!cleanedQuery.changed && !cleanedHash.changed) return raw;
    return `${raw.slice(0, qIndex)}?${cleanedQuery.value}${cleanedHash.value}`;
  }
}

export function extractResultUrl(result: CallToolResult | undefined): string | null {
  if (!result) return null;
  const ctx = readContextBlock(result);
  if (typeof ctx?.url === 'string' && ctx.url.trim()) {
    return sanitizeUrl(ctx.url.trim());
  }
  const text = firstText(result);
  if (!text) return null;
  const split = splitSummaryAndJson(text);
  const parsed = split.value;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, any>;
  const candidates = [obj.url, obj.page?.url, obj.context?.url, obj.tab?.url];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) {
      return sanitizeUrl(candidate.trim());
    }
  }
  return null;
}

function isSuccessfulResult(
  tool: string,
  args: Record<string, unknown>,
  result: CallToolResult | undefined,
): boolean {
  if (!result || result.isError) return false;
  if (tool === 'chrome_javascript') {
    if (typeof args.code !== 'string' || args.code.trim() === '') return false;
    const text = firstText(result);
    if (text) {
      const parsed = splitSummaryAndJson(text).value;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        if ((parsed as Record<string, unknown>).success === false) return false;
      }
    }
  }
  return true;
}

function truncateUtf8(text: string, maxBytes: number): { value: string; truncated: boolean } {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) {
    return { value: text, truncated: false };
  }
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    const slice = text.slice(0, mid);
    if (Buffer.byteLength(slice, 'utf8') <= maxBytes) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  let end = low;
  if (end > 0) {
    const code = text.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      end -= 1;
    }
  }
  return { value: text.slice(0, end), truncated: true };
}

function clonePlainJson(value: unknown): unknown {
  if (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  ) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => clonePlainJson(item));
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (v !== undefined) out[k] = clonePlainJson(v);
    }
    return out;
  }
  return undefined;
}

function stripRoutingArgs(args: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args)) {
    if (ROUTING_AND_FILE_ARGS.has(key) || value === undefined) continue;
    const cloned = clonePlainJson(value);
    if (cloned !== undefined) out[key] = cloned;
  }
  return out;
}

function stringHint(...candidates: unknown[]): string | undefined {
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) {
      return candidate.trim();
    }
  }
  return undefined;
}

function sanitizeToolArgs(
  tool: string,
  rawArgs: Record<string, unknown>,
): {
  args: Record<string, unknown>;
  paramSlots: JournalParamSlot[];
  nonReplayable?: boolean;
  truncated?: boolean;
  hadUids?: boolean;
} {
  if (JOURNAL_NON_REPLAYABLE_TOOLS.has(tool)) {
    switch (tool) {
      case 'chrome_snapshot_click':
        return {
          args: {
            ...(typeof rawArgs.uid === 'number' ? { uid: rawArgs.uid } : {}),
            ...(rawArgs.double === true ? { double: true } : {}),
          },
          paramSlots: [],
          nonReplayable: true,
        };
      case 'chrome_snapshot_fill':
        return {
          args: {
            ...(typeof rawArgs.uid === 'number' ? { uid: rawArgs.uid } : {}),
          },
          paramSlots: [],
          nonReplayable: true,
        };
      case 'chrome_snapshot_fill_form':
        return {
          args: {
            uids: Array.isArray(rawArgs.fields)
              ? rawArgs.fields.map((f: any) => f?.uid).filter((u) => typeof u === 'number')
              : [],
          },
          paramSlots: [],
          nonReplayable: true,
        };
      case 'chrome_act':
        return {
          args: {
            actions: Array.isArray(rawArgs.actions)
              ? rawArgs.actions.map((a: any) => ({
                  ...(typeof a?.action === 'string' ? { action: a.action } : {}),
                  ...(typeof a?.uid === 'number' ? { uid: a.uid } : {}),
                }))
              : [],
          },
          paramSlots: [],
          nonReplayable: true,
        };
      default:
        return { args: {}, paramSlots: [], nonReplayable: true };
    }
  }

  switch (tool) {
    case 'chrome_navigate': {
      const out: Record<string, unknown> = {};
      if (typeof rawArgs.url === 'string') out.url = sanitizeUrl(rawArgs.url);
      if (rawArgs.refresh === true) out.refresh = true;
      return { args: out, paramSlots: [] };
    }
    case 'chrome_javascript': {
      const rawCode = typeof rawArgs.code === 'string' ? rawArgs.code : '';
      const { value: code, truncated } = truncateUtf8(rawCode, MAX_JS_CODE_BYTES);
      const hadUids = Array.isArray(rawArgs.uids) && rawArgs.uids.length > 0;
      return {
        args: { code },
        paramSlots: [],
        ...(truncated ? { truncated: true } : {}),
        ...(hadUids ? { hadUids: true } : {}),
      };
    }
    case 'chrome_fill_or_select': {
      const out = stripRoutingArgs(rawArgs);
      delete out.value;
      return {
        args: out,
        paramSlots: [{ path: ['value'], targetHint: stringHint(rawArgs.selector, rawArgs.ref) }],
      };
    }
    case 'chrome_keyboard': {
      const out = stripRoutingArgs(rawArgs);
      delete out.keys;
      return {
        args: out,
        paramSlots: [
          { path: ['keys'], targetHint: stringHint(rawArgs.selector) ?? 'keyboard input' },
        ],
      };
    }
    case 'chrome_computer': {
      const out = stripRoutingArgs(rawArgs);
      const paramSlots: JournalParamSlot[] = [];
      if (rawArgs.action === 'fill') {
        delete out.value;
        paramSlots.push({
          path: ['value'],
          targetHint: stringHint(rawArgs.selector, rawArgs.ref),
        });
      } else if (rawArgs.action === 'type') {
        delete out.text;
        paramSlots.push({
          path: ['text'],
          targetHint: stringHint(rawArgs.ref, rawArgs.selector) ?? 'focused element',
        });
      } else if (rawArgs.action === 'fill_form' && Array.isArray(rawArgs.elements)) {
        out.elements = rawArgs.elements.map((el: any, i: number) => {
          const hint = typeof el?.ref === 'string' && el.ref.trim() ? el.ref.trim() : undefined;
          paramSlots.push({ path: ['elements', i, 'value'], targetHint: hint });
          return hint !== undefined ? { ref: hint } : {};
        });
      }
      return { args: out, paramSlots };
    }
    case 'chrome_handle_dialog': {
      const out = stripRoutingArgs(rawArgs);
      const paramSlots: JournalParamSlot[] = [];
      if (rawArgs.promptText !== undefined) {
        delete out.promptText;
        paramSlots.push({ path: ['promptText'], targetHint: 'dialog prompt' });
      }
      return { args: out, paramSlots };
    }
    default:
      return { args: stripRoutingArgs(rawArgs), paramSlots: [] };
  }
}

export class SessionJournal {
  private readonly maxEntries: number;
  private readonly maxBytes: number;
  private readonly maxAgeMs: number;
  private readonly now: () => number;

  private items: Array<{ entry: JournalEntry; bytes: number }> = [];
  private totalBytes = 0;
  private nextSeq = 1;

  constructor(options: SessionJournalOptions = {}) {
    this.maxEntries = options.maxEntries ?? MAX_JOURNAL_ENTRIES;
    this.maxBytes = options.maxBytes ?? MAX_JOURNAL_BYTES;
    this.maxAgeMs = options.maxAgeMs ?? MAX_JOURNAL_AGE_MS;
    this.now = options.now ?? Date.now;
  }

  get size(): number {
    return this.items.length;
  }

  get bytes(): number {
    return this.totalBytes;
  }

  private prune(currentTime: number): void {
    let dropped = false;
    while (this.items.length > 0 && currentTime - this.items[0].entry.ts > this.maxAgeMs) {
      const removed = this.items.shift()!;
      this.totalBytes -= removed.bytes;
      dropped = true;
    }
    if (dropped && this.totalBytes < 0) {
      this.totalBytes = this.items.reduce((sum, item) => sum + item.bytes, 0);
    }
  }

  record(input: JournalRecordInput): JournalEntry | null {
    if (!isJournalableTool(input.tool)) return null;
    const rawArgs =
      input.args && typeof input.args === 'object' && !Array.isArray(input.args) ? input.args : {};
    if (!isSuccessfulResult(input.tool, rawArgs, input.result)) return null;
    if (containsVaultRef(rawArgs)) return null;

    const currentTime = this.now();
    this.prune(currentTime);

    const sanitized = sanitizeToolArgs(input.tool, rawArgs);
    const resultUrl = extractResultUrl(input.result);
    const entry: JournalEntry = {
      seq: this.nextSeq++,
      ts: currentTime,
      tool: input.tool,
      profile: input.profile,
      tabId: input.tabId,
      ...(resultUrl ? { url: resultUrl } : {}),
      args: sanitized.args,
      paramSlots: sanitized.paramSlots,
      ...(sanitized.nonReplayable ? { nonReplayable: true } : {}),
      ...(sanitized.truncated ? { truncated: true } : {}),
      ...(sanitized.hadUids ? { hadUids: true } : {}),
    };

    const bytes = Buffer.byteLength(JSON.stringify(entry), 'utf8');
    if (bytes > this.maxBytes || this.maxEntries <= 0) return null;

    this.items.push({ entry, bytes });
    this.totalBytes += bytes;

    while (this.items.length > this.maxEntries || this.totalBytes > this.maxBytes) {
      const removed = this.items.shift();
      if (!removed) break;
      this.totalBytes -= removed.bytes;
    }
    return entry;
  }

  entries(filter: JournalFilter = {}): JournalEntry[] {
    this.prune(this.now());
    return this.items
      .map((item) => item.entry)
      .filter((entry) => {
        if (filter.from_seq !== undefined && entry.seq < filter.from_seq) return false;
        if (filter.to_seq !== undefined && entry.seq > filter.to_seq) return false;
        if (filter.tab_id !== undefined && entry.tabId !== filter.tab_id) return false;
        return true;
      });
  }

  clear(): void {
    this.items = [];
    this.totalBytes = 0;
  }
}

export class JournalStore {
  private sessions = new Map<string, SessionJournal>();

  forSession(sessionKey: string): SessionJournal {
    let journal = this.sessions.get(sessionKey);
    if (!journal) {
      journal = new SessionJournal();
      this.sessions.set(sessionKey, journal);
    }
    return journal;
  }

  get(sessionKey: string): SessionJournal | undefined {
    return this.sessions.get(sessionKey);
  }

  deleteSession(sessionKey: string): void {
    const journal = this.sessions.get(sessionKey);
    if (journal) {
      journal.clear();
      this.sessions.delete(sessionKey);
    }
  }

  clear(): void {
    for (const journal of this.sessions.values()) {
      journal.clear();
    }
    this.sessions.clear();
  }
}

export const bridgeJournals = new JournalStore();
