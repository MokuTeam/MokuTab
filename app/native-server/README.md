# @mokuhub/mokutab-bridge

The local bridge half of [MokuTab](https://github.com/MokuTeam/MokuTab), published to npm as [`@mokuhub/mokutab-bridge`](https://www.npmjs.com/package/@mokuhub/mokutab-bridge). The command is `mokutab-bridge`.

A Fastify server on `127.0.0.1:12306` that terminates MCP transports and forwards tool calls to the Chrome extension over native messaging. Chrome launches it on demand, so there is nothing to start by hand. It also keeps the module switch, the tab leases, the watches and the browser function registry.

## Install

The bridge works together with the MokuTab Chrome extension. Download the extension zip from the [latest release](https://github.com/MokuTeam/MokuTab/releases/latest) and load it unpacked, then install the bridge:

```bash
npm install -g @mokuhub/mokutab-bridge
```

Postinstall attempts user-level native-messaging registration for detected browsers. The full setup, including registering in an MCP client, is in the [quick start](https://github.com/MokuTeam/MokuTab#quick-start). Upgrading from 1.x: remove the old package first, as the [upgrade steps](https://github.com/MokuTeam/MokuTab#upgrade-from-workatomcp-1x) say.

## CLI

```bash
mokutab-bridge doctor              # diagnose registration, ports, permissions, 1.x leftovers
mokutab-bridge doctor --fix        # repair what it can
mokutab-bridge register --detect   # (re)register for detected browsers
mokutab-bridge register --system   # system-level install (needs admin/sudo)
mokutab-bridge fix-permissions     # repair wrapper-script permissions
mokutab-bridge update-port 12307   # move off a conflicting port
mokutab-bridge report --copy       # redacted diagnostic report for bug reports
mokutab-bridge insights            # repeated sequences, stuck points, retry loops from action log (--no-registry skips MOKUTAB_FN_DIR)
mokutab-bridge watch-wait --id <id> --cursor <n>   # wait for chrome_watch_* events (agents run it)
```

`mokutab-bridge insights` reads the action log (`MOKUTAB_ACTION_LOG_DIR`) and the saved function registry (`MOKUTAB_FN_DIR`, plus the shared folder `MOKUTAB_SHARED_FN_DIR`) to add coverage hints unless `--no-registry` is passed.

The 1.x command names stay as aliases of `mokutab-bridge` and `mokutab-stdio` until 3.0.

## Endpoints

| Route                         | Purpose                                   |
| ----------------------------- | ----------------------------------------- |
| `POST/GET/DELETE /mcp`        | Streamable HTTP transport                 |
| `GET /sse` + `POST /messages` | Legacy SSE transport                      |
| `GET /ws-client`              | Per-Chrome-profile WebSocket registration |
| `GET /ping`                   | Liveness check                            |

`mokutab-stdio` is also installed, for MCP clients that require a spawned stdio process.

## Files

| What         | Where                                                                                                                                                                                                                                    | Override                                                                     |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| Data dir     | `~/.mokutab`: `functions/` (the browser function registry, a git repository), `config.json` (the module switches, `"action_log"`, NetSuite config, and `"workato_switch_deny"`) and `ns-expected-users.json` (remembered NetSuite users) | `MOKUTAB_DATA_DIR`, `MOKUTAB_FN_DIR`, `MOKUTAB_SHARED_FN_DIR`                |
| State dir    | `%LOCALAPPDATA%\mcp-chrome-bridge` (Windows), `~/Library/Logs/mcp-chrome-bridge` (macOS), `$XDG_STATE_HOME/mcp-chrome-bridge` or `~/.local/state/mcp-chrome-bridge` (Linux); keeps its 1.x name                                          | `MOKUTAB_UPDATE_STATE_DIR`, `MOKUTAB_FN_STATE_DIR`, `MOKUTAB_OPERATIONS_DIR` |
| Action log   | `<state dir>/action-log/YYYY-MM-DD.jsonl` (redacted UTC day files)                                                                                                                                                                       | `MOKUTAB_ACTION_LOG_DIR`                                                     |
| Wrapper logs | `%LOCALAPPDATA%\mokutab-bridge\logs` (Windows), `~/Library/Logs/mokutab-bridge` (macOS), `$XDG_STATE_HOME/mokutab-bridge/logs` or `~/.local/state/mokutab-bridge/logs` (Linux)                                                           | none                                                                         |
| Temp         | `<tmpdir>/mokutab-results`, `<tmpdir>/mokutab-operations`                                                                                                                                                                                | none                                                                         |

Also read: `MOKUTAB_BW_PATH` (the Bitwarden CLI), `MOKUTAB_BW_SESSION_FILE` (a file with the Bitwarden session key, a bare key or a `BW_SESSION=` line, re-read on every vault call), `MOKUTAB_BW_APPDATA` (bw's data dir; without it, on Linux, a host that sets `XDG_CONFIG_HOME` per profile gets `~/.config/Bitwarden CLI` when its own dir has no bw data), `MOKUTAB_DEFAULT_PROFILE` (pins the default profile over `default-profile.json` and `chrome_switch_profile`; read once at start, from the environment the bridge inherits from Chrome or its host wrapper; without it, a remembered default that has been away for 7 days of bridge running time gives way to the profile that connects), `MOKUTAB_STRICT_TABS=1` (refuse tab-targeting calls without a lease or `tabId`), `MOKUTAB_AGENT_PROFILES` (read by the bridge process, in the environment Chrome or the host wrapper gives it, not by an MCP client: a comma list that refuses any call that would reach another Chrome profile; off by default, and an empty list or `,` also means off; the bridge logs the effective list at start and `doctor` shows it) and `MOKUTAB_SESSION_PROFILE` (read by the stdio proxy, so it belongs in the MCP client's env block: start the session pinned and locked to that profile; see docs/TOOLS.md), plus `MOKUTAB_SELF_UPDATE=0` (read by the bridge and its pre-launch updater, so it belongs in the environment Chrome or the host wrapper gives the bridge: turns self-update off). The first 2.x start moves a 1.x data dir into `~/.mokutab`; `doctor` reports a move that has not happened.

Set these optional limits in the bridge process environment (the Chrome host wrapper or bridge service):

- `MOKUTAB_MAX_AGENT_TABS` caps agent-opened tabs across MCP sessions and Chrome profiles. Open leases, tracked tabs, browser-function windows and pending opens use slots. Adopting a person's existing tab uses no slot. Owner-tab batches reserve slots while opening and belong to the person afterwards.
- `MOKUTAB_MIN_FREE_MEMORY_MB` requires available memory in MiB before a new tab opens. Linux uses the lowest of host `MemAvailable` and the available headroom under every visible cgroup v2 ancestor limit, with inactive file cache treated as reclaimable. Windows uses OS free memory. macOS skips this check because OS free memory omits reclaimable memory. If a cgroup reading fails, Linux uses host `MemAvailable` alone. If the OS reading fails, the memory check allows the call to proceed.

Each setting accepts a positive whole number. Unset, blank and zero values disable that limit. An invalid value also disables it and triggers one warning per variable. With either limit enabled, `chrome_bridge_info` reports both settings and the current count under `tab_admission`. Before refusing at the cap, the bridge shares a short existence check among concurrent calls and stops counting tabs Chrome reports gone. Failed checks keep the tabs counted. Tabs in a disconnected profile stop counting after two minutes and count again when the profile reconnects, subject to existence checks. Older extensions can navigate below the cap or target an already-counted tab at the cap. A matching extension can also reuse other existing tabs at the cap.

Tabs open before a bridge restart or extension reload stop counting, and popups opened by browser-function steps do not count.

## Tab leases and hygiene

`chrome_lease_tab` opens a tab in an unfocused agents window (or `own_window: true`) and returns a `lease` token that isolates parallel agents. While a session holds any lease, tab-targeting calls without `lease` or `tabId` are refused (`StrictTabs`; `MOKUTAB_STRICT_TABS=1` enables strict mode unconditionally). `chrome_release_tab` ends the lease and closes the tab unless `keep_tab: true` is passed. Passing `adopt_tab_id` leases an existing tab (`adopted: true`), which is never auto-closed and stays open on release unless `keep_tab: false` is explicit.

- **Tracking tabs opened without a lease.** When `chrome_navigate` opens a new tab or window or an acting tool opens `new_tabs`, the extension attaches a structured `opened_tab_ids` field (stripped by the bridge before returning to the caller) and the bridge tracks those tabs under the owning session (`opened_tabs` in `chrome_list_profiles` and `chrome_lease_tab`). Targeting a tab, receiving a result naming that tab, or running a tabless tab-targeting call refreshes `last_used`. Tracked tabs do not trigger `StrictTabs`, and leasing one with `adopt_tab_id` moves it out of tracking into adopted lease rules. Navigating onto an existing or active tab is never tracked.
- **Per-profile idle timeout.** The extension popup ("Settings -> Close idle agent tabs") configures the idle timeout per Chrome profile in `chrome.storage.local` (default 30 minutes, range 5 to 1440, or `0` / Off). The extension pushes the value and a per-browser-process run id (`chrome.storage.session`) to the bridge on connect and on change via `tab_hygiene_set`; there is no `config.json` key. Changing the setting resets `last_used` for that profile's entries so no burst of closes happens. Selecting Off prevents the bridge from closing any tabs on its own, while dead sessions still have their entries forgotten after the 2-minute grace.
- **Session-close grace.** When an MCP session closes (HTTP Streamable, SSE, or stdio), its leases and tracked tabs enter a 2-minute grace period and are then closed unless a call uses them during that window (reconnected clients may keep using the same lease token). Adopted leases are only forgotten. When a Chrome profile reconnects with a new browser run id (Chrome restarted), the bridge forgets that profile's stale entries without closing restored tabs.
- **User safety.** One bridge-wide unref'd sweep timer runs while anything is tracked or leased and stops when empty. Before closing any expired tab, the bridge checks `agent_tab_info`: it forgets entries for gone tabs or tabs the user visited (`lastAccessed > last_used + 60 s`), skips and re-queues active tabs in focused windows, and skips and re-queues tracked tabs when an older extension omits `window_focused`. Disconnected profiles and timeouts also re-queue with refreshed `last_used`. Adopted tabs and tabs leased by another session are never closed.

## NetSuite session store

The `netsuite` module (off by default, switched on in the popup) is a client of a NetSuite session store: one live session per account and user, shared by every machine, so an agent that lands on a NetSuite login page takes the session another machine already has instead of logging in again (which would end that session).

- Token: `<state dir>/ns-store-token`, written by the store host (line 1 the token; optional line 2 a base URL, default `http://127.0.0.1:12422/api/ns-sessions`; `MOKUTAB_NS_STORE_URL` overrides it). Re-read when it changes. No file: every tool answers `store_unconfigured`.
- Requests carry `X-NS-Store-Token`, `X-Board: 1` and `X-NS-Store-Client`; the bridge logs method, path, status and time, never a body.
- A 503, a timeout, any 5xx or a body that is not JSON is `no_store` (backs off 30 s): callers behave as without a store. `409 store_full` on a publish counts as `no_store`.
- Cookie values move only between the bridge and the extension (typed `ns_cookies_read` / `ns_cookies_write` / `ns_tab_identity` messages, not tools) and between the bridge and the store. Tool results carry names, states and an 8-char fingerprint (sha256 of `JSESSIONID`).
- An explicit publish with a `vault_item` that passes the check below also sends `auto_renew`: whether that item has a TOTP, so the account can be logged in again without a person (the secret itself is never read into a result or kept). The store keeps it per entry: omitted keeps the old value, a later `true` or `false` replaces it, no value at all is `null`. A transparent publish never sends it.
- The popup lists the store's live and dying sessions (metadata only) and opens one on a click: the click is explicit, so that account's live user is imported even when the profile remembers nobody for it, but a session the profile already has is replaced only when a probe says it is logged out. Alive with another user (from the open tab, else the remembered one), alive with an unknown user, or a probe that cannot tell, changes nothing. Failures are short codes the popup words itself: `module_off`, `store_unreachable`, `other_user`, `could_not_check`, `open_failed`, `profile_excluded`, `account_excluded`.
- Which user a profile expects per account is kept in `<data dir>/ns-expected-users.json` (names only; a file left in `<state dir>` from an older bridge is merged once on start). With two live users for one account, `ensure` takes the most recently active one and says so.
- A call that names no profile, with no pinned session and several profiles connected, is refused (`ProfileRequired`): a session never lands in whichever profile is the default.
- `vault_item` is read only when one of the item's URIs is the account host or `system.netsuite.com`, its username is kept 10 minutes per item and host (names only), and it is never echoed (`user_source: "vault"`). A publish whose open tab is logged in as another user than the vault item's is refused (`UserMismatch`).
- Before `already_live` and before a publish the extension checks the session: `card.nl` with the profile's cookies is dead when it lands on a login page of the account host (the role chooser counts as live); when `card.nl` has no probe identity or shows the dashboard-publish notice (`publishing a dashboard`), the probe confirms on `userprefs.nl` under the same quiet window (a login page there is dead, a second notice or unreadable body is unknown); a network error, 429, 5xx or another host is unknown. Publish sends nothing unless the session is live (`no_session`, `probe_unknown`). On `ensure`, a dead copy of the store's session is reported dead and the answer is `none`; an unknown one is `already_live_unverified` and is never reported. `partial_import` means Chrome refused some cookies.
- The extension asks for the `cookies` permission for this module (installed with the extension, used only while the module is on and the bridge said so).
- An extension older than the bridge answers an unknown request type at once, and the bridge waits at most 5 s (12 s for the session check) for these requests.
- `netsuite.login` v15 (a vault function in the registry) uses these tools from its steps; it needs this bridge.

### Configuration

`<data dir>/config.json` accepts an optional `"netsuite"` object, re-checked on every call (via file mtime and size) so edits take effect without restarting the bridge:

```json
{
  "modules": {
    "netsuite": true
  },
  "netsuite": {
    "deny_accounts": ["1234567_SB1"],
    "allow_accounts": ["1234567", "7654321"],
    "profiles": ["work"],
    "transparent_default": true
  }
}
```

- `deny_accounts`: list of NetSuite accounts never published, imported, probed, touched, listed in the popup, or reported dead (in both transparent mode and every `netsuite_session_*` tool). Takes precedence over `allow_accounts`.
- `allow_accounts`: when present, only these accounts may be used; an empty list excludes all accounts.
- Account values in both lists are normalised case-insensitively (`1234567`, `1234567_SB1`, `1234567-sb1`, `TD3125712`, or an account host such as `1234567-sb1.app.netsuite.com`).
- `profiles`: when present, only these Chrome profiles may use the NetSuite tools or transparent mode; an empty list excludes all profiles.
- `transparent_default`: boolean, defaults to `true`. Sets the default for automatic session sharing when a Chrome profile has not explicitly set its own `nsTransparent` override in the popup.
- Excluded accounts answer `state: "account_excluded"` (metadata only) from `netsuite_session_*` tools, and excluded profiles answer `state: "profile_excluded"`; transparent events for either are dropped in the bridge.

### Team share policy

Which sessions may be offered to teammates through the session store. **Off by default:** nothing is shareable until a Chrome profile and an account are opted in together, and transparent mode alone opts in nothing. The bridge offers nothing by itself: it answers the session store's jobs for opted-in pairs only, and imports what a teammate offers this profile only after a person's click in the popup, both described below ([#67](https://github.com/MokuTeam/MokuTab/issues/67)).

```bash
mokutab-bridge ns-share                               # show (--json for the raw policy)
mokutab-bridge ns-share allow 1234567 --profile work  # opt one pair in
mokutab-bridge ns-share revoke 1234567 --profile work
mokutab-bridge ns-share deny 7654321                  # never shared; drops its opt-ins
mokutab-bridge ns-share undeny 7654321                # does not bring opt-ins back
```

It is kept as `netsuite.team_share` in `config.json`: `{"allow": [{"profile": "work", "account": "1234567"}], "deny_accounts": ["7654321"]}`. A deny in it or in `netsuite.deny_accounts` wins, and `netsuite.allow_accounts` and `netsuite.profiles` bound sharing as well. Accounts match exactly: a sandbox (`1234567_SB1`) is a different account from its production one. A file or section that cannot be understood (invalid JSON, an unknown key in the section or in an opt-in entry, a bad entry) shares nothing. `revoke` and `undeny` that match nothing (a profile name is case sensitive) exit 1 and change nothing. Changes are written under a lock together with the module switch, and the file keeps its mode and a symlink.

**Session store jobs.** While the module is on, the bridge polls the session store for every connected Chrome profile that `MOKUTAB_AGENT_PROFILES` allows, opted in or not (`GET /shared/actions`: every 5 s for a profile with an opt-in and every 20 s for one without; `GET /shared/pending`: every 5 s for 10 minutes after the popup looked or a key was sent, otherwise once a minute; the two polls are logged only when they fail; a profile whose session store answers with an error is left alone for a minute, and a failing `/shared/*` route never pauses the rest of the store). It answers (`POST /shared/actions/result`) three jobs: `whoami` (only for an opted-in profile and account, anything else answers `policy`), `logout`, and `erase` (the recipient's own borrowed session, whatever the offer policy says):

- `whoami {account}`: the user the profile is logged in as and the fingerprint of its current `JSESSIONID`. An unknown user is left out, which the session store treats as a mismatch.
- `logout {account, user, fp, gen}`: ends access, so it runs whatever the local policy says now (a deny added after the grant must not keep a copy alive). It logs out only if the live session is still the one handed out (same fingerprint, same store generation, `gen` required). It tries the copy from the store with a plain GET (10 s limit, no redirects, no browser tool, no network log) once before and once after the logout. The answer is `confirmed` only when the copy worked before and NetSuite then sent it to a login page (the role chooser is a live session, not a rejection); otherwise `unknown` and the session store keeps its hold. **Until the live check (design 7.1) has verified that sign, the answer is always `unknown`** (`COPY_CHECK_VERIFIED` is `false`).

A profile outside `MOKUTAB_AGENT_PROFILES` is not polled and cannot be opted in (its jobs would be refused one by one). That variable belongs to the bridge process, not to the shell you run `ns-share` in: the CLI only sees it when it runs in the same environment, so `ns-share allow` may succeed and `ns-share show` may say `shareable` for a profile the bridge will never poll. The bridge's own list is in its start log and in `doctor`. The `logout` request carries the `fp` it checked, and the extension compares it with the live session right before the request, so an owner who logged in again meanwhile is not logged out (the answer is `unknown`, `session_changed`). A logout whose answer was lost is answered with the first result when the job comes again.

The bridge announces what it can do in the `X-NS-Store-Caps` header. No answer carries a cookie value.

**Receiving a teammate's session (recipient side).** Nothing is imported unless a person asks for it:

1. The popup's "Shared with you" section lists what teammates offered this profile (`GET /shared/pending`, metadata only). A click on **Create key** makes a one-time ECDH P-256 key inside the extension (the private half is not extractable and stays in memory for 2 minutes, as long as a take lives at the session store) and shows a short 8 digit code derived from the public half. The person compares it by eye with the code on the confirmation page and confirms there. There is no copy button, and no tool or message from the bridge can make a key. The code is a check by eye against a third party who only holds the bridge token; it is not protection against a compromised session store, which sees the cookies anyway.
2. Once the session store has the confirmation, the bridge fetches the entry once (`POST /shared/entry`), a ciphertext it cannot open, and hands it to the extension. If no entry comes back, `not_written` is reported only when the extension has no trace of the take (after a bridge restart it may already have been imported); otherwise `unknown`. The extension opens it (ECDH, HKDF-SHA256, AES-256-GCM, context `ns-share-v1\n<take_id>`), checks that the `account` and `user` in the blob are the grant's (an empty or missing user is a mismatch, nothing is imported), and writes the cookies only when the profile has no live session of that account, or our own earlier import of the same grant (erased first, and only if the session there is still the borrowed one, told by its fingerprint and, when that does not match, by the liveness probe). A changed session belonging to another user is left alone. A same-user login through SSO and a server renewal can look alike. The extension follows a replacement only on a matching same-origin browser request to a recognized application page, starting with the borrowed fingerprint. It keeps only the replacement fingerprint. An intervening login page invalidates the pending observation. If a live session cannot be attributed, it is protected against both erasure and publication. Check the profile, sign out there and press Return again. Two successive dead probes that each issue a new anonymous session can clear an expired visit. A single unexpected change blocks the import. A guard check that gets no answer keeps the profile closed to publish, ensure and touch, except when the extension predates sharing (nothing to guard) or is not connected (the call fails as before). Cookies of a logged-out visit are no session: they are checked first, and cleared when dead. A session that is alive, or cannot be checked, is never touched. An entry without a valid `lease_s` imports nothing, and no imported cookie outlives the lease (at most 10 hours): a cookie with a later date, or none, gets the end of the lease as its date. A local Chrome alarm checks the absolute lease deadline even if NetSuite replaces the cookie or the bridge is offline. Worker startup restores the alarm. When Chrome is closed cleanup waits for startup. An ambiguous login stays protected and needs a manual sign-out. A session that is not ours is never touched, except a dead one (a login page's leftover), which is cleared first: otherwise the answer is `not_imported` with `erased: not_written`. While a borrowed session is live in a profile, `netsuite_session_publish`, `netsuite_session_ensure`, the transparent publish and the touch all refuse it (state `borrowed`), so it is never published back or written over.
3. A marker without values (`account`, `user`, `grant_id`, `take_ids`, `gen`, and the first 8 hex of the SHA-256 of the borrowed `JSESSIONID`) stays in `chrome.storage.local` while the import is in the profile.
   A `not_imported` report the session store did not take is kept in `ns-share-reports.json` in the data dir (ids and answers only, mode 0600) and sent again, also after a bridge restart, until the store answers 200 or 404 `none`.
4. Return (the popup button, `netsuite_session_shared` action `return`, or the session store's `erase` job) removes every cookie of the account host and reads again: `yes` only when none is left, `no` when some remain, `yes` as well, without touching anything, when the borrowed session is no longer there and a person's own login is (the borrowed session is told by its fingerprint, not by the user), then the session store is told (`POST /shared/return`). After a `yes` the marker is kept, flagged as erased, and is dropped only when the session store has acknowledged exactly that lease (`ns_share_ack` with the grant and every take id), so a report that did not get through is sent again with every take id of the lease, and a flagged marker is never taken for a session in the profile (a person who logged in as the same user since is not erased by a repeat return or Take); a failed import reports the lease's take ids the same way.

An import is refused (`older_lease_open`, nothing written) while the marker of an older grant has not been returned and acknowledged, so its take ids are never lost. When that older lease is already erased, the bridge reports it first (and a session store answer of 404 with code `none` or 410, "no such borrow", counts as final and clears the marker; 409 `share_off`, 503, 401 or a timeout does not), then tries the import once more. The return report names the newest take id. When the session store answers a report with 409 `open_takes` with `open_take_ids` (takes of the borrow the report did not name), the bridge erases again and sends it once more naming ours and the open ones, only after checking the markers of every connected profile. An unreadable profile, a live marker for an open id or a concurrent import blocks that extension of the report; the marker is acknowledged only for our own take ids, after a 200. Each take in the popup list may carry `expires_in_ms`: the extension drops the one-time key by it, so the code on screen is never a dead one. A `not_imported` report the session store did not take is retried on the next poll. Repeated refusals back off up to a minute. A take that is refused because another session is in the profile, or because the earlier session could not be erased, is reported `not_written` (nothing was written for it, and the earlier lease keeps its marker). The take ids of the same grant are carried into the next import even when the lease was erased (its report may not have arrived), so one `yes` closes the whole borrow. Only a `return` answer of 404 `none` or 410 ends a lease for good; a refused erase result post never does. Import, erase and acknowledge run one after the other in the extension, and the markers are read again before a flag is written, so two of them at once never overwrite each other's marker. An `erase` job for a host with no marker (the markers were read) is answered `not_written` when the profile holds no session cookie or the probe finds the session dead, so a borrow whose import never reached the extension is closed at the store; a live session without a marker, or a probe that cannot tell, stays `unknown`. A session store `erase` job may name its `grant_id`: a newer lease in the profile is then left alone (`unknown`); a job without it applies to whatever lease the marker holds.

`netsuite_session_shared` has `list` and `return`; there is no `take`. Taking needs a person.

No MCP tool changes the policy. It is an opt-in, not a boundary against agents of your own OS user, which can run the command or edit the file.

### Transparent mode

While the module is on, the extension reports what happens on a NetSuite account host by host only (never a cookie value), and the bridge acts. Each Chrome profile has a "Share sessions automatically" toggle in the NetSuite section of the popup (`nsTransparent` in extension storage); when unset, the bridge's `netsuite.transparent_default` decides (default `true`, enforced by the bridge).

- A new `JSESSIONID` is reported 1 s after the last change, at most every 10 s per host (`ns_session_changed`; a login step or a non-login page after `no_session` clears the interval early). Changes for 10 s after an import, and while the extension's own session probe runs (and 1 s after), are ignored. The bridge runs the liveness probe and the tab identity wait in parallel (polling every 1 s for up to 15 s, counting loading tabs too, and stopping at once when no tab is open or the probe settles with a user or non-alive state). It takes the user from the live probe response first (`user_source: "probe"`, or `"tab"` when the open tab matches and adds the role name), else from the open tab when the probe has none, or user null when neither has one (never a remembered user; it is filled in on a later activity report once a tab tells the user), and sets `login_at` only when a login step (`authenticaterole.nl`, the two-factor page) passed in the last minute.
- A tab landing on `loginrouter.nl`, `enterpriselogin.nl` or `customerlogin` of an account host, or an XHR redirected there (not the extension's own), is reported (`ns_login_landing`). A profile that already took the account imports its remembered user; for a first-time account with no remembered user, the first import is automatic when the store has exactly one live user for that account (and remembers it), while two or more live users do nothing automatically. The bridge checks the profile's own session first: a live one is never overwritten (a tab just goes on to its target), an unknown one is left alone, and only a dead or missing one is replaced with the store's live session. A tab goes on to its `redirect` target only while it is still on that login page, and because its session was live at most once per tab and minute. One import per host and profile per 60 s; when the session this guard imported is found dead on a new landing, it is reported (`import_bounced`) and the store is asked once more for a newer one. A tab that lost the race (nothing live or `locked_by`) watches its account for 60 s (polling every 3 s) and imports and navigates as soon as a live session appears.
- A page or XHR answering 200 on an account host is reported at most every 30 s (`ns_activity`); the bridge sends `POST /touch` at most every 2 min per host. A session the store does not know is published only when no other machine or profile holds a live entry for the same user.
- A logout reports the session dead (`ns_session_ending`). A role or account switch reports nothing: the next publish replaces the entry, and another account's host stays alive.
- `netsuite_session_status` names the users the calling profile expects (`expected_users`).

## Development

```bash
pnpm --filter @mokuhub/mokutab-bridge build
pnpm --filter @mokuhub/mokutab-bridge test --coverage=false
pnpm --filter @mokuhub/mokutab-bridge dev     # rebuild + re-register on change
```

## Layout

```text
src/
├── server/
│   ├── index.ts             # Fastify routes and MCP transports
│   ├── profile-registry.ts  # per-profile WebSocket connections
│   └── module-sync.ts       # module switch over the extension connection
├── native-messaging-host.ts # stdio framing to/from Chrome
├── file-handler.ts          # local file read/write for the recipe & CSV round-trips
├── data-dir.ts              # ~/.mokutab and the 1.x data dir move
├── startup-migration.ts     # first start: the move, fresh install or upgrade
├── env.ts                   # MOKUTAB_* overrides
├── mcp/                     # MCP server, router, module switch, leases, watches, browser functions
├── modules/workato/         # the Workato module's bridge hooks and orchestrators
├── cli.ts                   # doctor / register / report commands
└── scripts/                 # build, postinstall, registration, doctor checks
```

`src/scripts/run_host.sh` must ship with LF line endings or the host fails to execute on macOS and Linux; `.gitattributes` enforces this.

Architecture details: [docs/ARCHITECTURE.md](https://github.com/MokuTeam/MokuTab/blob/master/docs/ARCHITECTURE.md).
