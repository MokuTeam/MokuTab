import { afterEach, describe, expect, jest, test } from '@jest/globals';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  ACTION_INSIGHTS_VERSION,
  analyzeActionLog,
  buildStepToken,
  formatInsightsText,
} from './action-insights';
import { FnRegistry, toYaml } from './fn-registry';
import { runInsights } from '../scripts/insights';

function makeTempDir(prefix = 'mokutab-insights-test-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function dayFile(dir: string, date: string): string {
  return path.join(dir, `${date}.jsonl`);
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

    // 4th session runs only [A, B, C] -> [A, B, C] has support 4 (kept!), [B, C, D] has support 3 (dropped under [A, B, C, D]!)
    appendLines(file, [
      stepA('2026-12-09T11:00:00.000Z', 's4', 'w1:p4'),
      stepB('2026-12-09T11:00:10.000Z', 's4', 'w1:p4'),
      stepC('2026-12-09T11:00:20.000Z', 's4', 'w1:p4', 12),
    ]);

    // Sequence in only 2 distinct sessions (even though s5 repeats it after a 15m split) -> NOT reported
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

    // Immediate repeats [A, A, A, read, error, B, C] -> collapses to [A, B, C]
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

  test('detects stuck points (>= 3 errors), retry loops (>= 3 in 2m), and skips bad lines and markers', async () => {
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
      // Retry loop: 4 calls of same token within 2 minutes in r1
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
      // Spread > 2 minutes apart (0s, 90s, 180s) -> NOT a retry loop
      makeRecord({
        ts: '2026-12-09T12:00:00.000Z',
        session: { key: 'r2', pane: 'w1:p6', session: 'r2' },
        tool: 'chrome_read_page',
        host: 'slow.example.com',
        path: '/slow',
      }),
      makeRecord({
        ts: '2026-12-09T12:01:30.000Z',
        session: { key: 'r2', pane: 'w1:p6', session: 'r2' },
        tool: 'chrome_read_page',
        host: 'slow.example.com',
        path: '/slow',
      }),
      makeRecord({
        ts: '2026-12-09T12:03:00.000Z',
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
        total_calls: 4,
        sessions: 1,
        panes: ['w1:p5'],
        examples: [
          {
            session_key: 'r1',
            pane: 'w1:p5',
            calls: 4,
            first_ts: '2026-12-09T11:00:00.000Z',
            last_ts: '2026-12-09T11:01:30.000Z',
          },
        ],
      },
    ]);
  });

  test('handles missing directory without creating it and prints "no action log yet"', async () => {
    const root = trackTempDir();
    const missing = path.join(root, 'does-not-exist');

    const report = await analyzeActionLog({ dir: missing, now: FIXED_NOW, registry: null });
    expect(report.exists).toBe(false);
    expect(report.repeats).toEqual([]);
    expect(report.stuck_points).toEqual([]);
    expect(report.retry_loops).toEqual([]);
    expect(formatInsightsText(report)).toBe('no action log yet');

    const chunks: string[] = [];
    const code = await runInsights({
      dir: missing,
      now: FIXED_NOW,
      registry: null,
      write: (text) => chunks.push(text),
    });
    expect(code).toBe(0);
    expect(chunks.join('')).toBe('no action log yet\n');
    expect(fs.existsSync(missing)).toBe(false);
  });

  test('adds coverage hints from a read-only fake registry and formats CLI text & --json output', async () => {
    const dir = trackTempDir();
    const regDir = trackTempDir('mokutab-insights-reg-');
    const file = dayFile(dir, '2026-12-09');

    const fnDef = {
      name: 'orders.approve',
      description: 'Approve an order',
      kind: 'write',
      version: 2,
      target: { url: 'https://example.com/' },
      steps: [
        { id: 'go', type: 'navigate', url: 'https://example.com/orders/{args.id}' },
        { id: 'done', type: 'finish', value: { ok: true } },
      ],
    };
    const fnPath = path.join(regDir, 'orders', 'approve.yaml');
    fs.mkdirSync(path.dirname(fnPath), { recursive: true });
    fs.writeFileSync(fnPath, toYaml(fnDef as any));

    for (const sk of ['c1', 'c2', 'c3']) {
      appendLines(file, [
        makeRecord({
          ts: '2026-12-09T14:00:00.000Z',
          session: { key: sk, pane: 'w1:p7', session: sk },
          tool: 'chrome_navigate',
          host: 'example.com',
          path: '/orders/:id',
          step: { args: {} },
        }),
        makeRecord({
          ts: '2026-12-09T14:00:05.000Z',
          session: { key: sk, pane: 'w1:p7', session: sk },
          tool: 'chrome_click_element',
          host: 'example.com',
          path: '/orders/:id',
          step: { args: { selector: '#approve' } },
        }),
        makeRecord({
          ts: '2026-12-09T14:00:10.000Z',
          session: { key: sk, pane: 'w1:p7', session: sk },
          tool: 'chrome_click_element',
          host: 'example.com',
          path: '/orders/:id',
          step: { args: { selector: '#confirm' } },
        }),
      ]);
    }

    const registry = new FnRegistry(regDir);
    const textChunks: string[] = [];
    const textCode = await runInsights({
      dir,
      now: FIXED_NOW,
      registry,
      write: (t) => textChunks.push(t),
    });
    expect(textCode).toBe(0);
    const textOut = textChunks.join('');
    expect(textOut).toContain('maybe covered by orders.approve');
    expect(textOut).toContain('1) chrome_navigate example.com/orders/:id');
    expect(textOut).toContain('2) chrome_click_element example.com/orders/:id #approve');
    expect(textOut).toContain('3) chrome_click_element example.com/orders/:id #confirm');

    const jsonChunks: string[] = [];
    const jsonCode = await runInsights({
      dir,
      json: true,
      now: FIXED_NOW,
      registry,
      write: (t) => jsonChunks.push(t),
    });
    expect(jsonCode).toBe(0);
    const parsed = JSON.parse(jsonChunks.join(''));
    expect(parsed.repeats[0].covered_by).toEqual(['orders.approve']);
    expect(parsed.repeats[0].coverage_hint).toBe('maybe covered by orders.approve');
    expect(fs.readdirSync(dir)).toEqual(['2026-12-09.jsonl']);
  });

  test('caps repeats, stuck points, and retry loops at 20 items each', async () => {
    const dir = trackTempDir();
    const file = dayFile(dir, '2026-12-09');
    const lines: Array<Record<string, any>> = [];

    for (let g = 0; g < 25; g++) {
      // 25 distinct 3-step sequences in 3 sessions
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
              step: { args: { selector: `#btn-${k}` } },
            }),
          );
        }
      }

      // 25 distinct stuck points (3 errors each)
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

      // 25 distinct retry loops (3 rapid calls each)
      for (let r = 0; r < 3; r++) {
        lines.push(
          makeRecord({
            ts: `2026-12-09T12:${String(g).padStart(2, '0')}:0${r}.000Z`,
            session: { key: `loop-${g}`, pane: 'p3', session: `loop-${g}` },
            tool: 'chrome_read_page',
            host: `loop${g}.example.com`,
            path: '/wait',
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

  test('streams 50,000 lines across 14 files one file at a time without readFileSync', async () => {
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

    const heapBefore = process.memoryUsage().heapUsed;
    const started = Date.now();
    const report = await analyzeActionLog({
      dir,
      days: 14,
      now: FIXED_NOW,
      registry: null,
      createReadStream: trackedReadStream,
    });
    const elapsedMs = Date.now() - started;
    const heapDeltaMb = (process.memoryUsage().heapUsed - heapBefore) / (1024 * 1024);

    expect(openedCount).toBe(14);
    expect(maxActiveStreams).toBe(1);
    expect(activeStreams).toBe(0);
    expect(elapsedMs).toBeLessThan(5000);
    expect(heapDeltaMb).toBeLessThan(64);
    expect(report.stats.files_read).toBe(14);
    expect(report.stats.lines_read).toBe(50_000);
    expect(report.stats.events).toBe(50_000);
    expect(report.repeats.length).toBeGreaterThan(0);
  });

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
