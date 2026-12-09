/**
 * Read-only streaming analyzer for `<state dir>/action-log/YYYY-MM-DD.jsonl`.
 *
 * Reads at most one day file at a time (line by line via readline) and reports:
 * - repeated contiguous action sequences across distinct sessions (with saved-function
 *   coverage hints from the function registry),
 * - error stuck points grouped by host + path + tool + error_code,
 * - per-session retry bursts (at least 3 calls, gap <= 60 s, total span <= 10 min).
 */

import * as fs from 'fs';
import * as path from 'path';
import * as readline from 'readline';
import { CORE_TOOL_NAMES } from '@mokuhub/mokutab-shared';
import { defaultActionLogDir, templateUrl } from './action-log';
import type { FnDefinition } from './fn-definition';
import { isJournalableTool } from './fn-journal';
import { FnRegistry, type RegistryEntry } from './fn-registry';

export const ACTION_INSIGHTS_VERSION = 1;
export const DEFAULT_INSIGHTS_DAYS = 14;
export const SESSION_SPLIT_GAP_MS = 10 * 60 * 1000;
export const MIN_REPEAT_STEPS = 3;
export const MAX_REPEAT_STEPS = 12;
export const MIN_REPEAT_SESSIONS = 3;
export const MIN_STUCK_ERRORS = 3;
export const RETRY_MAX_GAP_MS = 60 * 1000;
export const RETRY_MAX_SPAN_MS = 10 * 60 * 1000;
export const MIN_RETRY_COUNT = 3;
export const DEFAULT_MAX_ACTION_STEPS = 1_000_000;
export const MAX_INSIGHTS_ITEMS = 20;
export const MAX_EXAMPLES_PER_ITEM = 5;

const DAY_MS = 24 * 60 * 60 * 1000;
const DAY_FILE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})\.jsonl$/;
// Pack (count, lastSessionId) into one IEEE-754 safe integer: 2^26 sessions * 2^27 counts < 2^53.
const SESSION_STRIDE = 67_108_864;
// Pack 3 token ids into one safe integer when token count fits in 17 bits: (2^17)^3 = 2^51 < 2^53.
const TOKEN3_NUM_LIMIT = 131_072;
const TOKEN3_NUM_STRIDE_2 = 131_072 * 131_072;

export interface RepeatExample {
  session_key: string;
  pane: string | null;
  first_ts: string;
  last_ts: string;
}

export interface RepeatSequence {
  score: number;
  length: number;
  longer_than_max?: boolean;
  support: number;
  panes: string[];
  steps: string[];
  covered_by?: string[];
  coverage_hint?: string;
  examples: RepeatExample[];
}

export interface StuckExample {
  session_key: string;
  pane: string | null;
  ts: string;
}

export interface StuckPoint {
  host: string | null;
  path: string | null;
  tool: string;
  error_code: string | null;
  count: number;
  sessions: number;
  panes: string[];
  first_ts: string;
  last_ts: string;
  examples: StuckExample[];
}

export interface RetryLoopExample {
  session_key: string;
  pane: string | null;
  calls: number;
  has_error: boolean;
  first_ts: string;
  last_ts: string;
}

export interface RetryLoop {
  token: string;
  tool: string;
  host: string | null;
  path: string | null;
  loops: number;
  error_loops: number;
  has_error: boolean;
  total_calls: number;
  sessions: number;
  panes: string[];
  examples: RetryLoopExample[];
}

export interface ActionInsightsStats {
  files_read: number;
  skipped_files: number;
  lines_read: number;
  bad_lines: number;
  marker_lines: number;
  events: number;
  action_events: number;
  error_events: number;
  episodes: number;
  dropped_days: number;
  budget_exceeded: boolean;
}

export interface ActionInsightsReport {
  v: 1;
  exists: boolean;
  days: number;
  window: { from: string; to: string };
  stats: ActionInsightsStats;
  repeats: RepeatSequence[];
  stuck_points: StuckPoint[];
  retry_loops: RetryLoop[];
}

export interface ActionInsightsMetrics {
  peakCountingKeys: number;
  peakRichCandidates: number;
  pass2Targets: number;
}

export interface AnalyzeActionLogOptions {
  dir?: string;
  days?: number;
  now?: Date;
  registry?: Pick<FnRegistry, 'list'> | null;
  createReadStream?: typeof fs.createReadStream;
  maxActionSteps?: number;
  onMetrics?: (metrics: ActionInsightsMetrics) => void;
}

interface ParsedLogLine {
  tsMs: number;
  tsIso: string;
  sessionKey: string;
  pane: string | null;
  tool: string;
  host: string | null;
  path: string | null;
  outcome: 'ok' | 'error';
  errorCode: string | null;
  step: Record<string, unknown> | null;
}

interface TokenMeta {
  token: string;
  tool: string;
  host: string | null;
  path: string | null;
  hasIdentifier: boolean;
  anonymous: boolean;
}

interface Episode {
  sessionId: number;
  pane: string | null;
  dayUtcMs: number;
  tokens: number[];
  timestamps: number[];
}

interface RetryRun {
  startTs: number;
  lastTs: number;
  calls: number;
  errorCalls: number;
}

interface SessionState {
  sessionId: number;
  pane: string | null;
  lastTs: number;
  episode: Episode;
  retries: Map<number, RetryRun>;
}

interface LightCandidate {
  tokens: number[];
  support: number;
  maximal: boolean;
  longerThanMax: boolean;
}

interface StuckGroup {
  host: string | null;
  path: string | null;
  tool: string;
  error_code: string | null;
  count: number;
  sessions: Set<number>;
  panes: Set<string>;
  firstMs: number;
  lastMs: number;
  examples: Map<number, StuckExample>;
}

interface RetryAggregate {
  tokenId: number;
  loops: number;
  errorLoops: number;
  totalCalls: number;
  sessions: Set<number>;
  panes: Set<string>;
  examples: RetryLoopExample[];
}

