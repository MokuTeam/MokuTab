/**
 * The NetSuite module, bridge side: the session store client tools, and the
 * transparent mode the extension drives on its own (transparent.ts).
 *
 * Cookie values move only between this process and the extension through
 * typed messages (ns_cookies_read / ns_cookies_write / ns_tab_identity), never
 * as a tool the router could forward, and between this process and the store.
 */

import { fileReportStore } from './share-reports';
import * as os from 'os';
import { NETSUITE_MODULE, NativeMessageType } from '@mokuhub/mokutab-shared';
import type { BridgeModule } from '../../mcp/module-api';
import { bitwardenVault } from '../../mcp/fn-vault';
import { profileRegistry } from '../../server/profile-registry';
import { ExpectedUsers } from './expected-users';
import { NsConfigReader } from './config';
import { NsSessionTools, type NsCookie, type NsDeps, type TabIdentity } from './session-tools';
import { NsStoreClient } from './store-client';
import { NsTransparent } from './transparent';
import { accountFromHost } from './account';
import { ShareActions, tryCopyAgainstNetSuite } from './share-actions';
import { readSharePolicy } from './share-policy';
import { ShareImport } from './share-import';
import { shareTool } from './share-tool';
import { serverVersion } from '../../mcp/server-identity';
import { moduleSwitch } from '../../mcp/module-switch';

const OWNED = new Set(NETSUITE_MODULE.tools.map((tool) => tool.name));

/**
 * A typed request to the profile's extension. Short timeouts: an extension
 * older than this bridge does not know these types, and must not hold a
 * call for long.
 */
async function ask(
  profile: string,
  type: string,
  payload: unknown,
  timeoutMs = 5_000,
): Promise<any> {
  const reply = await profileRegistry.sendRequest(profile, payload, type, timeoutMs);
  if (reply?.status !== 'success') throw new Error(reply?.error || `${type} failed`);
  return reply.data;
}

let toolsInstance: NsSessionTools | null = null;
let depsInstance: NsDeps | null = null;
const nsConfig = new NsConfigReader();

/** The live tools; tests build their own NsSessionTools with fakes. */
function liveTools(): NsSessionTools {
  if (!toolsInstance) {
    const vault = bitwardenVault();
    const deps: NsDeps = {
      store: new NsStoreClient(undefined, {}, { version: serverVersion(), machine: os.hostname() }),
      users: new ExpectedUsers(),
      config: () => nsConfig.read(),
      readCookies: async (profile, host) => {
        const data = await ask(profile, NativeMessageType.NS_COOKIES_READ, { host });
        return Array.isArray(data?.cookies) ? (data.cookies as NsCookie[]) : [];
      },
      borrowed: async (profile, host) => {
        // The extension may probe the session (two fetches of up to 10 s): wait longer than that.
        const data = await ask(profile, NativeMessageType.NS_SHARE_MARKERS, {}, 30_000);
        if (!Array.isArray(data?.markers)) throw new Error('marker list unavailable');
        const list: any[] = data.markers;
        return list.some((m) => m?.host === host && m?.live === true);
      },
      writeCookies: async (profile, host, cookies) => {
        const data = await ask(profile, NativeMessageType.NS_COOKIES_WRITE, { host, cookies });
        return typeof data?.written === 'number' ? data.written : 0;
      },
      tabIdentity: async (profile, host) => {
        const data = await ask(profile, NativeMessageType.NS_TAB_IDENTITY, { host });
        if (data?.identity) return data.identity as TabIdentity;
        if (data?.no_tab === true) return { user: null, role: null, role_id: null, no_tab: true };
        return null;
      },
      sessionState: async (profile, host) => {
        try {
          const data = await ask(profile, NativeMessageType.NS_SESSION_PROBE, { host }, 12_000);
          const state = data?.state === 'alive' || data?.state === 'dead' ? data.state : 'unknown';
          if (
            state === 'alive' &&
            data?.identity &&
            typeof data.identity.user === 'string' &&
            data.identity.user.trim()
          ) {
            const role_id =
              typeof data.identity.role_id === 'string' && data.identity.role_id.trim()
                ? data.identity.role_id.trim()
                : null;
            return { state, identity: { user: data.identity.user.trim().toLowerCase(), role_id } };
          }
          return { state };
        } catch {
          // An extension without the probe, or one that did not answer: not known.
          return { state: 'unknown' };
        }
      },
      vaultUris: (item) => vault.uris(item),
      vaultUsername: (item) => vault.get(item, 'username'),
      vaultHasTotp: (item) => vault.hasTotp(item),
      connectedProfiles: () => profileRegistry.getConnectedProfiles(),
      machine: os.hostname(),
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      now: () => Date.now(),
    };
    depsInstance = deps;
    toolsInstance = new NsSessionTools(deps);
  }
  return toolsInstance;
}

