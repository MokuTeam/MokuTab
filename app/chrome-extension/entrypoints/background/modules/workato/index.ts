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
import { findWorkatoTab } from './tools/workato/tab-dispatch';
import { resolveTabId } from './tools/workato-ui/dom-helpers';
import { resolveOpenRecipeTargetTab } from './tools/workato-ui/handlers';

function collectExecutors(...namespaces: Record<string, unknown>[]): ModuleToolExecutor[] {
  return namespaces.flatMap((ns) =>
    Object.values(ns).filter(
      (value): value is ModuleToolExecutor =>
        !!value &&
        typeof (value as ModuleToolExecutor).name === 'string' &&
        typeof (value as ModuleToolExecutor).execute === 'function',
    ),
  );
}

const executors = collectExecutors(
  workatoTools,
  workatoUiTools,
  workatoLookupTools,
  workatoLcapTools,
  workatoDataTableTools,
  workatoSessionTools,
);

// Families that honor windowId via resolveTabId; core workato_* and workato_lcap_* use findWorkatoTab.
const RESOLVE_TAB_ID_TOOLS = new Set(
  collectExecutors(
    workatoUiTools,
    workatoLookupTools,
    workatoDataTableTools,
    workatoSessionTools,
  ).map((e) => e.name),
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

async function resolveWorkatoTargetTabId(name: string, args: any): Promise<number | null> {
  try {
    if (name === 'workato_ui_open_recipe') {
      const resolved = await resolveOpenRecipeTargetTab(args || {});
      return resolved.targetTabId;
    }
    if (RESOLVE_TAB_ID_TOOLS.has(name)) {
      return await resolveTabId(args || {});
    }
    const info = await findWorkatoTab(typeof args?.tabId === 'number' ? args.tabId : undefined);
    return info.tabId;
  } catch {
    return typeof args?.tabId === 'number' ? args.tabId : null;
  }
}
