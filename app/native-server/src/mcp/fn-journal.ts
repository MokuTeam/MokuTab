/**
 * Browser functions: in-memory session call journal.
 *
 * Records successful browser tool calls per MCP sessionKey so chrome_fn_draft
 * can turn a hand-driven flow into a function YAML draft. Everything stays in
 * memory (never written to disk) and is dropped when the session closes.
 *
 * Secret hygiene:
 * - Fill values, free-text typed input, and dialog promptText are never stored
 *   in the journal; they become param slots replaced with placeholders during
 *   drafting. Named keys and key chords stay literal.
 * - Navigate and result URLs strip basic-auth credentials and drop values of
 *   query/fragment parameters whose key matches a secret word on word
 *   boundaries, recording only the redacted key names.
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
  redacted_keys?: string[];
  nonHttpNavigate?: boolean;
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

const STRONG_SECRET_WORDS: readonly string[] = [
  'token',
  'secret',
  'password',
  'passwd',
  'passcode',
  'credential',
  'apikey',
  'jwt',
  'bearer',
  'csrf',
  'xsrf',
  'session',
  'sessid',
  'signature',
  'authorization',
];

const WEAK_SECRET_WORDS: ReadonlySet<string> = new Set([
  'key',
  'code',
  'sig',
  'auth',
  'pass',
  'sid',
  'otp',
  'totp',
  'ticket',
  'pwd',
]);

const COMPUTER_ACTION_ALLOWLIST: Record<string, readonly string[]> = {
  left_click: ['action', 'ref', 'coordinates', 'modifiers'],
  right_click: ['action', 'ref', 'coordinates', 'modifiers'],
  double_click: ['action', 'ref', 'coordinates', 'modifiers'],
  triple_click: ['action', 'ref', 'coordinates', 'modifiers'],
  left_click_drag: ['action', 'startRef', 'startCoordinates', 'ref', 'coordinates'],
  hover: ['action', 'ref', 'coordinates'],
  scroll_to: ['action', 'ref', 'coordinates'],
  scroll: ['action', 'ref', 'coordinates', 'scrollDirection', 'scrollAmount'],
  type: ['action', 'ref', 'selector', 'coordinates'],
  key: ['action', 'ref', 'coordinates', 'repeat'],
  fill: ['action', 'selector', 'ref'],
  fill_form: ['action'],
  wait: ['action', 'duration', 'text', 'appear', 'timeout'],
  resize_page: ['action', 'width', 'height'],
  zoom: ['action', 'region'],
  screenshot: ['action'],
};

const NAMED_KEYS: ReadonlySet<string> = new Set([
  'enter',
  'return',
  'tab',
  'escape',
  'esc',
  'backspace',
  'delete',
  'del',
  'space',
  'insert',
  'ins',
  'home',
  'end',
  'pageup',
  'pagedown',
  'arrowup',
  'arrowdown',
  'arrowleft',
  'arrowright',
  'up',
  'down',
  'left',
  'right',
  'capslock',
  'numlock',
  'scrolllock',
  'pause',
  'printscreen',
  'contextmenu',
  ...Array.from({ length: 24 }, (_, i) => `f${i + 1}`),
]);

const MODIFIER_KEYS: ReadonlySet<string> = new Set([
  'ctrl',
  'control',
  'alt',
  'option',
  'shift',
  'meta',
  'cmd',
  'command',
  'super',
  'win',
]);

const PRINTABLE_CHORD_CHAR = /^[a-zA-Z0-9[\]\\;',./`\-=]$/;

export function isNamedKeyOrChordSequence(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  const tokens = trimmed.split(/\s*,\s*|\s+/);
  return tokens.every((token) => {
    const lower = token.toLowerCase();
    if (NAMED_KEYS.has(lower)) return true;
    const parts = token.split('+');
    if (parts.length < 2 || parts.some((part) => part.length === 0)) return false;
    const mods = parts.slice(0, -1).map((m) => m.toLowerCase());
    if (!mods.every((m) => MODIFIER_KEYS.has(m))) return false;
    const finalPart = parts[parts.length - 1];
    if (NAMED_KEYS.has(finalPart.toLowerCase())) return true;
    const hasNonShiftMod = mods.some((m) => m !== 'shift');
    return hasNonShiftMod && PRINTABLE_CHORD_CHAR.test(finalPart);
  });
}

const VAULT_REF_PATTERN = /\{vault\.[a-z_][a-z0-9_]*\}/i;

export function containsVaultRef(value: unknown): boolean {
  if (typeof value === 'string') return VAULT_REF_PATTERN.test(value);
  if (Array.isArray(value)) return value.some((item) => containsVaultRef(item));
  if (value && typeof value === 'object') {
    return Object.values(value).some((item) => containsVaultRef(item));
  }
  return false;
}

function decodeKeyName(rawKey: string): string {
  try {
    return decodeURIComponent(rawKey.replace(/\+/g, ' '));
  } catch {
    return rawKey;
  }
}

function isSecretKey(rawKey: string): { secret: boolean; keyName: string } {
  const decoded = decodeKeyName(rawKey);
  const compact = decoded.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (STRONG_SECRET_WORDS.some((word) => compact.includes(word))) {
    return { secret: true, keyName: decoded };
  }
  const words = decoded
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .map((part) => part.replace(/\d+$/, ''))
    .filter(Boolean);
  return {
    secret: words.some((word) => WEAK_SECRET_WORDS.has(word)),
    keyName: decoded,
  };
}

function sanitizeQueryString(query: string): {
  value: string;
  changed: boolean;
  redactedKeys: string[];
} {
  if (!query) return { value: query, changed: false, redactedKeys: [] };
  let changed = false;
  const redactedKeys: string[] = [];
  const parts = query.split('&').map((part) => {
    if (!part) return part;
    const eq = part.indexOf('=');
    const key = eq >= 0 ? part.slice(0, eq) : part;
    const checked = isSecretKey(key);
    if (checked.secret && eq >= 0 && part.slice(eq + 1) !== '') {
      changed = true;
      if (!redactedKeys.includes(checked.keyName)) {
        redactedKeys.push(checked.keyName);
      }
      return `${key}=`;
    }
    return part;
  });
  return { value: changed ? parts.join('&') : query, changed, redactedKeys };
}

function sanitizeHash(hash: string): { value: string; changed: boolean; redactedKeys: string[] } {
  if (!hash || hash === '#') return { value: hash, changed: false, redactedKeys: [] };
  const body = hash.startsWith('#') ? hash.slice(1) : hash;
  const qIndex = body.indexOf('?');
  if (qIndex >= 0) {
    const query = body.slice(qIndex + 1);
    const cleaned = sanitizeQueryString(query);
    return cleaned.changed
      ? {
          value: `#${body.slice(0, qIndex + 1)}${cleaned.value}`,
          changed: true,
          redactedKeys: cleaned.redactedKeys,
        }
      : { value: hash, changed: false, redactedKeys: [] };
  }
  const eqIndex = body.indexOf('=');
  const slashIndex = body.indexOf('/');
  if (eqIndex >= 0 && (slashIndex < 0 || eqIndex < slashIndex)) {
    const cleaned = sanitizeQueryString(body);
    return cleaned.changed
      ? { value: `#${cleaned.value}`, changed: true, redactedKeys: cleaned.redactedKeys }
      : { value: hash, changed: false, redactedKeys: [] };
  }
  return { value: hash, changed: false, redactedKeys: [] };
}

function mergeRedactedKeys(...lists: string[][]): string[] {
  const out: string[] = [];
  for (const list of lists) {
    for (const key of list) {
      if (key && !out.includes(key)) out.push(key);
    }
  }
  return out;
}

export function sanitizeUrlDetailed(raw: string): { url: string; redactedKeys: string[] } {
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
    if (cleanedQuery.changed) changed = true;

    const cleanedHash = sanitizeHash(parsed.hash);
    if (cleanedHash.changed) changed = true;

    const redactedKeys = mergeRedactedKeys(cleanedQuery.redactedKeys, cleanedHash.redactedKeys);
    if (!changed) return { url: raw, redactedKeys: [] };

    const originAndPath = `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
    const search = rawSearch ? `?${cleanedQuery.value}` : '';
    const hash = cleanedHash.value;
    return { url: `${originAndPath}${search}${hash}`, redactedKeys };
  } catch {
    const qIndex = raw.indexOf('?');
    if (qIndex < 0) return { url: raw, redactedKeys: [] };
    const hIndex = raw.indexOf('#', qIndex);
    const query = hIndex >= 0 ? raw.slice(qIndex + 1, hIndex) : raw.slice(qIndex + 1);
    const hash = hIndex >= 0 ? raw.slice(hIndex) : '';
    const cleanedQuery = sanitizeQueryString(query);
    const cleanedHash = sanitizeHash(hash);
    if (!cleanedQuery.changed && !cleanedHash.changed) return { url: raw, redactedKeys: [] };
    return {
      url: `${raw.slice(0, qIndex)}?${cleanedQuery.value}${cleanedHash.value}`,
      redactedKeys: mergeRedactedKeys(cleanedQuery.redactedKeys, cleanedHash.redactedKeys),
    };
  }
}

export function sanitizeUrl(raw: string): string {
  return sanitizeUrlDetailed(raw).url;
}

function isHttpUrl(value: unknown): value is string {
  return typeof value === 'string' && /^https?:\/\//i.test(value);
}

export function extractResultUrlDetailed(
  result: CallToolResult | undefined,
): { url: string; redactedKeys: string[] } | null {
  if (!result) return null;
  const ctx = readContextBlock(result);
  if (typeof ctx?.url === 'string' && isHttpUrl(ctx.url.trim())) {
    return sanitizeUrlDetailed(ctx.url.trim());
  }
  const text = firstText(result);
  if (!text) return null;
  const split = splitSummaryAndJson(text);
  const parsed = split.value;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, any>;
  const candidates = [obj.url, obj.page?.url, obj.context?.url, obj.tab?.url];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && isHttpUrl(candidate.trim())) {
      return sanitizeUrlDetailed(candidate.trim());
    }
  }
  return null;
}

export function extractResultUrl(result: CallToolResult | undefined): string | null {
  return extractResultUrlDetailed(result)?.url ?? null;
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

function pickAllowedKeys(
  args: Record<string, unknown>,
  allowed: readonly string[],
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of allowed) {
    if (!Object.prototype.hasOwnProperty.call(args, key) || args[key] === undefined) continue;
    const cloned = clonePlainJson(args[key]);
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

export interface SanitizedToolArgs {
  args: Record<string, unknown>;
  paramSlots: JournalParamSlot[];
  redactedKeys: string[];
  nonHttpNavigate?: boolean;
  nonReplayable?: boolean;
  truncated?: boolean;
  hadUids?: boolean;
}

export function sanitizeToolArgs(
  tool: string,
  rawArgs: Record<string, unknown>,
): SanitizedToolArgs {
  if (JOURNAL_NON_REPLAYABLE_TOOLS.has(tool)) {
    switch (tool) {
      case 'chrome_snapshot_click':
        return {
          args: {
            ...(typeof rawArgs.uid === 'number' ? { uid: rawArgs.uid } : {}),
            ...(rawArgs.double === true ? { double: true } : {}),
          },
          paramSlots: [],
          redactedKeys: [],
          nonReplayable: true,
        };
      case 'chrome_snapshot_fill':
        return {
          args: {
            ...(typeof rawArgs.uid === 'number' ? { uid: rawArgs.uid } : {}),
          },
          paramSlots: [],
          redactedKeys: [],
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
          redactedKeys: [],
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
          redactedKeys: [],
          nonReplayable: true,
        };
      default:
        return { args: {}, paramSlots: [], redactedKeys: [], nonReplayable: true };
    }
  }

  switch (tool) {
    case 'chrome_navigate': {
      const out: Record<string, unknown> = {};
      const redactedKeys: string[] = [];
      let nonHttpNavigate = false;
      if (typeof rawArgs.url === 'string') {
        const trimmed = rawArgs.url.trim();
        if (isHttpUrl(trimmed)) {
          const cleaned = sanitizeUrlDetailed(trimmed);
          out.url = cleaned.url;
          redactedKeys.push(...cleaned.redactedKeys);
        } else if (trimmed === 'back' || trimmed === 'forward') {
          out.url = trimmed;
        } else {
          nonHttpNavigate = true;
        }
      }
      if (rawArgs.refresh === true) out.refresh = true;
      return {
        args: out,
        paramSlots: [],
        redactedKeys,
        ...(nonHttpNavigate ? { nonHttpNavigate: true } : {}),
      };
    }
    case 'chrome_javascript': {
      const rawCode = typeof rawArgs.code === 'string' ? rawArgs.code : '';
      const { value: code, truncated } = truncateUtf8(rawCode, MAX_JS_CODE_BYTES);
      const hadUids = Array.isArray(rawArgs.uids) && rawArgs.uids.length > 0;
      return {
        args: { code },
        paramSlots: [],
        redactedKeys: [],
        ...(truncated ? { truncated: true } : {}),
        ...(hadUids ? { hadUids: true } : {}),
      };
    }
    case 'chrome_click_element':
      return {
        args: pickAllowedKeys(rawArgs, [
          'selector',
          'selectorType',
          'ref',
          'coordinates',
          'frameId',
          'double',
          'button',
          'modifiers',
          'waitForNavigation',
          'timeout',
        ]),
        paramSlots: [],
        redactedKeys: [],
      };
    case 'chrome_fill_or_select':
      return {
        args: pickAllowedKeys(rawArgs, ['selector', 'selectorType', 'ref', 'frameId']),
        paramSlots: [{ path: ['value'], targetHint: stringHint(rawArgs.selector, rawArgs.ref) }],
        redactedKeys: [],
      };
    case 'chrome_keyboard': {
      const out = pickAllowedKeys(rawArgs, ['selector', 'selectorType', 'frameId', 'delay']);
      const keys = rawArgs.keys;
      if (typeof keys === 'string' && isNamedKeyOrChordSequence(keys)) {
        out.keys = keys;
        return { args: out, paramSlots: [], redactedKeys: [] };
      }
      return {
        args: out,
        paramSlots: [
          { path: ['keys'], targetHint: stringHint(rawArgs.selector) ?? 'keyboard input' },
        ],
        redactedKeys: [],
      };
    }
    case 'chrome_computer': {
      const action = typeof rawArgs.action === 'string' ? rawArgs.action : '';
      const allowed = Object.prototype.hasOwnProperty.call(COMPUTER_ACTION_ALLOWLIST, action)
        ? COMPUTER_ACTION_ALLOWLIST[action]
        : ['action'];
      const out = pickAllowedKeys(rawArgs, allowed);
      const paramSlots: JournalParamSlot[] = [];
      if (action === 'fill') {
        paramSlots.push({
          path: ['value'],
          targetHint: stringHint(rawArgs.selector, rawArgs.ref),
        });
      } else if (action === 'type') {
        paramSlots.push({
          path: ['text'],
          targetHint: stringHint(rawArgs.ref, rawArgs.selector) ?? 'focused element',
        });
      } else if (action === 'key') {
        if (typeof rawArgs.text === 'string' && isNamedKeyOrChordSequence(rawArgs.text)) {
          out.text = rawArgs.text;
        } else {
          paramSlots.push({
            path: ['text'],
            targetHint: stringHint(rawArgs.ref) ?? 'keyboard input',
          });
        }
      } else if (action === 'fill_form' && Array.isArray(rawArgs.elements)) {
        out.elements = rawArgs.elements.map((el: any, i: number) => {
          const hint = typeof el?.ref === 'string' && el.ref.trim() ? el.ref.trim() : undefined;
          paramSlots.push({ path: ['elements', i, 'value'], targetHint: hint });
          return hint !== undefined ? { ref: hint } : {};
        });
      }
      return { args: out, paramSlots, redactedKeys: [] };
    }
    case 'chrome_find_elements':
      return {
        args: pickAllowedKeys(rawArgs, ['selector', 'attributes', 'includeText', 'maxResults']),
        paramSlots: [],
        redactedKeys: [],
      };
    case 'chrome_search_page':
      return {
        args: pickAllowedKeys(rawArgs, [
          'query',
          'regex',
          'caseSensitive',
          'contextChars',
          'cssScope',
          'maxResults',
        ]),
        paramSlots: [],
        redactedKeys: [],
      };
    case 'chrome_snapshot_wait_for':
      return {
        args: pickAllowedKeys(rawArgs, ['text', 'role', 'timeoutMs']),
        paramSlots: [],
        redactedKeys: [],
      };
    case 'chrome_handle_dialog': {
      const out = pickAllowedKeys(rawArgs, ['action']);
      const paramSlots: JournalParamSlot[] = [];
      if (rawArgs.promptText !== undefined) {
        paramSlots.push({ path: ['promptText'], targetHint: 'dialog prompt' });
      }
      return { args: out, paramSlots, redactedKeys: [] };
    }
    default:
      return { args: {}, paramSlots: [], redactedKeys: [] };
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
    const resultUrl = extractResultUrlDetailed(input.result);
    const redactedKeys = mergeRedactedKeys(sanitized.redactedKeys, resultUrl?.redactedKeys ?? []);

    const entry: JournalEntry = {
      seq: this.nextSeq++,
      ts: currentTime,
      tool: input.tool,
      profile: input.profile,
      tabId: input.tabId,
      ...(resultUrl ? { url: resultUrl.url } : {}),
      args: sanitized.args,
      paramSlots: sanitized.paramSlots,
      ...(redactedKeys.length > 0 ? { redacted_keys: redactedKeys } : {}),
      ...(sanitized.nonHttpNavigate ? { nonHttpNavigate: true } : {}),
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