export const SHARE_POLL_MS = 5_000;
let shareTimer: NodeJS.Timeout | null = null;
let shareImportInstance: ShareImport | null = null;

/** The recipient side of team sharing: the live instance, built with the live dependencies. */
function shareImport(): ShareImport {
  if (!shareImportInstance) {
    liveTools();
    const live = depsInstance as NsDeps;
    shareImportInstance = new ShareImport({
      store: live.store,
      policy: () => nsConfig.read(),
      importEntry: (profile, payload) =>
        ask(profile, NativeMessageType.NS_SHARE_IMPORT, payload, 30_000),
      erase: (profile, host, grantId) =>
        ask(
          profile,
          NativeMessageType.NS_SHARE_ERASE,
          { host, ...(grantId ? { grant_id: grantId } : {}) },
          30_000,
        ),
      ack: (profile, host, grantId, takeIds) =>
        ask(profile, NativeMessageType.NS_SHARE_ACK, {
          host,
          grant_id: grantId,
          take_ids: takeIds,
        }),
      markers: async (profile) => {
        const data = await ask(profile, NativeMessageType.NS_SHARE_MARKERS, {}, 30_000);
        if (!Array.isArray(data?.markers)) throw new Error('marker list unavailable');
        return data.markers;
      },
      connectedProfiles: () => profileRegistry.getConnectedProfiles(),
      reports: fileReportStore(),
    });
  }
  return shareImportInstance;
}
let shareBusy = false;

/**
 * Team sharing jobs (whoami, confirmed logout) come from the board's store by
 * polling. Started when an extension connects (the module state push calls
 * `settings`), so it also runs after a bridge restart, and on the first
 * NetSuite call of this bridge.
 */
function ensureSharePoller(): void {
  if (shareTimer) return;
  liveTools();
  const live = depsInstance as NsDeps;
  const actions = new ShareActions({
    store: live.store,
    policy: () => readSharePolicy(),
    readCookies: live.readCookies,
    sessionState: live.sessionState,
    logout: async (profile, host, fp) => {
      const data = await ask(profile, NativeMessageType.NS_LOGOUT, { host, fp }, 15_000);
      return {
        requested: data?.requested === true,
        cleared: data?.cleared === true,
        changed: data?.changed === true,
      };
    },
    tryCopy: (host, cookies) => tryCopyAgainstNetSuite(host, cookies),
    connectedProfiles: () => profileRegistry.getConnectedProfiles(),
    erase: async (profile, host, grantId) => ({
      ...(await shareImport().eraseOnly(profile, host, grantId)),
    }),
    ack: (profile, host, grantId, takeIds) =>
      shareImport().acknowledge(profile, host, grantId, takeIds),
    closeMissing: (profile, ids) => shareImport().closeMissing(profile, ids),
    importing: (ids) => shareImport().isImporting(ids),
    close: (ids) => shareImport().closeTakes(ids),
  });
  shareTimer = setInterval(() => {
    if (shareBusy || !moduleSwitch.isEnabled(NETSUITE_MODULE.id)) return;
    shareBusy = true;
    void (async () => {
      try {
        for (const profile of profileRegistry.getConnectedProfiles()) {
          await actions.pollOnce(profile).catch(() => 0);
          await shareImport()
            .pollOnce(profile)
            .catch(() => 0);
        }
      } finally {
        shareBusy = false;
      }
    })();
  }, SHARE_POLL_MS);
  shareTimer.unref();
}

let transparentInstance: NsTransparent | null = null;

function transparent(): NsTransparent {
  if (!transparentInstance) {
    transparentInstance = new NsTransparent(liveTools(), {
      isOn: () => moduleSwitch.isEnabled(NETSUITE_MODULE.id),
      policy: () => nsConfig.read(),
      now: () => Date.now(),
    });
  }
  return transparentInstance;
}