interface RegistryCoverageMaps {
  exactNavMap: Map<string, string[]>;
  fallbackHostPathMap: Map<string, string[]>;
  pathOnlyMap: Map<string, string[]>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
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

function isActionSequenceTool(tool: string): boolean {
  return isJournalableTool(tool) || tool === CORE_TOOL_NAMES.BROWSER.FN_RUN;
}

function compactSpace(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/**
 * Normalize numeric runs inside selectors at token time so per-row selectors
 * such as `custpage_line_3` and `custpage_line_4` share one sequence token.
 */
export function normalizeSelectorForToken(selector: string): string {
  return selector.replace(/\d+/g, ':n');
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function classifyStep(record: { tool: string; step?: Record<string, unknown> | null }): {
  hasIdentifier: boolean;
  anonymous: boolean;
} {
  const tool = record.tool;
  const step = isRecord(record.step) ? record.step : null;
  const args = isRecord(step?.args) ? step.args : null;

  const hasIdentifier =
    (tool === CORE_TOOL_NAMES.BROWSER.FN_RUN && nonEmptyString(step?.fn)) ||
    (tool === CORE_TOOL_NAMES.BROWSER.JAVASCRIPT && nonEmptyString(step?.code_sha256)) ||
    nonEmptyString(args?.selector) ||
    (tool === CORE_TOOL_NAMES.BROWSER.SEARCH_PAGE && nonEmptyString(args?.cssScope));

  if (hasIdentifier) {
    return { hasIdentifier: true, anonymous: false };
  }

  let anonymous = false;
  switch (tool) {
    case CORE_TOOL_NAMES.BROWSER.SNAPSHOT_CLICK:
    case CORE_TOOL_NAMES.BROWSER.SNAPSHOT_FILL:
    case CORE_TOOL_NAMES.BROWSER.SNAPSHOT_FILL_FORM:
    case CORE_TOOL_NAMES.BROWSER.ACT:
    case CORE_TOOL_NAMES.BROWSER.CLICK:
    case CORE_TOOL_NAMES.BROWSER.FILL:
    case CORE_TOOL_NAMES.BROWSER.FIND_ELEMENTS:
    case CORE_TOOL_NAMES.BROWSER.FN_RUN:
    case CORE_TOOL_NAMES.BROWSER.JAVASCRIPT:
      anonymous = true;
      break;
    case CORE_TOOL_NAMES.BROWSER.KEYBOARD:
      anonymous = !nonEmptyString(args?.keys);
      break;
    case CORE_TOOL_NAMES.BROWSER.COMPUTER:
      anonymous = !(args?.action === 'key' && nonEmptyString(args?.text));
      break;
    case CORE_TOOL_NAMES.BROWSER.SNAPSHOT_WAIT_FOR:
      anonymous = !nonEmptyString(args?.role);
      break;
    default:
      anonymous = false;
      break;
  }

  return { hasIdentifier: false, anonymous };
}

/**
 * Deterministic short token for a log record. Unifies calls that differ only in
 * redacted values (lengths), digit runs in selectors, or templated `:id` paths.
 */
export function buildStepToken(record: {
  tool: string;
  host: string | null;
  path: string | null;
  step?: Record<string, unknown> | null;
}): string {
  const tool = record.tool;
  const loc = record.host ? `${record.host}${record.path || '/'}` : '-';
  const step = isRecord(record.step) ? record.step : null;
  const args = isRecord(step?.args) ? step.args : null;

  if (tool === CORE_TOOL_NAMES.BROWSER.FN_RUN) {
    const fnName = nonEmptyString(step?.fn) ? step.fn : 'unknown';
    return compactSpace(record.host ? `${tool} ${fnName} ${loc}` : `${tool} ${fnName}`);
  }

  if (tool === CORE_TOOL_NAMES.BROWSER.NAVIGATE) {
    const parts = [tool, loc];
    if (args?.url === 'back' || args?.url === 'forward') parts.push(args.url);
    if (args?.refresh === true) parts.push('refresh');
    if (args?.non_http === true) parts.push('non_http');
    return compactSpace(parts.join(' '));
  }

  if (tool === CORE_TOOL_NAMES.BROWSER.JAVASCRIPT) {
    const sha = nonEmptyString(step?.code_sha256) ? step.code_sha256 : 'none';
    return compactSpace(`${tool} ${loc} sha=${sha}`);
  }

  if (tool === CORE_TOOL_NAMES.BROWSER.CLICK) {
    const parts = [tool, loc];
    if (nonEmptyString(args?.selector)) parts.push(normalizeSelectorForToken(args.selector));
    if (args?.double === true) parts.push('double');
    if (nonEmptyString(args?.button) && args.button !== 'left') {
      parts.push(`button=${args.button}`);
    }
    return compactSpace(parts.join(' '));
  }

  if (tool === CORE_TOOL_NAMES.BROWSER.FILL) {
    const parts = [tool, loc];
    if (nonEmptyString(args?.selector)) parts.push(normalizeSelectorForToken(args.selector));
    parts.push('value=redacted');
    return compactSpace(parts.join(' '));
  }

  if (tool === CORE_TOOL_NAMES.BROWSER.KEYBOARD) {
    const parts = [tool, loc];
    if (nonEmptyString(args?.selector)) parts.push(normalizeSelectorForToken(args.selector));
    if (nonEmptyString(args?.keys)) parts.push(`keys=${args.keys}`);
    else parts.push('keys=redacted');
    return compactSpace(parts.join(' '));
  }

  if (tool === CORE_TOOL_NAMES.BROWSER.COMPUTER) {
    const action = typeof args?.action === 'string' ? args.action : 'redacted';
    const parts = [tool, loc, action];
    if (nonEmptyString(args?.selector)) parts.push(normalizeSelectorForToken(args.selector));
    if (action === 'key') {
      if (nonEmptyString(args?.text)) parts.push(`key=${args.text}`);
      else parts.push('key=redacted');
    } else if (action === 'type' || action === 'wait') {
      if (args?.text !== undefined) parts.push('text=redacted');
    } else if (action === 'fill') {
      parts.push('value=redacted');
    } else if (action === 'fill_form') {
      parts.push('redacted');
    } else if (action === 'scroll' && typeof args?.scrollDirection === 'string') {
      parts.push(`dir=${args.scrollDirection}`);
    }
    return compactSpace(parts.join(' '));
  }

  if (tool === CORE_TOOL_NAMES.BROWSER.HANDLE_DIALOG) {
    const action = typeof args?.action === 'string' ? args.action : 'dialog';
    const parts = [tool, loc, action];
    if (args?.promptText !== undefined) parts.push('prompt=redacted');
    return compactSpace(parts.join(' '));
  }

  if (tool === CORE_TOOL_NAMES.BROWSER.SEARCH_PAGE) {
    const parts = [tool, loc, 'query=redacted'];
    if (nonEmptyString(args?.cssScope)) {
      parts.push(`scope=${normalizeSelectorForToken(args.cssScope)}`);
    }
    if (args?.regex === true) parts.push('regex');
    return compactSpace(parts.join(' '));
  }

  if (tool === CORE_TOOL_NAMES.BROWSER.SNAPSHOT_WAIT_FOR) {
    const parts = [tool, loc];
    if (nonEmptyString(args?.role)) parts.push(`role=${args.role}`);
    if (args?.text !== undefined) parts.push('text=redacted');
    return compactSpace(parts.join(' '));
  }

  if (tool === CORE_TOOL_NAMES.BROWSER.FIND_ELEMENTS) {
    const parts = [tool, loc];
    if (nonEmptyString(args?.selector)) parts.push(normalizeSelectorForToken(args.selector));
    return compactSpace(parts.join(' '));
  }

  if (tool === CORE_TOOL_NAMES.BROWSER.SNAPSHOT_CLICK) {
    const parts = [tool, loc];
    if (args?.double === true) parts.push('double');
    return compactSpace(parts.join(' '));
  }

  if (tool === CORE_TOOL_NAMES.BROWSER.SNAPSHOT_FILL) {
    return compactSpace(`${tool} ${loc} value=redacted`);
  }

  if (tool === CORE_TOOL_NAMES.BROWSER.SNAPSHOT_FILL_FORM) {
    return compactSpace(`${tool} ${loc} redacted`);
  }

  if (tool === CORE_TOOL_NAMES.BROWSER.ACT) {
    const rawActions = Array.isArray(args?.actions) ? args.actions : [];
    const summary = rawActions
      .map((item) => {
        if (!isRecord(item)) return 'step';
        const act = typeof item.action === 'string' ? item.action : 'redacted';
        const hasRedacted = ['value', 'text', 'keys', 'query', 'promptText'].some(
          (k) => item[k] !== undefined && item[k] !== null,
        );
        return hasRedacted ? `${act}:redacted` : act;
      })
      .join(',');
    return compactSpace(summary ? `${tool} ${loc} actions=${summary}` : `${tool} ${loc}`);
  }

  return compactSpace(`${tool} ${loc}`);
}

function parseLogLine(
  raw: string,
): { kind: 'empty' | 'bad' | 'marker' } | { kind: 'record'; value: ParsedLogLine } {
  const trimmed = raw.trim();
  if (!trimmed) return { kind: 'empty' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { kind: 'bad' };
  }
  if (!isRecord(parsed)) return { kind: 'bad' };
  if (typeof parsed.event === 'string') return { kind: 'marker' };

  if (typeof parsed.ts !== 'string' || typeof parsed.tool !== 'string') return { kind: 'bad' };
  const tsMs = Date.parse(parsed.ts);
  if (!Number.isFinite(tsMs)) return { kind: 'bad' };
  if (parsed.outcome !== 'ok' && parsed.outcome !== 'error') return { kind: 'bad' };
  if (!isRecord(parsed.session) || typeof parsed.session.key !== 'string' || !parsed.session.key) {
    return { kind: 'bad' };
  }

  const pane =
    typeof parsed.session.pane === 'string' && parsed.session.pane ? parsed.session.pane : null;
  const host = typeof parsed.host === 'string' && parsed.host ? parsed.host : null;
  const pathVal = typeof parsed.path === 'string' && parsed.path ? parsed.path : null;
  const errorCode =
    typeof parsed.error_code === 'string' && parsed.error_code ? parsed.error_code : null;
  const step = isRecord(parsed.step) ? parsed.step : null;

  return {
    kind: 'record',
    value: {
      tsMs,
      tsIso: parsed.ts,
      sessionKey: parsed.session.key,
      pane,
      tool: parsed.tool,
      host,
      path: pathVal,
      outcome: parsed.outcome,
      errorCode,
      step,
    },
  };
}

function substituteFnUrl(rawUrl: string): {
  urlForTemplate: string;
  hasHostPlaceholder: boolean;
} {
  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/?#]*)(.*)$/.exec(rawUrl);
  if (schemeMatch) {
    const [, scheme, authority, rest] = schemeMatch;
    const hasHostPlaceholder = /\{[^}]+\}/.test(authority);
    const cleanAuth = authority.replace(/\{[^}]+\}/g, 'placeholder');
    const cleanRest = rest.replace(/\{[^}]+\}/g, '0');
    return { urlForTemplate: `${scheme}${cleanAuth}${cleanRest}`, hasHostPlaceholder };
  }
  if (/^\{[^}]+\}/.test(rawUrl)) {
    const sepIdx = rawUrl.search(/[/?#]/);
    const authority = sepIdx === -1 ? rawUrl : rawUrl.slice(0, sepIdx);
    const rest = sepIdx === -1 ? '' : rawUrl.slice(sepIdx);
    const cleanAuth = authority.replace(/\{[^}]+\}/g, 'placeholder');
    const cleanRest = rest.replace(/\{[^}]+\}/g, '0');
    return { urlForTemplate: `https://${cleanAuth}${cleanRest}`, hasHostPlaceholder: true };
  }
  return { urlForTemplate: rawUrl.replace(/\{[^}]+\}/g, '0'), hasHostPlaceholder: false };
}

