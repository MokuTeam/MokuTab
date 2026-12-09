/**
 * Bridge-wide action log: one redacted JSON line per MCP tool call in
 * `<state dir>/action-log/YYYY-MM-DD.jsonl` (UTC date).
 *
 * Record building and disk writes are deferred off the tool call hot path and
 * run through a single unawaited in-process async queue so logging never delays
 * or alters a tool result. Secret values (typed input, fill values, search
 * queries, wait text, non-allowlisted selector literals, JS source code, URL
 * query/fragment values, basic-auth, function params, vault/paste details, and
 * read payloads) are never written to disk.
 */

import * as fs from 'fs';
import * as path from 'path';
import { createHash } from 'crypto';
import { performance } from 'perf_hooks';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { CORE_TOOL_NAMES } from '@mokuhub/mokutab-shared';
import { configFile } from '../data-dir';
import { updateStateDir } from '../update-checker';
import { usesPasteOrVault } from './fn-definition';
import { containsVaultRef, isJournalableTool, sanitizeToolArgs } from './fn-journal';
import { serverVersion } from './server-identity';
import { firstText, readContextBlock } from './tool-result';

export const ACTION_LOG_DIR_ENV = 'MOKUTAB_ACTION_LOG_DIR';
export const ACTION_LOG_ENV = 'MOKUTAB_ACTION_LOG';
export const ACTION_LOG_VERSION = 1;
export const ACTION_LOG_MAX_LINE_BYTES = 8 * 1024;
export const ACTION_LOG_MAX_DAY_BYTES = 50 * 1024 * 1024;
export const ACTION_LOG_RETENTION_DAYS = 30;
export const ACTION_LOG_MAX_SELECTOR_CHARS = 300;
export const ACTION_LOG_ERROR_COOLDOWN_MS = 60_000;
export const ACTION_LOG_MAX_PENDING = 1000;
export const ACTION_LOG_RECHECK_MS = 250;

const MAX_PATH_CHARS = 500;
const MAX_QUERY_KEYS = 50;
const MAX_BARE_QUERY_KEY_CHARS = 16;
const DAY_MS = 24 * 60 * 60 * 1000;
const DAY_FILE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})\.jsonl$/;

const SAFE_TOOL_NAME = /^[a-z0-9_.-]{1,64}$/;
const SAFE_ERROR_CODE = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;
const DIGIT_RUN_4 = /\d{4}/;
const SAFE_QUERY_KEY = /^[A-Za-z0-9_.[\]-]{1,40}$/;
const SAFE_ATTR_NAME = /^[A-Za-z0-9_:-]{1,64}$/;
const SAFE_ACTION_TOKEN = /^[a-z_]{1,32}$/;
const SAFE_ROLE_TOKEN = /^[a-zA-Z0-9_:-]{1,40}$/;

const ALLOWED_SELECTOR_ATTRS: ReadonlySet<string> = new Set([
  'name',
  'id',
  'type',
  'role',
  'for',
  'autocomplete',
  'data-testid',
  'data-test',
  'data-qa',
]);

const FN_TOOL_SET: ReadonlySet<string> = new Set([
  CORE_TOOL_NAMES.BROWSER.FN_LIST,
  CORE_TOOL_NAMES.BROWSER.FN_GET,
  CORE_TOOL_NAMES.BROWSER.FN_RUN,
  CORE_TOOL_NAMES.BROWSER.FN_SAVE,
  CORE_TOOL_NAMES.BROWSER.FN_RUNS,
  CORE_TOOL_NAMES.BROWSER.FN_DRAFT,
]);

export function defaultActionLogDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env[ACTION_LOG_DIR_ENV]?.trim();
  return override ? path.resolve(override) : path.join(updateStateDir(), 'action-log');
}

export interface ActionLogSwitchIo {
  readFile(file: string): string;
  stat(file: string): { mtimeMs: number; size: number };
}

const DEFAULT_SWITCH_IO: ActionLogSwitchIo = {
  readFile: (file) => fs.readFileSync(file, 'utf8'),
  stat: (file) => fs.statSync(file),
};

export interface ActionLogSwitchOptions {
  file?: () => string;
  env?: () => NodeJS.ProcessEnv;
  recheckMs?: number;
  now?: () => number;
  io?: ActionLogSwitchIo;
  log?: (message: string) => void;
}

type FileSignature = { kind: 'file'; signature: string } | { kind: 'missing' } | { kind: 'error' };

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Config switch for the action log: on by default, off when
 * MOKUTAB_ACTION_LOG=0 (or "false") or `"action_log": false` in config.json.
 * Non-boolean values of `"action_log"` fail closed (disabled, logged once);
 * unparseable config.json keeps the last known state.
 */
export class ActionLogSwitch {
  private enabled = true;
  private signature: string | null | undefined = undefined;
  private reportedBad: string | null = null;
  private lastCheckAt = Number.NEGATIVE_INFINITY;
  private readonly file: () => string;
  private readonly env: () => NodeJS.ProcessEnv;
  private readonly recheckMs: number;
  private readonly now: () => number;
  private readonly io: ActionLogSwitchIo;
  private readonly log: (message: string) => void;

