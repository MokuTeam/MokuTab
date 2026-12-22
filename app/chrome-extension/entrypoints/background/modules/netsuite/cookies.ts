/**
 * NetSuite session cookies of one account host, for the bridge's session
 * store. Called only through typed bridge messages (ns_cookies_read,
 * ns_cookies_write, ns_tab_identity), never as a tool: a cookie value must not
 * be reachable through a tool call an agent could make.
 *
 * Only cookies of the account host itself (host-only, or its dot-domain) are
 * read or written; cookies of .netsuite.com and of other accounts are left
 * alone.
 */

export const ACCOUNT_HOST = /^[0-9a-z]+(?:-[0-9a-z]+)?\.app\.netsuite\.com$/;

/** Per host: until when cookie changes are this extension's own doing (an import, a probe). */
const quietUntil = new Map<string, number>();
/** Session probes in flight per host: their own cookie changes are quiet too. */
const probing = new Map<string, number>();
/** How long the cookie changes of an import are not taken for a new session. */
export const OWN_WRITE_QUIET_MS = 10_000;
/** After a probe settles, its late cookie changes are quiet this long (no longer: a hand login may follow). */
export const PROBE_QUIET_AFTER_MS = 1_000;

/** Test seam: forget every quiet window. */
export function forgetOwnCookieActivity(): void {
  quietUntil.clear();
  probing.clear();
}

function quietFor(host: string, ms: number, now: number = Date.now()): void {
  quietUntil.set(host, Math.max(quietUntil.get(host) ?? 0, now + ms));
}

/** An import wrote the host's cookies: its cookie changes are quiet for OWN_WRITE_QUIET_MS. */
export function markOwnCookieActivity(host: string, now: number = Date.now()): void {
  quietFor(host, OWN_WRITE_QUIET_MS, now);
}

/** Whether a cookie change of the host now is this extension's own doing. */
export function ownWriteRecent(host: string, now: number = Date.now()): boolean {
  return (probing.get(host) ?? 0) > 0 || now < (quietUntil.get(host) ?? 0);
}

export interface NsCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  secure: boolean;
  httpOnly: boolean;
  sameSite?: string;
  expirationDate?: number;
  hostOnly?: boolean;
}

function accountHost(payload: any): string {
  const host = String(payload?.host ?? '').toLowerCase();
  if (!ACCOUNT_HOST.test(host)) throw new Error(`not a NetSuite account host: ${host}`);
  return host;
}

function ofHost(cookie: { domain: string }, host: string): boolean {
  return cookie.domain === host || cookie.domain === `.${host}`;
}

/** A cookie the store may hand back: of this host, plain strings, a path, no header injection. */
function validCookie(c: any, host: string): boolean {
  return (
    !!c &&
    typeof c.name === 'string' &&
    /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(c.name) &&
    typeof c.value === 'string' &&
    !/[;\r\n]/.test(c.value) &&
    typeof c.domain === 'string' &&
    ofHost(c, host) &&
    (c.path === undefined || (typeof c.path === 'string' && c.path.startsWith('/')))
  );
}

export async function readNsCookies(payload: any): Promise<{ cookies: NsCookie[] }> {
  const host = accountHost(payload);
  const all = await chrome.cookies.getAll({ domain: host });
  const cookies = all
    .filter((c) => ofHost(c, host))
    .map((c) => ({
      name: c.name,
      value: c.value,
      domain: c.domain,
      path: c.path,
      secure: c.secure,
      httpOnly: c.httpOnly,
      sameSite: c.sameSite,
      hostOnly: c.hostOnly,
      ...(typeof c.expirationDate === 'number' ? { expirationDate: c.expirationDate } : {}),
    }));
  return { cookies };
}

const SAME_SITE = new Set(['no_restriction', 'lax', 'strict', 'unspecified']);

export async function writeNsCookies(payload: any): Promise<{ written: number }> {
  const host = accountHost(payload);
  const cookies: NsCookie[] = Array.isArray(payload?.cookies) ? payload.cookies : [];
  for (const c of cookies) {
    if (!validCookie(c, host))
      throw new Error(`refused a cookie that is not a plain cookie of ${host}`);
  }
  markOwnCookieActivity(host);
  let written = 0;
  for (const c of cookies) {
    const path = typeof c.path === 'string' && c.path.startsWith('/') ? c.path : '/';
    const details: chrome.cookies.SetDetails = {
      url: `https://${host}${path}`,
      name: c.name,
      value: c.value,
      path,
      secure: c.secure !== false,
      httpOnly: !!c.httpOnly,
      // A host-only cookie is set without a domain; a domain cookie keeps its dot.
      ...(c.domain.startsWith('.') ? { domain: c.domain } : {}),
      ...(c.sameSite && SAME_SITE.has(c.sameSite)
        ? { sameSite: c.sameSite as chrome.cookies.SameSiteStatus }
        : {}),
      ...(typeof c.expirationDate === 'number' ? { expirationDate: c.expirationDate } : {}),
    };
    const set = await chrome.cookies.set(details);
    if (set) written += 1;
  }
  return { written };
}