function parseRegistryTarget(def: FnDefinition): {
  host: string;
  path: string;
  fromNavigateStep: boolean;
  hasHostPlaceholder: boolean;
} | null {
  const navStep = Array.isArray(def.steps)
    ? def.steps.find((s) => s?.type === 'navigate' && typeof s.url === 'string' && s.url)
    : undefined;
  const fromNavigateStep = Boolean(navStep);
  const rawUrl = navStep?.url ?? def.target?.url;
  if (typeof rawUrl !== 'string' || !rawUrl) return null;

  const { urlForTemplate, hasHostPlaceholder } = substituteFnUrl(rawUrl);
  const templated = templateUrl(urlForTemplate);
  if (!templated) return null;
  return {
    host: templated.host,
    path: templated.path,
    fromNavigateStep,
    hasHostPlaceholder,
  };
}

function pushUniqueSorted(map: Map<string, string[]>, key: string, name: string): void {
  const list = map.get(key) ?? [];
  if (!list.includes(name)) list.push(name);
  map.set(key, list);
}

function buildRegistryCoverageMap(
  registry: Pick<FnRegistry, 'list'> | null | undefined,
): RegistryCoverageMaps {
  const exactNavMap = new Map<string, string[]>();
  const fallbackHostPathMap = new Map<string, string[]>();
  const pathOnlyMap = new Map<string, string[]>();

  if (registry === null) {
    return { exactNavMap, fallbackHostPathMap, pathOnlyMap };
  }
  try {
    const reader = registry ?? new FnRegistry();
    const entries: RegistryEntry[] = reader.list();
    for (const entry of entries) {
      if (entry.error || !entry.definition) continue;
      const def = entry.definition as FnDefinition;
      if (!Array.isArray(def.steps) || !def.target) continue;
      const target = parseRegistryTarget(def);
      if (!target) continue;
      if (target.hasHostPlaceholder) {
        if (target.path !== '/') {
          pushUniqueSorted(pathOnlyMap, target.path, entry.name);
        }
      } else if (target.fromNavigateStep) {
        pushUniqueSorted(exactNavMap, `${target.host}\0${target.path}`, entry.name);
      } else {
        pushUniqueSorted(fallbackHostPathMap, `${target.host}\0${target.path}`, entry.name);
      }
    }
    for (const map of [exactNavMap, fallbackHostPathMap, pathOnlyMap]) {
      for (const list of map.values()) list.sort();
    }
  } catch {
    // Unreadable registry must never block action insights.
  }
  return { exactNavMap, fallbackHostPathMap, pathOnlyMap };
}

function sequenceKey(tokens: readonly number[], start = 0, len = tokens.length): string {
  let out = String(tokens[start]);
  for (let i = 1; i < len; i++) {
    out += `\0${tokens[start + i]}`;
  }
  return out;
}

function updatePackedCount<K>(map: Map<K, number>, key: K, sessionId: number): void {
  const packed = map.get(key);
  if (packed === undefined) {
    map.set(key, SESSION_STRIDE + sessionId);
    return;
  }
  if (packed % SESSION_STRIDE !== sessionId) {
    map.set(key, (Math.floor(packed / SESSION_STRIDE) + 1) * SESSION_STRIDE + sessionId);
  }
}