  constructor(options: ActionLogSwitchOptions = {}) {
    this.file = options.file ?? configFile;
    this.env = options.env ?? (() => process.env);
    this.recheckMs = options.recheckMs ?? ACTION_LOG_RECHECK_MS;
    this.now = options.now ?? (() => performance.now());
    this.io = options.io ?? DEFAULT_SWITCH_IO;
    this.log = options.log ?? ((msg) => console.error(`[action-log] ${msg}`));
  }

  isEnabled(): boolean {
    const rawEnv = this.env()[ACTION_LOG_ENV]?.trim().toLowerCase();
    if (rawEnv === '0' || rawEnv === 'false') return false;
    this.refresh();
    return this.enabled;
  }

  private statFile(file: string): FileSignature {
    try {
      const stat = this.io.stat(file);
      return { kind: 'file', signature: `${stat.mtimeMs}:${stat.size}` };
    } catch (err: any) {
      return err?.code === 'ENOENT' ? { kind: 'missing' } : { kind: 'error' };
    }
  }

  private refresh(): void {
    const now = this.now();
    const elapsed = now - this.lastCheckAt;
    if (elapsed >= 0 && elapsed < this.recheckMs) return;
    this.lastCheckAt = now;

    const file = this.file();
    const stat = this.statFile(file);
    if (stat.kind === 'error') return;
    const signature = stat.kind === 'missing' ? null : stat.signature;
    if (signature === this.signature) return;

    if (stat.kind === 'missing') {
      this.enabled = true;
      this.signature = null;
      this.reportedBad = null;
      return;
    }

    let raw: string;
    try {
      raw = this.io.readFile(file);
    } catch {
      return;
    }

    const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (err: any) {
      if (this.reportedBad !== signature) {
        this.reportedBad = signature;
        this.log(
          `${file} is not valid JSON (${err?.message || String(err)}); keeping action_log=${this.enabled}`,
        );
      }
      return;
    }

    if (!isRecord(parsed)) {
      if (this.reportedBad !== signature) {
        this.reportedBad = signature;
        this.log(`${file} is not a JSON object; keeping action_log=${this.enabled}`);
      }
      return;
    }

    const value = parsed.action_log;
    if (value === undefined) {
      this.enabled = true;
      this.reportedBad = null;
    } else if (typeof value === 'boolean') {
      this.enabled = value;
      this.reportedBad = null;
    } else {
      // Fail closed when "action_log" is present with an unrecognized value.
      this.enabled = false;
      if (this.reportedBad !== signature) {
        this.reportedBad = signature;
        this.log(`${file}: action_log is not true or false; failing closed (disabled)`);
      }
    }
    this.signature = signature;
  }
}

export interface TemplatedUrl {
  host: string;
  path: string;
  query_keys: string[];
}

const UUID_SEGMENT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NUMERIC_SEGMENT = /^\d+$/;
const DOTTED_BASE64URL_SEGMENT = /^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+){2,}$/;
const LONG_TOKEN_SEGMENT = /^[A-Za-z0-9_-]{16,}$/;
const MIXED_ALNUM_SEGMENT = /^(?=[A-Za-z0-9_-]*\d)(?=[A-Za-z0-9_-]*[A-Za-z])[A-Za-z0-9_-]{8,}$/;

function capString(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  let end = maxChars;
  if (end > 0) {
    const code = text.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  }
  return text.slice(0, end);
}

function decodeKeyName(rawKey: string): string {
  try {
    return decodeURIComponent(rawKey.replace(/\+/g, ' '));
  } catch {
    return rawKey;
  }
}

function extractQueryKeys(rawQuery: string, out: string[]): void {
  if (!rawQuery) return;
  for (const part of rawQuery.split('&')) {
    if (!part) continue;
    if (out.length >= MAX_QUERY_KEYS) break;
    const eq = part.indexOf('=');
    const hasEq = eq >= 0;
    const rawKey = hasEq ? part.slice(0, eq) : part;
    if (!rawKey) continue;
    const decoded = decodeKeyName(rawKey).trim();
    if (!decoded || decoded.includes('@') || !SAFE_QUERY_KEY.test(decoded)) continue;
    if (!hasEq && decoded.length >= MAX_BARE_QUERY_KEY_CHARS) continue;
    if (!out.includes(decoded)) {
      out.push(decoded);
    }
  }
}

function templatePathSegment(segment: string): string {
  if (!segment) return segment;
  if (
    NUMERIC_SEGMENT.test(segment) ||
    UUID_SEGMENT.test(segment) ||
    segment.includes('@') ||
    /%40/i.test(segment) ||
    segment.startsWith('eyJ') ||
    DOTTED_BASE64URL_SEGMENT.test(segment) ||
    LONG_TOKEN_SEGMENT.test(segment) ||
    MIXED_ALNUM_SEGMENT.test(segment)
  ) {
    return ':id';
  }
  return segment;
}

