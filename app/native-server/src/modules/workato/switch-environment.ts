/**
 * `workato_switch_environment` on the bridge side: the one Workato tool whose
 * job is to CHANGE the workspace/environment a session is in.
 *
 * Everything else here guards against that change. A pinned session injects
 * expected_context into every workato_* call and refuses to route when the
 * pinned tab's workspace moved; both would block the switch or the very next
 * call after it. So the switch skips those guards, and once the extension
 * reports the verified new context, a session pinned to the same Chrome
 * profile adopts it (the session cookie belongs to the profile, so every tab
 * in it moved).
 */

import * as fs from 'fs';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { TOOL_NAMES } from '@mokuhub/mokutab-shared';
import { configFile } from '../../data-dir';

export const SWITCH_ENVIRONMENT_TOOL = TOOL_NAMES.WORKATO.SWITCH_ENVIRONMENT;
export const SWITCH_DENY_ARG = '_switch_deny';

const reportedMalformed = new Set<string>();
const lastGoodDenyMap = new Map<string, Record<string, unknown>>();
const isRecord = (v: unknown): v is Record<string, any> =>
  !!v && typeof v === 'object' && !Array.isArray(v);

function parseNumericId(value: unknown): number | null {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value >= 0 ? value : null;
  if (typeof value !== 'string' || !/^\d+$/.test(value.trim())) return null;
  const n = Number(value.trim());
  return Number.isSafeInteger(n) ? n : null;
}

/** Read `workato_switch_deny[profile]` fresh from `config.json` (malformed entries log once). */
export function readSwitchDenyList(
  profile: string | null,
  file = configFile(),
  log: (message: string) => void = console.error,
): number[] {
  if (!profile) return [];
  const warn = (note: string) => {
    const key = `${file}: ${note}`;
    if (!reportedMalformed.has(key)) {
      reportedMalformed.add(key);
      log(`[workato] ${key}`);
    }
  };
  let denyMap = lastGoodDenyMap.get(file);
  try {
    const raw = fs.readFileSync(file, 'utf8');
    const parsed = JSON.parse(raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw);
    if (!isRecord(parsed)) {
      warn('config must be a JSON object');
    } else if (parsed.workato_switch_deny === undefined) {
      lastGoodDenyMap.delete(file);
      return [];
    } else if (!isRecord(parsed.workato_switch_deny)) {
      lastGoodDenyMap.delete(file);
      warn('workato_switch_deny must be a JSON object');
      return [];
    } else {
      denyMap = parsed.workato_switch_deny;
      lastGoodDenyMap.set(file, denyMap);
    }
  } catch (err: any) {
    if (err?.code === 'ENOENT') {
      lastGoodDenyMap.delete(file);
      return [];
    }
    warn(`could not load config (${err?.code || err?.message})`);
  }
  if (!denyMap || !Object.prototype.hasOwnProperty.call(denyMap, profile)) return [];
  const entry = denyMap[profile];
  if (entry === undefined) return [];
  if (!Array.isArray(entry)) {
    warn(`workato_switch_deny.${profile} must be an array`);
    return [];
  }
  const ids = new Set<number>();
  for (const item of entry) {
    const id = parseNumericId(item);
    if (id !== null) ids.add(id);
    else warn(`workato_switch_deny.${profile} contains a non-numeric id`);
  }
  return [...ids];
}

export function prepareSwitchEnvironmentCall(
  args: Record<string, any>,
  profile: string | null,
  file?: string,
  log?: (message: string) => void,
): { args: Record<string, any>; refusal?: string } {
  const clean = SWITCH_DENY_ARG in args ? { ...args } : args;
  if (clean !== args) delete clean[SWITCH_DENY_ARG];
  const ids = readSwitchDenyList(profile, file, log);
  if (!profile || ids.length === 0) return { args: clean };
  const denied = new Set(ids);
  for (const kind of ['workspace', 'environment'] as const) {
    const id = parseNumericId(clean[kind]);
    if (id !== null && denied.has(id)) {
      return {
        args: clean,
        refusal: `SwitchDenied: Switching profile "${profile}" to ${kind} ${id} is blocked by workato_switch_deny in the bridge config.json.`,
      };
    }
  }
  return { args: { ...clean, [SWITCH_DENY_ARG]: { profile, ids } } };
}

/** Tools that exist to move the session, so the pinned-context guards must not apply. */
export function isContextChangingTool(name: string): boolean {
  return name === SWITCH_ENVIRONMENT_TOOL;
}

export interface SwitchedContext {
  workspace_id?: number;
  workspace_name?: string;
  environment?: string;
}

/**
 * The verified `after` context from a successful switch result: the first text
 * block is a summary line followed by the JSON payload. Null when the result
 * is an error or does not carry one.
 */
export function parseSwitchResult(result: CallToolResult | undefined): SwitchedContext | null {
  if (!result || result.isError || !Array.isArray(result.content)) return null;
  const block = result.content.find((item: any) => item?.type === 'text') as
    | { text?: string }
    | undefined;
  const text = typeof block?.text === 'string' ? block.text : '';
  const start = text.indexOf('\n{');
  if (start < 0) return null;
  try {
    const payload = JSON.parse(text.slice(start + 1)) as { after?: Record<string, unknown> };
    const after = payload?.after;
    if (!after || typeof after !== 'object') return null;
    const out: SwitchedContext = {};
    if (typeof after.workspace_id === 'number') out.workspace_id = after.workspace_id;
    if (typeof after.workspace_name === 'string') out.workspace_name = after.workspace_name;
    if (typeof after.environment === 'string') out.environment = after.environment;
    return Object.keys(out).length > 0 ? out : null;
  } catch {
    return null;
  }
}
