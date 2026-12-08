/**
 * The Workato module, extension side: its executors and the afterCall hook
 * that appends the tab's workspace context block to every Workato result.
 */

// The id and title only: WORKATO_MODULE would bring every Workato schema along.
import {
  WORKATO_MODULE_ID,
  WORKATO_MODULE_TITLE,
  WORKATO_TAB_SHARED_TOOL_NAMES,
} from '@mokuhub/mokutab-shared';
import type { ExtensionModule, ModuleToolExecutor } from '../../extension-module';
import * as workatoTools from './tools/workato';
import * as workatoUiTools from './tools/workato-ui';
import * as workatoLookupTools from './tools/workato-lookup';
import * as workatoLcapTools from './tools/workato-lcap';
import * as workatoDataTableTools from './tools/workato-data-table';
import * as workatoSessionTools from './tools/workato-session';
import { maybeAppendContextBlock } from './tools/workato/session-context';
import { WORKATO_URL_PATTERNS, isWorkatoAppHost } from './tools/workato/tab-dispatch';
import { isLeasedTab } from '../../leased-tabs';

const executors = Object.values({
  ...workatoTools,
  ...workatoUiTools,
  ...workatoLookupTools,
  ...workatoLcapTools,
  ...workatoDataTableTools,
  ...workatoSessionTools,
} as Record<string, unknown>).filter(
  (value): value is ModuleToolExecutor =>
    !!value &&
    typeof (value as ModuleToolExecutor).name === 'string' &&
    typeof (value as ModuleToolExecutor).execute === 'function',
);

const TAB_SHARED = new Set(WORKATO_TAB_SHARED_TOOL_NAMES);

const DESCRIPTION_KEY = 'moduleDescription_workato';
const DESCRIPTION = 'Recipes, jobs, connections, tables and Workflow App pages in Workato.';

/** The popup line: the locale's text when there is one, this module's own otherwise. */
function description(): string {
  try {
    return chrome.i18n?.getMessage?.(DESCRIPTION_KEY) || DESCRIPTION;
  } catch {
    return DESCRIPTION;
  }
}

export const workatoExtensionModule: ExtensionModule = {
  id: WORKATO_MODULE_ID,
  title: WORKATO_MODULE_TITLE,
  description: description(),
  executors,
  // Say which tab/workspace the call actually ran in. Best effort: it never
  // turns a successful call into a failure (see maybeAppendContextBlock).
  afterCall: maybeAppendContextBlock,
  // The read tools that are only fetches from the page.
  sharesTab: (name) => TAB_SHARED.has(name),
  resolveTabId: resolveWorkatoTargetTabId,
};

async function activeWorkatoFallbackTabId(): Promise<number | null> {
  try {
    const active = await chrome.tabs.query({ active: true, currentWindow: true });
    if (typeof active[0]?.id === 'number') return active[0].id;
  } catch {
    // Ignore query failure.
  }
  return null;
}

async function resolveWorkatoTargetTabId(name: string, args: any): Promise<number | null> {
  if (typeof args?.tabId === 'number') return args.tabId;
  try {
    if (name === 'workato_ui_open_recipe') {
      const tabs = await chrome.tabs.query({ url: WORKATO_URL_PATTERNS });
      const workatoTabs = tabs.filter((tab) => {
        if (typeof tab.id !== 'number' || typeof tab.url !== 'string') return false;
        try {
          return isWorkatoAppHost(new URL(tab.url).host);
        } catch {
          return false;
        }
      });
      if (typeof args?.recipe_id === 'number' && Number.isFinite(args.recipe_id)) {
        const matchPath = `/recipes/${args.recipe_id}`;
        const sameRecipe = workatoTabs.find(
          (t) => typeof t.url === 'string' && t.url.includes(matchPath),
        );
        if (sameRecipe?.id !== undefined) return sameRecipe.id;
      }
      if (workatoTabs[0]?.id !== undefined) return workatoTabs[0].id;
      return await activeWorkatoFallbackTabId();
    }

    if (name.startsWith('workato_ui_')) {
      const activeId = await activeWorkatoFallbackTabId();
      if (activeId !== null) return activeId;
    }

    const query =
      typeof args?.windowId === 'number'
        ? { windowId: args.windowId, url: WORKATO_URL_PATTERNS }
        : { url: WORKATO_URL_PATTERNS };
    const tabs = await chrome.tabs.query(query);
    const appTabs = tabs.filter((tab) => {
      if (typeof tab.id !== 'number' || typeof tab.url !== 'string') return false;
      try {
        return isWorkatoAppHost(new URL(tab.url).host) && !isLeasedTab(tab.id);
      } catch {
        return false;
      }
    });
    if (appTabs.length === 0) return null;
    if (typeof args?.windowId !== 'number') {
      const hosts = new Set(appTabs.map((t) => new URL(t.url as string).host));
      if (hosts.size > 1) return null;
    }
    return appTabs[0]?.id ?? null;
  } catch {
    return null;
  }
}
