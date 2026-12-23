import { checkTabAdmission, recordTabCreation } from '../tab-admission';
import { createErrorResponse, ToolResult } from '@/common/tool-handler';
import { readTabIdleCloseMinutes, type TabIdleCloseMinutes } from '@/common/tab-hygiene';
import { BaseBrowserToolExecutor } from '../base-browser';
import { TOOL_NAMES } from '@mokuhub/mokutab-shared';
import { isAgentOwnedTab } from '../../agent-tab-registry';
import { TAKEN_BY_PERSON_CODE, takenByPersonToolResult } from '../../held-tabs';
import {
  clearBeforeUnloadAccepted,
  consumeBeforeUnloadAccepted,
  ensureDialogWatch,
  isTakenByPerson,
  keepTakenTabForPerson,
  prepareAgentTabForUnload,
} from './dialog-tracker';
import { captureFrameOnAction, isAutoCaptureActive } from './gif-recorder';
import {
  NAVIGATE_SETTLE_TIMEOUT_MS,
  runWithSettle,
  settleTab,
  withOpenedTabIds,
  type PageReport,
  type SettleOptions,
} from './settle';

// Default window dimensions
const DEFAULT_WINDOW_WIDTH = 1280;
const DEFAULT_WINDOW_HEIGHT = 720;

interface NavigateToolParams {
  url?: string;
  newWindow?: boolean;
  width?: number;
  height?: number;
  refresh?: boolean;
  tabId?: number;
  windowId?: number;
  background?: boolean; // when true, do not activate tab or focus window
  settle?: boolean; // wait for the load and report the page (default true)
  settleTimeoutMs?: number; // default 15000
}

function openedTabHygieneNote(idleMinutes: TabIdleCloseMinutes): string | undefined {
  if (idleMinutes === null) return undefined;
  return `Tabs this session opened close after ${idleMinutes} min idle unless leased with chrome_lease_tab adopt_tab_id. Pinned tabs and tabs matching the profile keep list are never closed.`;
}

function mergeNotes(a?: string, b?: string): string | undefined {
  if (a && b) return `${a} ${b}`;
  return a || b;
}

/** The JSON a navigate reply carries about the page it ended on. */
function pageFields(page: PageReport | null, fallbackUrl?: string) {
  if (!page) return { url: fallbackUrl };
  // Set only when the navigation went through over a beforeunload prompt.
  const acceptedField = page.beforeunload_accepted ? { beforeunload_accepted: true as const } : {};
  if (!page.pending_url) return { url: page.url, title: page.title, ...acceptedField, page };
  // url/title still name the page being left; without this an agent reads the
  // reply as "the navigation did nothing" and navigates again.
  return {
    url: page.url,
    title: page.title,
    pending_url: page.pending_url,
    ...acceptedField,
    note:
      'The navigation started, but the server has not answered yet (a slow page, e.g. a PDF ' +
      'being generated), so url and title are still the previous page. Do not navigate again: ' +
      'check the tab again later (get_windows_and_tabs shows its url once it loads).',
    page,
  };
}

/**
 * True for an about: URL with a fragment (about:blank#x, also about:blank# and
 * case or whitespace variants), the navigation that crashes Chromium through
 * tabs.update. Parsed the way Chrome parses it: the URL parser drops leading
 * and trailing spaces and control characters and every tab or newline inside,
 * so "ab\tout:blank#x" is about:blank#x too. Anything that does not parse as a
 * URL is not about: and is left to the navigate logic.
 */
export function isAboutFragmentUrl(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url.trim());
  } catch {
    return false;
  }
  return parsed.protocol === 'about:' && parsed.href.includes('#');
}

