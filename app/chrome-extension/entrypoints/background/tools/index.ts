import { withTabAdmission } from './tab-admission';
import { createErrorResponse, type ToolResult } from '@/common/tool-handler';
import { ERROR_MESSAGES } from '@/common/constants';
import { moduleOffMessage, TOOL_NAMES } from '@mokuhub/mokutab-shared';
import * as browserTools from './browser';
import { EXTENSION_MODULES } from '../modules';
import { moduleEnabled, type ExtensionModule } from '../extension-module';
import { runExclusiveForTab, runSharedForTab } from './tab-queue';
import { isPersonTabOrPendingLink } from '../agent-tabs';
import { setLeasedTabs } from '../leased-tabs';
import { isClosedTab } from '../closed-tabs';
import { hasHeldTabs, heldByPersonToolResult, isHeldTab, setHeldTabs } from '../held-tabs';
import { getOwnerSetTabIds } from '../owner-tabs';
import { findNavigateCandidateTab } from './browser/common';
import { activeNetworkCaptureTabIds } from './browser/network-capture';
import { recheckDialog } from './browser/dialog-tracker';
import { DialogOpenError, openDialog } from './browser/settle';

const toolsMap = new Map<string, any>(
  Object.values(browserTools as Record<string, any>).map((tool: any) => [tool.name, tool]),
);
/** The module each module tool belongs to. */
const ownerOf = new Map<string, ExtensionModule>();
for (const module of EXTENSION_MODULES) {
  for (const executor of module.executors) {
    toolsMap.set(executor.name, executor);
    ownerOf.set(executor.name, module);
  }
}

/** Core tools that never act on an active page tab when tabId is omitted. */
const NON_TAB_ACTING_TOOLS = new Set([
  'chrome_history',
  'chrome_bookmark_search',
  'chrome_bookmark_add',
  'chrome_bookmark_delete',
  'chrome_handle_download',
  'chrome_lease_tab',
  'chrome_release_tab',
]);

/**
 * Core tools that get no answer from a page while a JS dialog is open on it.
 * They are refused at once, with the dialog, instead of hanging until their
 * timeout. Tools with a check of their own (input, snapshot, chrome_javascript,
 * chrome_screenshot, chrome_console) are not listed.
 */
const BLOCKED_BY_DIALOG = new Set<string>([
  TOOL_NAMES.BROWSER.READ_PAGE,
  TOOL_NAMES.BROWSER.WEB_FETCHER,
  TOOL_NAMES.BROWSER.FIND_ELEMENTS,
  TOOL_NAMES.BROWSER.SEARCH_PAGE,
  TOOL_NAMES.BROWSER.SNAPSHOT_WAIT_FOR,
  TOOL_NAMES.BROWSER.NETWORK_REQUEST,
  TOOL_NAMES.BROWSER.FETCH_TO_FILE,
  TOOL_NAMES.BROWSER.FILE_UPLOAD,
]);

async function activeTabIdInWindow(windowId?: unknown): Promise<number | null> {
  try {
    const query =
      typeof windowId === 'number'
        ? { windowId, active: true }
        : { active: true, currentWindow: true };
    const tabs = await chrome.tabs.query(query);
    const id = tabs[0]?.id;
    return typeof id === 'number' ? id : null;
  } catch {
    return null;
  }
}

async function findWebFetcherCandidateTabId(url: string): Promise<number | null> {
  try {
    const allTabs = await chrome.tabs.query({});
    const targetUrl = url.endsWith('/') ? url.slice(0, -1) : url;
    const match = allTabs.find((t) => {
      const tabUrl = t.url?.endsWith('/') ? t.url.slice(0, -1) : t.url;
      return tabUrl === targetUrl;
    });
    return typeof match?.id === 'number' ? match.id : null;
  } catch {
    return null;
  }
}

async function findUrlQueryTabId(url: string): Promise<number | null> {
  try {
    const tabs = await chrome.tabs.query({ url });
    return typeof tabs[0]?.id === 'number' ? tabs[0].id : null;
  } catch {
    return null;
  }
}

