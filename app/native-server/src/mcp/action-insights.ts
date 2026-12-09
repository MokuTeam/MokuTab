/**
 * Read-only streaming analyzer for `<state dir>/action-log/YYYY-MM-DD.jsonl`.
 *
 * Reads at most one day file at a time (line by line via readline) and reports:
 * - repeated contiguous action sequences across distinct sessions (with saved-function
 *   coverage hints from the function registry),
 * - error stuck points grouped by host + path + tool + error_code,
 * - per-session retry loops where the same step repeats rapidly within 2 minutes.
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
export const RETRY_LOOP_WINDOW_MS = 2 * 60 * 1000;
export const MIN_RETRY_COUNT = 3;
export const MAX_INSIGHTS_ITEMS = 20;
export const MAX_EXAMPLES_PER_ITEM = 5;

const DAY_MS = 24 * 60 * 60 * 1000;
const DAY_FILE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})\.jsonl$/;

export interface RepeatExample {
  session_key: string;
  pane: string | null;
  first_ts: string;
  last_ts: string;
}

export interface RepeatSequence {
  score: number;
  length: number;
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
  first_ts: string;
  last_ts: string;
}

export interface RetryLoop {
  token: string;
  tool: string;
  host: string | null;
  path: string | null;
  loops: number;
  total_calls: number;
  sessions: number;
  panes: string[];
  examples: RetryLoopExample[];
}

export interface ActionInsightsStats {
  files_read: number;
  lines_read: number;
  bad_lines: number;
  marker_lines: number;
  events: number;
  action_events: number;
  error_events: number;
  episodes: number;
}

export interface ActionInsightsReport {
  v: 1;
  exists: boolean;
  dir: string;
  days: number;
  window: { from: string; to: string };
  stats: ActionInsightsStats;
  repeats: RepeatSequence[];
  stuck_points: StuckPoint[];
  retry_loops: RetryLoop[];
}

export interface AnalyzeActionLogOptions {
  dir?: string;
  days?: number;
  now?: Date;
  registry?: Pick<FnRegistry, 'list'> | null;
  createReadStream?: typeof fs.createReadStream;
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
}

interface Episode {
  sessionKey: string;
  pane: string | null;
  tokens: number[];
  timestamps: number[];
}

interface RetryTracker {
  window: number[];
  activeBurst: { startTs: number; endTs: number; calls: number } | null;
}

interface SessionState {
  pane: string | null;
  lastTs: number;
  episode: Episode;
  retries: Map<number, RetryTracker>;
}

interface CandidateStat {
  tokens: number[];
  sessions: Set<string>;
  panes: Set<string>;
  examples: Map<string, RepeatExample>;
  maximal: boolean;
}

interface StuckGroup {
  host: string | null;
  path: string | null;
  tool: string;
  error_code: string | null;
  count: number;
  sessions: Set<string>;
  panes: Set<string>;
  firstMs: number;
  lastMs: number;
  examples: Map<string, StuckExample>;
}

interface RetryAggregate {
  tokenId: number;
  loops: number;
  totalCalls: number;
  sessions: Set<string>;
  panes: Set<string>;
  examples: RetryLoopExample[];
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

function isRedactedObj(value: unknown): boolean {
  return isRecord(value) && value.redacted === true;
}

function compactSpace(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/**
 * Deterministic short token for a log record. Unifies calls that differ only in
 * redacted values (lengths) or templated `:id` path segments.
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
    const fnName = typeof step?.fn === 'string' && step.fn ? step.fn : 'unknown';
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
    const sha =
      typeof step?.code_sha256 === 'string' && step.code_sha256 ? step.code_sha256 : 'none';
    return compactSpace(`${tool} ${loc} sha=${sha}`);
  }

  if (tool === CORE_TOOL_NAMES.BROWSER.CLICK) {
    const parts = [tool, loc];
    if (typeof args?.selector === 'string' && args.selector) parts.push(args.selector);
    if (args?.double === true) parts.push('double');
    if (typeof args?.button === 'string' && args.button !== 'left')
      parts.push(`button=${args.button}`);
    return compactSpace(parts.join(' '));
  }

  if (tool === CORE_TOOL_NAMES.BROWSER.FILL) {
    const parts = [tool, loc];
    if (typeof args?.selector === 'string' && args.selector) parts.push(args.selector);
    parts.push('value=redacted');
    return compactSpace(parts.join(' '));
  }

  if (tool === CORE_TOOL_NAMES.BROWSER.KEYBOARD) {
    const parts = [tool, loc];
    if (typeof args?.selector === 'string' && args.selector) parts.push(args.selector);
    if (typeof args?.keys === 'string' && args.keys) parts.push(`keys=${args.keys}`);
    else parts.push('keys=redacted');
    return compactSpace(parts.join(' '));
  }

  if (tool === CORE_TOOL_NAMES.BROWSER.COMPUTER) {
    const action = typeof args?.action === 'string' ? args.action : 'redacted';
    const parts = [tool, loc, action];
    if (typeof args?.selector === 'string' && args.selector) parts.push(args.selector);
    if (action === 'key') {
      if (typeof args?.text === 'string' && args.text) parts.push(`key=${args.text}`);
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
    if (typeof args?.cssScope === 'string' && args.cssScope) parts.push(`scope=${args.cssScope}`);
    if (args?.regex === true) parts.push('regex');
    return compactSpace(parts.join(' '));
  }

  if (tool === CORE_TOOL_NAMES.BROWSER.SNAPSHOT_WAIT_FOR) {
    const parts = [tool, loc];
    if (typeof args?.role === 'string' && args.role) parts.push(`role=${args.role}`);
    if (args?.text !== undefined) parts.push('text=redacted');
    return compactSpace(parts.join(' '));
  }

  if (tool === CORE_TOOL_NAMES.BROWSER.FIND_ELEMENTS) {
    const parts = [tool, loc];
    if (typeof args?.selector === 'string' && args.selector) parts.push(args.selector);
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
          (k) => item[k] !== undefined && (isRedactedObj(item[k]) || item[k] !== null),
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

function fnFirstNavigateTarget(def: FnDefinition): { host: string; path: string } | null {
  const navStep = Array.isArray(def.steps)
    ? def.steps.find((s) => s?.type === 'navigate' && typeof s.url === 'string')
    : undefined;
  const rawUrl = navStep?.url ?? def.target?.url;
  if (typeof rawUrl !== 'string' || !rawUrl) return null;
  // Replace `{...}` placeholders so templateUrl turns `/orders/{args.id}` into `/orders/:id`.
  const substituted = rawUrl.replace(/\{[^}]+\}/g, '0');
  const templated = templateUrl(substituted);
  if (!templated) return null;
  return { host: templated.host, path: templated.path };
}

function buildRegistryCoverageMap(
  registry: Pick<FnRegistry, 'list'> | null | undefined,
): Map<string, string[]> {
  const map = new Map<string, string[]>();
  if (registry === null) return map;
  try {
    const reader = registry ?? new FnRegistry();
    const entries: RegistryEntry[] = reader.list();
    for (const entry of entries) {
      if (entry.error || !entry.definition) continue;
      const def = entry.definition as FnDefinition;
      if (!Array.isArray(def.steps) || !def.target) continue;
      const target = fnFirstNavigateTarget(def);
      if (!target) continue;
      const key = `${target.host}\0${target.path}`;
      const list = map.get(key) ?? [];
      if (!list.includes(entry.name)) list.push(entry.name);
      map.set(key, list);
    }
    for (const list of map.values()) {
      list.sort();
    }
  } catch {
    // Unreadable registry must never block action insights.
  }
  return map;
}

function sequenceKey(tokens: readonly number[], start = 0, len = tokens.length): string {
  let out = String(tokens[start]);
  for (let i = 1; i < len; i++) {
    out += `\0${tokens[start + i]}`;
  }
  return out;
}

function mineMaximalRepeats(
  episodes: readonly Episode[],
  tokenList: readonly TokenMeta[],
): RepeatSequence[] {
  const usable = episodes.filter((ep) => ep.tokens.length >= MIN_REPEAT_STEPS);
  if (usable.length === 0) return [];

  const levels = new Map<number, Map<string, CandidateStat>>();
  // Track starting indices in each episode whose (L-1) prefix was frequent.
  let activePositions = new Map<Episode, number[]>();

  // Level L = MIN_REPEAT_STEPS (3)
  const level3 = new Map<string, CandidateStat>();
  for (const ep of usable) {
    const maxStart = ep.tokens.length - MIN_REPEAT_STEPS;
    const epPositions: number[] = [];
    for (let i = 0; i <= maxStart; i++) {
      const key = sequenceKey(ep.tokens, i, MIN_REPEAT_STEPS);
      let stat = level3.get(key);
      if (!stat) {
        stat = {
          tokens: ep.tokens.slice(i, i + MIN_REPEAT_STEPS),
          sessions: new Set<string>(),
          panes: new Set<string>(),
          examples: new Map<string, RepeatExample>(),
          maximal: true,
        };
        level3.set(key, stat);
      }
      stat.sessions.add(ep.sessionKey);
      if (ep.pane) stat.panes.add(ep.pane);
      if (!stat.examples.has(ep.sessionKey) && stat.examples.size < MAX_EXAMPLES_PER_ITEM) {
        stat.examples.set(ep.sessionKey, {
          session_key: ep.sessionKey,
          pane: ep.pane,
          first_ts: new Date(ep.timestamps[i]).toISOString(),
          last_ts: new Date(ep.timestamps[i + MIN_REPEAT_STEPS - 1]).toISOString(),
        });
      }
      epPositions.push(i);
    }
    if (epPositions.length > 0) activePositions.set(ep, epPositions);
  }

  for (const [key, stat] of level3) {
    if (stat.sessions.size < MIN_REPEAT_SESSIONS) level3.delete(key);
  }
  if (level3.size === 0) return [];
  levels.set(MIN_REPEAT_STEPS, level3);

  // Prune starting positions whose 3-gram was not frequent.
  for (const [ep, positions] of activePositions) {
    const kept = positions.filter((i) => level3.has(sequenceKey(ep.tokens, i, MIN_REPEAT_STEPS)));
    if (kept.length > 0) activePositions.set(ep, kept);
    else activePositions.delete(ep);
  }

  // Extend level by level up to MAX_REPEAT_STEPS (12)
  for (let len = MIN_REPEAT_STEPS + 1; len <= MAX_REPEAT_STEPS; len++) {
    const nextLevel = new Map<string, CandidateStat>();
    const nextPositions = new Map<Episode, number[]>();

    for (const [ep, positions] of activePositions) {
      const epNext: number[] = [];
      for (const i of positions) {
        if (i + len > ep.tokens.length) continue;
        const key = sequenceKey(ep.tokens, i, len);
        let stat = nextLevel.get(key);
        if (!stat) {
          stat = {
            tokens: ep.tokens.slice(i, i + len),
            sessions: new Set<string>(),
            panes: new Set<string>(),
            examples: new Map<string, RepeatExample>(),
            maximal: true,
          };
          nextLevel.set(key, stat);
        }
        stat.sessions.add(ep.sessionKey);
        if (ep.pane) stat.panes.add(ep.pane);
        if (!stat.examples.has(ep.sessionKey) && stat.examples.size < MAX_EXAMPLES_PER_ITEM) {
          stat.examples.set(ep.sessionKey, {
            session_key: ep.sessionKey,
            pane: ep.pane,
            first_ts: new Date(ep.timestamps[i]).toISOString(),
            last_ts: new Date(ep.timestamps[i + len - 1]).toISOString(),
          });
        }
        epNext.push(i);
      }
      if (epNext.length > 0) nextPositions.set(ep, epNext);
    }

    for (const [key, stat] of nextLevel) {
      if (stat.sessions.size < MIN_REPEAT_SESSIONS) nextLevel.delete(key);
    }
    if (nextLevel.size === 0) break;
    levels.set(len, nextLevel);

    for (const [ep, positions] of nextPositions) {
      const kept = positions.filter((i) => nextLevel.has(sequenceKey(ep.tokens, i, len)));
      if (kept.length > 0) nextPositions.set(ep, kept);
      else nextPositions.delete(ep);
    }
    activePositions = nextPositions;
    if (activePositions.size === 0) break;
  }

  // Exact maximality filter: drop a sequence when a supersequence (+1 step left or right)
  // has the exact same support.
  for (let len = MIN_REPEAT_STEPS + 1; len <= MAX_REPEAT_STEPS; len++) {
    const level = levels.get(len);
    const prevLevel = levels.get(len - 1);
    if (!level || !prevLevel) break;
    for (const stat of level.values()) {
      const prefix = prevLevel.get(sequenceKey(stat.tokens, 0, len - 1));
      if (prefix && prefix.sessions.size === stat.sessions.size) {
        prefix.maximal = false;
      }
      const suffix = prevLevel.get(sequenceKey(stat.tokens, 1, len - 1));
      if (suffix && suffix.sessions.size === stat.sessions.size) {
        suffix.maximal = false;
      }
    }
  }

  const repeats: RepeatSequence[] = [];
  for (const level of levels.values()) {
    for (const stat of level.values()) {
      if (!stat.maximal) continue;
      const support = stat.sessions.size;
      const length = stat.tokens.length;
      repeats.push({
        score: support * length,
        length,
        support,
        panes: [...stat.panes].sort(),
        steps: stat.tokens.map((id) => tokenList[id].token),
        examples: [...stat.examples.values()],
      });
    }
  }

  repeats.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (b.support !== a.support) return b.support - a.support;
    if (b.length !== a.length) return b.length - a.length;
    return a.steps.join('\0').localeCompare(b.steps.join('\0'));
  });

  return repeats.slice(0, MAX_INSIGHTS_ITEMS);
}

function attachCoverageHints(
  repeats: RepeatSequence[],
  tokenIdByText: ReadonlyMap<string, number>,
  tokenList: readonly TokenMeta[],
  coverageMap: ReadonlyMap<string, string[]>,
): void {
  if (coverageMap.size === 0) return;
  for (const repeat of repeats) {
    let navMeta: TokenMeta | null = null;
    let firstHostMeta: TokenMeta | null = null;
    for (const stepText of repeat.steps) {
      const id = tokenIdByText.get(stepText);
      if (id === undefined) continue;
      const meta = tokenList[id];
      if (!meta.host || !meta.path) continue;
      if (!firstHostMeta) firstHostMeta = meta;
      if (meta.tool === CORE_TOOL_NAMES.BROWSER.NAVIGATE && !navMeta) {
        navMeta = meta;
        break;
      }
    }
    const target = navMeta ?? firstHostMeta;
    if (!target || !target.host || !target.path) continue;
    const matches = coverageMap.get(`${target.host}\0${target.path}`);
    if (matches && matches.length > 0) {
      repeat.covered_by = matches;
      repeat.coverage_hint = `maybe covered by ${matches.join(', ')}`;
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
  const now = options.now ?? new Date();
  const todayUtcMs = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const fromUtcMs = todayUtcMs - (days - 1) * DAY_MS;
  const window = {
    from: utcDayKey(new Date(fromUtcMs)),
    to: utcDayKey(new Date(todayUtcMs)),
  };

  const stats: ActionInsightsStats = {
    files_read: 0,
    lines_read: 0,
    bad_lines: 0,
    marker_lines: 0,
    events: 0,
    action_events: 0,
    error_events: 0,
    episodes: 0,
  };

  let entries: string[];
  try {
    entries = await fs.promises.readdir(dir);
  } catch (err: any) {
    if (err?.code === 'ENOENT') {
      return {
        v: ACTION_INSIGHTS_VERSION,
        exists: false,
        dir,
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
    tokenIdByText.set(token, id);
    tokenList.push({
      token,
      tool: record.tool,
      host: record.host,
      path: record.path,
    });
    return id;
  };

  const sessions = new Map<string, SessionState>();
  const episodes: Episode[] = [];
  const stuckGroups = new Map<string, StuckGroup>();
  const retryAgg = new Map<number, RetryAggregate>();

  const flushBurst = (
    sessionKey: string,
    pane: string | null,
    tokenId: number,
    burst: { startTs: number; endTs: number; calls: number },
  ): void => {
    let agg = retryAgg.get(tokenId);
    if (!agg) {
      agg = {
        tokenId,
        loops: 0,
        totalCalls: 0,
        sessions: new Set<string>(),
        panes: new Set<string>(),
        examples: [],
      };
      retryAgg.set(tokenId, agg);
    }
    agg.loops += 1;
    agg.totalCalls += burst.calls;
    agg.sessions.add(sessionKey);
    if (pane) agg.panes.add(pane);
    if (agg.examples.length < MAX_EXAMPLES_PER_ITEM) {
      agg.examples.push({
        session_key: sessionKey,
        pane,
        calls: burst.calls,
        first_ts: new Date(burst.startTs).toISOString(),
        last_ts: new Date(burst.endTs).toISOString(),
      });
    }
  };

  const closeEpisode = (state: SessionState): void => {
    stats.episodes += 1;
    if (state.episode.tokens.length >= MIN_REPEAT_STEPS) {
      episodes.push(state.episode);
    }
  };

  const closeRetries = (sessionKey: string, state: SessionState): void => {
    for (const [tokenId, tracker] of state.retries) {
      if (tracker.activeBurst) {
        flushBurst(sessionKey, state.pane, tokenId, tracker.activeBurst);
      }
    }
    state.retries.clear();
  };

  const openStream = options.createReadStream ?? fs.createReadStream;
  for (const dayFile of dayFiles) {
    stats.files_read += 1;
    const stream = openStream(dayFile.file, { encoding: 'utf8' });
    const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
    try {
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

        let state = sessions.get(rec.sessionKey);
        if (!state) {
          state = {
            pane: rec.pane,
            lastTs: rec.tsMs,
            episode: {
              sessionKey: rec.sessionKey,
              pane: rec.pane,
              tokens: [],
              timestamps: [],
            },
            retries: new Map<number, RetryTracker>(),
          };
          sessions.set(rec.sessionKey, state);
        } else if (rec.tsMs - state.lastTs > SESSION_SPLIT_GAP_MS) {
          closeEpisode(state);
          closeRetries(rec.sessionKey, state);
          state.pane = rec.pane ?? state.pane;
          state.episode = {
            sessionKey: rec.sessionKey,
            pane: state.pane,
            tokens: [],
            timestamps: [],
          };
        } else if (!state.pane && rec.pane) {
          state.pane = rec.pane;
          state.episode.pane = rec.pane;
        }
        if (rec.tsMs > state.lastTs) state.lastTs = rec.tsMs;

        // Track retry loops before collapsing immediate repeats.
        let tracker = state.retries.get(tokenId);
        if (!tracker) {
          tracker = { window: [], activeBurst: null };
          state.retries.set(tokenId, tracker);
        }
        const cutoff = rec.tsMs - RETRY_LOOP_WINDOW_MS;
        while (tracker.window.length > 0 && tracker.window[0] < cutoff) {
          tracker.window.shift();
        }
        tracker.window.push(rec.tsMs);

        if (tracker.activeBurst) {
          if (rec.tsMs - tracker.activeBurst.endTs <= RETRY_LOOP_WINDOW_MS) {
            tracker.activeBurst.endTs = Math.max(tracker.activeBurst.endTs, rec.tsMs);
            tracker.activeBurst.calls += 1;
          } else {
            flushBurst(rec.sessionKey, state.pane, tokenId, tracker.activeBurst);
            tracker.activeBurst =
              tracker.window.length >= MIN_RETRY_COUNT
                ? {
                    startTs: tracker.window[0],
                    endTs: rec.tsMs,
                    calls: tracker.window.length,
                  }
                : null;
          }
        } else if (tracker.window.length >= MIN_RETRY_COUNT) {
          tracker.activeBurst = {
            startTs: tracker.window[0],
            endTs: rec.tsMs,
            calls: tracker.window.length,
          };
        }

        if (rec.outcome === 'error') {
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
              sessions: new Set<string>(),
              panes: new Set<string>(),
              firstMs: rec.tsMs,
              lastMs: rec.tsMs,
              examples: new Map<string, StuckExample>(),
            };
            stuckGroups.set(stuckKey, group);
          }
          group.count += 1;
          group.sessions.add(rec.sessionKey);
          if (rec.pane) group.panes.add(rec.pane);
          if (rec.tsMs < group.firstMs) group.firstMs = rec.tsMs;
          if (rec.tsMs > group.lastMs) group.lastMs = rec.tsMs;
          if (!group.examples.has(rec.sessionKey) && group.examples.size < MAX_EXAMPLES_PER_ITEM) {
            group.examples.set(rec.sessionKey, {
              session_key: rec.sessionKey,
              pane: rec.pane,
              ts: rec.tsIso,
            });
          }
          continue;
        }

        if (isActionSequenceTool(rec.tool)) {
          stats.action_events += 1;
          const tokens = state.episode.tokens;
          if (tokens.length === 0 || tokens[tokens.length - 1] !== tokenId) {
            tokens.push(tokenId);
            state.episode.timestamps.push(rec.tsMs);
          }
        }
      }
    } finally {
      rl.close();
      if (!stream.closed) {
        await new Promise<void>((resolve) => {
          stream.once('close', () => resolve());
          stream.destroy();
        });
      }
    }
  }

  for (const [sessionKey, state] of sessions) {
    closeEpisode(state);
    closeRetries(sessionKey, state);
  }

  const repeats = mineMaximalRepeats(episodes, tokenList);
  attachCoverageHints(
    repeats,
    tokenIdByText,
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
      total_calls: agg.totalCalls,
      sessions: agg.sessions.size,
      panes: [...agg.panes].sort(),
      examples: agg.examples,
    });
  }
  retryLoops.sort((a, b) => {
    if (b.loops !== a.loops) return b.loops - a.loops;
    if (b.sessions !== a.sessions) return b.sessions - a.sessions;
    if (b.total_calls !== a.total_calls) return b.total_calls - a.total_calls;
    return a.token.localeCompare(b.token);
  });

  return {
    v: ACTION_INSIGHTS_VERSION,
    exists: true,
    dir,
    days,
    window,
    stats,
    repeats,
    stuck_points: stuckPoints.slice(0, MAX_INSIGHTS_ITEMS),
    retry_loops: retryLoops.slice(0, MAX_INSIGHTS_ITEMS),
  };
}

export function formatInsightsText(report: ActionInsightsReport): string {
  if (!report.exists) return 'no action log yet';

  const lines: string[] = [
    `Action log insights (${report.window.from} .. ${report.window.to}, ${report.days}d)`,
    `Dir: ${report.dir}`,
    `Scanned ${report.stats.files_read} file(s), ${report.stats.events} event(s) ` +
      `(${report.stats.action_events} action, ${report.stats.error_events} error, ` +
      `${report.stats.episodes} episode(s), ${report.stats.bad_lines} bad, ` +
      `${report.stats.marker_lines} marker)`,
    '',
    'Repeats:',
  ];

  if (report.repeats.length === 0) {
    lines.push('  (none)');
  } else {
    report.repeats.forEach((rep, idx) => {
      const panesText = rep.panes.length > 0 ? rep.panes.join(', ') : '-';
      lines.push(
        `  ${idx + 1}. score=${rep.score} (${rep.support} sessions, ${rep.length} steps, panes: ${panesText})`,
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
      lines.push(
        `  ${idx + 1}. ${rl.token} | loops=${rl.loops} calls=${rl.total_calls} ` +
          `sessions=${rl.sessions} panes=${panesText}`,
      );
      const exText = rl.examples
        .map(
          (ex) =>
            `${ex.session_key}${ex.pane ? `@${ex.pane}` : ''} (${ex.calls}x, ${ex.first_ts} .. ${ex.last_ts})`,
        )
        .join('; ');
      lines.push(`     examples: ${exText}`);
    });
  }

  return lines.join('\n');
}
