/**
 * Toolsets (issue #5): the core tools grouped by what a session is doing.
 *
 * Every core tool belongs to exactly one group, and `core` is the group a
 * session starts with. The whole surface is 55 tools and about 20k schema
 * tokens re-sent on every request, which dominates a short task; the groups
 * let a bridge start with the dozen tools that answer most page questions and
 * turn the rest on where they are needed. `toolsets.test.ts` in the bridge
 * refuses a tool that is in no group or in two.
 *
 * Names, never schemas: this stays next to CORE_TOOL_NAMES so the two lists
 * cannot drift apart.
 */

import { CORE_TOOL_NAMES } from './tools';

export const CORE_TOOLSETS = {
  /** Reading a page and acting on what is in it: the surface a session starts with. */
  core: [
    CORE_TOOL_NAMES.BROWSER.GET_WINDOWS_AND_TABS,
    CORE_TOOL_NAMES.BROWSER.NAVIGATE,
    CORE_TOOL_NAMES.BROWSER.SWITCH_TAB,
    CORE_TOOL_NAMES.BROWSER.CLOSE_TABS,
    CORE_TOOL_NAMES.BROWSER.WEB_FETCHER,
    CORE_TOOL_NAMES.BROWSER.READ_PAGE,
    CORE_TOOL_NAMES.BROWSER.SEARCH_PAGE,
    CORE_TOOL_NAMES.BROWSER.SNAPSHOT,
    CORE_TOOL_NAMES.BROWSER.CLICK,
    CORE_TOOL_NAMES.BROWSER.FILL,
    CORE_TOOL_NAMES.BROWSER.KEYBOARD,
    CORE_TOOL_NAMES.BROWSER.SCREENSHOT,
    CORE_TOOL_NAMES.BROWSER.JAVASCRIPT,
    CORE_TOOL_NAMES.BROWSER.LEASE_TAB,
    CORE_TOOL_NAMES.BROWSER.RELEASE_TAB,
    CORE_TOOL_NAMES.BRIDGE.BRIDGE_INFO,
    CORE_TOOL_NAMES.BRIDGE.LIST_PROFILES,
  ],
  /** The accessibility tree as a form: clicks and fills by element id. */
  snapshot: [
    CORE_TOOL_NAMES.BROWSER.SNAPSHOT_CLICK,
    CORE_TOOL_NAMES.BROWSER.SNAPSHOT_FILL,
    CORE_TOOL_NAMES.BROWSER.SNAPSHOT_HOVER,
    CORE_TOOL_NAMES.BROWSER.SNAPSHOT_WAIT_FOR,
    CORE_TOOL_NAMES.BROWSER.SNAPSHOT_FILL_FORM,
  ],
  /** Batched and selection-driven acting. */
  automation: [
    CORE_TOOL_NAMES.BROWSER.ACT,
    CORE_TOOL_NAMES.BROWSER.FIND_ELEMENTS,
    CORE_TOOL_NAMES.BROWSER.REQUEST_ELEMENT_SELECTION,
  ],
  /** Screen-coordinate computer use. */
  computer: [CORE_TOOL_NAMES.BROWSER.COMPUTER],
  /** Watches: be told when something on a page changes. */
  watch: [
    CORE_TOOL_NAMES.BROWSER.WATCH_START,
    CORE_TOOL_NAMES.BROWSER.WATCH_STOP,
    CORE_TOOL_NAMES.BROWSER.WATCH_LIST,
    CORE_TOOL_NAMES.BROWSER.WATCH_EVENTS,
  ],
  /** The bridge's own tab bookkeeping. */
  tabs: [CORE_TOOL_NAMES.BROWSER.SESSION_TABS, CORE_TOOL_NAMES.BROWSER.OWNER_TABS],
  /** Saved browser functions: define, run, list their runs. */
  fn: [
    CORE_TOOL_NAMES.BROWSER.FN_LIST,
    CORE_TOOL_NAMES.BROWSER.FN_GET,
    CORE_TOOL_NAMES.BROWSER.FN_RUN,
    CORE_TOOL_NAMES.BROWSER.FN_SAVE,
    CORE_TOOL_NAMES.BROWSER.FN_RUNS,
    CORE_TOOL_NAMES.BROWSER.FN_DRAFT,
  ],
  /** Sending requests and capturing them. */
  network: [CORE_TOOL_NAMES.BROWSER.NETWORK_REQUEST, CORE_TOOL_NAMES.BROWSER.NETWORK_CAPTURE],
  /** History and bookmarks. */
  records: [
    CORE_TOOL_NAMES.BROWSER.HISTORY,
    CORE_TOOL_NAMES.BROWSER.BOOKMARK_SEARCH,
    CORE_TOOL_NAMES.BROWSER.BOOKMARK_ADD,
    CORE_TOOL_NAMES.BROWSER.BOOKMARK_DELETE,
  ],
  /** Traces and insights. */
  performance: [
    CORE_TOOL_NAMES.BROWSER.PERFORMANCE_START_TRACE,
    CORE_TOOL_NAMES.BROWSER.PERFORMANCE_STOP_TRACE,
    CORE_TOOL_NAMES.BROWSER.PERFORMANCE_ANALYZE_INSIGHT,
  ],
  /** Files, both ways. */
  files: [CORE_TOOL_NAMES.BROWSER.FILE_UPLOAD, CORE_TOOL_NAMES.BROWSER.FETCH_TO_FILE],
  /** Recording the screen. */
  recording: [CORE_TOOL_NAMES.BROWSER.GIF_RECORDER],
  /** The page console. */
  console: [CORE_TOOL_NAMES.BROWSER.CONSOLE],
  /** Dialogs and downloads that need an answer. */
  dialogs: [CORE_TOOL_NAMES.BROWSER.HANDLE_DIALOG, CORE_TOOL_NAMES.BROWSER.HANDLE_DOWNLOAD],
  /** Bridge and profile upkeep. */
  extension: [CORE_TOOL_NAMES.BRIDGE.RELOAD_EXTENSION, CORE_TOOL_NAMES.BRIDGE.SWITCH_PROFILE],
} as const;

export type CoreToolsetName = keyof typeof CORE_TOOLSETS;

/** Every core toolset name, `core` first. */
export const CORE_TOOLSET_NAMES: readonly CoreToolsetName[] = [
  'core',
  'snapshot',
  'automation',
  'computer',
  'watch',
  'tabs',
  'fn',
  'network',
  'records',
  'performance',
  'files',
  'recording',
  'console',
  'dialogs',
  'extension',
];

/** The groups a session sees without asking: the browsing tools and nothing else. */
export const DEFAULT_CORE_TOOLSETS: readonly CoreToolsetName[] = ['core'];

/** Every core tool named by these groups, in group order, without repeats. */
export function coreToolsInToolsets(names: readonly string[] = DEFAULT_CORE_TOOLSETS): string[] {
  const out: string[] = [];
  for (const name of names) {
    const group = (CORE_TOOLSETS as Record<string, readonly string[] | undefined>)[name];
    if (!group) continue;
    for (const tool of group) if (!out.includes(tool)) out.push(tool);
  }
  return out;
}
