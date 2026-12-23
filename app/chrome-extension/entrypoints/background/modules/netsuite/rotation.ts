/** Evidence for erasing a replacement. A same-user login and a server renewal
 * can look identical after the fact. Only follow a direct, same-origin page
 * response that started with the marked session. Never follow a sign-in,
 * redirect chain, external navigation or ambiguous response. */
import { ACCOUNT_HOST, sessionFp } from './cookies';
import { beginRotation, finishRotation } from './share';

const pending = new Map<string, ReturnType<typeof beginRotation>>();
const pages =
  /^\/app\/(?:center\/|common\/|accounting\/|transactions\/|login\/(?:secure\/)?(?:chooserole|changerole)\.nl$)/i;

export function startRotationWatch(): void {
  const filter: chrome.webRequest.RequestFilter = {
    urls: ['https://*.app.netsuite.com/app/*'],
    types: ['main_frame', 'xmlhttprequest'],
  };
  const requests = chrome.webRequest;
  if (!requests?.onHeadersReceived || !requests.onBeforeRequest) return;
  requests.onBeforeRequest.addListener((d) => {
    pending.delete(d.requestId);
    if (d.method !== 'GET' || d.tabId < 0) return;
    const url = new URL(d.url);
    if (!ACCOUNT_HOST.test(url.hostname) || d.initiator !== url.origin || !pages.test(url.pathname))
      return;
    if (/login|logout|auth|sso|saml|token|ticket/i.test(url.search)) return;
    if (pending.size >= 128) pending.clear();
    const check = Promise.all([beginRotation(url.hostname), chrome.tabs.get(d.tabId)])
      .then(([start, tab]) => (tab.incognito ? null : start))
      .catch(() => null);
    pending.set(d.requestId, check);
  }, filter);
  requests.onErrorOccurred.addListener((d) => pending.delete(d.requestId), filter);
  requests.onHeadersReceived.addListener(
    (d) => {
      const start = pending.get(d.requestId);
      pending.delete(d.requestId);
      if (!start || d.statusCode !== 200) return;
      void start
        .then(async (before) => {
          if (!before || new URL(d.url).hostname !== before.host) return;
          // Keep only the fingerprint. No headers go to storage, the bridge or logs.
          const values = d.responseHeaders?.filter(
            (h) => h.name.toLowerCase() === 'set-cookie' && /^JSESSIONID=/i.test(h.value ?? ''),
          );
          if (values?.length !== 1) return;
          const next = /^JSESSIONID=([^;]+)/i.exec(values[0].value ?? '')?.[1];
          if (!next) return;
          await finishRotation(before, await sessionFp(next));
        })
        .catch(() => undefined);
    },
    filter,
    ['responseHeaders', 'extraHeaders'],
  );
}