/**
 * Reduce an HTTP(S) URL to host, templated path, and allowlisted query/fragment
 * parameter key names. Basic-auth, parameter values, bare token queries, and
 * plain anchors are always dropped; non-HTTP(S) URLs return null.
 */
export function templateUrl(raw: string): TemplatedUrl | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!/^https?:\/\//i.test(trimmed)) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  const host = parsed.host.toLowerCase();
  if (!host) return null;

  const rawPath = parsed.pathname || '/';
  const templated = rawPath
    .split('/')
    .map((seg) => templatePathSegment(seg))
    .join('/');
  const normalizedPath = capString(templated || '/', MAX_PATH_CHARS);

  const keys: string[] = [];
  if (parsed.search.startsWith('?')) {
    extractQueryKeys(parsed.search.slice(1), keys);
  }
  if (parsed.hash && parsed.hash !== '#') {
    const body = parsed.hash.startsWith('#') ? parsed.hash.slice(1) : parsed.hash;
    const qIndex = body.indexOf('?');
    if (qIndex >= 0) {
      extractQueryKeys(body.slice(qIndex + 1), keys);
    } else {
      const eqIndex = body.indexOf('=');
      const slashIndex = body.indexOf('/');
      if (eqIndex >= 0 && (slashIndex < 0 || eqIndex < slashIndex)) {
        extractQueryKeys(body, keys);
      }
    }
  }

  return { host, path: normalizedPath, query_keys: keys };
}

const TEXT_PSEUDO_PREFIX = /:(?:i?contains|has-text|text(?:-[a-z-]+)?)\(/iy;
const CSS_ATTR_SELECTOR = /\[([A-Za-z0-9_.:-]+)\s*([~|^$*]?=)/y;
const XPATH_ALLOWED_ATTR = /@([A-Za-z0-9_:-]+)\s*=\s*$/;

function skipQuotedLiteral(text: string, quoteIndex: number): number {
  const quote = text[quoteIndex];
  let i = quoteIndex + 1;
  while (i < text.length) {
    if (text[i] === '\\' && i + 1 < text.length) {
      i += 2;
      continue;
    }
    if (text[i] === quote) return i + 1;
    i += 1;
  }
  return text.length;
}

function consumeBalancedParenEnd(text: string, startAfterOpenParen: number): number {
  let depth = 1;
  let i = startAfterOpenParen;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '"' || ch === "'") {
      i = skipQuotedLiteral(text, i);
      continue;
    }
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth === 0) return i;
    }
    i += 1;
  }
  return -1;
}

/**
 * Strip literal data from CSS/XPath/text selectors while keeping structure.
 * Quoted strings become "*" except values of allowlisted structural attributes;
 * text pseudo-classes (:contains, :has-text, :text, ...) always become "*".
 */
export function sanitizeSelector(raw: string): string {
  let out = '';
  let i = 0;

  while (i < raw.length) {
    if (raw[i] === ':') {
      TEXT_PSEUDO_PREFIX.lastIndex = i;
      const pseudo = TEXT_PSEUDO_PREFIX.exec(raw);
      if (pseudo) {
        const closeParen = consumeBalancedParenEnd(raw, i + pseudo[0].length);
        if (closeParen >= 0) {
          out += `${pseudo[0]}"*")`;
          i = closeParen + 1;
          continue;
        }
        out += `${pseudo[0]}"*"`;
        i = raw.length;
        break;
      }
    }

    if (raw[i] === '[') {
      CSS_ATTR_SELECTOR.lastIndex = i;
      const attrMatch = CSS_ATTR_SELECTOR.exec(raw);
      if (attrMatch) {
        const attrName = attrMatch[1];
        const op = attrMatch[2];
        let j = i + attrMatch[0].length;
        while (j < raw.length && /\s/.test(raw[j])) j += 1;
        if (j < raw.length && (raw[j] === '"' || raw[j] === "'")) {
          j = skipQuotedLiteral(raw, j);
          while (j < raw.length && /\s/.test(raw[j])) j += 1;
          if (
            j < raw.length &&
            (raw[j] === 'i' || raw[j] === 's' || raw[j] === 'I' || raw[j] === 'S')
          ) {
            j += 1;
            while (j < raw.length && /\s/.test(raw[j])) j += 1;
          }
        } else {
          while (j < raw.length && raw[j] !== ']' && raw[j] !== '"' && raw[j] !== "'") j += 1;
        }
        if (j < raw.length && raw[j] === ']') {
          if (ALLOWED_SELECTOR_ATTRS.has(attrName.toLowerCase())) {
            out += raw.slice(i, j + 1);
          } else {
            out += `[${attrName}${op}"*"]`;
          }
          i = j + 1;
          continue;
        }
      }
    }

    if (raw[i] === '"' || raw[i] === "'") {
      const endQuote = skipQuotedLiteral(raw, i);
      const before = raw.slice(Math.max(0, i - 48), i);
      const xpathAttr = XPATH_ALLOWED_ATTR.exec(before);
      if (xpathAttr && ALLOWED_SELECTOR_ATTRS.has(xpathAttr[1].toLowerCase())) {
        out += raw.slice(i, endQuote);
      } else {
        out += '"*"';
      }
      i = endQuote;
      continue;
    }

    out += raw[i];
    i += 1;
  }

  return capString(out, ACTION_LOG_MAX_SELECTOR_CHARS);
}

