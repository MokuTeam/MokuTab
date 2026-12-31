import { sanitizeText } from '@/utils/output-sanitizer';
import { getCachedAgentWindowId } from '../../agent-tab-registry';
import { isAgentTab } from './dialog-tracker';

interface Point {
  x: number;
  y: number;
  dom?: boolean;
}

type LinkClick = MouseEvent & { backgroundLink?: string; backgroundLinkTaken?: boolean };

interface TakenLink {
  url: string;
  hop: string;
}

type LinkWindow = typeof window & { [key: string]: () => TakenLink | undefined };

// Isolated world only. A DOM snapshot click uses element.click() at (0, 0),
// so identify its target from the mouseup immediately before it.
function watchLinkInPage(key: string, point: Point | null): void {
  const controller = new AbortController();
  const { signal } = controller;
  const replyLimit = 120000;
  const watchLimit = 2000;
  const expires = performance.now() + watchLimit;
  let taken: TakenLink | undefined;
  const finish = () => {
    controller.abort();
    clearTimeout(timer);
    delete (window as LinkWindow)[key];
    return taken;
  };
  let timer = setTimeout(finish, watchLimit);
  (window as LinkWindow)[key] = finish;
  window.addEventListener('pagehide', finish, { signal });

  const atPoint = (event: MouseEvent) =>
    point && event.clientX === Math.floor(point.x) && event.clientY === Math.floor(point.y);
  let up: EventTarget | undefined;
  if (point?.dom) {
    window.addEventListener(
      'mouseup',
      (event) => {
        if (!event.isTrusted && atPoint(event) && navigator.userActivation?.isActive) {
          up = event.composedPath()[0];
          queueMicrotask(() => {
            up = undefined;
          });
        }
      },
      { signal },
    );
  }
  function matches(event: LinkClick) {
    if (!point) return event.backgroundLink === key;
    if (point.dom) return !event.isTrusted && up && up === event.composedPath()[0];
    return event.isTrusted && atPoint(event);
  }
  // tabs.create navigates as if the address was typed: Chrome then sends Strict
  // cookies even to another site at the end of a redirect. This step on the way
  // has the origin of the page, so Chrome judges the rest like a click there.
  // A refresh works under any content security policy of the page.
  function hop(url: string): string {
    const address = url.replaceAll('&', '&amp;').replaceAll('"', '&quot;');
    const html = `<!doctype html><meta http-equiv="refresh" content="0;url=${address}">`;
    return URL.createObjectURL(new Blob([html], { type: 'text/html' }));
  }
  function destination(event: MouseEvent) {
    let link: Element | undefined;
    for (const node of event.composedPath()) {
      if (
        node instanceof HTMLAnchorElement ||
        node instanceof HTMLAreaElement ||
        (node instanceof SVGElement && node.localName === 'a')
      ) {
        link = node;
        break;
      }
      if (!(node instanceof HTMLElement)) continue;
      // Canceling the link would also cancel the control's own activation.
      if (node.matches('input, button, select, textarea, summary, label')) return;
      // Chrome's built-in summary and media controls expose only the host.
      if (node instanceof HTMLDetailsElement && !node.querySelector(':scope > summary')) return;
      if (node instanceof HTMLMediaElement && node.controls) return;
      // A closed root hides its controls from the composed path.
      const root = chrome.dom?.openOrClosedShadowRoot(node) as ShadowRoot | null;
      if (root?.mode === 'closed') return;
    }
    if (!link?.isConnected || (link instanceof HTMLElement && link.isContentEditable)) return;
    const target =
      link.getAttribute('target') || document.querySelector('base[target]')?.getAttribute('target');
    if (target?.toLowerCase() !== '_blank') return;
    if (
      ['download', 'ping', 'attributionsrc', 'referrerpolicy'].some((attr) =>
        link.hasAttribute(attr),
      )
    )
      return;
    if (link.getAttribute('rel')?.toLowerCase().split(/\s+/).includes('opener')) return;
    const href =
      link.getAttribute('href') ??
      (link instanceof SVGElement
        ? link.getAttributeNS('http://www.w3.org/1999/xlink', 'href')
        : null);
    if (href === null || !URL.canParse(href, link.baseURI)) return;
    const dest = new URL(href, link.baseURI);
    if (!['http:', 'https:'].includes(dest.protocol) || dest.username || dest.password) return;
    // Longer than any real address: leave it to Chrome.
    if (dest.href.length > 500_000) return;
    return dest.href;
  }
  document.addEventListener(
    'click',
    (event: LinkClick) => {
      if (performance.now() > expires || !matches(event)) return;
      if (
        !event.cancelable ||
        event.button ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey
      )
        return;
      // Let target and document handlers register their own window listeners first.
      window.addEventListener(
        'click',
        (bubble) => {
          if (bubble !== event) return;
          controller.abort();
          // A handler that opened a window used up the click: Chrome would block the link.
          if (event.defaultPrevented || (point && !navigator.userActivation?.isActive)) return;
          const href = destination(event);
          if (!href) return;
          taken = { url: href, hop: hop(href) };
          event.preventDefault();
          event.backgroundLinkTaken = true;
          // The document may disappear before the worker collects the link.
          void chrome.runtime.sendMessage({ backgroundLinkTaken: key }).catch(() => {});
          // Keep the canceled navigation until the worker collects it.
          clearTimeout(timer);
          timer = setTimeout(finish, replyLimit);
        },
        { signal },
      );
    },
    { signal },
  );
}

