/**
 * Which tools the bridge lists (issue #5).
 *
 * The core surface is 55 tools, about 90 KB and 20k schema tokens that go with
 * every request, whatever the session is doing. Most tasks answer themselves
 * with a dozen of them, so a session starts with the `core` toolset and turns
 * the rest on when it needs them, the same way a module is turned on.
 *
 * What is off is only taken out of `tools/list`: a call that names such a tool
 * still runs, because refusing it would break a session that kept an old tool
 * list across an upgrade, and because the switch is about what the model pays
 * for, not about what the machine allows. `chrome_bridge_info` says which
 * toolsets are on, so a session that needs a tool that is not listed learns
 * what to ask for instead of guessing a name.
 *
 * MOKUTAB_MCP_TOOLSETS names the groups: "core,performance", a plain "all" for
 * the whole surface (the behaviour before this switch), an empty value for the
 * default. The value is read per listing, not cached on the process, so a
 * client that starts a new session sees a change without a bridge restart.
 */

import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import {
  CORE_TOOLSETS,
  CORE_TOOLSET_NAMES,
  DEFAULT_CORE_TOOLSETS,
  coreToolsInToolsets,
} from '@mokuhub/mokutab-shared';

/** Environment variable naming the toolsets a session is listed. */
export const TOOLSETS_ENV = 'MOKUTAB_MCP_TOOLSETS';

/** The value that lists everything, as before the switch. */
export const ALL_TOOLSETS = 'all';

/** The toolset names a machine knows: every group plus "all". */
export const KNOWN_TOOLSETS: readonly string[] = [...CORE_TOOLSET_NAMES, ALL_TOOLSETS];

/**
 * The groups this request asks for: the value split on commas and spaces,
 * lower-cased, unknown names dropped. Nothing asked: the default.
 */
export function requestedToolsets(value?: string): string[] {
  const raw = value ?? process.env[TOOLSETS_ENV] ?? '';
  const parts = raw
    .toLowerCase()
    .split(/[\s,]+/)
    .filter((part) => part.length > 0);
  const known = parts.filter((part) => KNOWN_TOOLSETS.includes(part));
  return known.length > 0 ? Array.from(new Set(known)) : [...DEFAULT_CORE_TOOLSETS];
}

/** Whether this request lists the whole surface. */
export function listsAllToolsets(names: readonly string[]): boolean {
  return names.includes(ALL_TOOLSETS);
}

/** The core tool names these groups bring, "all" meaning every one of them. */
export function coreToolNamesFor(names: readonly string[]): string[] {
  const list = listsAllToolsets(names)
    ? coreToolsInToolsets([...CORE_TOOLSET_NAMES])
    : coreToolsInToolsets(names);
  return list;
}

/**
 * The tools to list: module tools as they are (their own switch governs them),
 * core tools only from the groups that are on.
 */
export function filterToolsByToolsets<T extends Tool>(tools: readonly T[], names: string[]): T[] {
  if (listsAllToolsets(names)) return [...tools];
  const keep = new Set(coreToolNamesFor(names));
  const core = new Set(coreToolsInToolsets([...CORE_TOOLSET_NAMES]));
  return tools.filter((tool) => !core.has(tool.name) || keep.has(tool.name));
}

/** What a listing did with the switch: for `chrome_bridge_info` and the instructions. */
export interface ToolsetStatus {
  /** The groups on, in the order they were asked for. */
  on: string[];
  /** The groups off. */
  off: string[];
  /** Core tools the session is not shown. */
  hidden: number;
}

export function toolsetStatus(names: string[]): ToolsetStatus {
  const all: string[] = [...CORE_TOOLSET_NAMES];
  if (listsAllToolsets(names)) return { on: all, off: [], hidden: 0 };
  const on = names.filter((name) => all.includes(name));
  return {
    on,
    off: all.filter((name) => !on.includes(name)),
    hidden: coreToolsInToolsets(all).length - coreToolNamesFor(names).length,
  };
}

/** One line naming what the switch leaves out, for the handshake (issue #5). */
export function toolsetsHint(names: string[]): string {
  const status = toolsetStatus(names);
  if (status.off.length === 0) return '';
  // Short by budget: the handshake shares 1800 bytes with every module snippet,
  // and the group names themselves are what chrome_bridge_info reports.
  return `Toolsets off: ${status.hidden} core tools unlisted; ${TOOLSETS_ENV}=${ALL_TOOLSETS} lists them.`;
}