function buildNavigateUrlPatterns(input: string): string[] {
  const patterns = new Set<string>();
  try {
    if (!input.includes('*')) {
      const u = new URL(input);
      const pathWildcard = '/*';
      const hostNoWww = u.host.replace(/^www\./, '');
      const hostWithWww = hostNoWww.startsWith('www.') ? hostNoWww : `www.${hostNoWww}`;

      patterns.add(`${u.protocol}//${u.host}${pathWildcard}`);
      patterns.add(`${u.protocol}//${hostNoWww}${pathWildcard}`);
      patterns.add(`${u.protocol}//${hostWithWww}${pathWildcard}`);

      const altProtocol = u.protocol === 'https:' ? 'http:' : 'https:';
      patterns.add(`${altProtocol}//${u.host}${pathWildcard}`);
      patterns.add(`${altProtocol}//${hostNoWww}${pathWildcard}`);
      patterns.add(`${altProtocol}//${hostWithWww}${pathWildcard}`);
    } else {
      patterns.add(input);
    }
  } catch {
    patterns.add(input.endsWith('/') ? `${input}*` : `${input}/*`);
  }
  return Array.from(patterns);
}

function pickBestNavigateMatch(
  target: string,
  tabsToPick: chrome.tabs.Tab[],
): chrome.tabs.Tab | undefined {
  let targetUrl: URL | undefined;
  try {
    targetUrl = new URL(target);
  } catch {
    return tabsToPick[0];
  }

  const normalizePath = (p: string) => {
    if (!p) return '/';
    const withLeading = p.startsWith('/') ? p : `/${p}`;
    return withLeading !== '/' && withLeading.endsWith('/')
      ? withLeading.slice(0, -1)
      : withLeading;
  };
  const hostBase = (h: string) => h.replace(/^www\./, '').toLowerCase();
  const targetPath = normalizePath(targetUrl.pathname);
  const targetSearch = targetUrl.search || '';
  const targetHostBase = hostBase(targetUrl.host);

  let best: { tab?: chrome.tabs.Tab; score: number } = { score: -1 };
  for (const tab of tabsToPick) {
    const tabUrlStr = tab.url || '';
    let tabUrl: URL | undefined;
    try {
      tabUrl = new URL(tabUrlStr);
    } catch {
      continue;
    }
    if (hostBase(tabUrl.host) !== targetHostBase) continue;
    const tabPath = normalizePath(tabUrl.pathname);
    const tabSearch = tabUrl.search || '';
    let score = -1;
    const pathEqual = tabPath === targetPath;
    const searchEqual = tabSearch === targetSearch;
    if (pathEqual && (targetSearch ? searchEqual : true)) {
      score = 3;
    } else if (pathEqual && !targetSearch) {
      score = 2;
    }
    if (score > best.score) {
      best = { tab, score };
      if (score === 3) break;
    }
  }
  return best.tab;
}

/** Find the existing tab chrome_navigate(url) would reuse when tabId is omitted. */
export async function findNavigateCandidateTab(url: string): Promise<chrome.tabs.Tab | null> {
  const urlPatterns = buildNavigateUrlPatterns(url);
  const seen = new Set<number>();
  const candidates: chrome.tabs.Tab[] = [];
  for (const pattern of urlPatterns) {
    const found = await chrome.tabs.query({ url: pattern }).catch(() => [] as chrome.tabs.Tab[]);
    for (const t of found) {
      if (typeof t.id === 'number' && !seen.has(t.id)) {
        seen.add(t.id);
        candidates.push(t);
      }
    }
  }
  return pickBestNavigateMatch(url, candidates) ?? null;
}

/**
 * Tool for navigating to URLs in browser tabs or windows
 */
class NavigateTool extends BaseBrowserToolExecutor {
  name = TOOL_NAMES.BROWSER.NAVIGATE;

  /**
   * Trigger GIF auto-capture after successful navigation
   */
  private async triggerAutoCapture(tabId: number, url?: string): Promise<void> {
    if (!isAutoCaptureActive(tabId)) {
      return;
    }
    try {
      await captureFrameOnAction(tabId, { type: 'navigate', url });
    } catch (error) {
      console.warn('[NavigateTool] Auto-capture failed:', error);
    }
  }