export interface FnActionMeta {
  fn?: string;
  version?: number;
  phase?: string;
  status?: string;
  sensitive?: boolean;
  profile?: string | null;
}

export interface ActionLogSession {
  key: string;
  pane: string | null;
  session: string | null;
}

export interface ActionLogCallInput {
  startedAt: number;
  finishedAt: number;
  session: ActionLogSession;
  profile: string | null;
  tool: string;
  tabId: number | null;
  rawArgs: Record<string, unknown>;
  fnMeta?: FnActionMeta;
  result: CallToolResult;
}

export interface ActionLogRecord {
  v: 1;
  ts: string;
  bridge_version: string;
  ms: number;
  session: ActionLogSession;
  profile: string | null;
  tool: string;
  tab_id: number | null;
  host: string | null;
  path: string | null;
  query_keys?: string[];
  outcome: 'ok' | 'error';
  error_code?: string;
  step?: Record<string, unknown>;
  truncated?: true;
}

function stringField(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function numberField(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function isTabId(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function parseResultJson(result: CallToolResult | undefined): Record<string, unknown> | null {
  const text = firstText(result);
  if (!text) return null;
  try {
    const parsed = JSON.parse(text);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function rawValueLength(value: unknown): number {
  if (typeof value === 'string') return value.length;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value).length;
  if (value === null || value === undefined) return 0;
  try {
    return JSON.stringify(value)?.length ?? 0;
  } catch {
    return 0;
  }
}

function redactedMarker(value: unknown): { redacted: true; length: number } {
  return { redacted: true, length: rawValueLength(value) };
}

function readPath(root: unknown, segments: Array<string | number>): unknown {
  let cur = root;
  for (const seg of segments) {
    if (cur === null || cur === undefined || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string | number, unknown>)[seg];
  }
  return cur;
}

function writePath(
  root: Record<string, unknown>,
  segments: Array<string | number>,
  value: unknown,
): void {
  if (segments.length === 0) return;
  let cur: any = root;
  for (let i = 0; i < segments.length - 1; i++) {
    const seg = segments[i];
    if (cur[seg] === null || typeof cur[seg] !== 'object') {
      cur[seg] = typeof segments[i + 1] === 'number' ? [] : {};
    }
    cur = cur[seg];
  }
  cur[segments[segments.length - 1]] = value;
}

function sanitizeSelectors(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeSelectors(item));
  }
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if ((k === 'selector' || k === 'cssScope') && typeof v === 'string') {
        out[k] = sanitizeSelector(v);
      } else {
        out[k] = sanitizeSelectors(v);
      }
    }
    return out;
  }
  return value;
}