async function targetsHeldTab(name: string, args: any, owner?: ExtensionModule): Promise<boolean> {
  if (!hasHeldTabs()) return false;
  if (owner?.resolveTabId) {
    const resolved = await owner.resolveTabId(name, args);
    if (isHeldTab(resolved)) return true;
    if (typeof args?.tabId === 'number' && isHeldTab(args.tabId)) return true;
    return false;
  }
  if (typeof args?.tabId === 'number') {
    return isHeldTab(args.tabId);
  }
  if (Array.isArray(args?.tabIds) && args.tabIds.some((id: unknown) => isHeldTab(id as number))) {
    return true;
  }
  if (name === 'chrome_owner_tabs') {
    const action = args?.action;
    if (action === 'list' || action === 'open' || action === 'add') return false;
    if (action === 'note') return typeof args?.tab_id === 'number' && isHeldTab(args.tab_id);
    if (action === 'close') {
      const ids = await getOwnerSetTabIds(args?.set);
      return ids.some((id) => isHeldTab(id));
    }
    return isHeldTab(await activeTabIdInWindow());
  }
  if (name === 'chrome_close_tabs') {
    if (typeof args?.url === 'string') {
      try {
        const tabs = await chrome.tabs.query({ url: args.url });
        if (tabs.some((tab) => isHeldTab(tab.id))) return true;
      } catch {
        return false;
      }
      return false;
    }
    if (!Array.isArray(args?.tabIds)) {
      return isHeldTab(await activeTabIdInWindow());
    }
    return false;
  }
  if (name === 'chrome_navigate') {
    if (args?.newWindow === true) return false;
    if (
      typeof args?.url === 'string' &&
      args.url !== 'back' &&
      args.url !== 'forward' &&
      args?.refresh !== true
    ) {
      const candidate = await findNavigateCandidateTab(args.url);
      if (candidate && isHeldTab(candidate.id)) return true;
    }
    return isHeldTab(await activeTabIdInWindow(args?.windowId));
  }
  if (name === 'chrome_get_web_content' && typeof args?.url === 'string') {
    return isHeldTab(await findWebFetcherCandidateTabId(args.url));
  }
  if (name === 'chrome_console' && typeof args?.url === 'string') {
    return isHeldTab(await findUrlQueryTabId(args.url));
  }
  if (name === 'chrome_network_capture') {
    if (args?.action === 'start' && typeof args?.url === 'string') {
      const pattern =
        args.needResponseBody === true && !args.url.startsWith('http')
          ? `*://*/*${args.url}*`
          : args.url;
      return isHeldTab(await findUrlQueryTabId(pattern));
    }
    if (args?.action === 'stop') {
      if (activeNetworkCaptureTabIds().some((id) => isHeldTab(id))) return true;
    }
    return isHeldTab(await activeTabIdInWindow());
  }
  if (name === 'chrome_gif_recorder') {
    if (args?.action === 'status') return false;
    return isHeldTab(await activeTabIdInWindow());
  }
  if (owner || NON_TAB_ACTING_TOOLS.has(name)) {
    return false;
  }
  return isHeldTab(await activeTabIdInWindow(args?.windowId));
}

/**
 * Tool call parameter interface
 */
export interface ToolCallParam {
  name: string;
  args: any;
  /** Tabs leased by agents in this profile; the bridge sends it when there are any. */
  leasedTabs?: number[];
  /** Tabs currently controlled by a person in the viewer. */
  heldTabs?: number[];
  /** True when the bridge classified this tool call as allowed on a held tab. */
  readOnly?: boolean;
  /** Internal wrapper, required so older extensions cannot ignore a refusal. */
  tabAdmission?: { name: string; refusal?: string };
}

/**
 * Handle tool execution
 */
export const handleCallTool = async (param: ToolCallParam): Promise<ToolResult> => {
  if (param.name === '__mokutab_conditional_tab_tool' && param.tabAdmission) {
    const { name, refusal } = param.tabAdmission;
    const state = { refusal, refused: false, opened: [] as number[] };
    const result = await dispatchTool({
      ...param,
      name,
      args: withTabAdmission(param.args, state),
    });
    if (state.refused) return createErrorResponse(refusal);
    const opened = state.opened.filter((id) => !isPersonTabOrPendingLink(id));
    return opened.length ? { ...result, admitted_tab_ids: opened } : result;
  }
  return dispatchTool(param);
};

async function dispatchTool(param: ToolCallParam): Promise<ToolResult> {
  setLeasedTabs(param.leasedTabs);
  if (Array.isArray(param.heldTabs)) {
    setHeldTabs(param.heldTabs);
  }
  const tool = toolsMap.get(param.name);
  if (!tool) {
    return createErrorResponse(`Tool ${param.name} not found`);
  }
  // A module switched off in the bridge refuses here too: a bridge that did
  // not refuse (an older one, or the native-messaging path) gets the same answer.
  const owner = ownerOf.get(param.name);
  if (owner && !(await moduleEnabled(owner.id))) {
    return createErrorResponse(moduleOffMessage(owner, param.name));
  }
  if (param.readOnly !== true && (await targetsHeldTab(param.name, param.args, owner))) {
    return heldByPersonToolResult();
  }
  const tabId = param.args?.tabId;
  // Such a tab does not exist for a tool. This answer says why.
  if (isClosedTab(tabId)) return heldByPersonToolResult();
  // chrome_handle_dialog answers the dialog another call on this tab is blocked
  // on; queueing it behind that call would deadlock the tab.
  if (typeof tabId === 'number' && param.name !== 'chrome_handle_dialog') {
    // A module's fetch-only reads overlap on the tab; everything else takes it alone.
    const queue = owner?.sharesTab?.(param.name) ? runSharedForTab : runExclusiveForTab;
    return queue(tabId, async () => {
      await recheckDialog(tabId);
      // Re-check inside the per-tab queue in case take landed while this call waited.
      if (isClosedTab(tabId) || (param.readOnly !== true && isHeldTab(tabId))) {
        return heldByPersonToolResult();
      }
      const dialog = BLOCKED_BY_DIALOG.has(param.name) ? openDialog(tabId) : null;
      if (dialog) return createErrorResponse(new DialogOpenError(tabId, dialog).message);
      return executeTool(tool, param, owner);
    });
  }
  return executeTool(tool, param, owner);
}

async function executeTool(tool: any, param: ToolCallParam, owner?: ExtensionModule) {
  try {
    const result = await tool.execute(param.args);
    return owner?.afterCall ? await owner.afterCall(param.name, param.args, result) : result;
  } catch (error) {
    console.error(`Tool execution failed for ${param.name}:`, error);
    return createErrorResponse(
      error instanceof Error ? error.message : ERROR_MESSAGES.TOOL_EXECUTION_FAILED,
    );
  }
}
