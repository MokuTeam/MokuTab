/**
 * Browser functions: turn a session's journaled calls into a YAML draft.
 *
 * The draft translates navigate, javascript, waits and interactions into
 * FnDefinition steps, replaces every fill value / free-text typed input with
 * named params ({fill_1}, ...), marks non-replayable snapshot uid calls and
 * non-http navigations with explicit placeholder js steps + warnings, validates
 * with validateDefinition, and serializes YAML in the same shape
 * chrome_fn_get(out_file) writes.
 */

import * as fs from 'fs';
import * as path from 'path';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import {
  FN_KINDS,
  validateDefinition,
  type FnDefinition,
  type FnKind,
  type FnStep,
  type FnTarget,
  type ParamSchema,
} from './fn-definition';
import { toYaml } from './fn-registry';
import type { JournalEntry, SessionJournal } from './fn-journal';

export const DEFAULT_DRAFT_NAME = 'draft.function';
export const DEFAULT_DRAFT_DESCRIPTION =
  'Draft generated from session calls (replace with what this function does).';
export const WRITE_COMMIT_WARNING =
  'mark the step that writes with commit: true and set verify_hint';
export const LARGE_INLINE_DRAFT_BYTES = 16 * 1024;
export const MAX_INLINE_DRAFT_YAML_BYTES = 64 * 1024;

const INTERACTIVE_TOOLS: ReadonlySet<string> = new Set([
  'chrome_click_element',
  'chrome_fill_or_select',
  'chrome_keyboard',
  'chrome_computer',
  'chrome_snapshot_click',
  'chrome_snapshot_fill',
  'chrome_snapshot_fill_form',
  'chrome_act',
]);

export interface DraftParamInfo {
  name: string;
  type: 'string';
  description: string;
  step: string;
}

export interface DraftBuildResult {
  definition: FnDefinition;
  yaml: string;
  warnings: string[];
  params: DraftParamInfo[];
}

export interface DraftSummaryEntry {
  seq: number;
  ts: string;
  tool: string;
  tab_id: number | null;
  url: string | null;
  note: string;
}

function textResult(body: unknown, isError = false): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(body, null, 2) }], isError };
}

function errorResult(message: string): CallToolResult {
  return { content: [{ type: 'text', text: `Error: ${message}` }], isError: true };
}

function isHttpUrl(value: unknown): value is string {
  return typeof value === 'string' && /^https?:\/\//i.test(value);
}

function hostOf(url: string): string | undefined {
  try {
    const host = new URL(url).host.toLowerCase();
    return host || undefined;
  } catch {
    return undefined;
  }
}

export function escapeTemplate(text: string): string {
  return text.replace(/\{/g, '{{').replace(/\}/g, '}}');
}

function escapeValueTemplates(value: unknown): unknown {
  if (typeof value === 'string') return escapeTemplate(value);
  if (Array.isArray(value)) return value.map((item) => escapeValueTemplates(item));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      out[key] = escapeValueTemplates(item);
    }
    return out;
  }
  return value;
}

function setAtPath(
  target: Record<string, unknown>,
  keyPath: Array<string | number>,
  value: unknown,
): void {
  if (keyPath.length === 0) return;
  let cursor: any = target;
  for (let i = 0; i < keyPath.length - 1; i++) {
    const segment = keyPath[i];
    if (cursor === null || cursor === undefined || typeof cursor !== 'object') return;
    cursor = cursor[segment];
  }
  if (cursor !== null && cursor !== undefined && typeof cursor === 'object') {
    cursor[keyPath[keyPath.length - 1]] = value;
  }
}