function collapseShiftedMaxWindows(
  level12: Map<string, LightCandidate>,
  level13: Map<string, LightCandidate>,
  tokenList: readonly TokenMeta[],
): void {
  const outEdges = new Map<string, string[]>();
  const inDegree = new Map<string, number>();
  const undirected = new Map<string, string[]>();

  const addUndirected = (a: string, b: string): void => {
    const la = undirected.get(a) ?? [];
    la.push(b);
    undirected.set(a, la);
    const lb = undirected.get(b) ?? [];
    lb.push(a);
    undirected.set(b, lb);
  };

  for (const s13 of level13.values()) {
    const leftKey = sequenceKey(s13.tokens, 0, MAX_REPEAT_STEPS);
    const rightKey = sequenceKey(s13.tokens, 1, MAX_REPEAT_STEPS);
    const left = level12.get(leftKey);
    const right = level12.get(rightKey);

    if (left && left.support === s13.support) left.longerThanMax = true;
    if (right && right.support === s13.support) right.longerThanMax = true;

    if (
      left &&
      right &&
      left.maximal &&
      right.maximal &&
      left.support === s13.support &&
      right.support === s13.support
    ) {
      const nexts = outEdges.get(leftKey) ?? [];
      if (!nexts.includes(rightKey)) {
        nexts.push(rightKey);
        outEdges.set(leftKey, nexts);
        inDegree.set(rightKey, (inDegree.get(rightKey) ?? 0) + 1);
        if (!inDegree.has(leftKey)) inDegree.set(leftKey, 0);
      }
      addUndirected(leftKey, rightKey);
    }
  }

  const visited = new Set<string>();
  const hasIdentifier = (stat: LightCandidate): boolean =>
    stat.tokens.some((id) => tokenList[id].hasIdentifier);

  for (const startKey of undirected.keys()) {
    if (visited.has(startKey)) continue;
    const component: string[] = [];
    const queue = [startKey];
    visited.add(startKey);
    while (queue.length > 0) {
      const cur = queue.pop()!;
      component.push(cur);
      for (const nxt of undirected.get(cur) ?? []) {
        if (!visited.has(nxt)) {
          visited.add(nxt);
          queue.push(nxt);
        }
      }
    }
    if (component.length < 2) continue;

    component.sort();
    const zeroIn = component.filter((k) => (inDegree.get(k) ?? 0) === 0);
    const zeroInWithId = zeroIn.filter((k) => hasIdentifier(level12.get(k)!));
    const anyWithId = component.filter((k) => hasIdentifier(level12.get(k)!));
    const repKey = zeroInWithId[0] ?? zeroIn[0] ?? anyWithId[0] ?? component[0];

    for (const k of component) {
      const stat = level12.get(k)!;
      if (k === repKey) {
        stat.longerThanMax = true;
      } else {
        stat.maximal = false;
      }
    }
  }
}

interface MinedRepeatsResult {
  repeats: RepeatSequence[];
  winnerTokenIds: number[][];
}