// Chrome fires tabs.onCreated before tabs.create applies openerTabId. Give
// settle the actual source, which need not be the selected tab in this window.
export const backgroundLinkListeners = new Set<(tab: chrome.tabs.Tab) => void>();

async function hiddenAgentWindow(tabId: number): Promise<number | null> {
  if (!(await isAgentTab(tabId))) return null;
  const tab = await chrome.tabs.get(tabId);
  if (tab.windowId !== getCachedAgentWindowId()) return null;
  if (tab.active && (await chrome.windows.get(tab.windowId)).state !== 'minimized') return null;
  return tab.windowId;
}

/** The same step for another site: Chrome sends no Strict cookies at all. */
function crossSiteHop(url: string): string {
  const address = JSON.stringify(url).replaceAll('<', '\\u003c');
  return 'data:text/html,' + encodeURIComponent(`<script>location.replace(${address})</script>`);
}

/**
 * Opens a tab on a hop and waits until it has left it, for a second at most.
 * `failed` when Chrome could not show the hop at all.
 */
async function openHop(options: chrome.tabs.CreateProperties) {
  const { onErrorOccurred } = chrome.webNavigation;
  // The events of the new tab can come before tabs.create gives its id.
  const ends = new Map<number, 'left' | 'failed'>();
  let tabId: number | undefined;
  let done = () => {};
  const note = (id: number, end: 'left' | 'failed') => {
    if (!ends.has(id)) ends.set(id, end);
    if (id === tabId) done();
  };
  const onUpdated = (id: number, change: chrome.tabs.TabChangeInfo) => {
    if (/^https?:\/\//i.test(change.url ?? '')) note(id, 'left');
  };
  const onRemoved = (id: number) => note(id, 'left');
  const onError = (d: chrome.webNavigation.WebNavigationFramedErrorCallbackDetails) => {
    if (d.frameId !== 0) return;
    if (!d.url.startsWith('blob:')) note(d.tabId, 'left');
    // Chrome also calls a hop aborted that the tab has just left.
    else if (d.error !== 'net::ERR_ABORTED') note(d.tabId, 'failed');
  };
  chrome.tabs.onUpdated.addListener(onUpdated);
  chrome.tabs.onRemoved.addListener(onRemoved);
  onErrorOccurred.addListener(onError);
  try {
    const tab = await chrome.tabs.create(options);
    tabId = tab.id;
    if (tabId === undefined) return { tab, failed: false };
    if (!ends.has(tabId)) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 1000);
        done = () => {
          clearTimeout(timer);
          resolve();
        };
      });
    }
    return { tab, failed: ends.get(tabId) === 'failed' };
  } finally {
    chrome.tabs.onUpdated.removeListener(onUpdated);
    chrome.tabs.onRemoved.removeListener(onRemoved);
    onErrorOccurred.removeListener(onError);
  }
}

async function openBackgroundLink(tabId: number, windowId: number, link: TakenLink) {
  if ((await hiddenAgentWindow(tabId)) !== windowId) return;
  const options = { windowId, openerTabId: tabId, active: false };
  const first = await openHop({ ...options, url: link.hop });
  let { tab } = first;
  if (first.failed && tab.id !== undefined) {
    // The clicked page is gone, and its blob with it.
    await chrome.tabs.remove(tab.id).catch(() => {});
    ({ tab } = await openHop({ ...options, url: crossSiteHop(link.url) }));
  }
  return { ...tab, openerTabId: tabId, pendingUrl: link.url };
}

export async function withBackgroundLink<T>(
  tabId: number,
  point: Point | null,
  click: (key?: string) => Promise<T>,
  frameId = 0,
  onMissed?: (message: string) => void,
): Promise<T> {
  const windowId = await hiddenAgentWindow(tabId).catch(() => null);
  if (windowId === null) return click();
  const key = crypto.randomUUID();
  const [armed] = await chrome.scripting
    .executeScript({
      target: { tabId, frameIds: [frameId] },
      injectImmediately: true,
      func: watchLinkInPage,
      args: [key, point],
    })
    .catch(() => []);
  if (!armed) return click();
  let intercepted = false;
  const onMessage = (
    message: { backgroundLinkTaken?: string },
    sender: chrome.runtime.MessageSender,
  ) => {
    if (message?.backgroundLinkTaken === key && sender.documentId === armed.documentId) {
      intercepted = true;
    }
  };
  chrome.runtime.onMessage.addListener(onMessage);
  try {
    return await click(key);
  } finally {
    const [taken] = await chrome.scripting
      .executeScript({
        target: { tabId, documentIds: [armed.documentId] },
        injectImmediately: true,
        func: (key: string) => (window as LinkWindow)[key]?.(),
        args: [key],
      })
      .catch(() => []);
    // A vanished document can fail collection before its message arrives.
    if (!taken && !intercepted) await new Promise((resolve) => setTimeout(resolve, 100));
    chrome.runtime.onMessage.removeListener(onMessage);
    const link = taken?.result;
    const tab = link && (await openBackgroundLink(tabId, windowId, link).catch(() => null));
    if (tab) {
      for (const listener of backgroundLinkListeners) listener(tab);
    } else if (link || intercepted) {
      onMissed?.(
        'The click ran, but the link did not open in a new tab. ' +
          'Do not click again; open the address if you need it' +
          (link ? `: ${sanitizeText(link.url).text}` : '.'),
      );
    }
  }
}