const VALUE_LITERAL_PATTERN =
  /(?:\.(?:value|defaultValue|textContent|innerText)\s*=\s*|\[\s*(['"])value\1\s*\]\s*=\s*|\.setAttribute\s*\(\s*(['"])value\2\s*,\s*|\.execCommand\s*\(\s*(['"])insertText\3\s*,[^,]+,\s*|\.call\s*\([^,)]+,\s*)(?:"([^"\\]*(?:\\.[^"\\]*)*)"|'([^'\\]*(?:\\.[^'\\]*)*)'|`([^`$\\]*(?:(?:\\.|\$(?!\{))[^`$\\]*)*)`)/g;

export function hasJsLiteralValueAssignment(code: string): boolean {
  VALUE_LITERAL_PATTERN.lastIndex = 0;
  for (const match of code.matchAll(VALUE_LITERAL_PATTERN)) {
    const literal = match[4] ?? match[5] ?? match[6] ?? '';
    if (literal.length > 0) return true;
  }
  return false;
}

export function summarizeEntry(entry: JournalEntry): DraftSummaryEntry {
  const url = entry.nonHttpNavigate
    ? null
    : (entry.url ??
      (entry.tool === 'chrome_navigate' && isHttpUrl(entry.args.url) ? entry.args.url : null));

  let note = '';
  if (entry.nonReplayable) {
    note = 'not replayable (snapshot uid)';
  } else if (entry.nonHttpNavigate) {
    note = 'not replayable (non-http navigate)';
  } else if (entry.tool === 'chrome_javascript') {
    const code = typeof entry.args.code === 'string' ? entry.args.code : '';
    if (entry.truncated) note = 'js (truncated >64 KB)';
    else if (entry.hadUids) note = 'js (used snapshot uids)';
    else note = `js (${code.length} chars)`;
  } else if (entry.tool === 'chrome_navigate') {
    if (entry.args.refresh) note = 'refresh';
    else if (entry.args.url === 'back' || entry.args.url === 'forward') {
      note = `history (${entry.args.url})`;
    } else {
      note = 'navigate';
    }
  } else if (entry.paramSlots.length > 0) {
    const hints = entry.paramSlots
      .map((slot) => slot.targetHint)
      .filter((h): h is string => Boolean(h));
    note = hints.length > 0 ? `param (${hints.join(', ')})` : 'param';
  } else if (entry.tool === 'chrome_computer') {
    note = `action=${String(entry.args.action ?? '')}`;
  } else if (entry.tool === 'chrome_click_element') {
    note = String(entry.args.selector ?? entry.args.ref ?? 'click');
  }

  return {
    seq: entry.seq,
    ts: new Date(entry.ts).toISOString(),
    tool: entry.tool,
    tab_id: entry.tabId,
    url,
    note,
  };
}

export function buildFunctionDraft(
  entries: JournalEntry[],
  options: { name?: string; kind?: FnKind } = {},
): DraftBuildResult {
  const name = options.name?.trim() || DEFAULT_DRAFT_NAME;
  const kind: FnKind = options.kind ?? 'read';
  const warnings: string[] = [];

  const realTabs: number[] = [];
  let hasNullTab = false;
  for (const entry of entries) {
    if (entry.tabId === null) {
      hasNullTab = true;
    } else if (!realTabs.includes(entry.tabId)) {
      realTabs.push(entry.tabId);
    }
  }
  if (realTabs.length > 1 || (realTabs.length >= 1 && hasNullTab)) {
    const tabLabels = [...realTabs.map(String), ...(hasNullTab ? ['unknown'] : [])];
    warnings.push(`calls span tabs (${tabLabels.join(', ')}); pass tab_id`);
  }

  const firstNavIndex = entries.findIndex(
    (entry) =>
      entry.tool === 'chrome_navigate' &&
      !entry.nonHttpNavigate &&
      (isHttpUrl(entry.args.url) || isHttpUrl(entry.url)),
  );

  let rawTargetUrl = '';
  let targetHost: string | undefined;

  if (firstNavIndex >= 0) {
    const firstNav = entries[firstNavIndex];
    const requestedUrl = isHttpUrl(firstNav.args.url) ? firstNav.args.url : undefined;
    const landedUrl = isHttpUrl(firstNav.url) ? firstNav.url : undefined;
    rawTargetUrl = requestedUrl ?? landedUrl ?? '';
    const requestedHost = requestedUrl ? hostOf(requestedUrl) : undefined;
    const landedHost = landedUrl ? hostOf(landedUrl) : undefined;
    targetHost = landedHost ?? requestedHost;

    if (requestedHost && landedHost && requestedHost !== landedHost) {
      warnings.push(
        `target.host set to landed host "${landedHost}" (requested "${requestedHost}"); verify redirect before saving`,
      );
    }
    if (firstNavIndex > 0) {
      const earlierUrl = entries
        .slice(0, firstNavIndex)
        .find((entry) => isHttpUrl(entry.url) && entry.url !== rawTargetUrl);
      if (earlierUrl) {
        warnings.push('calls before the first navigate ran on a different URL');
      }
    }
    for (const key of firstNav.redacted_keys ?? []) {
      warnings.push(`target.url: query value for ${key} removed; make it a param`);
    }
  } else {
    const firstWithUrl = entries.find((entry) => isHttpUrl(entry.url));
    if (firstWithUrl?.url) {
      rawTargetUrl = firstWithUrl.url;
      targetHost = hostOf(rawTargetUrl);
      warnings.push(
        'no navigate call in this range; target.url is the URL after the first call and may be the wrong start page',
      );
    } else {
      warnings.push('no http(s) URL was recorded in this range; set target.url and target.host');
    }
  }

  const target: FnTarget = {
    url: rawTargetUrl ? escapeTemplate(rawTargetUrl) : '',
  };
  if (targetHost) target.host = targetHost;

  const profiles: string[] = [];
  for (const entry of entries) {
    if (entry.profile && !profiles.includes(entry.profile)) {
      profiles.push(entry.profile);
    }
  }
  if (profiles.length >= 1) target.profile = profiles[0];
  if (profiles.length > 1) {
    warnings.push(
      `calls span multiple profiles (${profiles.join(', ')}); target.profile set to "${profiles[0]}"`,
    );
  }

  const steps: FnStep[] = [];
  const paramsProperties: Record<string, ParamSchema> = {};
  const paramsRequired: string[] = [];
  const paramsList: DraftParamInfo[] = [];

  let stepCounter = 0;
  let paramCounter = 0;
  let lastJsStepId: string | null = null;
  let hasInteractiveStep = false;

  for (let i = 0; i < entries.length; i++) {
    if (i === firstNavIndex) continue;
    const entry = entries[i];
    const id = `s${++stepCounter}`;

    if (INTERACTIVE_TOOLS.has(entry.tool)) {
      hasInteractiveStep = true;
    }

    if (entry.tool === 'chrome_navigate') {
      for (const key of entry.redacted_keys ?? []) {
        warnings.push(`step ${id}: query value for ${key} removed; make it a param`);
      }
    }

    if (entry.nonReplayable) {
      steps.push({
        id,
        type: 'js',
        code: `throw new Error(${JSON.stringify(`TODO: replace non-replayable ${entry.tool} (snapshot uids do not survive a reload)`)});`,
      });
      warnings.push(
        `step ${id}: ${entry.tool} uses snapshot uids which do not survive a reload; replace the placeholder with a CSS selector step or js`,
      );
      continue;
    }

    if (entry.nonHttpNavigate) {
      steps.push({
        id,
        type: 'js',
        code: 'throw new Error("TODO: replace non-http navigation (only http(s) URLs are replayable)");',
      });
      warnings.push(
        `step ${id}: non-http navigation is not replayable; replace the placeholder with an http(s) navigate step`,
      );
      continue;
    }

    if (entry.tool === 'chrome_navigate') {
      if (isHttpUrl(entry.args.url)) {
        steps.push({ id, type: 'navigate', url: escapeTemplate(entry.args.url) });
      } else if (entry.args.refresh === true && isHttpUrl(entry.url)) {
        steps.push({ id, type: 'navigate', url: escapeTemplate(entry.url) });
      } else {
        const navArg = String(entry.args.url ?? (entry.args.refresh ? 'refresh' : ''));
        const code =
          navArg === 'back'
            ? 'history.back();'
            : navArg === 'forward'
              ? 'history.forward();'
              : navArg === 'refresh'
                ? 'location.reload();'
                : 'history.go(0);';
        steps.push({ id, type: 'js', code });
        warnings.push(
          `step ${id}: non-URL navigation (${navArg || 'unknown'}); review or replace with an explicit navigate step and wait_for`,
        );
      }
      continue;
    }

    if (entry.tool === 'chrome_javascript') {
      const code = String(entry.args.code ?? '');
      steps.push({ id, type: 'js', code });
      lastJsStepId = id;
      if (entry.truncated) {
        warnings.push(`step ${id}: javascript code exceeded 64 KB and was truncated`);
      }
      if (entry.hadUids) {
        warnings.push(
          `step ${id}: chrome_javascript used snapshot uids (elements); replace with CSS selectors`,
        );
      }
      if (hasJsLiteralValueAssignment(code)) {
        warnings.push(
          `step ${id}: js assigns a string literal to a field value; if it holds typed text, move it to a param`,
        );
      }
      continue;
    }

    const stepArgs = escapeValueTemplates(entry.args) as Record<string, unknown>;
    const hasSelector = typeof stepArgs.selector === 'string' && stepArgs.selector.trim() !== '';
    if (typeof stepArgs.ref === 'string' && !hasSelector) {
      warnings.push(`step ${id}: ${stepArgs.ref} does not survive a reload; use a CSS selector`);
    }
    if (typeof stepArgs.startRef === 'string') {
      warnings.push(
        `step ${id}: ${stepArgs.startRef} does not survive a reload; use a CSS selector`,
      );
    }
    if (Array.isArray(stepArgs.elements)) {
      for (const el of stepArgs.elements) {
        if (typeof el?.ref === 'string') {
          warnings.push(`step ${id}: ${el.ref} does not survive a reload; use a CSS selector`);
        }
      }
    }
    if (typeof stepArgs.frameId === 'number') {
      warnings.push(
        `step ${id}: frameId ${stepArgs.frameId} does not survive a reload; use a CSS selector or js in the target frame`,
      );
    }
    if (stepArgs.coordinates !== undefined || stepArgs.startCoordinates !== undefined) {
      warnings.push(`step ${id}: coordinates do not survive a reload; use a CSS selector`);
    }

    for (const slot of entry.paramSlots) {
      const paramName = `fill_${++paramCounter}`;
      const description = slot.targetHint
        ? `Value for ${entry.tool} (${slot.targetHint})`
        : `Value for ${entry.tool} (${id})`;
      paramsProperties[paramName] = { type: 'string', description };
      paramsRequired.push(paramName);
      paramsList.push({ name: paramName, type: 'string', description, step: id });
      setAtPath(stepArgs, slot.path, `{${paramName}}`);
    }
    steps.push({
      id,
      type: 'tool',
      tool: entry.tool,
      ...(Object.keys(stepArgs).length > 0 ? { args: stepArgs } : {}),
    });
  }

  const finishId = `s${++stepCounter}`;
  steps.push(
    lastJsStepId
      ? { id: finishId, type: 'finish', value: `{prev.${lastJsStepId}}` }
      : { id: finishId, type: 'finish' },
  );

  const definition: FnDefinition = {
    name,
    description: DEFAULT_DRAFT_DESCRIPTION,
    kind,
    ...(paramsRequired.length > 0
      ? {
          params: {
            type: 'object',
            properties: paramsProperties,
            required: paramsRequired,
          },
        }
      : {}),
    target,
    steps,
  };

  if (kind === 'read' && hasInteractiveStep) {
    warnings.push(
      'this flow clicks or types; if it changes data, use kind write and mark the commit step',
    );
  }

  const validationErrors = validateDefinition(definition);
  const hasCommitError = validationErrors.some((err) => err.includes('commit: true'));
  if ((kind === 'write' || kind === 'send') && !hasCommitError) {
    warnings.push(WRITE_COMMIT_WARNING);
  }

  for (const err of validationErrors) {
    warnings.push(
      err.includes('commit: true')
        ? `validation: ${err} (and set verify_hint)`
        : `validation: ${err}`,
    );
  }

  const yaml = toYaml(definition);
  return { definition, yaml, warnings, params: paramsList };
}

function parseOptionalInt(
  value: unknown,
  field: string,
  min = 0,
): { ok: true; value: number | undefined } | { ok: false; error: string } {
  if (value === undefined) return { ok: true, value: undefined };
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min) {
    return { ok: false, error: `${field} must be an integer >= ${min}` };
  }
  return { ok: true, value };
}

export function handleDraft(
  args: Record<string, any>,
  ctx: { journal?: SessionJournal },
): CallToolResult {
  const fromSeq = parseOptionalInt(args.from_seq, 'from_seq', 1);
  if (!fromSeq.ok) return errorResult(fromSeq.error);
  const toSeq = parseOptionalInt(args.to_seq, 'to_seq', 1);
  if (!toSeq.ok) return errorResult(toSeq.error);
  const tabId = parseOptionalInt(args.tab_id, 'tab_id', 0);
  if (!tabId.ok) return errorResult(tabId.error);

  if (
    args.kind !== undefined &&
    (typeof args.kind !== 'string' || !FN_KINDS.includes(args.kind as FnKind))
  ) {
    return errorResult(`kind must be one of ${FN_KINDS.join(', ')}`);
  }
  if (args.name !== undefined && typeof args.name !== 'string') {
    return errorResult('name must be a string');
  }
  if (args.list !== undefined && typeof args.list !== 'boolean') {
    return errorResult('list must be a boolean');
  }

  const entries =
    ctx.journal?.entries({
      from_seq: fromSeq.value,
      to_seq: toSeq.value,
      tab_id: tabId.value,
    }) ?? [];

  if (args.list === true) {
    return textResult({
      entries: entries.map(summarizeEntry),
      count: entries.length,
    });
  }

  let outFile: string | undefined;
  if (args.out_file !== undefined) {
    if (typeof args.out_file !== 'string' || !args.out_file.trim()) {
      return errorResult('out_file must be a non-empty absolute path');
    }
    const target = args.out_file.trim();
    if (!path.isAbsolute(target)) {
      return errorResult('out_file must be an absolute path');
    }
    const dir = path.dirname(target);
    if (!fs.existsSync(dir)) {
      return errorResult(`out_file directory does not exist: ${dir}`);
    }
    if (fs.existsSync(target) && fs.statSync(target).isDirectory()) {
      return errorResult(`out_file is a directory, not a file path: ${target}`);
    }
    outFile = target;
  }

  if (entries.length === 0) {
    return errorResult(
      'no recorded session calls match the filter (call chrome_fn_draft with list:true to inspect recorded calls)',
    );
  }

  const draft = buildFunctionDraft(entries, {
    name: args.name,
    kind: args.kind as FnKind | undefined,
  });
  const yamlBytes = Buffer.byteLength(draft.yaml, 'utf8');

  if (outFile) {
    fs.writeFileSync(outFile, draft.yaml, 'utf8');
    return textResult({
      saved_to: outFile,
      bytes: yamlBytes,
      name: draft.definition.name,
      warnings: draft.warnings,
      params: draft.params,
      note: 'Parametrise the YAML, test with chrome_fn_run({definition}), then save with chrome_fn_save({name, source_path, changelog}).',
    });
  }

  if (yamlBytes > MAX_INLINE_DRAFT_YAML_BYTES) {
    return textResult({
      truncated: true,
      yaml_bytes: yamlBytes,
      limit_bytes: MAX_INLINE_DRAFT_YAML_BYTES,
      name: draft.definition.name,
      step_count: draft.definition.steps.length,
      warnings: draft.warnings,
      params: draft.params,
      note: 'Draft YAML exceeds the 64 KB inline cap. Pass out_file (an absolute path) to write it to disk, or narrow the range with from_seq/to_seq/tab_id.',
    });
  }

  if (yamlBytes > LARGE_INLINE_DRAFT_BYTES) {
    return textResult({
      yaml: draft.yaml,
      warnings: draft.warnings,
      params: draft.params,
      note: 'definition omitted because yaml exceeds 16 KB; parse the YAML or pass out_file',
    });
  }

  return textResult({
    yaml: draft.yaml,
    definition: draft.definition,
    warnings: draft.warnings,
    params: draft.params,
  });
}