function mineMaximalRepeats(
  episodes: readonly Episode[],
  tokenList: readonly TokenMeta[],
  sessionKeys: readonly string[],
  onMetrics?: (metrics: ActionInsightsMetrics) => void,
): MinedRepeatsResult {
  const usable = episodes.filter((ep) => ep.tokens.length >= MIN_REPEAT_STEPS);
  if (usable.length === 0) {
    onMetrics?.({ peakCountingKeys: 0, peakRichCandidates: 0, pass2Targets: 0 });
    return { repeats: [], winnerTokenIds: [] };
  }

  const episodesBySession = new Map<number, Episode[]>();
  for (const ep of usable) {
    const list = episodesBySession.get(ep.sessionId) ?? [];
    list.push(ep);
    episodesBySession.set(ep.sessionId, list);
  }

  let peakCountingKeys = 0;
  let peakRichCandidates = 0;
  let currentRichCandidates = 0;
  const levels = new Map<number, Map<string, LightCandidate>>();

  // Pass 1, Level L = MIN_REPEAT_STEPS (3): count support using packed integer keys only.
  const useBigIntKey = tokenList.length > TOKEN3_NUM_LIMIT;
  const level3 = new Map<string, LightCandidate>();

  if (useBigIntKey) {
    const shift21 = BigInt(21);
    const shift42 = BigInt(42);
    const mask21 = BigInt(0x1fffff);
    const counts3 = new Map<bigint, number>();
    for (const [sessionId, sessEpisodes] of episodesBySession) {
      for (const ep of sessEpisodes) {
        const maxStart = ep.tokens.length - MIN_REPEAT_STEPS;
        const toks = ep.tokens;
        for (let i = 0; i <= maxStart; i++) {
          const packedKey =
            (BigInt(toks[i]) << shift42) | (BigInt(toks[i + 1]) << shift21) | BigInt(toks[i + 2]);
          updatePackedCount(counts3, packedKey, sessionId);
        }
      }
    }
    if (counts3.size > peakCountingKeys) peakCountingKeys = counts3.size;
    for (const [packedKey, packedVal] of counts3) {
      const support = Math.floor(packedVal / SESSION_STRIDE);
      if (support < MIN_REPEAT_SESSIONS) continue;
      const t2 = Number(packedKey & mask21);
      const t1 = Number((packedKey >> shift21) & mask21);
      const t0 = Number((packedKey >> shift42) & mask21);
      const tokens = [t0, t1, t2];
      level3.set(sequenceKey(tokens, 0, MIN_REPEAT_STEPS), {
        tokens,
        support,
        maximal: true,
        longerThanMax: false,
      });
    }
    counts3.clear();
  } else {
    const counts3 = new Map<number, number>();
    for (const [sessionId, sessEpisodes] of episodesBySession) {
      for (const ep of sessEpisodes) {
        const maxStart = ep.tokens.length - MIN_REPEAT_STEPS;
        const toks = ep.tokens;
        for (let i = 0; i <= maxStart; i++) {
          const packedKey =
            toks[i] * TOKEN3_NUM_STRIDE_2 + toks[i + 1] * TOKEN3_NUM_LIMIT + toks[i + 2];
          updatePackedCount(counts3, packedKey, sessionId);
        }
      }
    }
    if (counts3.size > peakCountingKeys) peakCountingKeys = counts3.size;
    for (const [packedKey, packedVal] of counts3) {
      const support = Math.floor(packedVal / SESSION_STRIDE);
      if (support < MIN_REPEAT_SESSIONS) continue;
      const t2 = packedKey % TOKEN3_NUM_LIMIT;
      const rem = (packedKey - t2) / TOKEN3_NUM_LIMIT;
      const t1 = rem % TOKEN3_NUM_LIMIT;
      const t0 = (rem - t1) / TOKEN3_NUM_LIMIT;
      const tokens = [t0, t1, t2];
      level3.set(sequenceKey(tokens, 0, MIN_REPEAT_STEPS), {
        tokens,
        support,
        maximal: true,
        longerThanMax: false,
      });
    }
    counts3.clear();
  }

  if (level3.size === 0) {
    onMetrics?.({ peakCountingKeys, peakRichCandidates: 0, pass2Targets: 0 });
    return { repeats: [], winnerTokenIds: [] };
  }
  levels.set(MIN_REPEAT_STEPS, level3);
  currentRichCandidates += level3.size;
  if (currentRichCandidates > peakRichCandidates) peakRichCandidates = currentRichCandidates;

  // Build active starting positions only for surviving 3-grams.
  let activePositionsBySession = new Map<number, Array<{ ep: Episode; positions: number[] }>>();
  for (const [sessionId, sessEpisodes] of episodesBySession) {
    const entries: Array<{ ep: Episode; positions: number[] }> = [];
    for (const ep of sessEpisodes) {
      const maxStart = ep.tokens.length - MIN_REPEAT_STEPS;
      const positions: number[] = [];
      for (let i = 0; i <= maxStart; i++) {
        if (level3.has(sequenceKey(ep.tokens, i, MIN_REPEAT_STEPS))) {
          positions.push(i);
        }
      }
      if (positions.length > 0) entries.push({ ep, positions });
    }
    if (entries.length > 0) activePositionsBySession.set(sessionId, entries);
  }

  // Extend level by level up to MAX_REPEAT_STEPS + 1 (13 serves as longer_than_max sentinel).
  const sentinelLevel = MAX_REPEAT_STEPS + 1;
  for (let len = MIN_REPEAT_STEPS + 1; len <= sentinelLevel; len++) {
    const counts = new Map<string, number>();
    for (const [sessionId, entries] of activePositionsBySession) {
      for (const { ep, positions } of entries) {
        for (const i of positions) {
          if (i + len > ep.tokens.length) continue;
          const key = sequenceKey(ep.tokens, i, len);
          updatePackedCount(counts, key, sessionId);
        }
      }
    }
    if (counts.size > peakCountingKeys) peakCountingKeys = counts.size;

    const nextLevel = new Map<string, LightCandidate>();
    for (const [key, packedVal] of counts) {
      const support = Math.floor(packedVal / SESSION_STRIDE);
      if (support < MIN_REPEAT_SESSIONS) continue;
      nextLevel.set(key, {
        tokens: key.split('\0').map(Number),
        support,
        maximal: true,
        longerThanMax: false,
      });
    }
    counts.clear();
    if (nextLevel.size === 0) break;
    levels.set(len, nextLevel);
    if (len <= MAX_REPEAT_STEPS) {
      currentRichCandidates += nextLevel.size;
      if (currentRichCandidates > peakRichCandidates) peakRichCandidates = currentRichCandidates;
    }

    const nextActive = new Map<number, Array<{ ep: Episode; positions: number[] }>>();
    for (const [sessionId, entries] of activePositionsBySession) {
      const keptEntries: Array<{ ep: Episode; positions: number[] }> = [];
      for (const { ep, positions } of entries) {
        const keptPositions = positions.filter(
          (i) => i + len <= ep.tokens.length && nextLevel.has(sequenceKey(ep.tokens, i, len)),
        );
        if (keptPositions.length > 0) keptEntries.push({ ep, positions: keptPositions });
      }
      if (keptEntries.length > 0) nextActive.set(sessionId, keptEntries);
    }
    activePositionsBySession = nextActive;
    if (activePositionsBySession.size === 0) break;
  }

  // Exact maximality filter across levels 3..MAX_REPEAT_STEPS.
  for (let len = MIN_REPEAT_STEPS + 1; len <= MAX_REPEAT_STEPS; len++) {
    const level = levels.get(len);
    const prevLevel = levels.get(len - 1);
    if (!level || !prevLevel) break;
    for (const stat of level.values()) {
      const prefix = prevLevel.get(sequenceKey(stat.tokens, 0, len - 1));
      if (prefix && prefix.support === stat.support) prefix.maximal = false;
      const suffix = prevLevel.get(sequenceKey(stat.tokens, 1, len - 1));
      if (suffix && suffix.support === stat.support) suffix.maximal = false;
    }
  }

  // Collapse shifted same-support max-length windows using the level-13 sentinel.
  const level12 = levels.get(MAX_REPEAT_STEPS);
  const level13 = levels.get(sentinelLevel);
  if (level12 && level13) {
    collapseShiftedMaxWindows(level12, level13, tokenList);
  }

  // Collect maximal sequences up to MAX_REPEAT_STEPS that have >= 1 identifying step.
  const candidates: Array<{
    key: string;
    stat: LightCandidate;
    score: number;
    steps: string[];
    sortKey: string;
  }> = [];

  for (let len = MIN_REPEAT_STEPS; len <= MAX_REPEAT_STEPS; len++) {
    const level = levels.get(len);
    if (!level) continue;
    for (const [key, stat] of level) {
      if (!stat.maximal) continue;
      if (!stat.tokens.some((id) => tokenList[id].hasIdentifier)) continue;
      const steps = stat.tokens.map((id) => {
        const meta = tokenList[id];
        return meta.anonymous ? `${meta.token} (anonymous)` : meta.token;
      });
      candidates.push({
        key,
        stat,
        score: stat.support * stat.tokens.length,
        steps,
        sortKey: steps.join('\0'),
      });
    }
  }

  candidates.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (b.stat.support !== a.stat.support) return b.stat.support - a.stat.support;
    if (b.stat.tokens.length !== a.stat.tokens.length) {
      return b.stat.tokens.length - a.stat.tokens.length;
    }
    return a.sortKey.localeCompare(b.sortKey);
  });

  const winners = candidates.slice(0, MAX_INSIGHTS_ITEMS);
  onMetrics?.({
    peakCountingKeys,
    peakRichCandidates,
    pass2Targets: winners.length,
  });

  if (winners.length === 0) {
    return { repeats: [], winnerTokenIds: [] };
  }

  // Pass 2: gather panes and up to 5 session examples ONLY for the winning <= 20 sequences.
  interface WinnerAcc {
    panes: Set<string>;
    examples: Map<number, RepeatExample>;
  }
  const winnersByLength = new Map<number, Map<string, WinnerAcc>>();
  const winnerAccs: WinnerAcc[] = [];

  for (const w of winners) {
    const acc: WinnerAcc = {
      panes: new Set<string>(),
      examples: new Map<number, RepeatExample>(),
    };
    winnerAccs.push(acc);
    const len = w.stat.tokens.length;
    let byKey = winnersByLength.get(len);
    if (!byKey) {
      byKey = new Map<string, WinnerAcc>();
      winnersByLength.set(len, byKey);
    }
    byKey.set(w.key, acc);
  }

  const targetLengths = [...winnersByLength.keys()];
  for (const ep of usable) {
    const epLen = ep.tokens.length;
    for (const len of targetLengths) {
      if (epLen < len) continue;
      const byKey = winnersByLength.get(len)!;
      const maxStart = epLen - len;
      for (let i = 0; i <= maxStart; i++) {
        const key = sequenceKey(ep.tokens, i, len);
        const acc = byKey.get(key);
        if (!acc) continue;
        if (ep.pane) acc.panes.add(ep.pane);
        if (!acc.examples.has(ep.sessionId) && acc.examples.size < MAX_EXAMPLES_PER_ITEM) {
          acc.examples.set(ep.sessionId, {
            session_key: sessionKeys[ep.sessionId],
            pane: ep.pane,
            first_ts: new Date(ep.timestamps[i]).toISOString(),
            last_ts: new Date(ep.timestamps[i + len - 1]).toISOString(),
          });
        }
      }
    }
  }

  const repeats: RepeatSequence[] = [];
  const winnerTokenIds: number[][] = [];
  for (let i = 0; i < winners.length; i++) {
    const w = winners[i];
    const acc = winnerAccs[i];
    const entry: RepeatSequence = {
      score: w.score,
      length: w.stat.tokens.length,
      support: w.stat.support,
      panes: [...acc.panes].sort(),
      steps: w.steps,
      examples: [...acc.examples.values()],
    };
    if (w.stat.longerThanMax) {
      entry.longer_than_max = true;
    }
    repeats.push(entry);
    winnerTokenIds.push(w.stat.tokens);
  }

  return { repeats, winnerTokenIds };
}

function combineUnique(lists: Array<string[] | undefined>): string[] {
  const seen = new Set<string>();
  for (const list of lists) {
    if (!list) continue;
    for (const name of list) seen.add(name);
  }
  return [...seen].sort();
}