function buildJournalStep(tool: string, rawArgs: Record<string, unknown>): Record<string, unknown> {
  // Hash JS directly without running sanitizeToolArgs (avoids copying up to 64 KB of code).
  if (tool === CORE_TOOL_NAMES.BROWSER.JAVASCRIPT) {
    const rawCode = typeof rawArgs.code === 'string' ? rawArgs.code : '';
    const codeSha256 = createHash('sha256').update(rawCode, 'utf8').digest('hex').slice(0, 16);
    const codeBytes = Buffer.byteLength(rawCode, 'utf8');
    const hadUids = Array.isArray(rawArgs.uids) && rawArgs.uids.length > 0;
    return {
      code_sha256: codeSha256,
      code_bytes: codeBytes,
      ...(hadUids ? { had_uids: true } : {}),
    };
  }

  const sanitized = sanitizeToolArgs(tool, rawArgs);

  if (tool === CORE_TOOL_NAMES.BROWSER.NAVIGATE) {
    const navArgs: Record<string, unknown> = {};
    if (sanitized.args.url === 'back' || sanitized.args.url === 'forward') {
      navArgs.url = sanitized.args.url;
    }
    if (sanitized.args.refresh === true) {
      navArgs.refresh = true;
    }
    if (sanitized.nonHttpNavigate) {
      navArgs.non_http = true;
    }
    return { args: navArgs };
  }

  const stepArgs = sanitizeSelectors(sanitized.args) as Record<string, unknown>;
  for (const slot of sanitized.paramSlots) {
    const rawVal = readPath(rawArgs, slot.path);
    writePath(stepArgs, slot.path, redactedMarker(rawVal));
  }

  // Redact free-text arguments that fn-journal keeps verbatim for drafting.
  if (tool === CORE_TOOL_NAMES.BROWSER.SEARCH_PAGE && rawArgs.query !== undefined) {
    stepArgs.query = redactedMarker(rawArgs.query);
  } else if (tool === CORE_TOOL_NAMES.BROWSER.SNAPSHOT_WAIT_FOR) {
    if (rawArgs.text !== undefined) {
      stepArgs.text = redactedMarker(rawArgs.text);
    }
    if (typeof stepArgs.role === 'string' && !SAFE_ROLE_TOKEN.test(stepArgs.role)) {
      stepArgs.role = redactedMarker(stepArgs.role);
    }
  } else if (tool === CORE_TOOL_NAMES.BROWSER.COMPUTER) {
    if (typeof stepArgs.action === 'string' && !SAFE_ACTION_TOKEN.test(stepArgs.action)) {
      stepArgs.action = redactedMarker(stepArgs.action);
    }
    if (rawArgs.action === 'wait' && rawArgs.text !== undefined) {
      stepArgs.text = redactedMarker(rawArgs.text);
    }
  } else if (tool === CORE_TOOL_NAMES.BROWSER.FIND_ELEMENTS && Array.isArray(stepArgs.attributes)) {
    stepArgs.attributes = stepArgs.attributes.map((item) =>
      typeof item === 'string' && SAFE_ATTR_NAME.test(item) ? item : redactedMarker(item),
    );
  } else if (tool === CORE_TOOL_NAMES.BROWSER.SNAPSHOT_FILL && rawArgs.value !== undefined) {
    stepArgs.value = redactedMarker(rawArgs.value);
  } else if (tool === CORE_TOOL_NAMES.BROWSER.SNAPSHOT_FILL_FORM && Array.isArray(rawArgs.fields)) {
    stepArgs.value_lengths = rawArgs.fields.map((field: any) => rawValueLength(field?.value));
  } else if (
    tool === CORE_TOOL_NAMES.BROWSER.ACT &&
    Array.isArray(rawArgs.actions) &&
    Array.isArray(stepArgs.actions)
  ) {
    for (let i = 0; i < stepArgs.actions.length; i++) {
      const rawAct = rawArgs.actions[i];
      const outAct = stepArgs.actions[i];
      if (!isRecord(rawAct) || !isRecord(outAct)) continue;
      if (typeof outAct.action === 'string' && !SAFE_ACTION_TOKEN.test(outAct.action)) {
        outAct.action = redactedMarker(outAct.action);
      }
      for (const key of ['value', 'text', 'keys', 'query', 'promptText'] as const) {
        if (rawAct[key] !== undefined) {
          outAct[key] = redactedMarker(rawAct[key]);
        }
      }
    }
  }

  return {
    args: stepArgs,
    ...(sanitized.nonReplayable ? { non_replayable: true } : {}),
  };
}

function buildFnStep(
  tool: string,
  rawArgs: Record<string, unknown>,
  fnMeta: FnActionMeta | undefined,
  parsedResult: Record<string, unknown> | null,
): Record<string, unknown> | undefined {
  const fnName =
    stringField(fnMeta?.fn) ??
    stringField(parsedResult?.function) ??
    stringField(parsedResult?.saved) ??
    stringField(parsedResult?.name) ??
    stringField(rawArgs.name) ??
    (isRecord(rawArgs.definition) ? stringField(rawArgs.definition.name) : undefined);

  if (tool === CORE_TOOL_NAMES.BROWSER.FN_LIST) {
    return undefined;
  }
  if (tool === CORE_TOOL_NAMES.BROWSER.FN_RUN) {
    const version = fnMeta?.version ?? numberField(parsedResult?.version);
    const phase = stringField(fnMeta?.phase);
    const status = stringField(fnMeta?.status) ?? stringField(parsedResult?.status);
    const step: Record<string, unknown> = {
      ...(fnName ? { fn: fnName } : {}),
      ...(version !== undefined ? { version } : {}),
      ...(phase ? { phase } : {}),
      ...(status ? { status } : {}),
    };
    return Object.keys(step).length > 0 ? step : undefined;
  }
  if (tool === CORE_TOOL_NAMES.BROWSER.FN_GET || tool === CORE_TOOL_NAMES.BROWSER.FN_SAVE) {
    if (!fnName) return undefined;
    const version = fnMeta?.version ?? numberField(parsedResult?.version);
    return { fn: fnName, ...(version !== undefined ? { version } : {}) };
  }
  return fnName ? { fn: fnName } : undefined;
}

function extractContextHost(parsedResult: Record<string, unknown> | null): string | null {
  const ctx = isRecord(parsedResult?.context)
    ? parsedResult!.context
    : isRecord(parsedResult?._context)
      ? parsedResult!._context
      : null;
  const host = stringField(ctx?.host);
  if (!host || /[\s/@\\]/.test(host)) return null;
  return host.toLowerCase();
}

function extractUrlInfo(
  tool: string,
  rawArgs: Record<string, unknown>,
  parsedResult: Record<string, unknown> | null,
  trailingCtx: Record<string, unknown> | null,
): { host: string | null; path: string | null; query_keys: string[] } {
  const ctx = isRecord(parsedResult?.context)
    ? parsedResult!.context
    : isRecord(parsedResult?._context)
      ? parsedResult!._context
      : null;
  const candidates: unknown[] = [ctx?.url, trailingCtx?.url];

  if (!FN_TOOL_SET.has(tool)) {
    const page = isRecord(parsedResult?.page) ? parsedResult!.page : null;
    const tab = isRecord(parsedResult?.tab) ? parsedResult!.tab : null;
    candidates.push(parsedResult?.url, page?.url, tab?.url);
  }
  if (tool === CORE_TOOL_NAMES.BROWSER.NAVIGATE) {
    candidates.push(rawArgs.url);
  }

  for (const candidate of candidates) {
    if (typeof candidate === 'string') {
      const templated = templateUrl(candidate);
      if (templated) return templated;
    }
  }

  const ctxHost = extractContextHost(parsedResult);
  if (ctxHost) {
    return { host: ctxHost, path: null, query_keys: [] };
  }
  return { host: null, path: null, query_keys: [] };
}