const LOGIN_PATH = /\/app\/login\/|\/pages\/customerlogin|loginchallenge|\/next\/app\/login\//i;
const CHOOSER_PATH = /chooserole\.nl$/i;
const DASHBOARD_NOTICE_RE = /publishing a dashboard/i;
/** A probe or logout request that does not answer in this long is given up (as unknown). */
export const PROBE_TIMEOUT_MS = 10_000;
const probeOptions = (): RequestInit => ({
  ...PROBE_FETCH_OPTS,
  signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
});
const PROBE_FETCH_OPTS: RequestInit = {
  credentials: 'include',
  redirect: 'follow',
  cache: 'no-store',
};

export type NsSessionState = 'alive' | 'dead' | 'unknown';

export interface NsProbeIdentity {
  user: string;
  role_id: string | null;
}

export interface NsProbeResult {
  state: NsSessionState;
  identity?: NsProbeIdentity;
}

const STRICT_EMAIL =
  /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const ROLE_ID_RE = /^[0-9A-Za-z_.-]{1,64}$/;
const MAX_FIELDS_SCAN = 8192;

function validEmail(raw: string): string | null {
  const normalized = raw.trim().toLowerCase();
  if (!normalized || normalized.length > 254 || !STRICT_EMAIL.test(normalized)) return null;
  const at = normalized.indexOf('@');
  const local = normalized.slice(0, at);
  if (local.length > 64 || local.startsWith('.') || local.endsWith('.') || local.includes('..')) {
    return null;
  }
  return Array.from(normalized).join('');
}

function validRoleId(raw: unknown): string | null {
  const str =
    typeof raw === 'number' && Number.isFinite(raw)
      ? String(raw)
      : typeof raw === 'string'
        ? raw.trim()
        : '';
  if (!str || !ROLE_ID_RE.test(str)) return null;
  return Array.from(str).join('');
}

function sliceBalancedObject(text: string, startBrace: number): string | null {
  const end = Math.min(text.length, startBrace + MAX_FIELDS_SCAN);
  let depth = 0;
  let quote: '"' | "'" | null = null;
  let escaped = false;
  for (let i = startBrace; i < end; i++) {
    const ch = text[i];
    if (quote) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return text.slice(startBrace, i + 1);
    }
  }
  return null;
}

/**
 * Extract only the user email and role id from a live NetSuite page HTML:
 * the HTML comment EMAIL [...] first, else "user_name" of api.fields.set;
 * role_id from "user_role" of api.fields.set. Never returns or logs anything
 * else from the page.
 */