function attachCoverageHints(
  repeats: RepeatSequence[],
  winnerTokenIds: readonly number[][],
  tokenList: readonly TokenMeta[],
  coverage: RegistryCoverageMaps,
): void {
  if (
    coverage.exactNavMap.size === 0 &&
    coverage.fallbackHostPathMap.size === 0 &&
    coverage.pathOnlyMap.size === 0
  ) {
    return;
  }

  for (let idx = 0; idx < repeats.length; idx++) {
    const repeat = repeats[idx];
    const tokenIds = winnerTokenIds[idx];
    let navMeta: TokenMeta | null = null;
    let firstHostMeta: TokenMeta | null = null;

    for (const id of tokenIds) {
      const meta = tokenList[id];
      if (!meta || !meta.host || !meta.path) continue;
      if (!firstHostMeta) firstHostMeta = meta;
      if (meta.tool === CORE_TOOL_NAMES.BROWSER.NAVIGATE && !navMeta) {
        navMeta = meta;
        break;
      }
    }

    if (navMeta && navMeta.host && navMeta.path) {
      const hostPathKey = `${navMeta.host}\0${navMeta.path}`;
      const exactMatches = coverage.exactNavMap.get(hostPathKey);
      if (exactMatches && exactMatches.length > 0) {
        repeat.covered_by = exactMatches;
        repeat.coverage_hint = `maybe covered by ${exactMatches.join(', ')}`;
        continue;
      }
      const fallbackMatches = combineUnique([
        coverage.fallbackHostPathMap.get(hostPathKey),
        coverage.pathOnlyMap.get(navMeta.path),
      ]);
      if (fallbackMatches.length > 0) {
        repeat.covered_by = fallbackMatches;
        repeat.coverage_hint = `maybe covered by ${fallbackMatches.join(', ')} (path only)`;
      }
      continue;
    }

    if (firstHostMeta && firstHostMeta.host && firstHostMeta.path) {
      const hostPathKey = `${firstHostMeta.host}\0${firstHostMeta.path}`;
      const matches = combineUnique([
        coverage.exactNavMap.get(hostPathKey),
        coverage.fallbackHostPathMap.get(hostPathKey),
        coverage.pathOnlyMap.get(firstHostMeta.path),
      ]);
      if (matches.length > 0) {
        repeat.covered_by = matches;
        repeat.coverage_hint = `maybe covered by ${matches.join(', ')} (path only)`;
      }
    }
  }
}