function extractTabId(
  inputTabId: number | null,
  parsedResult: Record<string, unknown> | null,
  trailingCtx: Record<string, unknown> | null,
  isError: boolean,
): number | null {
  if (isTabId(inputTabId)) return inputTabId;
  if (isError) return null;
  if (trailingCtx) {
    if (isTabId(trailingCtx.tab_id)) return trailingCtx.tab_id;
    if (isTabId(trailingCtx.tabId)) return trailingCtx.tabId;
  }
  if (!parsedResult) return null;
  if (isTabId(parsedResult.tabId)) return parsedResult.tabId;
  if (isTabId(parsedResult.tab_id)) return parsedResult.tab_id;
  const ctx = isRecord(parsedResult.context)
    ? parsedResult.context
    : isRecord(parsedResult._context)
      ? parsedResult._context
      : null;
  if (isTabId(ctx?.tab_id)) return ctx!.tab_id;
  if (isTabId(ctx?.tabId)) return ctx!.tabId;
  if (isRecord(parsedResult.window) && isTabId(parsedResult.window.tabId)) {
    return parsedResult.window.tabId;
  }
  return null;
}

function extractErrorCode(
  outcome: 'ok' | 'error',
  parsedResult: Record<string, unknown> | null,
): string | undefined {
  if (outcome !== 'error' || !parsedResult) return undefined;
  const err = parsedResult.error;
  if (!isRecord(err)) return undefined;
  const code = stringField(err.code);
  if (!code || !SAFE_ERROR_CODE.test(code) || DIGIT_RUN_4.test(code)) return undefined;
  return code;
}

let cachedBridgeVersion: string | null = null;
function defaultBridgeVersion(): string {
  if (cachedBridgeVersion === null) {
    cachedBridgeVersion = serverVersion();
  }
  return cachedBridgeVersion;
}

export function buildActionLogRecord(
  input: ActionLogCallInput,
  bridgeVersion: string = defaultBridgeVersion(),
): ActionLogRecord {
  const rawArgs = isRecord(input.rawArgs) ? input.rawArgs : {};
  const tool = SAFE_TOOL_NAME.test(input.tool) ? input.tool : 'unknown';
  const parsedResult = parseResultJson(input.result);
  const trailingCtx =
    Array.isArray(input.result?.content) && input.result.content.length > 1
      ? readContextBlock(input.result)
      : null;
  const outcome: 'ok' | 'error' = input.result?.isError === true ? 'error' : 'ok';
  const errorCode = extractErrorCode(outcome, parsedResult);

  const isVaultOrPaste =
    containsVaultRef(rawArgs) ||
    input.fnMeta?.sensitive === true ||
    usesPasteOrVault(rawArgs.definition);

  let tabId: number | null = null;
  let host: string | null = null;
  let templatedPath: string | null = null;
  let queryKeys: string[] = [];
  let step: Record<string, unknown> | undefined;

  if (isVaultOrPaste) {
    const fnName =
      stringField(input.fnMeta?.fn) ??
      (FN_TOOL_SET.has(tool)
        ? (stringField(parsedResult?.function) ??
          stringField(parsedResult?.saved) ??
          stringField(rawArgs.name) ??
          (isRecord(rawArgs.definition) ? stringField(rawArgs.definition.name) : undefined))
        : undefined);
    if (fnName) {
      step = { fn: fnName };
    }
  } else {
    tabId = extractTabId(input.tabId, parsedResult, trailingCtx, outcome === 'error');
    const urlInfo = extractUrlInfo(tool, rawArgs, parsedResult, trailingCtx);
    host = urlInfo.host;
    templatedPath = urlInfo.path;
    queryKeys = urlInfo.query_keys;

    if (FN_TOOL_SET.has(tool)) {
      step = buildFnStep(tool, rawArgs, input.fnMeta, parsedResult);
    } else if (isJournalableTool(tool)) {
      step = buildJournalStep(tool, rawArgs);
    }
  }

  return {
    v: ACTION_LOG_VERSION,
    ts: new Date(input.finishedAt).toISOString(),
    bridge_version: bridgeVersion,
    ms: Math.max(0, Math.round(input.finishedAt - input.startedAt)),
    session: {
      key: input.session.key,
      pane: input.session.pane,
      session: input.session.session,
    },
    profile: input.profile,
    tool,
    tab_id: tabId,
    host,
    path: templatedPath,
    ...(queryKeys.length > 0 ? { query_keys: queryKeys } : {}),
    outcome,
    ...(errorCode ? { error_code: errorCode } : {}),
    ...(step ? { step } : {}),
  };
}

