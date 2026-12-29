import { getCachedAgentWindowId } from '../../agent-tab-registry';
import { isAgentTab } from './dialog-tracker';

interface Point {
  x: number;
  y: number;
  dom?: boolean;
}

type LinkClick = MouseEvent & { backgroundLink?: string; backgroundLinkTaken?: boolean };

type LinkWindow = typeof window & { [key: string]: () => string | undefined };

// Isolated world only. A DOM snapshot click uses element.click() at (0, 0),
// so identify its target from the mouseup immediately before it.
function watchLinkInPage(key: string, point: Point | null): string {
  const controller = new AbortController();
  const { signal } = controller;
  const replyLimit = 120000;
  const watchLimit = 2000;
  const expires = performance.now() + watchLimit;
  let url: string | undefined;
  const finish = () => {
    controller.abort();
    clearTimeout(timer);
    delete (window as LinkWindow)[key];
    return url;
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
  function destination(event: MouseEvent) {
    const link = event
      .composedPath()
      .find(
        (node) =>
          node instanceof HTMLAnchorElement ||
          node instanceof HTMLAreaElement ||
          (node instanceof SVGElement && node.localName === 'a'),
      );
    if (!(link instanceof Element) || !link.isConnected) return;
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
    // Escaped it can be three times as long, and Chrome takes 2 MB.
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
          event.preventDefault();
          url = href;
          event.backgroundLinkTaken = true;
          // Keep the canceled navigation until the worker collects it.
          clearTimeout(timer);
          timer = setTimeout(finish, replyLimit);
        },
        { signal },
      );
    },
    { signal },
  );
  return window.origin;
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

// tabs.create navigates as if the address was typed, including Strict cookies.
// A domain cookie accepted by Chrome proves a shared site without guessing suffixes.
async function directNavigation(origin: string | undefined, url: string): Promise<boolean> {
  const target = new URL(url);
  if (origin === target.origin) return true;
  if (!origin?.startsWith('https://') || target.protocol !== 'https:') return false;
  const source = new URL(origin);
  try {
    const cookies = await chrome.cookies.getAll({ url });
    return cookies.some(({ hostOnly, domain }) => {
      const suffix = '.' + domain.replace(/^\./, '');
      return (
        hostOnly === false &&
        ('.' + source.hostname).endsWith(suffix) &&
        ('.' + target.hostname).endsWith(suffix)
      );
    });
  } catch {
    return false;
  }
}

function crossSiteHop(url: string): string {
  const address = JSON.stringify(url).replaceAll('<', '\\u003c');
  return 'data:text/html,' + encodeURIComponent(`<script>location.replace(${address})</script>`);
}

function waitForHop(tabId: number): Promise<void> {
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      resolve();
    };
    const onUpdated = (id: number, change: chrome.tabs.TabChangeInfo) => {
      if (id === tabId && /^https?:\/\//i.test(change.url ?? '')) finish();
    };
    const timer = setTimeout(finish, 1000);
    chrome.tabs.onUpdated.addListener(onUpdated);
    // The hop may already have committed before the listener was installed.
    void chrome.tabs.get(tabId).then((tab) => onUpdated(tabId, { url: tab.url }), finish);
  });
}

export async function withBackgroundLink<T>(
  tabId: number,
  point: Point | null,
  click: (key?: string) => Promise<T>,
  frameId = 0,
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
    const url = taken?.result;
    if (url && /^https?:\/\//i.test(url)) {
      const direct = await directNavigation(armed.result, url);
      if ((await hiddenAgentWindow(tabId)) === windowId) {
        const tab = await chrome.tabs.create({
          windowId,
          openerTabId: tabId,
          url: direct ? url : crossSiteHop(url),
          active: false,
        });
        if (!direct && tab.id !== undefined) await waitForHop(tab.id);
        for (const listener of backgroundLinkListeners)
          listener({ ...tab, openerTabId: tabId, pendingUrl: url });
      }
    }
  }
}