export async function analyzeActionLog(
  options: AnalyzeActionLogOptions = {},
): Promise<ActionInsightsReport> {
  const dir = options.dir ? path.resolve(options.dir) : defaultActionLogDir();
  const days =
    typeof options.days === 'number' && Number.isFinite(options.days) && options.days >= 1
      ? Math.floor(options.days)
      : DEFAULT_INSIGHTS_DAYS;
  const maxActionSteps =
    typeof options.maxActionSteps === 'number' &&
    Number.isFinite(options.maxActionSteps) &&
    options.maxActionSteps >= 1
      ? Math.floor(options.maxActionSteps)
      : DEFAULT_MAX_ACTION_STEPS;

  const now = options.now ?? new Date();
  const todayUtcMs = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const fromUtcMs = todayUtcMs - (days - 1) * DAY_MS;
  const window = {
    from: utcDayKey(new Date(fromUtcMs)),
    to: utcDayKey(new Date(todayUtcMs)),
  };

  const stats: ActionInsightsStats = {
    files_read: 0,
    skipped_files: 0,
    lines_read: 0,
    bad_lines: 0,
    marker_lines: 0,
    events: 0,
    action_events: 0,
    error_events: 0,
    episodes: 0,
    dropped_days: 0,
    budget_exceeded: false,
  };

  let entries: string[];
  try {
    entries = await fs.promises.readdir(dir);
  } catch (err: any) {
    if (err?.code === 'ENOENT') {
      options.onMetrics?.({ peakCountingKeys: 0, peakRichCandidates: 0, pass2Targets: 0 });
      return {
        v: ACTION_INSIGHTS_VERSION,
        exists: false,
        days,
        window,
        stats,
        repeats: [],
        stuck_points: [],
        retry_loops: [],
      };
    }
    throw err;
  }

  const dayFiles: Array<{ file: string; utcMs: number }> = [];
  for (const name of entries) {
    const utcMs = parseUtcDayMs(name);
    if (utcMs === null) continue;
    const ageDays = (todayUtcMs - utcMs) / DAY_MS;
    if (ageDays >= 0 && ageDays < days) {
      dayFiles.push({ file: path.join(dir, name), utcMs });
    }
  }
  dayFiles.sort((a, b) => a.utcMs - b.utcMs);

  const tokenIdByText = new Map<string, number>();
  const tokenList: TokenMeta[] = [];
  const internToken = (record: ParsedLogLine): number => {
    const token = buildStepToken(record);
    const existing = tokenIdByText.get(token);
    if (existing !== undefined) return existing;
    const id = tokenList.length;
    const cls = classifyStep(record);
    tokenIdByText.set(token, id);
    tokenList.push({
      token,
      tool: record.tool,
      host: record.host,
      path: record.path,
      hasIdentifier: cls.hasIdentifier,
      anonymous: cls.anonymous,
    });
    return id;
  };

  const sessionIdByKey = new Map<string, number>();
  const sessionKeys: string[] = [];
  const internSession = (sessionKey: string): number => {
    const existing = sessionIdByKey.get(sessionKey);
    if (existing !== undefined) return existing;
    const id = sessionKeys.length;
    sessionIdByKey.set(sessionKey, id);
    sessionKeys.push(sessionKey);
    return id;
  };

  const sessions = new Map<number, SessionState>();
  const episodes: Episode[] = [];
  const stuckGroups = new Map<string, StuckGroup>();
  const retryAgg = new Map<number, RetryAggregate>();
  const droppedDaySet = new Set<number>();
  let bufferedActionSteps = 0;

  const dropOldestDay = (currentDayUtcMs: number): boolean => {
    let minDay = Infinity;
    for (const ep of episodes) {
      if (ep.dayUtcMs < currentDayUtcMs && ep.dayUtcMs < minDay) {
        minDay = ep.dayUtcMs;
      }
    }
    for (const state of sessions.values()) {
      if (
        state.episode.tokens.length > 0 &&
        state.episode.dayUtcMs < currentDayUtcMs &&
        state.episode.dayUtcMs < minDay
      ) {
        minDay = state.episode.dayUtcMs;
      }
    }
    if (!Number.isFinite(minDay)) return false;

    let writeIdx = 0;
    for (let i = 0; i < episodes.length; i++) {
      const ep = episodes[i];
      if (ep.dayUtcMs === minDay) {
        bufferedActionSteps -= ep.tokens.length;
      } else {
        episodes[writeIdx++] = ep;
      }
    }
    episodes.length = writeIdx;

    for (const state of sessions.values()) {
      if (state.episode.dayUtcMs === minDay && state.episode.tokens.length > 0) {
        bufferedActionSteps -= state.episode.tokens.length;
        state.episode.tokens = [];
        state.episode.timestamps = [];
        state.episode.dayUtcMs = currentDayUtcMs;
      }
    }

    droppedDaySet.add(minDay);
    stats.budget_exceeded = true;
    stats.dropped_days = droppedDaySet.size;
    return true;
  };

  const enforceBudget = (currentDayUtcMs: number): boolean => {
    while (bufferedActionSteps > maxActionSteps) {
      if (!dropOldestDay(currentDayUtcMs)) {
        return false;
      }
    }
    return true;
  };

  const flushBurst = (
    sessionId: number,
    pane: string | null,
    tokenId: number,
    run: RetryRun,
  ): void => {
    let agg = retryAgg.get(tokenId);
    if (!agg) {
      agg = {
        tokenId,
        loops: 0,
        errorLoops: 0,
        totalCalls: 0,
        sessions: new Set<number>(),
        panes: new Set<string>(),
        examples: [],
      };
      retryAgg.set(tokenId, agg);
    }
    const hasError = run.errorCalls > 0;
    agg.loops += 1;
    if (hasError) agg.errorLoops += 1;
    agg.totalCalls += run.calls;
    agg.sessions.add(sessionId);
    if (pane) agg.panes.add(pane);

    const ex: RetryLoopExample = {
      session_key: sessionKeys[sessionId],
      pane,
      calls: run.calls,
      has_error: hasError,
      first_ts: new Date(run.startTs).toISOString(),
      last_ts: new Date(run.lastTs).toISOString(),
    };
    if (agg.examples.length < MAX_EXAMPLES_PER_ITEM) {
      agg.examples.push(ex);
    } else if (hasError) {
      for (let i = agg.examples.length - 1; i >= 0; i--) {
        if (!agg.examples[i].has_error) {
          agg.examples[i] = ex;
          break;
        }
      }
    }
  };

  const closeEpisode = (state: SessionState): void => {
    stats.episodes += 1;
    if (state.episode.tokens.length >= MIN_REPEAT_STEPS) {
      episodes.push(state.episode);
    } else {
      bufferedActionSteps -= state.episode.tokens.length;
    }
  };

  const closeRetries = (state: SessionState): void => {
    for (const [tokenId, run] of state.retries) {
      if (run.calls >= MIN_RETRY_COUNT) {
        flushBurst(state.sessionId, state.pane, tokenId, run);
      }
    }
    state.retries.clear();
  };

  const openStream = options.createReadStream ?? fs.createReadStream;
  for (const dayFile of dayFiles) {
    // Evict stale sessions before opening the next day file to bound session map growth.
    for (const [sid, state] of sessions) {
      if (state.lastTs + SESSION_SPLIT_GAP_MS < dayFile.utcMs) {
        closeEpisode(state);
        closeRetries(state);
        sessions.delete(sid);
      }
    }

    let dayActionCapped = false;
    let stream: ReturnType<typeof openStream> | null = null;
    let rl: readline.Interface | null = null;
    let streamError: unknown = null;
    let fileErrored = false;

    try {
      stream = openStream(dayFile.file, { encoding: 'utf8' });
      stream.on('error', (err) => {
        streamError = err;
        rl?.close();
      });
      rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
      rl.on('error', (err) => {
        if (!streamError) streamError = err;
        rl?.close();
      });

      for await (const rawLine of rl) {
        stats.lines_read += 1;
        const parsed = parseLogLine(rawLine);
        if (parsed.kind === 'empty') continue;
        if (parsed.kind === 'bad') {
          stats.bad_lines += 1;
          continue;
        }
        if (parsed.kind === 'marker') {
          stats.marker_lines += 1;
          continue;
        }
        if (parsed.kind !== 'record') continue;

        const rec = parsed.value;
        stats.events += 1;
        const tokenId = internToken(rec);
        const sessionId = internSession(rec.sessionKey);

        let state = sessions.get(sessionId);
        if (!state) {
          state = {
            sessionId,
            pane: rec.pane,
            lastTs: rec.tsMs,
            episode: {
              sessionId,
              pane: rec.pane,
              dayUtcMs: dayFile.utcMs,
              tokens: [],
              timestamps: [],
            },
            retries: new Map<number, RetryRun>(),
          };
          sessions.set(sessionId, state);
        } else if (rec.tsMs - state.lastTs > SESSION_SPLIT_GAP_MS) {
          closeEpisode(state);
          closeRetries(state);
          state.pane = rec.pane ?? state.pane;
          state.episode = {
            sessionId,
            pane: state.pane,
            dayUtcMs: dayFile.utcMs,
            tokens: [],
            timestamps: [],
          };
        } else if (!state.pane && rec.pane) {
          state.pane = rec.pane;
          state.episode.pane = rec.pane;
        }
        if (rec.tsMs > state.lastTs) state.lastTs = rec.tsMs;

        const isAction = isActionSequenceTool(rec.tool);
        const isError = rec.outcome === 'error';

        // Retry bursts track only action tools or error outcomes (gap <= 60s, span <= 10m).
        if (isAction || isError) {
          const prev = state.retries.get(tokenId);
          if (
            prev &&
            rec.tsMs >= prev.startTs &&
            rec.tsMs - prev.lastTs <= RETRY_MAX_GAP_MS &&
            rec.tsMs - prev.startTs <= RETRY_MAX_SPAN_MS
          ) {
            prev.lastTs = Math.max(prev.lastTs, rec.tsMs);
            prev.calls += 1;
            if (isError) prev.errorCalls += 1;
          } else {
            if (prev && prev.calls >= MIN_RETRY_COUNT) {
              flushBurst(sessionId, state.pane, tokenId, prev);
            }
            state.retries.set(tokenId, {
              startTs: rec.tsMs,
              lastTs: rec.tsMs,
              calls: 1,
              errorCalls: isError ? 1 : 0,
            });
          }
        }

        if (isError) {
          stats.error_events += 1;
          const stuckKey = `${rec.host ?? ''}\0${rec.path ?? ''}\0${rec.tool}\0${rec.errorCode ?? ''}`;
          let group = stuckGroups.get(stuckKey);
          if (!group) {
            group = {
              host: rec.host,
              path: rec.path,
              tool: rec.tool,
              error_code: rec.errorCode,
              count: 0,
              sessions: new Set<number>(),
              panes: new Set<string>(),
              firstMs: rec.tsMs,
              lastMs: rec.tsMs,
              examples: new Map<number, StuckExample>(),
            };
            stuckGroups.set(stuckKey, group);
          }
          group.count += 1;
          group.sessions.add(sessionId);
          if (rec.pane) group.panes.add(rec.pane);
          if (rec.tsMs < group.firstMs) group.firstMs = rec.tsMs;
          if (rec.tsMs > group.lastMs) group.lastMs = rec.tsMs;
          if (!group.examples.has(sessionId) && group.examples.size < MAX_EXAMPLES_PER_ITEM) {
            group.examples.set(sessionId, {
              session_key: rec.sessionKey,
              pane: rec.pane,
              ts: rec.tsIso,
            });
          }
          continue;
        }

        if (isAction) {
          stats.action_events += 1;
          if (!dayActionCapped) {
            const tokens = state.episode.tokens;
            if (tokens.length === 0 || tokens[tokens.length - 1] !== tokenId) {
              if (tokens.length === 0) state.episode.dayUtcMs = dayFile.utcMs;
              tokens.push(tokenId);
              state.episode.timestamps.push(rec.tsMs);
              bufferedActionSteps += 1;
              if (!enforceBudget(dayFile.utcMs)) {
                tokens.pop();
                state.episode.timestamps.pop();
                bufferedActionSteps -= 1;
                stats.budget_exceeded = true;
                dayActionCapped = true;
              }
            }
          }
        }
      }

      if (streamError) {
        throw streamError;
      }
      enforceBudget(dayFile.utcMs);
    } catch {
      fileErrored = true;
      stats.skipped_files += 1;
    } finally {
      rl?.close();
      if (stream && !stream.closed) {
        await new Promise<void>((resolve) => {
          stream!.once('close', () => resolve());
          stream!.once('error', () => resolve());
          stream!.destroy();
        });
      }
    }

    if (!fileErrored) {
      stats.files_read += 1;
    }
  }

  for (const state of sessions.values()) {
    closeEpisode(state);
    closeRetries(state);
  }
  sessions.clear();

  const { repeats, winnerTokenIds } = mineMaximalRepeats(
    episodes,
    tokenList,
    sessionKeys,
    options.onMetrics,
  );
  attachCoverageHints(
    repeats,
    winnerTokenIds,
    tokenList,
    buildRegistryCoverageMap(options.registry),
  );

  const stuckPoints: StuckPoint[] = [];
  for (const group of stuckGroups.values()) {
    if (group.count < MIN_STUCK_ERRORS) continue;
    stuckPoints.push({
      host: group.host,
      path: group.path,
      tool: group.tool,
      error_code: group.error_code,
      count: group.count,
      sessions: group.sessions.size,
      panes: [...group.panes].sort(),
      first_ts: new Date(group.firstMs).toISOString(),
      last_ts: new Date(group.lastMs).toISOString(),
      examples: [...group.examples.values()],
    });
  }
  stuckPoints.sort((a, b) => {
    if (b.count !== a.count) return b.count - a.count;
    if (b.sessions !== a.sessions) return b.sessions - a.sessions;
    return b.last_ts.localeCompare(a.last_ts);
  });

  const retryLoops: RetryLoop[] = [];
  for (const agg of retryAgg.values()) {
    const meta = tokenList[agg.tokenId];
    retryLoops.push({
      token: meta.token,
      tool: meta.tool,
      host: meta.host,
      path: meta.path,
      loops: agg.loops,
      error_loops: agg.errorLoops,
      has_error: agg.errorLoops > 0,
      total_calls: agg.totalCalls,
      sessions: agg.sessions.size,
      panes: [...agg.panes].sort(),
      examples: agg.examples,
    });
  }
  retryLoops.sort((a, b) => {
    const errDiff = Number(b.has_error) - Number(a.has_error);
    if (errDiff !== 0) return errDiff;
    if (b.error_loops !== a.error_loops) return b.error_loops - a.error_loops;
    if (b.loops !== a.loops) return b.loops - a.loops;
    if (b.sessions !== a.sessions) return b.sessions - a.sessions;
    if (b.total_calls !== a.total_calls) return b.total_calls - a.total_calls;
    return a.token.localeCompare(b.token);
  });

  return {
    v: ACTION_INSIGHTS_VERSION,
    exists: true,
    days,
    window,
    stats,
    repeats,
    stuck_points: stuckPoints.slice(0, MAX_INSIGHTS_ITEMS),
    retry_loops: retryLoops.slice(0, MAX_INSIGHTS_ITEMS),
  };
}

