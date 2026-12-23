import { afterEach, describe, expect, jest, test } from '@jest/globals';
import { spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  ACTION_INSIGHTS_VERSION,
  analyzeActionLog,
  buildStepToken,
  formatInsightsText,
  normalizeSelectorForToken,
  type ActionInsightsMetrics,
} from './action-insights';
import { FnRegistry, toYaml } from './fn-registry';
import { runInsights } from '../scripts/insights';

function makeTempDir(prefix = 'mokutab-insights-test-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function dayFile(dir: string, date: string): string {
  return path.join(dir, `${date}.jsonl`);
}

function alphaSuffix(n: number): string {
  let x = n;
  let out = '';
  for (let i = 0; i < 4; i++) {
    out = String.fromCharCode(97 + (x % 26)) + out;
    x = Math.floor(x / 26);
  }
  return out;
}

function makeRecord(overrides: Record<string, any> = {}): Record<string, any> {
  const session = overrides.session ?? { key: 's1', pane: 'w1P:p1', session: 'sess-1' };
  return {
    v: 1,
    ts: '2026-12-09T12:00:00.000Z',
    bridge_version: '2.9.0',
    ms: 15,
    session,
    profile: 'work',
    tool: 'chrome_click_element',
    tab_id: 1,
    host: 'example.com',
    path: '/orders/:id',
    outcome: 'ok',
    ...overrides,
  };
}

function appendLines(file: string, items: Array<Record<string, any> | string>): void {
  const content =
    items.map((item) => (typeof item === 'string' ? item : JSON.stringify(item))).join('\n') + '\n';
  fs.appendFileSync(file, content, 'utf8');
}

function runCli(
  args: string[],
  extraEnv: Record<string, string | undefined> = {},
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const nativeServerDir = path.resolve(__dirname, '../..');
  const childEnv: NodeJS.ProcessEnv = { ...process.env };
  for (const [k, v] of Object.entries(extraEnv)) {
    if (v === undefined) delete childEnv[k];
    else childEnv[k] = v;
  }

  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ['-r', 'ts-node/register/transpile-only', 'src/cli.ts', ...args],
      {
        cwd: nativeServerDir,
        env: childEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => outChunks.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => errChunks.push(chunk));
    child.on('error', reject);
    child.on('close', (code) => {
      resolve({
        code,
        stdout: Buffer.concat(outChunks).toString('utf8'),
        stderr: Buffer.concat(errChunks).toString('utf8'),
      });
    });
  });
}

const FIXED_NOW = new Date('2026-12-09T16:00:00.000Z');