export function serializeCappedLine(
  record: ActionLogRecord,
  maxLineBytes: number = ACTION_LOG_MAX_LINE_BYTES,
): string {
  const initial = `${JSON.stringify(record)}\n`;
  if (Buffer.byteLength(initial, 'utf8') <= maxLineBytes) return initial;

  const fnName = isRecord(record.step) ? stringField(record.step.fn) : undefined;
  if (record.step) {
    const compactStep: Record<string, unknown> = {
      ...(fnName ? { fn: fnName } : {}),
      truncated: true,
    };
    const withCompactStep = `${JSON.stringify({ ...record, step: compactStep, truncated: true })}\n`;
    if (Buffer.byteLength(withCompactStep, 'utf8') <= maxLineBytes) return withCompactStep;
  }

  const { step: _droppedStep, query_keys: _droppedKeys, ...base } = record;
  const trimmed: ActionLogRecord = {
    ...base,
    path: base.path ? capString(base.path, 200) : null,
    truncated: true,
  };
  const withTrimmed = `${JSON.stringify(trimmed)}\n`;
  if (Buffer.byteLength(withTrimmed, 'utf8') <= maxLineBytes) return withTrimmed;

  const minimal: ActionLogRecord = {
    ...trimmed,
    host: trimmed.host ? capString(trimmed.host, 120) : null,
    path: null,
  };
  return `${JSON.stringify(minimal)}\n`;
}

function utcDayKey(date: Date): string {
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, '0');
  const day = String(date.getUTCDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function parseUtcDayMs(filename: string): number | null {
  const match = DAY_FILE_PATTERN.exec(filename);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const utc = Date.UTC(year, month - 1, day);
  const check = new Date(utc);
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    return null;
  }
  return utc;
}

export interface ActionLogOptions {
  dir?: string | (() => string);
  switch?: ActionLogSwitch;
  maxLineBytes?: number;
  maxDayBytes?: number;
  retentionDays?: number;
  errorCooldownMs?: number;
  now?: () => number;
  bridgeVersion?: () => string;
  logError?: (message: string) => void;
}

interface QueuedLine {
  dir: string;
  dayKey: string;
  ts: number;
  line: string;
}

export class ActionLog {
  private readonly resolveDir: () => string;
  private readonly switch: ActionLogSwitch;
  private readonly maxLineBytes: number;
  private readonly maxDayBytes: number;
  private readonly retentionDays: number;
  private readonly errorCooldownMs: number;
  private readonly now: () => number;
  private readonly bridgeVersion: () => string;
  private readonly logError: (message: string) => void;

  private pending: QueuedLine[] = [];
  private drainPromise: Promise<void> | null = null;
  private deferredCount = 0;
  private deferredWaiters: Array<() => void> = [];
  private currentDir: string | null = null;
  private currentDay: string | null = null;
  private currentDayBytes = 0;
  private currentDayCapped = false;
  private lastPrunedDay: string | null = null;
  private lastErrorByKind = new Map<string, number>();

  constructor(options: ActionLogOptions = {}) {
    this.resolveDir =
      typeof options.dir === 'function'
        ? options.dir
        : options.dir !== undefined
          ? () => options.dir as string
          : defaultActionLogDir;
    this.switch = options.switch ?? new ActionLogSwitch();
    this.maxLineBytes = options.maxLineBytes ?? ACTION_LOG_MAX_LINE_BYTES;
    this.maxDayBytes = options.maxDayBytes ?? ACTION_LOG_MAX_DAY_BYTES;
    this.retentionDays = options.retentionDays ?? ACTION_LOG_RETENTION_DAYS;
    this.errorCooldownMs = options.errorCooldownMs ?? ACTION_LOG_ERROR_COOLDOWN_MS;
    this.now = options.now ?? (() => Date.now());
    this.bridgeVersion = options.bridgeVersion ?? defaultBridgeVersion;
    this.logError = options.logError ?? ((msg) => console.error(`[action-log] ${msg}`));
  }

  get pendingCount(): number {
    return this.pending.length + this.deferredCount;
  }

  isEnabled(): boolean {
    return this.switch.isEnabled();
  }

  /** Defer record building and enqueueing off the hot path; never throws. */
  record(input: ActionLogCallInput): void {
    try {
      if (!this.switch.isEnabled()) return;
      this.deferredCount += 1;
      const timer = setImmediate(() => {
        try {
          const record = buildActionLogRecord(input, this.bridgeVersion());
          const line = serializeCappedLine(record, this.maxLineBytes);
          const dayKey = utcDayKey(new Date(input.finishedAt));
          const dir = this.resolveDir();
          if (this.pending.length >= ACTION_LOG_MAX_PENDING) {
            this.reportError('queue_full', 'action log queue is full; dropping record');
            return;
          }
          this.pending.push({ dir, dayKey, ts: input.finishedAt, line });
          this.scheduleDrain();
        } catch (err: any) {
          this.reportError('build', err?.message || String(err));
        } finally {
          this.deferredCount -= 1;
          if (this.deferredCount === 0 && this.deferredWaiters.length > 0) {
            for (const resolve of this.deferredWaiters.splice(0)) resolve();
          }
        }
      });
      timer.unref?.();
    } catch (err: any) {
      this.reportError('schedule', err?.message || String(err));
    }
  }