function stripControlChars(text: string): string {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) continue;
    out += text[i];
  }
  return out;
}

export function formatInsightsText(report: ActionInsightsReport): string {
  if (!report.exists) return 'no action log yet';

  const skippedSuffix =
    report.stats.skipped_files > 0 ? `, ${report.stats.skipped_files} skipped` : '';
  const lines: string[] = [
    `Action log insights (${report.window.from} .. ${report.window.to}, ${report.days}d)`,
    `Scanned ${report.stats.files_read} file(s)${skippedSuffix}, ${report.stats.events} event(s) ` +
      `(${report.stats.action_events} action, ${report.stats.error_events} error, ` +
      `${report.stats.episodes} episode(s), ${report.stats.bad_lines} bad, ` +
      `${report.stats.marker_lines} marker)`,
  ];

  if (report.stats.budget_exceeded) {
    lines.push(
      `Note: action step budget exceeded, dropped ${report.stats.dropped_days} oldest day(s).`,
    );
  }

  lines.push('', 'Repeats:');
  if (report.repeats.length === 0) {
    lines.push('  (none)');
  } else {
    report.repeats.forEach((rep, idx) => {
      const panesText = rep.panes.length > 0 ? rep.panes.join(', ') : '-';
      const lenLabel = `${rep.length}${rep.longer_than_max ? '+' : ''} steps`;
      lines.push(
        `  ${idx + 1}. score=${rep.score} (${rep.support} sessions, ${lenLabel}, panes: ${panesText})`,
      );
      if (rep.coverage_hint) {
        lines.push(`     ${rep.coverage_hint}`);
      }
      rep.steps.forEach((step, stepIdx) => {
        lines.push(`     ${stepIdx + 1}) ${step}`);
      });
      const exText = rep.examples
        .map((ex) => `${ex.session_key}${ex.pane ? `@${ex.pane}` : ''} (${ex.first_ts})`)
        .join('; ');
      lines.push(`     examples: ${exText}`);
    });
  }

  lines.push('', 'Stuck points:');
  if (report.stuck_points.length === 0) {
    lines.push('  (none)');
  } else {
    report.stuck_points.forEach((sp, idx) => {
      const loc = sp.host ? `${sp.host}${sp.path || '/'}` : '-';
      const err = sp.error_code ?? 'ToolError';
      const panesText = sp.panes.length > 0 ? sp.panes.join(', ') : '-';
      lines.push(
        `  ${idx + 1}. ${sp.tool} ${loc} [${err}] count=${sp.count} sessions=${sp.sessions} ` +
          `panes=${panesText} (${sp.first_ts} .. ${sp.last_ts})`,
      );
      const exText = sp.examples
        .map((ex) => `${ex.session_key}${ex.pane ? `@${ex.pane}` : ''} (${ex.ts})`)
        .join('; ');
      lines.push(`     examples: ${exText}`);
    });
  }

  lines.push('', 'Retry loops:');
  if (report.retry_loops.length === 0) {
    lines.push('  (none)');
  } else {
    report.retry_loops.forEach((rl, idx) => {
      const panesText = rl.panes.length > 0 ? rl.panes.join(', ') : '-';
      const errTag = rl.has_error ? ' [has error]' : '';
      const errLoops = rl.error_loops > 0 ? ` (${rl.error_loops} with error)` : '';
      lines.push(
        `  ${idx + 1}. ${rl.token}${errTag} | loops=${rl.loops}${errLoops} calls=${rl.total_calls} ` +
          `sessions=${rl.sessions} panes=${panesText}`,
      );
      const exText = rl.examples
        .map(
          (ex) =>
            `${ex.session_key}${ex.pane ? `@${ex.pane}` : ''} (${ex.calls}x${ex.has_error ? ', error' : ''}, ${ex.first_ts} .. ${ex.last_ts})`,
        )
        .join('; ');
      lines.push(`     examples: ${exText}`);
    });
  }

  return lines.map(stripControlChars).join('\n');
}