describe('action-insights', () => {
  const tempDirs: string[] = [];

  function trackTempDir(prefix?: string): string {
    const dir = makeTempDir(prefix);
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    jest.restoreAllMocks();
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('finds sequences in 3+ distinct sessions, ignores 2 sessions, and enforces maximality', async () => {
    const dir = trackTempDir();
    const file = dayFile(dir, '2026-12-09');

    const stepA = (ts: string, sessionKey: string, pane: string) =>
      makeRecord({
        ts,
        session: { key: sessionKey, pane, session: sessionKey },
        tool: 'chrome_navigate',
        host: 'example.com',
        path: '/orders/:id',
        step: { args: {} },
      });
    const stepB = (ts: string, sessionKey: string, pane: string) =>
      makeRecord({
        ts,
        session: { key: sessionKey, pane, session: sessionKey },
        tool: 'chrome_click_element',
        host: 'example.com',
        path: '/orders/:id',
        step: { args: { selector: '#edit' } },
      });
    const stepC = (ts: string, sessionKey: string, pane: string, valLen: number) =>
      makeRecord({
        ts,
        session: { key: sessionKey, pane, session: sessionKey },
        tool: 'chrome_fill_or_select',
        host: 'example.com',
        path: '/orders/:id',
        step: { args: { selector: '#note', value: { redacted: true, length: valLen } } },
      });
    const stepD = (ts: string, sessionKey: string, pane: string) =>
      makeRecord({
        ts,
        session: { key: sessionKey, pane, session: sessionKey },
        tool: 'chrome_click_element',
        host: 'example.com',
        path: '/orders/:id',
        step: { args: { selector: '#save' } },
      });

    // 3 sessions run [A, B, C, D] (varying redacted length & pane)
    appendLines(file, [
      stepA('2026-12-09T10:00:00.000Z', 's1', 'w1:p1'),
      stepB('2026-12-09T10:00:10.000Z', 's1', 'w1:p1'),
      stepC('2026-12-09T10:00:20.000Z', 's1', 'w1:p1', 5),
      stepD('2026-12-09T10:00:30.000Z', 's1', 'w1:p1'),

      stepA('2026-12-09T10:05:00.000Z', 's2', 'w1:p2'),
      stepB('2026-12-09T10:05:10.000Z', 's2', 'w1:p2'),
      stepC('2026-12-09T10:05:20.000Z', 's2', 'w1:p2', 42),
      stepD('2026-12-09T10:05:30.000Z', 's2', 'w1:p2'),

      stepA('2026-12-09T10:10:00.000Z', 's3', 'w1:p3'),
      stepB('2026-12-09T10:10:10.000Z', 's3', 'w1:p3'),
      stepC('2026-12-09T10:10:20.000Z', 's3', 'w1:p3', 99),
      stepD('2026-12-09T10:10:30.000Z', 's3', 'w1:p3'),
    ]);

    // 4th session runs only [A, B, C] -> [A, B, C] has support 4 (kept!), [B, C, D] dropped under [A, B, C, D].
    appendLines(file, [
      stepA('2026-12-09T11:00:00.000Z', 's4', 'w1:p4'),
      stepB('2026-12-09T11:00:10.000Z', 's4', 'w1:p4'),
      stepC('2026-12-09T11:00:20.000Z', 's4', 'w1:p4', 12),
    ]);

    // Sequence in only 2 distinct sessions (even with 15m split) -> NOT reported
    const twoSess = (ts: string, sk: string, sel: string) =>
      makeRecord({
        ts,
        session: { key: sk, pane: 'w2:p1', session: sk },
        tool: 'chrome_click_element',
        host: 'other.example.com',
        path: '/x',
        step: { args: { selector: sel } },
      });
    appendLines(file, [
      twoSess('2026-12-09T12:00:00.000Z', 's5', '#one'),
      twoSess('2026-12-09T12:00:10.000Z', 's5', '#two'),
      twoSess('2026-12-09T12:00:20.000Z', 's5', '#three'),
      twoSess('2026-12-09T12:20:00.000Z', 's5', '#one'),
      twoSess('2026-12-09T12:20:10.000Z', 's5', '#two'),
      twoSess('2026-12-09T12:20:20.000Z', 's5', '#three'),
      twoSess('2026-12-09T12:30:00.000Z', 's6', '#one'),
      twoSess('2026-12-09T12:30:10.000Z', 's6', '#two'),
      twoSess('2026-12-09T12:30:20.000Z', 's6', '#three'),
    ]);

    const report = await analyzeActionLog({ dir, now: FIXED_NOW, registry: null });
    expect(report.v).toBe(ACTION_INSIGHTS_VERSION);
    expect(report.exists).toBe(true);
    expect('dir' in report).toBe(false);
    expect(report.repeats).toHaveLength(2);

    // [A, B, C, D] score = 3 * 4 = 12; [A, B, C] score = 4 * 3 = 12 (support 4 wins tiebreak)
    expect(report.repeats[0]).toMatchObject({
      score: 12,
      support: 4,
      length: 3,
      panes: ['w1:p1', 'w1:p2', 'w1:p3', 'w1:p4'],
    });
    expect(report.repeats[1]).toMatchObject({
      score: 12,
      support: 3,
      length: 4,
      panes: ['w1:p1', 'w1:p2', 'w1:p3'],
    });
    expect(report.repeats[1].examples.map((e) => e.session_key)).toEqual(['s1', 's2', 's3']);
    expect(report.repeats.some((r) => r.steps.some((s) => s.includes('#one')))).toBe(false);
  });

  test('splits episodes at 10 minutes, collapses immediate repeats, unifies redacted/:id tokens, and excludes reads/errors from sequences', async () => {
    const dir = trackTempDir();
    const file = dayFile(dir, '2026-12-09');

    // Immediate repeats [A, A, read, error, B, C] -> collapses to [A, B, C]
    for (const sk of ['s1', 's2', 's3']) {
      appendLines(file, [
        makeRecord({
          ts: '2026-12-09T09:00:00.000Z',
          session: { key: sk, pane: 'p1', session: sk },
          tool: 'chrome_click_element',
          host: 'app.example.com',
          path: '/items/:id',
          step: { args: { selector: '#open' } },
        }),
        makeRecord({
          ts: '2026-12-09T09:00:05.000Z',
          session: { key: sk, pane: 'p1', session: sk },
          tool: 'chrome_click_element',
          host: 'app.example.com',
          path: '/items/:id',
          step: { args: { selector: '#open' } },
        }),
        makeRecord({
          ts: '2026-12-09T09:00:10.000Z',
          session: { key: sk, pane: 'p1', session: sk },
          tool: 'chrome_get_web_content',
          host: 'app.example.com',
          path: '/items/:id',
        }),
        makeRecord({
          ts: '2026-12-09T09:00:12.000Z',
          session: { key: sk, pane: 'p1', session: sk },
          tool: 'chrome_click_element',
          host: 'app.example.com',
          path: '/items/:id',
          outcome: 'error',
          error_code: 'TransientErr',
          step: { args: { selector: '#flaky' } },
        }),
        makeRecord({
          ts: '2026-12-09T09:00:15.000Z',
          session: { key: sk, pane: 'p1', session: sk },
          tool: 'chrome_lease_tab',
          host: null,
          path: null,
        }),
        makeRecord({
          ts: '2026-12-09T09:00:20.000Z',
          session: { key: sk, pane: 'p1', session: sk },
          tool: 'chrome_search_page',
          host: 'app.example.com',
          path: '/items/:id',
          step: { args: { query: { redacted: true, length: sk.length * 4 } } },
        }),
        makeRecord({
          ts: '2026-12-09T09:00:30.000Z',
          session: { key: sk, pane: 'p1', session: sk },
          tool: 'chrome_fn_run',
          host: 'app.example.com',
          path: '/items/:id',
          step: { fn: 'items.save', version: 1, phase: 'full', status: 'ok' },
        }),
      ]);
    }

    // 11-minute gap splits episode: [X, Y] then 11m later [Z] must NOT form [X, Y, Z]
    for (const sk of ['g1', 'g2', 'g3']) {
      appendLines(file, [
        makeRecord({
          ts: '2026-12-09T13:00:00.000Z',
          session: { key: sk, pane: null, session: null },
          tool: 'chrome_click_element',
          host: 'split.example.com',
          path: '/a',
          step: { args: { selector: '#x' } },
        }),
        makeRecord({
          ts: '2026-12-09T13:00:10.000Z',
          session: { key: sk, pane: null, session: null },
          tool: 'chrome_click_element',
          host: 'split.example.com',
          path: '/a',
          step: { args: { selector: '#y' } },
        }),
        makeRecord({
          ts: '2026-12-09T13:11:11.000Z',
          session: { key: sk, pane: null, session: null },
          tool: 'chrome_click_element',
          host: 'split.example.com',
          path: '/a',
          step: { args: { selector: '#z' } },
        }),
      ]);
    }

    const report = await analyzeActionLog({ dir, now: FIXED_NOW, registry: null });
    expect(report.repeats).toHaveLength(1);
    expect(report.repeats[0].steps).toEqual([
      'chrome_click_element app.example.com/items/:id #open',
      'chrome_search_page app.example.com/items/:id query=redacted',
      'chrome_fn_run items.save app.example.com/items/:id',
    ]);
    expect(report.stats.episodes).toBe(9);
  });

  test('detects stuck points, filters retry loops to action tools or errors, and skips bad lines/markers', async () => {
    const dir = trackTempDir();
    const file = dayFile(dir, '2026-12-09');

    appendLines(file, [
      '{not json',
      JSON.stringify({ v: 1, event: 'day_cap_reached', day: '2026-12-09' }),
      JSON.stringify({ v: 1, ts: 'bad-date', tool: 'x', outcome: 'ok', session: { key: 's1' } }),
      // 3 errors on same host + path + tool + error_code across 2 sessions -> stuck point
      makeRecord({
        ts: '2026-12-09T10:00:00.000Z',
        session: { key: 'e1', pane: 'w1:p1', session: 'e1' },
        tool: 'chrome_click_element',
        host: 'stuck.example.com',
        path: '/form',
        outcome: 'error',
        error_code: 'ElementNotFound',
      }),
      makeRecord({
        ts: '2026-12-09T10:00:20.000Z',
        session: { key: 'e1', pane: 'w1:p1', session: 'e1' },
        tool: 'chrome_click_element',
        host: 'stuck.example.com',
        path: '/form',
        outcome: 'error',
        error_code: 'ElementNotFound',
      }),
      makeRecord({
        ts: '2026-12-09T10:00:40.000Z',
        session: { key: 'e2', pane: 'w1:p2', session: 'e2' },
        tool: 'chrome_click_element',
        host: 'stuck.example.com',
        path: '/form',
        outcome: 'error',
        error_code: 'ElementNotFound',
      }),
      // Only 2 errors -> below threshold, excluded
      makeRecord({
        ts: '2026-12-09T10:01:00.000Z',
        session: { key: 'e1', pane: 'w1:p1', session: 'e1' },
        tool: 'chrome_navigate',
        host: 'minor.example.com',
        path: '/ok',
        outcome: 'error',
        error_code: 'Timeout',
      }),
      makeRecord({
        ts: '2026-12-09T10:02:00.000Z',
        session: { key: 'e2', pane: 'w1:p2', session: 'e2' },
        tool: 'chrome_navigate',
        host: 'minor.example.com',
        path: '/ok',
        outcome: 'error',
        error_code: 'Timeout',
      }),
      // Retry burst: 4 calls of same action token with <= 60s gap in r1
      makeRecord({
        ts: '2026-12-09T11:00:00.000Z',
        session: { key: 'r1', pane: 'w1:p5', session: 'r1' },
        tool: 'chrome_snapshot_wait_for',
        host: 'retry.example.com',
        path: '/dash',
        step: { args: { role: 'status', text: { redacted: true, length: 4 } } },
      }),
      makeRecord({
        ts: '2026-12-09T11:00:25.000Z',
        session: { key: 'r1', pane: 'w1:p5', session: 'r1' },
        tool: 'chrome_snapshot_wait_for',
        host: 'retry.example.com',
        path: '/dash',
        step: { args: { role: 'status', text: { redacted: true, length: 7 } } },
      }),
      makeRecord({
        ts: '2026-12-09T11:00:50.000Z',
        session: { key: 'r1', pane: 'w1:p5', session: 'r1' },
        tool: 'chrome_snapshot_wait_for',
        host: 'retry.example.com',
        path: '/dash',
        step: { args: { role: 'status', text: { redacted: true, length: 9 } } },
      }),
      makeRecord({
        ts: '2026-12-09T11:01:30.000Z',
        session: { key: 'r1', pane: 'w1:p5', session: 'r1' },
        tool: 'chrome_snapshot_wait_for',
        host: 'retry.example.com',
        path: '/dash',
        step: { args: { role: 'status', text: { redacted: true, length: 5 } } },
      }),
      // Non-action reads with outcome ok (get_windows_and_tabs, chrome_read_page) -> NOT retry bursts
      makeRecord({
        ts: '2026-12-09T12:00:00.000Z',
        session: { key: 'r2', pane: null, session: null },
        tool: 'get_windows_and_tabs',
        host: null,
        path: null,
      }),
      makeRecord({
        ts: '2026-12-09T12:00:00.005Z',
        session: { key: 'r2', pane: null, session: null },
        tool: 'get_windows_and_tabs',
        host: null,
        path: null,
      }),
      makeRecord({
        ts: '2026-12-09T12:00:00.010Z',
        session: { key: 'r2', pane: null, session: null },
        tool: 'get_windows_and_tabs',
        host: null,
        path: null,
      }),
      makeRecord({
        ts: '2026-12-09T12:01:00.000Z',
        session: { key: 'r2', pane: 'w1:p6', session: 'r2' },
        tool: 'chrome_read_page',
        host: 'slow.example.com',
        path: '/slow',
      }),
      makeRecord({
        ts: '2026-12-09T12:01:05.000Z',
        session: { key: 'r2', pane: 'w1:p6', session: 'r2' },
        tool: 'chrome_read_page',
        host: 'slow.example.com',
        path: '/slow',
      }),
      makeRecord({
        ts: '2026-12-09T12:01:10.000Z',
        session: { key: 'r2', pane: 'w1:p6', session: 'r2' },
        tool: 'chrome_read_page',
        host: 'slow.example.com',
        path: '/slow',
      }),
    ]);

    const report = await analyzeActionLog({ dir, now: FIXED_NOW, registry: null });
    expect(report.stats.bad_lines).toBe(2);
    expect(report.stats.marker_lines).toBe(1);

    expect(report.stuck_points).toEqual([
      {
        host: 'stuck.example.com',
        path: '/form',
        tool: 'chrome_click_element',
        error_code: 'ElementNotFound',
        count: 3,
        sessions: 2,
        panes: ['w1:p1', 'w1:p2'],
        first_ts: '2026-12-09T10:00:00.000Z',
        last_ts: '2026-12-09T10:00:40.000Z',
        examples: [
          { session_key: 'e1', pane: 'w1:p1', ts: '2026-12-09T10:00:00.000Z' },
          { session_key: 'e2', pane: 'w1:p2', ts: '2026-12-09T10:00:40.000Z' },
        ],
      },
    ]);

    expect(report.retry_loops).toEqual([
      {
        token: 'chrome_snapshot_wait_for retry.example.com/dash role=status text=redacted',
        tool: 'chrome_snapshot_wait_for',
        host: 'retry.example.com',
        path: '/dash',
        loops: 1,
        error_loops: 0,
        has_error: false,
        total_calls: 4,
        sessions: 1,
        panes: ['w1:p5'],
        examples: [
          {
            session_key: 'r1',
            pane: 'w1:p5',
            calls: 4,
            has_error: false,
            first_ts: '2026-12-09T11:00:00.000Z',
            last_ts: '2026-12-09T11:01:30.000Z',
          },
        ],
      },
    ]);
  });

  test('retry bursts rank errors first, include error reads, and obey 60s gap and 10m span across multiple bursts in one session', async () => {
    const dir = trackTempDir();
    const file = dayFile(dir, '2026-12-09');
    const lines: Array<Record<string, any>> = [];

    // Action burst (ok-only): 2 separate bursts in one session separated by 65s (> 60s gap)
    for (const offsetSec of [0, 20, 40, 105, 125, 145]) {
      lines.push(
        makeRecord({
          ts: new Date(Date.UTC(2026, 11, 9, 8, 0, offsetSec)).toISOString(),
          session: { key: 'multi', pane: 'p1', session: 'multi' },
          tool: 'chrome_click_element',
          host: 'ok-burst.example.com',
          path: '/a',
          step: { args: { selector: '#poll-ok' } },
        }),
      );
    }

    // Chain spanning > 10m with 30s steps -> splits into 2 bursts (0..600s and 630..690s)
    for (let sec = 0; sec <= 690; sec += 30) {
      lines.push(
        makeRecord({
          ts: new Date(Date.UTC(2026, 11, 9, 9, 0, sec)).toISOString(),
          session: { key: 'chain', pane: 'p2', session: 'chain' },
          tool: 'chrome_click_element',
          host: 'chain.example.com',
          path: '/c',
          step: { args: { selector: '#chain' } },
        }),
      );
    }

    // Non-action tool WITH outcome=error (only 1 burst, fewer loops than ok-burst, but has error!)
    for (const offsetSec of [0, 10, 20]) {
      lines.push(
        makeRecord({
          ts: new Date(Date.UTC(2026, 11, 9, 10, 0, offsetSec)).toISOString(),
          session: { key: 'err-read', pane: 'p3', session: 'err-read' },
          tool: 'chrome_read_page',
          host: 'err-read.example.com',
          path: '/r',
          outcome: 'error',
          error_code: 'ReadTimeout',
        }),
      );
    }

    appendLines(file, lines);
    const report = await analyzeActionLog({ dir, now: FIXED_NOW, registry: null });

    expect(report.retry_loops).toHaveLength(3);
    // Error burst ranks first despite loops=1 < loops=2
    expect(report.retry_loops[0]).toMatchObject({
      tool: 'chrome_read_page',
      host: 'err-read.example.com',
      has_error: true,
      error_loops: 1,
      loops: 1,
      total_calls: 3,
    });
    expect(report.retry_loops[1]).toMatchObject({
      host: 'chain.example.com',
      has_error: false,
      loops: 2,
      total_calls: 24,
      sessions: 1,
    });
    expect(report.retry_loops[1].examples.map((e) => e.calls)).toEqual([21, 3]);
    expect(report.retry_loops[2]).toMatchObject({
      host: 'ok-burst.example.com',
      has_error: false,
      loops: 2,
      total_calls: 6,
      sessions: 1,
    });
  });

  test('collapses shifted length-12 windows into one longer_than_max entry and handles both-sides extensions', async () => {
    const dir = trackTempDir();
    const file = dayFile(dir, '2026-12-09');
    const lines: Array<Record<string, any>> = [];

    // Workflow 1: 15 distinct steps across 5 sessions -> 4 shifted 12-step windows collapsed to 1
    for (let s = 0; s < 5; s++) {
      const sk = `w15-${s}`;
      for (let k = 0; k < 15; k++) {
        lines.push(
          makeRecord({
            ts: `2026-12-09T08:0${s}:${String(k).padStart(2, '0')}.000Z`,
            session: { key: sk, pane: 'p1', session: sk },
            tool: 'chrome_click_element',
            host: 'long15.example.com',
            path: '/flow',
            step: { args: { selector: `#step-${alphaSuffix(k)}` } },
          }),
        );
      }
    }

    // Workflow 2: 14-step workflow extending on both sides across 4 sessions -> collapses to 1 longer_than_max entry
    for (let s = 0; s < 4; s++) {
      const sk = `both14-${s}`;
      const seq = ['#left-ext'];
      for (let k = 0; k < 12; k++) seq.push(`#mid-${alphaSuffix(k)}`);
      seq.push('#right-ext');
      seq.forEach((selector, idx) => {
        lines.push(
          makeRecord({
            ts: `2026-12-09T09:0${s}:${String(idx).padStart(2, '0')}.000Z`,
            session: { key: sk, pane: 'p2', session: sk },
            tool: 'chrome_click_element',
            host: 'both14.example.com',
            path: '/flow',
            step: { args: { selector } },
          }),
        );
      });
    }

    // Workflow 3: shared 12-step core in 6 sessions, where 3 also have left prefix and 3 OTHER have right suffix
    for (let s = 0; s < 6; s++) {
      const sk = `core-${s}`;
      const seq: string[] = [];
      if (s < 3) seq.push('#ext-left');
      for (let k = 0; k < 12; k++) seq.push(`#core-${alphaSuffix(k)}`);
      if (s >= 3) seq.push('#ext-right');
      seq.forEach((selector, idx) => {
        lines.push(
          makeRecord({
            ts: `2026-12-09T10:0${s}:${String(idx).padStart(2, '0')}.000Z`,
            session: { key: sk, pane: 'p3', session: sk },
            tool: 'chrome_click_element',
            host: 'core12.example.com',
            path: '/flow',
            step: { args: { selector } },
          }),
        );
      });
    }

    appendLines(file, lines);
    const report = await analyzeActionLog({ dir, now: FIXED_NOW, registry: null });

    const long15 = report.repeats.filter((r) => r.steps[0].includes('long15.example.com'));
    expect(long15).toHaveLength(1);
    expect(long15[0]).toMatchObject({
      length: 12,
      support: 5,
      score: 60,
      longer_than_max: true,
    });

    const both14 = report.repeats.filter((r) => r.steps[0].includes('both14.example.com'));
    expect(both14).toHaveLength(1);
    expect(both14[0]).toMatchObject({
      length: 12,
      support: 4,
      score: 48,
      longer_than_max: true,
    });

    const core12 = report.repeats.filter((r) => r.steps[0].includes('core12.example.com'));
    // Support-6 core stays intact as its own entry without being flagged longer_than_max.
    expect(core12.some((r) => r.support === 6 && r.length === 12 && !r.longer_than_max)).toBe(true);
    expect(formatInsightsText(report)).toContain('12+ steps');
  });

  test('filters anonymous-only repeats and labels anonymous steps in mixed repeats', async () => {
    const dir = trackTempDir();
    const file = dayFile(dir, '2026-12-09');
    const lines: Array<Record<string, any>> = [];

    // 3 sessions with purely anonymous steps -> filtered out
    for (const sk of ['anon-1', 'anon-2', 'anon-3']) {
      lines.push(
        makeRecord({
          ts: '2026-12-09T10:00:01.000Z',
          session: { key: sk, pane: 'p1', session: sk },
          tool: 'chrome_snapshot_click',
          host: 'anon.example.com',
          path: '/a',
          step: { args: { double: false } },
        }),
        makeRecord({
          ts: '2026-12-09T10:00:02.000Z',
          session: { key: sk, pane: 'p1', session: sk },
          tool: 'chrome_snapshot_fill',
          host: 'anon.example.com',
          path: '/a',
          step: { args: { value: { redacted: true, length: 5 } } },
        }),
        makeRecord({
          ts: '2026-12-09T10:00:03.000Z',
          session: { key: sk, pane: 'p1', session: sk },
          tool: 'chrome_act',
          host: 'anon.example.com',
          path: '/a',
          step: { args: { actions: [{ action: 'click' }] } },
        }),
      );
    }

    // 3 sessions with mixed steps (navigate + snapshot_click + click #submit) -> kept with marker
    for (const sk of ['mix-1', 'mix-2', 'mix-3']) {
      lines.push(
        makeRecord({
          ts: '2026-12-09T11:00:01.000Z',
          session: { key: sk, pane: 'p2', session: sk },
          tool: 'chrome_navigate',
          host: 'mix.example.com',
          path: '/m',
          step: { args: {} },
        }),
        makeRecord({
          ts: '2026-12-09T11:00:02.000Z',
          session: { key: sk, pane: 'p2', session: sk },
          tool: 'chrome_snapshot_click',
          host: 'mix.example.com',
          path: '/m',
          step: { args: {} },
        }),
        makeRecord({
          ts: '2026-12-09T11:00:03.000Z',
          session: { key: sk, pane: 'p2', session: sk },
          tool: 'chrome_click_element',
          host: 'mix.example.com',
          path: '/m',
          step: { args: { selector: '#submit' } },
        }),
      );
    }

    appendLines(file, lines);
    const report = await analyzeActionLog({ dir, now: FIXED_NOW, registry: null });
    expect(report.repeats).toHaveLength(1);
    expect(report.repeats[0].steps).toEqual([
      'chrome_navigate mix.example.com/m',
      'chrome_snapshot_click mix.example.com/m (anonymous)',
      'chrome_click_element mix.example.com/m #submit',
    ]);
  });

  test('normalizes digit runs inside selectors at token time', async () => {
    expect(normalizeSelectorForToken('input[name="custpage_line_42"]')).toBe(
      'input[name="custpage_line_:n"]',
    );

    const dir = trackTempDir();
    const file = dayFile(dir, '2026-12-09');
    const lineNums = [3, 4, 17];
    lineNums.forEach((n, idx) => {
      const sk = `row-${idx}`;
      appendLines(file, [
        makeRecord({
          ts: '2026-12-09T12:00:01.000Z',
          session: { key: sk, pane: 'p1', session: sk },
          tool: 'chrome_navigate',
          host: 'lines.example.com',
          path: '/order',
          step: { args: {} },
        }),
        makeRecord({
          ts: '2026-12-09T12:00:02.000Z',
          session: { key: sk, pane: 'p1', session: sk },
          tool: 'chrome_fill_or_select',
          host: 'lines.example.com',
          path: '/order',
          step: {
            args: {
              selector: `input[name="custpage_line_${n}"]`,
              value: { redacted: true, length: 4 },
            },
          },
        }),
        makeRecord({
          ts: '2026-12-09T12:00:03.000Z',
          session: { key: sk, pane: 'p1', session: sk },
          tool: 'chrome_click_element',
          host: 'lines.example.com',
          path: '/order',
          step: { args: { selector: `#row-${n}-save` } },
        }),
      ]);
    });

    const report = await analyzeActionLog({ dir, now: FIXED_NOW, registry: null });
    expect(report.repeats).toHaveLength(1);
    expect(report.repeats[0].support).toBe(3);
    expect(report.repeats[0].steps).toEqual([
      'chrome_navigate lines.example.com/order',
      'chrome_fill_or_select lines.example.com/order input[name="custpage_line_:n"] value=redacted',
      'chrome_click_element lines.example.com/order #row-:n-save',
    ]);
  });

  test('strips control characters from formatted text report', async () => {
    const dir = trackTempDir();
    const file = dayFile(dir, '2026-12-09');

    for (const sk of ['ctl\x1b[31m-1', 'ctl-2', 'ctl-3']) {
      appendLines(file, [
        makeRecord({
          ts: '2026-12-09T12:00:01.000Z',
          session: { key: sk, pane: 'p\t1\x07', session: sk },
          tool: 'chrome_navigate',
          host: 'evil\n.example.com',
          path: '/p\r',
          step: { args: {} },
        }),
        makeRecord({
          ts: '2026-12-09T12:00:02.000Z',
          session: { key: sk, pane: 'p\t1\x07', session: sk },
          tool: 'chrome_click_element',
          host: 'evil\n.example.com',
          path: '/p\r',
          step: { args: { selector: '#go\x1b[2J' } },
        }),
        makeRecord({
          ts: '2026-12-09T12:00:03.000Z',
          session: { key: sk, pane: 'p\t1\x07', session: sk },
          tool: 'chrome_click_element',
          host: 'evil\n.example.com',
          path: '/p\r',
          step: { args: { selector: '#done\x7f' } },
        }),
      ]);
    }

    const report = await analyzeActionLog({ dir, now: FIXED_NOW, registry: null });
    const text = formatInsightsText(report);
    for (const line of text.split('\n')) {
      for (let i = 0; i < line.length; i++) {
        const code = line.charCodeAt(i);
        expect(code).toBeGreaterThanOrEqual(0x20);
        expect(code < 0x7f || code > 0x9f).toBe(true);
      }
    }
  });

  test('skips unreadable or directory-named day files and counts skipped_files', async () => {
    const dir = trackTempDir();
    // Subdirectory named like a day file triggers EISDIR
    fs.mkdirSync(dayFile(dir, '2026-12-07'));
    const validFile = dayFile(dir, '2026-12-09');
    const missingRaceFile = dayFile(dir, '2026-12-08');
    fs.writeFileSync(missingRaceFile, '');

    for (const sk of ['ok-1', 'ok-2', 'ok-3']) {
      appendLines(validFile, [
        makeRecord({
          ts: '2026-12-09T12:00:01.000Z',
          session: { key: sk, pane: 'p1', session: sk },
          tool: 'chrome_navigate',
          host: 'good.example.com',
          path: '/ok',
          step: { args: {} },
        }),
        makeRecord({
          ts: '2026-12-09T12:00:02.000Z',
          session: { key: sk, pane: 'p1', session: sk },
          tool: 'chrome_click_element',
          host: 'good.example.com',
          path: '/ok',
          step: { args: { selector: '#btn-a' } },
        }),
        makeRecord({
          ts: '2026-12-09T12:00:03.000Z',
          session: { key: sk, pane: 'p1', session: sk },
          tool: 'chrome_click_element',
          host: 'good.example.com',
          path: '/ok',
          step: { args: { selector: '#btn-b' } },
        }),
      ]);
    }

    // Delete 2026-12-08 just as createReadStream opens it to simulate prune race ENOENT
    const realCreate = fs.createReadStream;
    const racyCreate: typeof fs.createReadStream = ((p: any, opts: any) => {
      if (String(p).endsWith('2026-12-08.jsonl') && fs.existsSync(p)) {
        fs.rmSync(p);
      }
      return realCreate(p, opts);
    }) as typeof fs.createReadStream;

    const report = await analyzeActionLog({
      dir,
      now: FIXED_NOW,
      registry: null,
      createReadStream: racyCreate,
    });
    expect(report.stats.skipped_files).toBe(2);
    expect(report.stats.files_read).toBe(1);
    expect(report.repeats).toHaveLength(1);
    expect(formatInsightsText(report)).toContain('1 file(s), 2 skipped');
  });

  test('respects --days window and excludes older files', async () => {
    const dir = trackTempDir();
    // Write 3 days: 2026-12-07 (outside 2d window), 2026-12-08 (day 1), 2026-12-09 (day 2)
    for (const [day, tag] of [
      ['2026-12-07', 'old'],
      ['2026-12-08', 'recent'],
      ['2026-12-09', 'today'],
    ] as const) {
      const file = dayFile(dir, day);
      for (const sk of [`${tag}-1`, `${tag}-2`, `${tag}-3`]) {
        appendLines(file, [
          makeRecord({
            ts: `${day}T10:00:01.000Z`,
            session: { key: sk, pane: 'p1', session: sk },
            tool: 'chrome_click_element',
            host: `${tag}.example.com`,
            path: '/p',
            step: { args: { selector: '#a' } },
          }),
          makeRecord({
            ts: `${day}T10:00:02.000Z`,
            session: { key: sk, pane: 'p1', session: sk },
            tool: 'chrome_click_element',
            host: `${tag}.example.com`,
            path: '/p',
            step: { args: { selector: '#b' } },
          }),
          makeRecord({
            ts: `${day}T10:00:03.000Z`,
            session: { key: sk, pane: 'p1', session: sk },
            tool: 'chrome_click_element',
            host: `${tag}.example.com`,
            path: '/p',
            step: { args: { selector: '#c' } },
          }),
        ]);
      }
    }

    const report = await analyzeActionLog({ dir, days: 2, now: FIXED_NOW, registry: null });
    expect(report.window).toEqual({ from: '2026-12-08', to: '2026-12-09' });
    expect(report.stats.files_read).toBe(2);
    expect(report.repeats.some((r) => r.steps[0].includes('old.example.com'))).toBe(false);
    expect(report.repeats).toHaveLength(2);
  });

  test('drops oldest days when maxActionSteps budget is exceeded', async () => {
    const dir = trackTempDir();
    // Day 1 (12-07): 12 steps across 3 sessions; Day 2 (12-08): 12 steps; Day 3 (12-09): 9 steps.
    // Total = 33 steps; budget = 22 drops 12-07 (leaving 21 <= 22).
    const specs: Array<{ day: string; host: string; count: number }> = [
      { day: '2026-12-07', host: 'oldest.example.com', count: 4 },
      { day: '2026-12-08', host: 'middle.example.com', count: 4 },
      { day: '2026-12-09', host: 'newest.example.com', count: 3 },
    ];
    for (const spec of specs) {
      const file = dayFile(dir, spec.day);
      for (let s = 0; s < 3; s++) {
        const sk = `${spec.host}-${s}`;
        for (let k = 0; k < spec.count; k++) {
          appendLines(file, [
            makeRecord({
              ts: `${spec.day}T10:0${s}:0${k}.000Z`,
              session: { key: sk, pane: 'p1', session: sk },
              tool: 'chrome_click_element',
              host: spec.host,
              path: '/b',
              step: { args: { selector: `#s-${alphaSuffix(k)}` } },
            }),
          ]);
        }
      }
    }

    const report = await analyzeActionLog({
      dir,
      days: 3,
      now: FIXED_NOW,
      registry: null,
      maxActionSteps: 22,
    });
    expect(report.stats.budget_exceeded).toBe(true);
    expect(report.stats.dropped_days).toBe(1);
    expect(report.repeats.some((r) => r.steps[0].includes('oldest.example.com'))).toBe(false);
    expect(report.repeats.some((r) => r.steps[0].includes('middle.example.com'))).toBe(true);
    expect(report.repeats.some((r) => r.steps[0].includes('newest.example.com'))).toBe(true);
    expect(formatInsightsText(report)).toContain(
      'action step budget exceeded, dropped 1 oldest day(s)',
    );
  });

  test('handles missing directory without creating it and prints "no action log yet"', async () => {
    const root = trackTempDir();
    const missing = path.join(root, 'does-not-exist');

    const report = await analyzeActionLog({ dir: missing, now: FIXED_NOW, registry: null });
    expect(report.exists).toBe(false);
    expect('dir' in report).toBe(false);
    expect(report.repeats).toEqual([]);
    expect(report.stuck_points).toEqual([]);
    expect(report.retry_loops).toEqual([]);
    expect(formatInsightsText(report)).toBe('no action log yet');

    const chunks: string[] = [];
    const code = await runInsights({
      dir: missing,
      now: FIXED_NOW,
      registry: null,
      write: (text) => {
        chunks.push(text);
      },
    });
    expect(code).toBe(0);
    expect(chunks.join('')).toBe('no action log yet\n');
    expect(fs.existsSync(missing)).toBe(false);
  });

  test('adds exact, path-only fallback, host-placeholder, and unmatched coverage hints', async () => {
    const dir = trackTempDir();
    const regDir = trackTempDir('mokutab-insights-reg-');
    const file = dayFile(dir, '2026-12-09');

    const writeFn = (relPath: string, def: Record<string, any>) => {
      const full = path.join(regDir, relPath);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, toYaml(def as any));
    };

    writeFn('orders/approve.yaml', {
      name: 'orders.approve',
      description: 'Approve an order',
      kind: 'write',
      version: 2,
      target: { url: 'https://exact.example.com/' },
      steps: [
        { id: 'go', type: 'navigate', url: 'https://exact.example.com/orders/{args.id}' },
        { id: 'done', type: 'finish', value: { ok: true } },
      ],
    });
    writeFn('items/fallback.yaml', {
      name: 'items.fallback',
      description: 'Function without navigate step',
      kind: 'write',
      version: 2,
      target: { url: 'https://fallback.example.com/items' },
      steps: [
        { id: 'act', type: 'click', selector: '#go' },
        { id: 'done', type: 'finish', value: { ok: true } },
      ],
    });
    writeFn('tenant/form.yaml', {
      name: 'tenant.form',
      description: 'Parameterized host',
      kind: 'write',
      version: 2,
      target: { url: 'https://{args.account}.tenant.example.com/app/form' },
      steps: [
        {
          id: 'go',
          type: 'navigate',
          url: 'https://{args.account}.tenant.example.com/app/form',
        },
        { id: 'done', type: 'finish', value: { ok: true } },
      ],
    });

    // 1. Exact navigate match -> "maybe covered by orders.approve"
    for (const sk of ['c1', 'c2', 'c3']) {
      appendLines(file, [
        makeRecord({
          ts: '2026-12-09T14:00:00.000Z',
          session: { key: sk, pane: 'p1', session: sk },
          tool: 'chrome_navigate',
          host: 'exact.example.com',
          path: '/orders/:id',
          step: { args: {} },
        }),
        makeRecord({
          ts: '2026-12-09T14:00:05.000Z',
          session: { key: sk, pane: 'p1', session: sk },
          tool: 'chrome_click_element',
          host: 'exact.example.com',
          path: '/orders/:id',
          step: { args: { selector: '#approve' } },
        }),
        makeRecord({
          ts: '2026-12-09T14:00:10.000Z',
          session: { key: sk, pane: 'p1', session: sk },
          tool: 'chrome_click_element',
          host: 'exact.example.com',
          path: '/orders/:id',
          step: { args: { selector: '#confirm' } },
        }),
      ]);
    }

    // 2. Repeat WITHOUT navigate step -> "maybe covered by orders.approve (path only)"
    for (const sk of ['n1', 'n2', 'n3']) {
      appendLines(file, [
        makeRecord({
          ts: '2026-12-09T14:10:00.000Z',
          session: { key: sk, pane: 'p2', session: sk },
          tool: 'chrome_click_element',
          host: 'exact.example.com',
          path: '/orders/:id',
          step: { args: { selector: '#step-a' } },
        }),
        makeRecord({
          ts: '2026-12-09T14:10:05.000Z',
          session: { key: sk, pane: 'p2', session: sk },
          tool: 'chrome_click_element',
          host: 'exact.example.com',
          path: '/orders/:id',
          step: { args: { selector: '#step-b' } },
        }),
        makeRecord({
          ts: '2026-12-09T14:10:10.000Z',
          session: { key: sk, pane: 'p2', session: sk },
          tool: 'chrome_click_element',
          host: 'exact.example.com',
          path: '/orders/:id',
          step: { args: { selector: '#step-c' } },
        }),
      ]);
    }

    // 3. Registry fn without navigate step -> "maybe covered by items.fallback (path only)"
    for (const sk of ['f1', 'f2', 'f3']) {
      appendLines(file, [
        makeRecord({
          ts: '2026-12-09T14:20:00.000Z',
          session: { key: sk, pane: 'p3', session: sk },
          tool: 'chrome_navigate',
          host: 'fallback.example.com',
          path: '/items',
          step: { args: {} },
        }),
        makeRecord({
          ts: '2026-12-09T14:20:05.000Z',
          session: { key: sk, pane: 'p3', session: sk },
          tool: 'chrome_click_element',
          host: 'fallback.example.com',
          path: '/items',
          step: { args: { selector: '#item-a' } },
        }),
        makeRecord({
          ts: '2026-12-09T14:20:10.000Z',
          session: { key: sk, pane: 'p3', session: sk },
          tool: 'chrome_click_element',
          host: 'fallback.example.com',
          path: '/items',
          step: { args: { selector: '#item-b' } },
        }),
      ]);
    }

    // 4. Host placeholder in registry URL -> "maybe covered by tenant.form (path only)"
    for (const sk of ['t1', 't2', 't3']) {
      appendLines(file, [
        makeRecord({
          ts: '2026-12-09T14:30:00.000Z',
          session: { key: sk, pane: 'p4', session: sk },
          tool: 'chrome_navigate',
          host: 'acct1.tenant.example.com',
          path: '/app/form',
          step: { args: {} },
        }),
        makeRecord({
          ts: '2026-12-09T14:30:05.000Z',
          session: { key: sk, pane: 'p4', session: sk },
          tool: 'chrome_click_element',
          host: 'acct1.tenant.example.com',
          path: '/app/form',
          step: { args: { selector: '#tenant-save' } },
        }),
        makeRecord({
          ts: '2026-12-09T14:30:10.000Z',
          session: { key: sk, pane: 'p4', session: sk },
          tool: 'chrome_click_element',
          host: 'acct1.tenant.example.com',
          path: '/app/form',
          step: { args: { selector: '#tenant-close' } },
        }),
      ]);
    }

    // 5. Unmatched URL -> no coverage hint
    for (const sk of ['u1', 'u2', 'u3']) {
      appendLines(file, [
        makeRecord({
          ts: '2026-12-09T14:40:00.000Z',
          session: { key: sk, pane: 'p5', session: sk },
          tool: 'chrome_navigate',
          host: 'unmatched.example.com',
          path: '/nowhere',
          step: { args: {} },
        }),
        makeRecord({
          ts: '2026-12-09T14:40:05.000Z',
          session: { key: sk, pane: 'p5', session: sk },
          tool: 'chrome_click_element',
          host: 'unmatched.example.com',
          path: '/nowhere',
          step: { args: { selector: '#u-a' } },
        }),
        makeRecord({
          ts: '2026-12-09T14:40:10.000Z',
          session: { key: sk, pane: 'p5', session: sk },
          tool: 'chrome_click_element',
          host: 'unmatched.example.com',
          path: '/nowhere',
          step: { args: { selector: '#u-b' } },
        }),
      ]);
    }

    const registry = new FnRegistry(regDir);
    const report = await analyzeActionLog({ dir, now: FIXED_NOW, registry });

    const byHost = (host: string, withNav: boolean) =>
      report.repeats.find(
        (r) =>
          r.steps.some((s) => s.includes(host)) &&
          r.steps.some((s) => s.startsWith('chrome_navigate ')) === withNav,
      )!;

    expect(byHost('exact.example.com', true).coverage_hint).toBe('maybe covered by orders.approve');
    expect(byHost('exact.example.com', false).coverage_hint).toBe(
      'maybe covered by orders.approve (path only)',
    );
    expect(byHost('fallback.example.com', true).coverage_hint).toBe(
      'maybe covered by items.fallback (path only)',
    );
    expect(byHost('acct1.tenant.example.com', true).coverage_hint).toBe(
      'maybe covered by tenant.form (path only)',
    );
    expect(byHost('unmatched.example.com', true).coverage_hint).toBeUndefined();
    expect(byHost('unmatched.example.com', true).covered_by).toBeUndefined();
  });

  test('never leaks privacy sentinels or absolute dir in JSON or text output', async () => {
    const dir = trackTempDir('mokutab-sentinel-abs-dir-');
    const file = dayFile(dir, '2026-12-09');

    for (const sk of ['priv-1', 'priv-2', 'priv-3']) {
      appendLines(file, [
        makeRecord({
          ts: '2026-12-09T15:00:01.000Z',
          ms: 443322,
          tab_id: 99887766,
          profile: 'sentinel-profile-xyz',
          query_keys: ['sentinel_qk'],
          ref: 'sentinel-ref',
          coordinates: [12345, 67890],
          uid: 'sentinel-uid',
          session: { key: sk, pane: 'p1', session: 'raw-sess-sentinel' },
          tool: 'chrome_navigate',
          host: 'priv.example.com',
          path: '/view',
          step: { args: { ref: 'sentinel-step-ref', uid: 'sentinel-step-uid' } },
        }),
        makeRecord({
          ts: '2026-12-09T15:00:02.000Z',
          ms: 443322,
          tab_id: 99887766,
          profile: 'sentinel-profile-xyz',
          session: { key: sk, pane: 'p1', session: 'raw-sess-sentinel' },
          tool: 'chrome_click_element',
          host: 'priv.example.com',
          path: '/view',
          step: { args: { selector: '#priv-btn', coordinates: [12345, 67890] } },
        }),
        makeRecord({
          ts: '2026-12-09T15:00:03.000Z',
          ms: 443322,
          tab_id: 99887766,
          profile: 'sentinel-profile-xyz',
          session: { key: sk, pane: 'p1', session: 'raw-sess-sentinel' },
          tool: 'chrome_fill_or_select',
          host: 'priv.example.com',
          path: '/view',
          step: {
            args: {
              selector: '#priv-in',
              value: { redacted: true, length: 9911 },
              uid: 'sentinel-fill-uid',
            },
          },
        }),
      ]);
    }

    const report = await analyzeActionLog({ dir, now: FIXED_NOW, registry: null });
    const jsonStr = JSON.stringify(report);
    const textStr = formatInsightsText(report);

    for (const sentinel of [
      'sentinel-abs-dir-',
      dir,
      '99887766',
      'sentinel-profile-xyz',
      '443322',
      'sentinel_qk',
      'sentinel-ref',
      '12345',
      '67890',
      'sentinel-uid',
      'raw-sess-sentinel',
      'sentinel-step-ref',
      'sentinel-fill-uid',
      '9911',
    ]) {
      expect(jsonStr).not.toContain(sentinel);
      expect(textStr).not.toContain(sentinel);
    }
  });

  test('caps repeats, stuck points, and retry loops at 20 items each', async () => {
    const dir = trackTempDir();
    const file = dayFile(dir, '2026-12-09');
    const lines: Array<Record<string, any>> = [];
    const labels = ['alpha', 'beta', 'gamma'];

    for (let g = 0; g < 25; g++) {
      for (let s = 0; s < 3; s++) {
        const sk = `rep-${g}-${s}`;
        for (let k = 0; k < 3; k++) {
          lines.push(
            makeRecord({
              ts: `2026-12-09T10:${String(g).padStart(2, '0')}:0${k}.000Z`,
              session: { key: sk, pane: 'p1', session: sk },
              tool: 'chrome_click_element',
              host: `h${g}.example.com`,
              path: `/p${g}`,
              step: { args: { selector: `#btn-${labels[k]}` } },
            }),
          );
        }
      }

      for (let e = 0; e < 3; e++) {
        lines.push(
          makeRecord({
            ts: `2026-12-09T11:${String(g).padStart(2, '0')}:0${e}.000Z`,
            session: { key: `err-${g}`, pane: 'p2', session: `err-${g}` },
            tool: 'chrome_click_element',
            host: `err${g}.example.com`,
            path: '/fail',
            outcome: 'error',
            error_code: `ErrCode${g}`,
          }),
        );
      }

      for (let r = 0; r < 3; r++) {
        lines.push(
          makeRecord({
            ts: `2026-12-09T12:${String(g).padStart(2, '0')}:0${r}.000Z`,
            session: { key: `loop-${g}`, pane: 'p3', session: `loop-${g}` },
            tool: 'chrome_click_element',
            host: `loop${g}.example.com`,
            path: '/retry',
            step: { args: { selector: '#retry-btn' } },
          }),
        );
      }
    }

    appendLines(file, lines);
    const report = await analyzeActionLog({ dir, now: FIXED_NOW, registry: null });
    expect(report.repeats).toHaveLength(20);
    expect(report.stuck_points).toHaveLength(20);
    expect(report.retry_loops).toHaveLength(20);
  });

  test('streams 50,000 lines across 14 files one file at a time and bounds candidate records deterministically', async () => {
    const dir = trackTempDir();
    const baseMs = Date.UTC(2026, 10, 26, 8, 0, 0);
    const totalFiles = 14;
    const totalLines = 50_000;
    const basePerFile = Math.floor(totalLines / totalFiles);
    let remainder = totalLines % totalFiles;

    for (let f = 0; f < totalFiles; f++) {
      const count = basePerFile + (remainder-- > 0 ? 1 : 0);
      const day = new Date(baseMs + f * 24 * 60 * 60 * 1000);
      const yyyy = day.getUTCFullYear();
      const mm = String(day.getUTCMonth() + 1).padStart(2, '0');
      const dd = String(day.getUTCDate()).padStart(2, '0');
      const filePath = dayFile(dir, `${yyyy}-${mm}-${dd}`);
      const ws = fs.createWriteStream(filePath, { encoding: 'utf8' });
      for (let i = 0; i < count; i++) {
        const sk = `bulk-${f}-${i % 40}`;
        const ts = new Date(day.getTime() + (i % 40) * 1000).toISOString();
        const tool =
          i % 3 === 0
            ? 'chrome_navigate'
            : i % 3 === 1
              ? 'chrome_click_element'
              : 'chrome_fill_or_select';
        const step =
          tool === 'chrome_navigate'
            ? { args: {} }
            : tool === 'chrome_click_element'
              ? { args: { selector: '#go' } }
              : { args: { selector: '#q', value: { redacted: true, length: i % 10 } } };
        ws.write(
          JSON.stringify({
            v: 1,
            ts,
            bridge_version: '2.9.0',
            ms: 5,
            session: { key: sk, pane: 'w1:p1', session: sk },
            profile: 'work',
            tool,
            tab_id: 1,
            host: 'bulk.example.com',
            path: '/records/:id',
            outcome: 'ok',
            step,
          }) + '\n',
        );
      }
      await new Promise<void>((resolve) => ws.end(resolve));
    }

    let activeStreams = 0;
    let maxActiveStreams = 0;
    let openedCount = 0;
    const trackedReadStream: typeof fs.createReadStream = ((p: any, opts: any) => {
      activeStreams += 1;
      openedCount += 1;
      if (activeStreams > maxActiveStreams) maxActiveStreams = activeStreams;
      const stream = fs.createReadStream(p, opts);
      stream.once('close', () => {
        activeStreams -= 1;
      });
      return stream;
    }) as typeof fs.createReadStream;

    let metrics: ActionInsightsMetrics | null = null;
    const report = await analyzeActionLog({
      dir,
      days: 14,
      now: FIXED_NOW,
      registry: null,
      createReadStream: trackedReadStream,
      onMetrics: (m) => {
        metrics = m;
      },
    });

    expect(openedCount).toBe(14);
    expect(maxActiveStreams).toBe(1);
    expect(activeStreams).toBe(0);
    expect(report.stats.files_read).toBe(14);
    expect(report.stats.lines_read).toBe(50_000);
    expect(report.stats.events).toBe(50_000);
    expect(report.repeats.length).toBeGreaterThan(0);
    expect(metrics).not.toBeNull();
    expect(metrics!.peakRichCandidates).toBeLessThanOrEqual(30);
    expect(metrics!.pass2Targets).toBe(report.repeats.length);
  });

  test('two-pass mining allocates rich candidate records only for frequent sequences under high token cardinality', async () => {
    const dir = trackTempDir();
    const file = dayFile(dir, '2026-12-09');
    const ws = fs.createWriteStream(file, { encoding: 'utf8' });

    // 900 sessions * 3 unique tokens each = 2,700 non-repeating tokens
    for (let s = 0; s < 900; s++) {
      const sk = `uniq-${s}`;
      for (let k = 0; k < 3; k++) {
        ws.write(
          JSON.stringify(
            makeRecord({
              ts: `2026-12-09T08:${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}.${k}00Z`,
              session: { key: sk, pane: 'p1', session: sk },
              tool: 'chrome_click_element',
              host: 'hi.example.com',
              path: '/u',
              step: { args: { selector: `#tok-${alphaSuffix(s * 3 + k)}` } },
            }),
          ) + '\n',
        );
      }
    }

    // Plus 1 sequence repeated across 3 sessions
    for (const sk of ['shared-1', 'shared-2', 'shared-3']) {
      for (const sel of ['#common-a', '#common-b', '#common-c']) {
        ws.write(
          JSON.stringify(
            makeRecord({
              ts: '2026-12-09T12:00:00.000Z',
              session: { key: sk, pane: 'p2', session: sk },
              tool: 'chrome_click_element',
              host: 'hi.example.com',
              path: '/shared',
              step: { args: { selector: sel } },
            }),
          ) + '\n',
        );
      }
    }
    await new Promise<void>((resolve) => ws.end(resolve));

    let metrics: ActionInsightsMetrics | null = null;
    const report = await analyzeActionLog({
      dir,
      now: FIXED_NOW,
      registry: null,
      onMetrics: (m) => {
        metrics = m;
      },
    });

    expect(metrics).not.toBeNull();
    expect(metrics!.peakCountingKeys).toBeGreaterThan(900);
    expect(metrics!.peakRichCandidates).toBe(1);
    expect(metrics!.pass2Targets).toBe(1);
    expect(report.repeats).toHaveLength(1);
  });

  test('CLI wiring flushes >64 KiB piped JSON without truncation, validates --days, and supports --no-registry', async () => {
    const dir = trackTempDir();
    const regDir = trackTempDir('mokutab-cli-reg-');
    const file = dayFile(dir, '2026-12-09');
    const lines: Array<Record<string, any>> = [];
    const labels = ['alpha', 'beta', 'gamma'];

    // Write 20+ repeats, stuck points, and retry bursts with verbose selectors to exceed 64 KiB JSON.
    const longPad = 'very_long_selector_prefix_segment_'.repeat(7);
    for (let g = 0; g < 22; g++) {
      for (let s = 0; s < 3; s++) {
        const sk = `cli-rep-${g}-${s}`;
        for (let k = 0; k < 8; k++) {
          lines.push(
            makeRecord({
              ts: `2026-12-09T10:${String(g).padStart(2, '0')}:0${k}.000Z`,
              session: { key: sk, pane: `w1:p${g}`, session: sk },
              tool: k === 0 ? 'chrome_navigate' : 'chrome_click_element',
              host: `cli-${alphaSuffix(g)}.example.com`,
              path: `/flow/${alphaSuffix(g)}`,
              step:
                k === 0
                  ? { args: {} }
                  : {
                      args: {
                        selector: `#${longPad}${labels[k % labels.length]}_${alphaSuffix(k)}`,
                      },
                    },
            }),
          );
        }
      }
      for (let e = 0; e < 3; e++) {
        lines.push(
          makeRecord({
            ts: `2026-12-09T11:${String(g).padStart(2, '0')}:0${e}.000Z`,
            session: { key: `cli-err-${g}`, pane: `w2:p${g}`, session: `cli-err-${g}` },
            tool: 'chrome_click_element',
            host: `err-${alphaSuffix(g)}.example.com`,
            path: `/err/${alphaSuffix(g)}`,
            outcome: 'error',
            error_code: `CliErr${alphaSuffix(g)}`,
          }),
        );
      }
      for (let r = 0; r < 3; r++) {
        lines.push(
          makeRecord({
            ts: `2026-12-09T12:${String(g).padStart(2, '0')}:0${r}.000Z`,
            session: { key: `cli-loop-${g}`, pane: `w3:p${g}`, session: `cli-loop-${g}` },
            tool: 'chrome_click_element',
            host: `loop-${alphaSuffix(g)}.example.com`,
            path: `/loop/${alphaSuffix(g)}`,
            step: { args: { selector: `#${longPad}retry` } },
          }),
        );
      }
    }
    appendLines(file, lines);

    const fnPath = path.join(regDir, 'cli', 'flow.yaml');
    fs.mkdirSync(path.dirname(fnPath), { recursive: true });
    fs.writeFileSync(
      fnPath,
      toYaml({
        name: 'cli.flow',
        description: 'CLI registry test',
        kind: 'write',
        version: 2,
        target: { url: `https://cli-${alphaSuffix(0)}.example.com/` },
        steps: [
          {
            id: 'go',
            type: 'navigate',
            url: `https://cli-${alphaSuffix(0)}.example.com/flow/${alphaSuffix(0)}`,
          },
          { id: 'done', type: 'finish', value: { ok: true } },
        ],
      } as any),
    );

    // 1. Large piped JSON output (> 64 KiB) with registry enabled via MOKUTAB_FN_DIR
    const bigRes = await runCli(['insights', '--days', '365', '--json', '--dir', dir], {
      MOKUTAB_FN_DIR: regDir,
    });
    expect(bigRes.code).toBe(0);
    expect(Buffer.byteLength(bigRes.stdout, 'utf8')).toBeGreaterThan(65536);
    const parsedBig = JSON.parse(bigRes.stdout);
    expect('dir' in parsedBig).toBe(false);
    expect(parsedBig.repeats).toHaveLength(20);
    expect(parsedBig.stuck_points).toHaveLength(20);
    expect(parsedBig.retry_loops).toHaveLength(20);
    expect(
      parsedBig.repeats.some((r: any) => r.coverage_hint === 'maybe covered by cli.flow'),
    ).toBe(true);

    // The shared folder is read too
    const viaShared = await runCli(['insights', '--days', '365', '--json', '--dir', dir], {
      MOKUTAB_FN_DIR: makeTempDir(),
      MOKUTAB_SHARED_FN_DIR: regDir,
    });
    expect(viaShared.stdout).toContain('maybe covered by cli.flow');

    // 2. --no-registry skips reading MOKUTAB_FN_DIR
    const noRegRes = await runCli(
      ['insights', '--days', '365', '--json', '--dir', dir, '--no-registry'],
      { MOKUTAB_FN_DIR: regDir, MOKUTAB_SHARED_FN_DIR: regDir },
    );
    expect(noRegRes.code).toBe(0);
    const parsedNoReg = JSON.parse(noRegRes.stdout);
    expect(parsedNoReg.repeats.some((r: any) => Boolean(r.coverage_hint))).toBe(false);

    // 3. Invalid --days validation
    for (const badDays of ['0', 'abc', '1.5']) {
      const badRes = await runCli(['insights', '--days', badDays, '--dir', dir]);
      expect(badRes.code).toBe(1);
      expect(badRes.stderr).toContain('--days must be a positive integer');
    }
  }, 30_000);

  test('buildStepToken unifies redacted lengths and keeps structural parts', () => {
    const t1 = buildStepToken({
      tool: 'chrome_computer',
      host: 'example.com',
      path: '/orders/:id',
      step: { args: { action: 'fill', selector: '#amount', value: { redacted: true, length: 3 } } },
    });
    const t2 = buildStepToken({
      tool: 'chrome_computer',
      host: 'example.com',
      path: '/orders/:id',
      step: {
        args: { action: 'fill', selector: '#amount', value: { redacted: true, length: 25 } },
      },
    });
    expect(t1).toBe(t2);
    expect(t1).toBe('chrome_computer example.com/orders/:id fill #amount value=redacted');
  });
});
