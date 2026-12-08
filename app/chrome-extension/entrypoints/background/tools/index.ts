import { createErrorResponse } from '@/common/tool-handler';
import { ERROR_MESSAGES } from '@/common/constants';
import { moduleOffMessage } from '@mokuhub/mokutab-shared';
import * as browserTools from './browser';
import { EXTENSION_MODULES } from '../modules';
import { moduleEnabled, type ExtensionModule } from '../extension-module';
import { runExclusiveForTab, runSharedForTab } from './tab-queue';
import { setLeasedTabs } from '../leased-tabs';
import { hasHeldTabs, heldByPersonToolResult, isHeldTab, setHeldTabs } from '../held-tabs';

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

async function targetsHeldTab(name: string, args: any, owner?: ExtensionModule): Promise<boolean> {
  if (!hasHeldTabs()) return false;
  if (typeof args?.tabId === 'number') {
    return isHeldTab(args.tabId);
  }
  if (Array.isArray(args?.tabIds) && args.tabIds.some((id: unknown) => isHeldTab(id as number))) {
    return true;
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
  if (name === 'chrome_navigate' && args?.newWindow === true) {
    return false;
  }
  if (owner?.resolveTabId) {
    const resolved = await owner.resolveTabId(name, args);
    return isHeldTab(resolved);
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
  /** True when the bridge classified this tool as readOnlyHint: true. */
  readOnly?: boolean;
}

/**
 * Handle tool execution
 */
export const handleCallTool = async (param: ToolCallParam) => {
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
  // chrome_handle_dialog answers the dialog another call on this tab is blocked
  // on; queueing it behind that call would deadlock the tab.
  if (typeof tabId === 'number' && param.name !== 'chrome_handle_dialog') {
    // A module's fetch-only reads overlap on the tab; everything else takes it alone.
    const queue = owner?.sharesTab?.(param.name) ? runSharedForTab : runExclusiveForTab;
    return queue(tabId, () => executeTool(tool, param, owner));
  }
  return executeTool(tool, param, owner);
};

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