const SAFE_FP = /^[0-9a-f]{8}$/i;
const SAFE_CODE = /^[A-Za-z0-9_]{1,32}$/;

/**
 * One stderr line per transparent event, for acceptance runs: type, account,
 * profile, outcome or reason and time. Never a value; an fp is the 8-char
 * fingerprint, and the target path is not logged.
 */
export function logged(
  type: string,
  handler: (payload: any, profile: string) => Promise<Record<string, any>>,
): (payload: any, profile: string) => Promise<Record<string, any>> {
  return async (payload, profile) => {
    const started = Date.now();
    const account = accountFromHost(payload?.host)?.account ?? 'not_an_account';
    try {
      const result = await handler(payload, profile);
      const fp = typeof result?.fp === 'string' && SAFE_FP.test(result.fp) ? result.fp : null;
      const outcome = [result?.action ?? result?.state, result?.reason, fp]
        .filter((part) => typeof part === 'string' && part)
        .join(' ');
      console.error(
        `[ns-transparent] ${type} ${account} profile=${profile} -> ${outcome || 'done'} ${Date.now() - started}ms`,
      );
      return result;
    } catch (err: any) {
      const rawCode = err?.code ?? err?.name;
      const code = typeof rawCode === 'string' && SAFE_CODE.test(rawCode) ? rawCode : 'Error';
      console.error(
        `[ns-transparent] ${type} ${account} profile=${profile} -> error ${code} ${Date.now() - started}ms`,
      );
      throw err;
    }
  };
}

export const netsuiteModule: BridgeModule = {
  id: NETSUITE_MODULE.id,
  title: NETSUITE_MODULE.title,
  tools: NETSUITE_MODULE.tools,
  instructions: NETSUITE_MODULE.instructions,
  readOnlyTools: NETSUITE_MODULE.readOnlyTools,
  destructiveTools: NETSUITE_MODULE.destructiveTools,
  owns: (name) => OWNED.has(name),
  // Pushed whenever an extension connects, so this also starts the sharing poller after a bridge restart.
  settings: () => {
    ensureSharePoller();
    return { transparent_default: nsConfig.read().transparentDefault };
  },
  // Every tool runs here: the store is reached from this process only.
  handle(name, args, ctx) {
    if (!OWNED.has(name)) return undefined;
    ensureSharePoller();
    if (name === 'netsuite_session_shared') {
      return shareTool(shareImport(), args, ctx.profile, profileRegistry.getConnectedProfiles());
    }
    return liveTools().call(name, args, ctx.profile);
  },
  // Transparent mode: the extension reports a host, the bridge acts.
  extensionRequests: {
    [NativeMessageType.NS_SESSION_CHANGED]: logged('changed', (payload, profile) =>
      transparent().onChanged(payload, profile),
    ),
    [NativeMessageType.NS_LOGIN_LANDING]: logged('landing', (payload, profile) =>
      transparent().onLanding(payload, profile),
    ),
    [NativeMessageType.NS_ACTIVITY]: logged('activity', (payload, profile) =>
      transparent().onActivity(payload, profile),
    ),
    [NativeMessageType.NS_SESSION_ENDING]: logged('ending', (payload, profile) =>
      transparent().onEnding(payload, profile),
    ),
    // The popup's NetSuite sessions section: the list, and a click that opens one.
    [NativeMessageType.NS_POPUP_LIST]: (_payload, profile) => liveTools().popupList(profile),
    [NativeMessageType.NS_POPUP_OPEN]: (payload, profile) =>
      liveTools().popupOpen(payload, profile),
    // Team sharing, recipient side: what waits for this profile, and its one-time key.
    [NativeMessageType.NS_SHARE_PENDING]: async (_payload, profile) => {
      ensureSharePoller();
      return { ok: true, pending: await shareImport().pending(profile) };
    },
    [NativeMessageType.NS_SHARE_RETURN]: async (payload, profile) => ({
      ok: true,
      ...(await shareImport().returnShared(profile, payload?.account)),
    }),
    [NativeMessageType.NS_SHARE_KEY]: async (payload, profile) => ({
      ok: await shareImport().sendKey(profile, payload),
    }),
  },
};