  /** Wait until all deferred builds and queued writes finish (for tests). */
  async flush(): Promise<void> {
    while (this.deferredCount > 0 || this.drainPromise) {
      if (this.deferredCount > 0) {
        await new Promise<void>((resolve) => this.deferredWaiters.push(resolve));
      }
      if (this.drainPromise) {
        await this.drainPromise;
      }
    }
  }

  /** Delete day files older than retentionDays without creating the directory. */
  async prune(now: Date = new Date(this.now())): Promise<number> {
    return this.pruneInDir(this.resolveDir(), now);
  }

  /** Best-effort retention cleanup at bridge startup. */
  pruneOnStart(): void {
    try {
      if (!this.switch.isEnabled()) return;
      void this.prune().catch((err: any) => {
        this.reportError('prune', err?.message || String(err));
      });
    } catch (err: any) {
      this.reportError('prune', err?.message || String(err));
    }
  }

  private scheduleDrain(): void {
    if (this.drainPromise) return;
    this.drainPromise = this.drain().finally(() => {
      this.drainPromise = null;
      if (this.pending.length > 0) {
        this.scheduleDrain();
      }
    });
  }

  private async drain(): Promise<void> {
    while (this.pending.length > 0) {
      const item = this.pending.shift()!;
      try {
        await this.writeOne(item);
      } catch (err: any) {
        const kind = err?.code ? `write_${err.code}` : 'write';
        this.reportError(kind, err?.message || String(err));
      }
    }
  }

  private async writeOne(item: QueuedLine): Promise<void> {
    const filePath = path.join(item.dir, `${item.dayKey}.jsonl`);
    if (item.dir !== this.currentDir || item.dayKey !== this.currentDay) {
      await fs.promises.mkdir(item.dir, { recursive: true, mode: 0o700 });
      if (item.dir !== this.currentDir || item.dayKey !== this.lastPrunedDay) {
        await this.pruneInDir(item.dir, new Date(item.ts));
        this.lastPrunedDay = item.dayKey;
      }
      let existingSize = 0;
      try {
        const st = await fs.promises.stat(filePath);
        existingSize = st.size;
      } catch (err: any) {
        if (err?.code !== 'ENOENT') throw err;
      }
      this.currentDir = item.dir;
      this.currentDay = item.dayKey;
      this.currentDayBytes = existingSize;
      // Reopening a file that already reached the cap stops at once without a second marker.
      this.currentDayCapped =
        existingSize > 0 && existingSize + this.maxLineBytes > this.maxDayBytes;
    }

    if (this.currentDayCapped) return;

    const lineBytes = Buffer.byteLength(item.line, 'utf8');
    if (this.currentDayBytes + lineBytes > this.maxDayBytes) {
      this.currentDayCapped = true;
      const marker =
        JSON.stringify({
          v: ACTION_LOG_VERSION,
          ts: new Date(item.ts).toISOString(),
          bridge_version: this.bridgeVersion(),
          event: 'day_cap_reached',
          day: item.dayKey,
          cap_bytes: this.maxDayBytes,
          bytes: this.currentDayBytes,
        }) + '\n';
      await fs.promises.appendFile(filePath, marker, { encoding: 'utf8', mode: 0o600 });
      this.currentDayBytes += Buffer.byteLength(marker, 'utf8');
      return;
    }

    await fs.promises.appendFile(filePath, item.line, { encoding: 'utf8', mode: 0o600 });
    this.currentDayBytes += lineBytes;
  }

  private async pruneInDir(dir: string, now: Date): Promise<number> {
    let entries: string[];
    try {
      entries = await fs.promises.readdir(dir);
    } catch (err: any) {
      if (err?.code === 'ENOENT') return 0;
      this.reportError('prune_readdir', err?.message || String(err));
      return 0;
    }

    const todayUtcMs = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
    let deleted = 0;
    for (const name of entries) {
      const fileUtcMs = parseUtcDayMs(name);
      if (fileUtcMs === null) continue;
      const ageDays = (todayUtcMs - fileUtcMs) / DAY_MS;
      if (ageDays > this.retentionDays) {
        try {
          await fs.promises.unlink(path.join(dir, name));
          deleted += 1;
        } catch (err: any) {
          if (err?.code !== 'ENOENT') {
            this.reportError('prune_unlink', err?.message || String(err));
          }
        }
      }
    }
    return deleted;
  }

  private reportError(kind: string, message: string): void {
    const now = this.now();
    const prev = this.lastErrorByKind.get(kind);
    if (prev !== undefined && now - prev < this.errorCooldownMs) return;
    this.lastErrorByKind.set(kind, now);
    this.logError(`${kind}: ${message}`);
  }
}

export const bridgeActionLog = new ActionLog();