export function extractProbeIdentity(html: string): NsProbeIdentity | null {
  let commentEmail: string | null = null;
  const commentRe = /<!--([\s\S]*?)-->/g;
  for (const m of html.matchAll(commentRe)) {
    const emailMatch = /\bEMAIL\s*\[\s*([^\]]+?)\s*\]/.exec(m[1]);
    if (emailMatch) {
      const candidate = validEmail(emailMatch[1]);
      if (candidate) {
        commentEmail = candidate;
        break;
      }
    }
  }

  let apiUserName: string | null = null;
  let apiUserRole: unknown = null;
  const fieldsRe = /['"]api\.fields\.set['"]\s*,\s*\{/g;
  for (const m of html.matchAll(fieldsRe)) {
    const braceStart = (m.index ?? 0) + m[0].length - 1;
    const slice = sliceBalancedObject(html, braceStart);
    if (!slice) continue;
    let parsed: Record<string, unknown> | null = null;
    try {
      const val = JSON.parse(slice);
      if (val && typeof val === 'object' && !Array.isArray(val)) {
        parsed = val as Record<string, unknown>;
      }
    } catch {
      parsed = null;
    }
    if (parsed) {
      if (apiUserName === null && typeof parsed.user_name === 'string') {
        apiUserName = parsed.user_name;
      }
      if (apiUserRole === null && parsed.user_role !== undefined && parsed.user_role !== null) {
        apiUserRole = parsed.user_role;
      }
    } else {
      if (apiUserName === null) {
        const u = /['"]user_name['"]\s*:\s*['"]([^'"]+)['"]/.exec(slice);
        if (u) apiUserName = u[1];
      }
      if (apiUserRole === null) {
        const r = /['"]user_role['"]\s*:\s*(?:(\d+)|['"]([^'"]+)['"])/.exec(slice);
        if (r) apiUserRole = r[1] ?? r[2];
      }
    }
    if (apiUserName !== null && apiUserRole !== null) break;
  }

  const user = commentEmail ?? (apiUserName ? validEmail(apiUserName) : null);
  if (!user) return null;
  return { user, role_id: validRoleId(apiUserRole) };
}

function cancelBody(response: Response): void {
  try {
    void response.body?.cancel().catch(() => {});
  } catch {
    /* no body */
  }
}

/**
 * Whether this profile's session for the host is logged in.
 *
 * First fetches card.nl with the profile's cookies (redirects followed: a
 * role's home page may be another page, mainsetup.nl). Dead only on a login
 * page of the account host; the role chooser (chooserole.nl) is a live
 * session waiting for a pick: reads its text to extract { user, role_id }
 * in a single fetch with no notice check or confirmation. A network error,
 * 429, 5xx, unparsable URL or another host is unknown: never taken for dead.
 * Reads the response HTML solely to check for the dashboard-publish notice
 * marker and extract { user, role_id }, dropping the HTML immediately.
 *
 * When card.nl returns an identity and no notice marker, returns alive in one
 * fetch. Otherwise (no identity, notice marker present, or text() failed),
 * confirms on https://{host}/app/center/userprefs.nl with the same fetch
 * options while keeping the probe quiet counter raised: a login page is
 * dead; chooserole.nl is alive with no identity; a network error, another
 * host, unparsable URL, non-ok status, text() throwing or the notice marker
 * on userprefs.nl is unknown; otherwise alive with the identity from
 * userprefs.nl, else from card.nl if there was one, else no identity.
 *
 * Privacy: nothing from either page leaves this function except
 * { user, role_id }; each HTML string is dropped right after use and never
 * logged.
 */
export async function probeNsSession(payload: any): Promise<NsProbeResult> {
  const host = accountHost(payload);
  // The probe's own request may make NetSuite set a cookie (a login page
  // issues a fresh JSESSIONID): that is not a new session to publish. Quiet
  // only while it runs (across both fetches) and briefly after the last one.
  // Also spans the body reads, so a stalled body keeps the host quiet (same as a stalled fetch).
  probing.set(host, (probing.get(host) ?? 0) + 1);
  try {
    let response: Response;
    try {
      response = await fetch(`https://${host}/app/center/card.nl`, probeOptions());
    } catch {
      return { state: 'unknown' };
    }
    let final: URL;
    try {
      final = new URL(response.url);
    } catch {
      cancelBody(response);
      return { state: 'unknown' };
    }
    if (final.hostname !== host) {
      cancelBody(response);
      return { state: 'unknown' };
    }
    const isChooser = CHOOSER_PATH.test(final.pathname);
    if (isChooser) {
      if (typeof response.text === 'function') {
        let html: string | null = null;
        try {
          html = await response.text();
        } catch {
          return { state: 'alive' };
        }
        const identity = html ? extractProbeIdentity(html) : null;
        html = null;
        return identity ? { state: 'alive', identity } : { state: 'alive' };
      }
      cancelBody(response);
      return { state: 'alive' };
    }
    if (LOGIN_PATH.test(final.pathname)) {
      cancelBody(response);
      return { state: 'dead' };
    }
    if (!response.ok) {
      cancelBody(response);
      return { state: 'unknown' };
    }

    let cardIdentity: NsProbeIdentity | null = null;
    let cardNotice = false;
    if (typeof response.text === 'function') {
      let html: string | null = null;
      try {
        html = await response.text();
      } catch {
        html = null;
      }
      if (html) {
        cardNotice = DASHBOARD_NOTICE_RE.test(html);
        cardIdentity = extractProbeIdentity(html);
        html = null;
      }
    } else {
      cancelBody(response);
    }

    if (cardIdentity && !cardNotice) {
      return { state: 'alive', identity: cardIdentity };
    }

    let confirm: Response;
    try {
      confirm = await fetch(`https://${host}/app/center/userprefs.nl`, probeOptions());
    } catch {
      return { state: 'unknown' };
    }
    let confirmFinal: URL;
    try {
      confirmFinal = new URL(confirm.url);
    } catch {
      cancelBody(confirm);
      return { state: 'unknown' };
    }
    if (confirmFinal.hostname !== host) {
      cancelBody(confirm);
      return { state: 'unknown' };
    }
    const confirmChooser = CHOOSER_PATH.test(confirmFinal.pathname);
    if (confirmChooser) {
      cancelBody(confirm);
      return { state: 'alive' };
    }
    if (LOGIN_PATH.test(confirmFinal.pathname)) {
      cancelBody(confirm);
      return { state: 'dead' };
    }
    if (!confirm.ok) {
      cancelBody(confirm);
      return { state: 'unknown' };
    }

    let confirmIdentity: NsProbeIdentity | null = null;
    if (typeof confirm.text === 'function') {
      let html: string | null = null;
      try {
        html = await confirm.text();
      } catch {
        return { state: 'unknown' };
      }
      const confirmNotice = html ? DASHBOARD_NOTICE_RE.test(html) : false;
      if (confirmNotice) {
        html = null;
        return { state: 'unknown' };
      }
      confirmIdentity = html ? extractProbeIdentity(html) : null;
      html = null;
    } else {
      cancelBody(confirm);
    }

    const identity = confirmIdentity ?? cardIdentity;
    return identity ? { state: 'alive', identity } : { state: 'alive' };
  } finally {
    probing.set(host, Math.max(0, (probing.get(host) ?? 1) - 1));
    quietFor(host, PROBE_QUIET_AFTER_MS);
  }
}

/** The user and role of an open, logged-in tab of the account (MAIN world nlapiGetContext). */
export async function nsTabIdentity(payload: any): Promise<{
  identity: { user: string | null; role: string | null; role_id: string | null } | null;
  no_tab?: boolean;
}> {
  const host = accountHost(payload);
  const tabs = await chrome.tabs.query({ url: `https://${host}/*` });
  if (tabs.length === 0) return { identity: null, no_tab: true };
  const candidates = tabs
    .filter(
      (t) =>
        typeof t.id === 'number' &&
        !LOGIN_PATH.test(t.url || '') &&
        !LOGIN_PATH.test(t.pendingUrl || ''),
    )
    .sort((a, b) => {
      const activeDiff = Number(Boolean(b.active)) - Number(Boolean(a.active));
      if (activeDiff !== 0) return activeDiff;
      return Number(b.status === 'complete') - Number(a.status === 'complete');
    });
  for (const tab of candidates) {
    try {
      const [frame] = await chrome.scripting.executeScript({
        target: { tabId: tab.id as number },
        world: 'MAIN',
        func: () => {
          try {
            const w = window as any;
            if (typeof w.nlapiGetContext !== 'function') return null;
            const c = w.nlapiGetContext();
            const rawEmail = c?.getEmail ? String(c.getEmail()).trim() : '';
            if (!rawEmail) return null;
            return {
              user: rawEmail,
              role: c?.getRole ? String(c.getRole()) : null,
              role_id: c?.getRoleId ? String(c.getRoleId()) : null,
            };
          } catch {
            return null;
          }
        },
      });
      const identity = frame?.result as any;
      if (identity && identity.user) return { identity };
    } catch {
      // A tab that will not run the script: try the next one.
    }
  }
  return { identity: null };
}

/** The NetSuite logout page; the exact address is confirmed by the live check (design 7.1). */
export const LOGOUT_URL_PATH = '/app/login/nllogoutnoback.jsp';

export interface NsLogoutResult {
  /** The logout request was answered by the account host. */
  requested: boolean;
  /** No cookie of the account host is left in this profile after it. */
  cleared: boolean;
  /** The session is not the one the caller named by `fp`: nothing was sent. */
  changed?: boolean;
}

/** The first 8 hex of the SHA-256 of a session value: how the two sides name a session. */
export async function sessionFp(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest).slice(0, 4), (b) =>
    b.toString(16).padStart(2, '0'),
  ).join('');
}

/**
 * ns_logout {host}: ask NetSuite to end this profile's session of the account,
 * the same request the Log Out link makes. Whether the old cookies are really
 * dead on the server is the bridge's question (it tries a copy); this only
 * reports whether the request went out and the local cookies are gone. Nothing
 * in the reply is a cookie value.
 */
export async function logoutNs(payload: any): Promise<NsLogoutResult> {
  const host = accountHost(payload);
  // The caller checked the session some seconds ago: end it only if it is still that one, or a
  // login made since (the owner's own) would be logged out instead.
  if (typeof payload?.fp === 'string') {
    const live = (await chrome.cookies.getAll({ domain: host })).filter(
      (c) => ofHost(c, host) && /^JSESSIONID$/i.test(c.name) && c.value,
    );
    const fps = await Promise.all(live.map((c) => sessionFp(c.value)));
    if (!fps.includes(payload.fp)) return { requested: false, cleared: false, changed: true };
  }
  // Our own logout is not a session change to publish.
  probing.set(host, (probing.get(host) ?? 0) + 1);
  try {
    let requested = false;
    try {
      const response = await fetch(`https://${host}${LOGOUT_URL_PATH}`, probeOptions());
      requested = response.status > 0 && new URL(response.url).hostname === host;
      cancelBody(response);
    } catch {
      requested = false;
    }
    const left = (await chrome.cookies.getAll({ domain: host })).filter((c) => ofHost(c, host));
    return { requested, cleared: left.every((c) => !/^JSESSIONID$/i.test(c.name)) };
  } finally {
    const left = (probing.get(host) ?? 1) - 1;
    if (left <= 0) probing.delete(host);
    else probing.set(host, left);
    quietFor(host, PROBE_QUIET_AFTER_MS);
  }
}