  async execute(args: NavigateToolParams): Promise<ToolResult> {
    const {
      newWindow = false,
      width,
      height,
      url,
      refresh = false,
      tabId,
      background,
      windowId,
    } = args;
    // A caller that names its tab is usually one of several agents sharing the
    // profile: leave focus alone unless it asks for background:false.
    const quiet = background ?? typeof tabId === 'number';
    const settleOptions: SettleOptions = {
      settle: args.settle,
      settleTimeoutMs: args.settleTimeoutMs ?? NAVIGATE_SETTLE_TIMEOUT_MS,
      expectNavigation: true,
    };

    console.log(
      `Attempting to ${refresh ? 'refresh current tab' : `open URL: ${url}`} with options:`,
      args,
    );

    try {
      // Handle refresh option first
      if (refresh) {
        console.log('Refreshing current active tab');
        const explicit = await this.tryGetTab(tabId);
        // Get target tab (explicit or active in provided window)
        const targetTab = explicit || (await this.getActiveTabOrThrowInWindow(windowId));
        if (!targetTab.id) return createErrorResponse('No target tab found to refresh');
        const refreshTabId = targetTab.id;
        const { page: refreshPage } = await runWithSettle(
          refreshTabId,
          () => chrome.tabs.reload(refreshTabId),
          settleOptions,
        );

        console.log(`Refreshed tab ID: ${targetTab.id}`);

        // Get updated tab information
        const updatedTab = await chrome.tabs.get(targetTab.id);

        // Trigger auto-capture on refresh
        await this.triggerAutoCapture(updatedTab.id!, updatedTab.url);

        return withOpenedTabIds(
          {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  success: true,
                  message: 'Successfully refreshed current tab',
                  tabId: updatedTab.id,
                  windowId: updatedTab.windowId,
                  ...pageFields(refreshPage, updatedTab.url),
                }),
              },
            ],
            isError: false,
          },
          refreshPage?.new_tabs?.map((t) => t.tabId) ?? [],
        );
      }

      // Validate that url is provided when not refreshing
      if (!url) {
        return createErrorResponse('URL parameter is required when refresh is not true');
      }

      // Chromium hits a browser-process CHECK (SIGTRAP in
      // NavigationRequest::BeginNavigationImpl) when tabs.update navigates an
      // about: document to a fragment URL (e.g. about:blank#...). Refuse it
      // before calling chrome.tabs.update.
      if (isAboutFragmentUrl(url)) {
        return createErrorResponse(
          'Refusing fragment navigation on an about: URL (triggers a Chromium browser crash via tabs.update). Use a data: or http(s): URL instead.',
        );
      }

      // Handle history navigation: url="back" or url="forward"
      if (url === 'back' || url === 'forward') {
        const explicitTab = await this.tryGetTab(tabId);
        const targetTab = explicitTab || (await this.getActiveTabOrThrowInWindow(windowId));
        if (!targetTab.id) {
          return createErrorResponse('No target tab found for history navigation');
        }
        // Refused before any focus: a tab a person took is not raised for them.
        if (await isTakenByPerson(targetTab.id)) return takenByPersonToolResult();

        // Respect background flag for focus behavior
        await this.ensureFocus(targetTab, {
          activate: !quiet,
          focusWindow: !quiet,
        });

        const historyTabId = targetTab.id;
        const { page: historyPage } = await runWithSettle(
          historyTabId,
          () =>
            url === 'forward'
              ? chrome.tabs.goForward(historyTabId)
              : chrome.tabs.goBack(historyTabId),
          settleOptions,
        );
        console.log(`Navigated ${url} in tab ID: ${historyTabId}`);

        const updatedTab = await chrome.tabs.get(targetTab.id);

        // Trigger auto-capture on history navigation
        await this.triggerAutoCapture(updatedTab.id!, updatedTab.url);

        return withOpenedTabIds(
          {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  success: true,
                  message: `Successfully navigated ${url} in browser history`,
                  tabId: updatedTab.id,
                  windowId: updatedTab.windowId,
                  ...pageFields(historyPage, updatedTab.url),
                }),
              },
            ],
            isError: false,
          },
          historyPage?.new_tabs?.map((t) => t.tabId) ?? [],
        );
      }

      // 1. Check if URL is already open
      // Prefer Chrome's URL match patterns for robust matching (host/path variations)
      console.log(`Checking if URL is already open: ${url}`);

      const explicitTab = await this.tryGetTab(tabId);
      const existingTab = explicitTab || (await findNavigateCandidateTab(url));
      if (existingTab?.id !== undefined) {
        console.log(
          `URL already open in Tab ID: ${existingTab.id}, Window ID: ${existingTab.windowId}`,
        );
        // Update URL only when explicit tab specified and url differs
        let navigatedPage: PageReport | null = null;
        if (explicitTab && typeof explicitTab.id === 'number') {
          const explicitTabId = explicitTab.id;
          navigatedPage = (
            await runWithSettle(
              explicitTabId,
              () => chrome.tabs.update(explicitTabId, { url }),
              settleOptions,
            )
          ).page;
        }
        // Optionally bring to foreground based on background flag
        await this.ensureFocus(existingTab, {
          activate: !quiet,
          focusWindow: !quiet,
        });

        console.log(`Activated existing Tab ID: ${existingTab.id}`);
        // Get updated tab information and return it
        const updatedTab = await chrome.tabs.get(existingTab.id);

        // Trigger auto-capture on existing tab activation
        await this.triggerAutoCapture(updatedTab.id!, updatedTab.url);

        return withOpenedTabIds(
          {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  success: true,
                  message: explicitTab ? 'Navigated tab' : 'Activated existing tab',
                  tabId: updatedTab.id,
                  windowId: updatedTab.windowId,
                  ...pageFields(navigatedPage, updatedTab.url),
                }),
              },
            ],
            isError: false,
          },
          navigatedPage?.new_tabs?.map((t) => t.tabId) ?? [],
        );
      }

      checkTabAdmission(args);

      // 2. If URL is not already open, decide how to open it based on options
      const openInNewWindow = newWindow || typeof width === 'number' || typeof height === 'number';

      if (openInNewWindow) {
        console.log('Opening URL in a new window.');

        // Create new window
        const newWindow = await chrome.windows.create({
          url: url,
          width: typeof width === 'number' ? width : DEFAULT_WINDOW_WIDTH,
          height: typeof height === 'number' ? height : DEFAULT_WINDOW_HEIGHT,
          focused: quiet ? false : true,
        });

        for (const tab of newWindow?.tabs ?? []) recordTabCreation(args, tab.id);
        if (newWindow && newWindow.id !== undefined) {
          console.log(`URL opened in new Window ID: ${newWindow.id}`);

          // Trigger auto-capture if the new window has a tab
          const firstTab = newWindow.tabs?.[0];
          const windowPage = firstTab?.id ? await settleTab(firstTab.id, settleOptions) : null;
          if (firstTab?.id) {
            await this.triggerAutoCapture(firstTab.id, firstTab.url);
          }

          const idleMinutes = await readTabIdleCloseMinutes(chrome.storage.local);
          const hygieneNote = openedTabHygieneNote(idleMinutes);
          const openedIds = (newWindow.tabs ?? [])
            .map((t) => t.id)
            .filter((id): id is number => typeof id === 'number');
          return withOpenedTabIds(
            {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    success: true,
                    message: 'Opened URL in new window',
                    windowId: newWindow.id,
                    ...(typeof firstTab?.id === 'number' ? { tabId: firstTab.id } : {}),
                    opened_new_tab: true,
                    tabs: newWindow.tabs
                      ? newWindow.tabs.map((tab) => ({
                          tabId: tab.id,
                          url: tab.url,
                        }))
                      : [],
                    ...(windowPage ? { page: windowPage } : {}),
                    ...(hygieneNote ? { note: hygieneNote } : {}),
                  }),
                },
              ],
              isError: false,
            },
            openedIds,
          );
        }
      } else {
        console.log('Opening URL in the last active window.');
        // Try to open a new tab in the specified window, otherwise the most recently active window
        let targetWindow: chrome.windows.Window | null = null;
        if (typeof windowId === 'number') {
          targetWindow = await chrome.windows.get(windowId, { populate: false });
        }
        if (!targetWindow) {
          targetWindow = await chrome.windows.getLastFocused({ populate: false });
        }

        if (targetWindow && targetWindow.id !== undefined) {
          console.log(`Found target Window ID: ${targetWindow.id}`);

          const newTab = await chrome.tabs.create({
            url: url,
            windowId: targetWindow.id,
            active: quiet ? false : true,
          });
          recordTabCreation(args, newTab.id);
          if (!quiet) {
            await chrome.windows.update(targetWindow.id, { focused: true });
          }

          console.log(
            `URL opened in new Tab ID: ${newTab.id} in existing Window ID: ${targetWindow.id}`,
          );

          const newTabPage = newTab.id ? await settleTab(newTab.id, settleOptions) : null;
          // Trigger auto-capture on new tab
          if (newTab.id) {
            await this.triggerAutoCapture(newTab.id, newTab.url);
          }

          const idleMinutes = await readTabIdleCloseMinutes(chrome.storage.local);
          const fields = pageFields(newTabPage, newTab.pendingUrl || newTab.url);
          const note = mergeNotes(
            typeof (fields as any).note === 'string' ? (fields as any).note : undefined,
            openedTabHygieneNote(idleMinutes),
          );
          return withOpenedTabIds(
            {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    success: true,
                    message: 'Opened URL in new tab in existing window',
                    tabId: newTab.id,
                    windowId: targetWindow.id,
                    opened_new_tab: true,
                    ...fields,
                    ...(note ? { note } : {}),
                  }),
                },
              ],
              isError: false,
            },
            typeof newTab.id === 'number' ? [newTab.id] : [],
          );
        } else {
          // In rare cases, if there's no recently active window (e.g., browser just started with no windows)
          // Fall back to opening in a new window
          console.warn('No last focused window found, falling back to creating a new window.');

          const fallbackWindow = await chrome.windows.create({
            url: url,
            width: DEFAULT_WINDOW_WIDTH,
            height: DEFAULT_WINDOW_HEIGHT,
            focused: true,
          });

          for (const tab of fallbackWindow?.tabs ?? []) recordTabCreation(args, tab.id);
          if (fallbackWindow && fallbackWindow.id !== undefined) {
            console.log(`URL opened in fallback new Window ID: ${fallbackWindow.id}`);

            // Trigger auto-capture if fallback window has a tab
            const firstTab = fallbackWindow.tabs?.[0];
            if (firstTab?.id) {
              await this.triggerAutoCapture(firstTab.id, firstTab.url);
            }

            const idleMinutes = await readTabIdleCloseMinutes(chrome.storage.local);
            const hygieneNote = openedTabHygieneNote(idleMinutes);
            const openedIds = (fallbackWindow.tabs ?? [])
              .map((t) => t.id)
              .filter((id): id is number => typeof id === 'number');
            return withOpenedTabIds(
              {
                content: [
                  {
                    type: 'text',
                    text: JSON.stringify({
                      success: true,
                      message: 'Opened URL in new window',
                      windowId: fallbackWindow.id,
                      ...(typeof firstTab?.id === 'number' ? { tabId: firstTab.id } : {}),
                      opened_new_tab: true,
                      tabs: fallbackWindow.tabs
                        ? fallbackWindow.tabs.map((tab) => ({
                            tabId: tab.id,
                            url: tab.url,
                          }))
                        : [],
                      ...(hygieneNote ? { note: hygieneNote } : {}),
                    }),
                  },
                ],
                isError: false,
              },
              openedIds,
            );
          }
        }
      }

      // If all attempts fail, return a generic error
      return createErrorResponse('Failed to open URL: Unknown error occurred');
    } catch (error) {
      if (error instanceof Error && error.message.includes(TAKEN_BY_PERSON_CODE)) {
        return takenByPersonToolResult();
      }
      if (chrome.runtime.lastError) {
        console.error(`Chrome API Error: ${chrome.runtime.lastError.message}`, error);
        return createErrorResponse(`Chrome API Error: ${chrome.runtime.lastError.message}`);
      } else {
        console.error('Error in navigate:', error);
        return createErrorResponse(
          `Error navigating to URL: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }
}
export const navigateTool = new NavigateTool();

interface CloseTabsToolParams {
  tabIds?: number[];
  url?: string;
}

/**
 * Tool for closing browser tabs
 */
const KEPT_TAKEN_REASON = 'a person took these tabs from the agent: they stay open and are theirs';

/**
 * Prepares the tabs a close names. A tab a person took from an agent (Cancel on
 * the debugging bar, a drag out of the agents window) is not closed: it stays
 * open and is the person's from now on (handKeptTabsToPerson, after the close).
 */
async function prepareTabsForClose(ids: number[]): Promise<{ close: number[]; kept: number[] }> {
  const kept: number[] = [];
  const prepared: number[] = [];
  for (const id of ids) {
    if (await isTakenByPerson(id)) {
      kept.push(id);
      continue;
    }
    if (await isAgentOwnedTab(id)) {
      clearBeforeUnloadAccepted(id);
      await ensureDialogWatch(id);
      await prepareAgentTabForUnload(id);
    }
    prepared.push(id);
  }
  // Look at all of them again right before the close: a person may have taken
  // one while this or another tab was being prepared.
  const takenNow = await Promise.all(prepared.map((id) => isTakenByPerson(id)));
  const close = prepared.filter((_id, i) => !takenNow[i]);
  kept.push(...prepared.filter((_id, i) => takenNow[i]));
  return { close, kept };
}

async function handKeptTabsToPerson(ids: number[]): Promise<void> {
  for (const id of ids) await keepTakenTabForPerson(id);
}

class CloseTabsTool extends BaseBrowserToolExecutor {
  name = TOOL_NAMES.BROWSER.CLOSE_TABS;

  async execute(args: CloseTabsToolParams): Promise<ToolResult> {
    const { tabIds, url } = args;
    let urlPattern = url;
    let keptTabIds: number[] = [];
    console.log(`Attempting to close tabs with options:`, args);

    try {
      // If URL is provided, close all tabs matching that URL
      if (urlPattern) {
        console.log(`Searching for tabs with URL: ${url}`);
        try {
          // Build a proper Chrome match pattern from a concrete URL.
          // If caller already provided a match pattern with '*', use as-is.
          if (!urlPattern.includes('*')) {
            // Ignore search/hash; match by origin + pathname prefix.
            // Use URL to normalize; fallback to simple suffixing when parsing fails.
            try {
              const u = new URL(urlPattern);
              const basePath = u.pathname || '/';
              const pathWithWildcard = basePath.endsWith('/') ? `${basePath}*` : `${basePath}/*`;
              urlPattern = `${u.protocol}//${u.host}${pathWithWildcard}`;
            } catch {
              // Not a fully-qualified URL; ensure it ends with wildcard
              urlPattern = urlPattern.endsWith('/') ? `${urlPattern}*` : `${urlPattern}/*`;
            }
          }
        } catch {
          // Best-effort: ensure we have some wildcard
          urlPattern = urlPattern.endsWith('*')
            ? urlPattern
            : urlPattern.endsWith('/')
              ? `${urlPattern}*`
              : `${urlPattern}/*`;
        }

        const tabs = await chrome.tabs.query({ url: urlPattern });

        if (!tabs || tabs.length === 0) {
          console.log(`No tabs found with URL pattern: ${urlPattern}`);
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  success: false,
                  message: `No tabs found with URL pattern: ${urlPattern}`,
                  closedCount: 0,
                }),
              },
            ],
            isError: false,
          };
        }

        console.log(`Found ${tabs.length} tabs with URL pattern: ${urlPattern}`);
        const tabIdsToClose = tabs
          .map((tab) => tab.id)
          .filter((id): id is number => id !== undefined);

        if (tabIdsToClose.length === 0) {
          return createErrorResponse('Found tabs but could not get their IDs');
        }

        const { close, kept } = await prepareTabsForClose(tabIdsToClose);
        try {
          if (close.length > 0) await chrome.tabs.remove(close);
        } finally {
          keptTabIds = kept;
          await handKeptTabsToPerson(kept);
        }

        const beforeUnloadAccepted = close.some((id) => consumeBeforeUnloadAccepted(id));

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                success: true,
                message: `Closed ${close.length} tabs with URL: ${url}`,
                closedCount: close.length,
                closedTabIds: close,
                ...(kept.length > 0 ? { keptTabIds: kept, kept_reason: KEPT_TAKEN_REASON } : {}),
                ...(beforeUnloadAccepted ? { beforeunload_accepted: true } : {}),
              }),
            },
          ],
          isError: false,
        };
      }

      // If tabIds are provided, close those tabs
      if (tabIds && tabIds.length > 0) {
        console.log(`Closing tabs with IDs: ${tabIds.join(', ')}`);

        // Verify that all tabIds exist
        const existingTabs = await Promise.all(
          tabIds.map(async (tabId) => {
            try {
              return await chrome.tabs.get(tabId);
            } catch (error) {
              console.warn(`Tab with ID ${tabId} not found`);
              return null;
            }
          }),
        );

        const validTabIds = existingTabs
          .filter((tab): tab is chrome.tabs.Tab => tab !== null)
          .map((tab) => tab.id)
          .filter((id): id is number => id !== undefined);

        if (validTabIds.length === 0) {
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  success: false,
                  message: 'None of the provided tab IDs exist',
                  closedCount: 0,
                }),
              },
            ],
            isError: false,
          };
        }

        const { close, kept } = await prepareTabsForClose(validTabIds);
        try {
          if (close.length > 0) await chrome.tabs.remove(close);
        } finally {
          keptTabIds = kept;
          await handKeptTabsToPerson(kept);
        }

        const beforeUnloadAccepted = close.some((id) => consumeBeforeUnloadAccepted(id));

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                success: true,
                message: `Closed ${close.length} tabs`,
                closedCount: close.length,
                closedTabIds: close,
                invalidTabIds: tabIds.filter((id) => !validTabIds.includes(id)),
                ...(kept.length > 0 ? { keptTabIds: kept, kept_reason: KEPT_TAKEN_REASON } : {}),
                ...(beforeUnloadAccepted ? { beforeunload_accepted: true } : {}),
              }),
            },
          ],
          isError: false,
        };
      }

      // Never guess: with parallel agents the active tab belongs to someone else.
      return createErrorResponse(
        'chrome_close_tabs needs tabIds or url; it no longer closes the active tab. Nothing was closed.',
      );
    } catch (error) {
      console.error('Error in CloseTabsTool.execute:', error);
      return {
        ...createErrorResponse(
          `Error closing tabs: ${error instanceof Error ? error.message : String(error)}`,
        ),
        ...(keptTabIds.length > 0 ? { kept_tab_ids: keptTabIds } : {}),
      };
    }
  }
}

export const closeTabsTool = new CloseTabsTool();

interface SwitchTabToolParams {
  tabId: number;
  windowId?: number;
}

/**
 * Tool for switching the active tab
 */
class SwitchTabTool extends BaseBrowserToolExecutor {
  name = TOOL_NAMES.BROWSER.SWITCH_TAB;

  async execute(args: SwitchTabToolParams): Promise<ToolResult> {
    const { tabId, windowId } = args;

    console.log(`Attempting to switch to tab ID: ${tabId} in window ID: ${windowId}`);

    try {
      if (windowId !== undefined) {
        await chrome.windows.update(windowId, { focused: true });
      }
      await chrome.tabs.update(tabId, { active: true });

      const updatedTab = await chrome.tabs.get(tabId);

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              success: true,
              message: `Successfully switched to tab ID: ${tabId}`,
              tabId: updatedTab.id,
              windowId: updatedTab.windowId,
              url: updatedTab.url,
            }),
          },
        ],
        isError: false,
      };
    } catch (error) {
      if (chrome.runtime.lastError) {
        console.error(`Chrome API Error: ${chrome.runtime.lastError.message}`, error);
        return createErrorResponse(`Chrome API Error: ${chrome.runtime.lastError.message}`);
      } else {
        console.error('Error in SwitchTabTool.execute:', error);
        return createErrorResponse(
          `Error switching tab: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }
}

export const switchTabTool = new SwitchTabTool();
