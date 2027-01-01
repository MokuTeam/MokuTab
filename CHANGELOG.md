# Changelog

All notable changes to MokuTab, called WorkatoMCP before 2.0. Versions refer to the published npm packages `@mokuhub/mokutab-bridge` (the local bridge) and `@mokuhub/mokutab-shared` (tool schemas); up to 1.13.0 they were published as `workatomcp-bridge` and `workatomcp-shared`. The Chrome extension is versioned alongside them, and each GitHub release carries it as a CI-built zip.

This project follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) conventions. Dates are the commit dates of the corresponding release.

## Unreleased

### Added

- **A person can do one step in a tab from another screen.** `WS /view/turn` opens a fresh tab, or takes the leased tab of an agent, and gives a local dashboard the debugger commands for a picture, touches and text. Until the socket closes, the tab does not exist for any tool, list, viewer, capture or recording, and then the browser is as before. Off by default: set `MOKUTAB_VIEW_TURN=1` in the environment of the bridge. See [docs/VIEWER-API.md](docs/VIEWER-API.md#ws-viewturn).

## bridge 2.16.3 · shared 2.16.3 (2026-12-31)

### Fixed

- **A link from another app opens in the person's window on macOS.** Chrome put it into the minimized agents window, and unfolded that window, when all of the person's windows were minimized or closed, or when the app opened the link in the background. The tab now moves to the window the person used last, or to a new one, and the agents window is minimized again unless the person had opened it. It still shows for a moment, because Chrome unfolds it before the extension hears of the link.
- **A link that opens a new tab no longer brings Chrome to the front.** On macOS a click of an agent on a `target="_blank"` link in the minimized agents window put Chrome in front of the app that the person was working in. The new tab now opens in the background, belongs to the agent and is named in `new_tabs` as before. The new page gets the same cookies as from a real click, also after a redirect to another site, but no referrer. If the original page disappears, the fallback omits `SameSite=Strict` cookies even on the same site. Not covered: a button that calls `window.open`, clicked with `chrome_snapshot_click`.
- **A click by coordinates no longer reports success when it stops at an iframe.** `chrome_computer` and `chrome_click_element` clicked the frame element, and nothing inside got the click. They now return an error and click nothing. If the frame works on its own, open its URL with `chrome_lease_tab` and use a selector there. A double or triple click still reaches the frame, now also a frame of another site in a hidden tab.
- **A click by coordinates reaches the element inside a shadow root**, not only its host. At a point without an element it returns an error instead of success.
- **`chrome_snapshot_click` hits the right place on a scrolled page.** It looked for a cover at the wrong point, so it clicked through a real cover, refused a free button or sent DOM events instead of a mouse click. It also no longer calls a button covered by its own content, such as a `::before` or slotted text, or by a layer that lets clicks through (`pointer-events: none`).
- **A JS dialog that a job opens after a late poll waits for its answer.** When a poll came just before the watch of the last one ended, the watch could still end during the new poll, and Chrome closed the next `confirm` by itself.
- **The viewer keeps its picture when a new frame size and a restart come together.** Chrome refused the second screencast, and the viewer got no more frames.
- **A screenshot waits for a slow one before it.** The next capture of a tab waits up to 2 s for the running one. That time ran from the start of the running capture, so late in a slow one there was no wait at all; it now runs from the moment that somebody waits.

## bridge 2.16.2 · shared 2.16.2 (2026-12-28)

### Fixed

- **A click moves the focus.** `chrome_computer` clicks and `chrome_click_element` left the focus where it was, so `type` after a click, or `type` with a `ref`, wrote into the previous field and reported success. The clicked field now gets the focus, as with a real click. For a field in an iframe pass `frameId` with a selector: a click by coordinates reaches only the frame.
- **`type` no longer writes into a field that lost the focus.** With the focus on the page or on a button it returns `text_not_inserted` and inserts nothing. `type` and `key` with a `ref` that cannot be clicked return that error and send nothing. An editor on `EditContext` no longer gets `text_not_inserted` for text that arrived.
- **Keys act on the field.** `chrome_computer` key actions now send virtual key codes and Enter text so Backspace, Enter and ArrowLeft followed by Delete edit focused fields. Both key tools support Ctrl+A selection on macOS (#83).

## bridge 2.16.1 · shared 2.16.1 (2026-12-28)

### Fixed

- **Share a tab with other debugger clients.** MokuTab now tries to attach even when another CDP client is connected and recovers a stale session after a worker restart.
- **Report typing failures.** `chrome_computer` reports debugger errors for type and key. Unhandled printable `chrome_keyboard` events on an unchanged editable field and typing with no sign of insertion return `text_not_inserted`.
- **Check before repeating text.** `chrome_computer` type returns `verified: true` when the field changed. If an editor handled input without a visible change or the field could not be checked quickly, it returns `verified: false`. Check the editor before retrying.
- **A JS dialog that a job opens between two polls waits for its answer.** After a long poll Chrome could close a `confirm` by itself, and the job went on with `false`. The next poll now names the dialog, and `chrome_handle_dialog` answers it.
- **The debugging bar leaves a tab that went back to the person.** When its JS dialog was open at that moment, the bar stayed for up to a minute after the answer. It now leaves after a second. After `chrome_snapshot` or an action by `uid` it can still stay for up to a minute.
- **Cancel on the debugging bar holds when it comes as a screenshot starts.** The capture attached the debugger again for a moment.
- **A screenshot is not lost when `out_file` cannot be written.** With a read-only folder the call failed after the capture and the image was gone. It still fails, and the error names a temp file that has the image.

## bridge 2.16.0 · shared 2.16.0 (2026-12-27)

### Added

- **Optional limits on the tabs agents open.** `MOKUTAB_MAX_AGENT_TABS` caps the tabs agents have open at once, across all MCP sessions and Chrome profiles, and `MOKUTAB_MIN_FREE_MEMORY_MB` refuses a new tab while free memory is below a floor (Linux, including cgroup v2 limits, and Windows; not applied on macOS). Both are off by default. A refused call fails with `TabLimit` or `LowMemory` and opens nothing; no tab is ever closed to make room, and a tab a person closed stops counting. `chrome_bridge_info` shows the settings and the current count. `chrome_network_capture` can reuse an existing tab at the limit. Navigating a counted tab uses its existing slot, including with an older extension. A disconnected profile stops counting after two minutes and counts again when it reconnects. See [docs/TOOLS.md](docs/TOOLS.md).

### Changed

- **A screenshot leaves a hidden tab where it is.** `chrome_screenshot` of a leased tab moved it out of the minimized agents window into a visible window for `fullPage` and `selector`, and for a plain capture whenever the page did not answer in time: a busy page, or one that navigated during the capture, such as a login redirect. All three kinds of capture now work on the hidden tab where it is, a tab outside the agents window included. A capture that got no answer is tried again for up to 60 s and then fails with the reason. A whole capture ends after 100 s, before the bridge gives up on the call. It also ends when the person presses Cancel on Chrome's debugging bar, and a `fullPage` or `selector` capture of a person's hidden tab ends when they open that tab. A person's tab that Chrome put to sleep, or restored and has not loaded yet, is not loaded for a capture: the call fails and says so. When the page is replaced during a `fullPage` or `selector` capture, the call fails and says so instead of returning a picture made of two pages. `moved_to_window` is gone from the reply.
- **`chrome_javascript` returns as soon as a JS dialog opens.** A call that opens an `alert`, `confirm` or `prompt`, or that runs while one is open, used to wait for its whole timeout (61 s by default) and then report a plain timeout. It now fails at once with `error_detail.kind` `dialog_open` and the type and message of the dialog, and points to `chrome_handle_dialog`. Code that is stopped halfway goes on once the dialog is answered, but its return value is lost. In an agent's tab `async_job:true` keeps the value, and a poll answers `busy` with the `dialog` until it is answered; a caller that answered the dialog in parallel to get the return value of the same call needs it now. In a person's tab a job does not help: nothing watches that tab between the polls, so Chrome or the person answers the dialog.
- **Agent screenshots no longer fill the Downloads folder.** `chrome_screenshot` saved a PNG through Chrome's downloads by default even when the image already came back in the reply, so Chrome showed the person a download notice for every agent screenshot. `savePng` now defaults to true unless `storeBase64` is true or `out_file` is set; an explicit `savePng` is followed as before. A caller that used `storeBase64:true` and also read the PNG from `fullPath` has to pass `savePng:true` now.

### Fixed

- **`fullPage` of a scrolled page starts at the top.** The first part was taken where the page stood and put at the top of the picture, so the beginning was missing and another piece appeared twice.
- **Screenshots of a leased tab work on Windows without the long wait.** Chrome on Windows gives a window that was created minimized no size, so the first plain capture of a leased tab hung for 116 s and then opened a visible window. The minimized agents window now shows for an instant before the first capture of such a tab, and the tab stays in it. The app in front stays in front; inside Chrome the focus goes to the agents window and back.
- **A capture of a hidden page that does not change no longer hangs.** On Linux Chrome often left such a capture without an answer, for up to 116 s. The page now draws during the capture and stays hidden.
- **A screenshot of a visible tab never shows another tab.** When the person switched tabs during the capture, the picture showed the tab that came up. The call now fails and says so.
- **A tab stays as it is when a viewer and a screenshot capture it at the same time.** The page could stay shrunk and shifted, on later screenshots and for the person who opened the tab, until Chrome's debugger left the tab. Captures of one tab now take turns.
- **The viewer follows a new frame size.** Chrome refuses a second screencast on a tab, so a new size or quality for a running viewer had no effect.
- **A screenshot of a page with an open JS dialog fails at once.** `chrome_screenshot` and `chrome_computer` with `action:"screenshot"` used to wait 30 s or more on an `alert`, `confirm` or `prompt`, and then showed the tab with the dialog to the person. They now name the dialog and point to `chrome_handle_dialog`, also when it opens during the capture of an agent's tab.
- **Page tools answer at once while a JS dialog is open.** `chrome_read_page`, `chrome_get_web_content`, `chrome_find_elements`, `chrome_search_page`, `chrome_snapshot_wait_for`, `chrome_network_request`, `chrome_fetch_to_file`, `chrome_upload_file`, `chrome_console` (not its buffer mode) and the `zoom` action of `chrome_computer` hung for 30 s or more on such a tab. They now fail at once with the type and message of the dialog and point to `chrome_handle_dialog`, as the click, fill and key tools already did. A dialog that a person answered by hand after the debugger was gone no longer counts as open.
- **Secrets in the text of a JS dialog are redacted.** Every tool result that quotes a dialog, `chrome_handle_dialog` and the click tools included, applies the same redaction as `chrome_javascript` output.
- **Tab limits free slots when agent tabs go back to the person.** A function window taken over by the person stops counting when the run's close is skipped. Closing a session's tabs keeps one slot per tab until that tab's cleanup finishes. Under low memory, an older extension can still navigate a counted tab.
- **`chrome_screenshot` with only `out_file` writes the image.** Without `storeBase64:true` the file got the JSON metadata instead of the image, and the image went to Downloads. `out_file` now implies `storeBase64`; with an explicit `storeBase64:false` the image goes to the file only. Update the bridge and the extension together: with an older extension the PNG still lands in Downloads as well.

## bridge 2.15.0 · shared 2.15.0 (2026-12-23)

### Added

- **A shared folder of browser functions.** The bridge also reads `<data dir>/functions-shared` (or `MOKUTAB_SHARED_FN_DIR`), a clone of a team repository that you update with `git pull`. Private functions win, the bridge never pulls, `chrome_fn_save` never writes there, and shared functions that use `vault`, focus, paste or a NetSuite session tool never run. See [docs/TOOLS.md](docs/TOOLS.md).

### Fixed

- **`chrome_fn_run` follow-ups respect the session lock.** A run continued with `run_id` (confirm, resume or cancel) used the profile it started in without checking the lock set by `chrome_switch_profile`, so a preview made in `work` could still be committed after the session was locked to `agent`. The follow-up now fails with `ProfileLocked`, keeps the run, and also rechecks the profile allowlist.
- **The welcome page opens once per profile.** Chrome reports an extension loaded with `--load-extension` as a new install on every browser start, so each start opened another welcome tab and session restore piled them up. A flag in `chrome.storage.local` now decides. A profile that gets the extension as an update never sees the page; one that loads it from the command line sees it once more after the update, then never again.

## bridge 2.14.0 · shared 2.14.0 (2026-12-18)

### Added

- **`workato_switch_deny`: Workato workspaces a Chrome profile must not switch to.** An optional map in `<data dir>/config.json`, `"workato_switch_deny": { "<chrome profile>": [<workspace or environment id>, ...] }`, makes `workato_switch_environment` refuse a listed target with `SwitchDenied`, given by id or by name, before it switches into it. A call that names an allowed workspace and a denied environment switches the workspace first and says so in the error. A `return_to` that points at a `/users/switch_*` page is refused too. The file is read on every call; when it cannot be read or is not valid JSON, the last good list stays in force. Update the bridge and the extension together: with an older extension only numeric ids are refused. See [docs/TOOLS.md](docs/TOOLS.md).
- **`CHROME_EXTENSION_VERSION` for local test builds.** A local test build can carry its own manifest version (1 to 4 numbers from 0 to 65535, only together with `MOKUTAB_TEST_BUILD=1`), so Chrome does not reuse a cached service worker when builds are swapped. Without the flag a build whose version differs from `package.json` fails, and the value is never read from `.env` files.

### Changed

- **"Leave site?" prompts no longer stop an agent.** In leased tabs, the shared agents window and function windows, an agent's navigate or close goes through a page's "Leave site?" prompt, and the result says `beforeunload_accepted: true` when unsaved input was dropped. A minimized agents window stays minimized instead of coming forward for the prompt. A person's tabs, tabs held in the viewer and tabs an agent let go of keep their prompts (see Fixed).
- **The shared agents window opens minimized and survives an extension reload.** A new agents window opens minimized with a `MokuTab Agents` placeholder tab, and after an extension reload the extension finds the window again instead of opening a new visible one.

### Fixed

- **`chrome_navigate` no longer crashes Chrome on an `about:` URL with a fragment.** Every `about:` URL with `#` is refused before Chrome sees it. The URL is read the way Chrome reads it, so case, surrounding spaces and a tab or newline inside the scheme (`ab<tab>out:blank#x`) are refused too, while `about:blank`, `data:` URLs and `https://` URLs that merely contain `about:blank#` still pass.
- **A dialog watch stops its idle timer when its tab closes or the debugger detaches.**
- **A tab an agent lets go of gets its "Leave site?" prompts back.** When a lease ends and its tab stays open (`chrome_release_tab` with `keep_tab`, an adopted tab, a lease or opened tab the idle sweep or `chrome_session_tabs close` leaves open because it is pinned, on the keep list or the person visited it) the tab is no longer treated as an agent tab: the guard script is removed and the guard already in the page is switched off in every frame, so the page's own prompts work as before. The same happens for as long as a person holds the tab in the viewer; the agent's next navigate or close after the hold arms the guard again. The bridge tells the extension with a new `agent_tab_release` message; an older extension that does not know it answers with an error, which the bridge ignores.
- **Agent tab ids from an earlier browser run are never trusted.** Tab ids start over when Chrome restarts, so a person's tab could carry the id of an old agent tab. Stored ids are now dropped by the browser startup clear even when the stored list was still being read, and after an extension reload, update or re-enable only tabs inside the marked agents window keep their agent status.
- **One agents window, closed with its last agent tab.** Several first leases at once on a fresh profile share one minimized agents window instead of each opening its own, and the window closes as soon as only its placeholder tab is left, so closing every visible window quits Chrome again. Tabs that close at the same moment no longer leave it behind, an agent's own close checks the window too (Chrome does not always deliver tab events to the extension, for example on the first start after its files changed), a placeholder Chrome refuses to close while a person drags a tab out of the window goes once the drag ends, and a window whose tabs cannot be read is never closed on a guess.
- **A bridge restart or an extension reload no longer leaves a person's tab guarded.** The bridge now answers the extension's settings push with its own run id. When the extension reconnects to a bridge with a new run id (a self-update, a crash), the old leases are gone, so every agent tab outside the agents window goes back to the person as on a release. After an extension reload, update or re-enable, tabs outside the agents window stop being agent tabs and the guard left in their pages is switched off. A release the bridge could not deliver because the profile was disconnected is sent when the profile reconnects in the same Chrome run, and dropped after a Chrome restart; a `chrome_release_tab` whose close fails, or a release or idle sweep whose page keeps the tab open, hands the tab to the person. Tabs inside the minimized agents window stay agent tabs.
- **A person who takes a tab without the viewer gets its prompts back.** Pressing Cancel on Chrome's debugging bar (which stops debugging in every tab the extension had) hands over every agent tab a person can see (tabs in the agents window only while that window is not minimized), and dragging a tab out of the agents window hands over that tab: the guard in the page is switched off, any "Leave site?" dialog there is the person's to answer, and no close of the agent's ends it (tab hygiene, `chrome_session_tabs close`, `chrome_release_tab` and `chrome_close_tabs` all leave it open, give it to the person and say so). A navigate of the agent's in that tab is refused with `taken_by_person` (it opens a new tab instead), and dragging the tab back into the agents window makes it the agent's again. Focusing or switching to an agent tab is not treated as taking it, because an agent does the same: hold the tab in the viewer to work in it.
- **Update the bridge and the extension together.** The extension arms the guard and accepts "Leave site?" prompts only after the bridge it is connected to answered its settings push with a run id. With an older bridge, which never hands tabs back, prompts work as before agent tabs had a guard, so no tab that bridge lets go of is left guarded.
- **A page in the back/forward cache drops its guard.** A page an agent left can be restored by Back later, after the tab went to a person, where no disarm reaches it: the guard now switches itself off when its page goes into the cache, so the restored page prompts as usual.
- **A release in a restarted service worker ends the debugger session.** When the extension's worker restarted it no longer knows the guard script in its debugger session on a tab; a release or hand-over then ends that session (which removes the script) and switches the guard in the page off.
- **Each new page of a person's tab is checked for the guard.** If the extension lost track of a guard script (a service-worker restart, a slow add), a page loaded later in a released, held or taken tab could still be guarded; while a debugger is attached to such a tab, every new document in it has the guard switched off.
- **Closing or navigating an adopted tab leaves it alone.** `chrome_release_tab`, tab hygiene and `chrome_navigate` on a tab that is not the agent's own no longer attach the debugger to it or touch its page first, so a person's tab never loses a "Leave site?" prompt.
- **`chrome_release_tab` says when its close dropped unsaved input.** A release that closes its tab over a "Leave site?" prompt answers `beforeunload_accepted: true`, like `chrome_close_tabs`.

## bridge 2.13.0 · shared 2.13.0 (2026-12-16)

### Added

- **Progress notifications during long tool calls.** When the client asks for progress (`_meta.progressToken` on the call; Claude Code always sends one), a call that runs longer than 30 s sends a heartbeat every 30 s, so clients that drop a call after a few minutes of silence keep waiting for it. `chrome_fn_run` also reports each step as it starts and when it waits for another focused run in the same profile. A message carries only the step id and type or a fixed text, never arguments, values, selectors, URLs or page text. Without a token nothing is sent. See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).
- **`X-MokuTab-Json-Response` header.** An HTTP session opened with `X-MokuTab-Json-Response: 1` (or `true`) on its `initialize` request keeps plain JSON responses and gets no progress notifications. See [docs/TOOLS.md](docs/TOOLS.md).

### Changed

- **`POST /mcp` answers as an event stream (compatibility change).** Responses are now `text/event-stream`, so progress notifications arrive before the result. MCP SDK clients read both forms; a client that reads the body as plain JSON has to read the stream's `data:` lines or send `X-MokuTab-Json-Response: 1`. `GET /sse` is unchanged.
- **The stdio proxy keeps long calls alive.** It no longer cuts a call at 120 s while the bridge reports progress, passes progress on to its own client, and passes a client's cancel to the bridge.
- **No self-update restart in the middle of a call.** The idle restart for a pending update waits until no tool call is running.

## bridge 2.12.0 · shared 2.12.0 (2026-12-14)

### Added

- **Inventory sessions.** An HTTP MCP session opened with the header `X-MokuTab-Inventory: 1` (or `true`) works as usual, but none of its calls stamps `last_call_at`, so a process that polls the profiles to find idle ones does not keep them busy by polling. Its `chrome_list_profiles` shows `"inventory_session": true`. The stdio proxy does not pass the header. See [docs/TOOLS.md](docs/TOOLS.md#inventory-sessions).

### Changed

- **`chrome_reload_extension` with `check_only: true` no longer stamps `last_call_at`.** It is a version probe; a real reload still counts.

## bridge 2.11.0 · shared 2.11.0 (2026-12-14)

### Added

- **`last_call_at`, `last_call_since` and `active_watches` in `chrome_list_profiles`.** For a process that stops idle Chrome profiles. `last_call_at` says when each profile last served an MCP tool call that actually sent its extension a message (stamped at send and at finish; refusals before sending, bridge only tools and the bridge's own background traffic do not count). `last_call_since` is the bridge start: the record is in memory, so after a restart a missing profile means unknown, not idle. `active_watches` counts live watches per profile: a session waiting on a watch makes no calls, so treat a count above 0 as busy. Both follow `MOKUTAB_AGENT_PROFILES`. See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

### Changed

- **A call that was already cancelled when the bridge picked it up is not run.** It answers `CallCancelled` with "nothing was run"; before, it ran while the reply said cancelled. `chrome_lease_tab` keeps its open and close cleanup.

## bridge 2.10.0 · shared 2.10.0 (2026-12-09)

### Added

- **`mokutab-bridge insights`.** A read-only report over the action log: step sequences of 3 to 12 steps that at least 3 sessions repeated (candidates for saved functions, with a hint when a saved function may already cover one), places where calls keep failing, and retry loops. `insights [--days <n>] [--json] [--dir <path>] [--no-registry]`, 14 days by default. It streams one day file at a time, needs no running bridge and never writes. See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## bridge 2.9.0 · shared 2.9.0 (2026-12-09)

### Added

- **Action log.** The bridge writes one redacted JSON line per MCP tool call (success, error, refusal, cancel) to `<state dir>/action-log/YYYY-MM-DD.jsonl`, kept 30 days, so repeated browser work and stuck calls can be found later. The line is built after the result goes back and written through an unawaited queue, so no call is delayed or changed. Typed values, search and wait text, JS code, query values, id-like path segments, selector literals, function params and all page content are never written; vault and paste calls keep only the tool, the function name and the outcome. On by default; off with `"action_log": false` in `config.json` or `MOKUTAB_ACTION_LOG=0`. See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## bridge 2.8.0 · shared 2.8.0 (2026-12-08)

### Added

- **Focused browser function runs (`target.focus`) and `paste` steps** ([#50](https://github.com/MokuTeam/MokuTab/issues/50)). Setting `target.focus: true` on a browser function (implies `own_window`; refused with `own_window: false`) opens the function's own window focused with its tab active, holds a per-profile focus lock for the run (a second focused run in the same profile waits up to 300 s and then fails with `focus_busy`), and refocuses that window and activates its tab before each `navigate` and `paste` step without touching any other tab or window. The new `paste` step (`selector`, optional `when`, `timeout_ms`) focuses the matching element in the function tab, sends a debugger paste key event (`commands: ["paste"]`), waits up to `timeout_ms` for the element's value to change, and stores only `{length}` in `prev[id]` so a pasted code from a password manager extension never enters step results, the journal, logs or errors. Functions with `target.focus: true` or any `paste` step carry the same secrecy guards as vault functions (`kind: read`, own window, no helpers/pause/preview, `keep_open` ignored, no inline run, person-committed saved definitions only). Bridge and extension must be updated together (an older extension fails fast with an update error on `focus` or `paste`). `chrome_fn_get` tool description updated (`schema_revision` changes).
- **Viewer API phase 2: live stream (`WS /view/stream`), input relay, and human takeover** ([#48](https://github.com/MokuTeam/MokuTab/issues/48)). Added `WS /view/stream` with pre-upgrade `Origin`, bearer token, and query validation (`403` / `401` / `400`), per-viewer 1-frame `ack` flow control (newest frame wins), an 8-stream cap (`too_many_streams`), `10 s` `not_painting` detection, `meta` URL/title updates, and `tab_closed` / `profile_gone` notifications. In the extension, a single shared capture per watched tab attaches under the `"viewer"` debugger owner tag without activating, focusing, or moving any tab, runs `Page.startScreencast` capped at 10 fps while visible, and switches to `Page.captureScreenshot` polling (`2 fps` watching, `5 fps` while held) when the tab is hidden (`source: "screencast" | "screenshot"`). Viewers can take and release control (`held_by_other_viewer`, `not_holder`, `10 min` idle timeout, release on close, `Emulation.setFocusEmulationEnabled`), relay CDP mouse/wheel/key/text input without logging payloads, see `holder: { kind: "person", since }` in `GET /view/tabs`, and block acting calls targeting the held tab (`chrome_javascript`, browser functions, and mutating tools) with `held_by_person` while keeping `readOnlyHint: true` tools and observe-only reads (`chrome_screenshot` without `fullPage`/`selector`, `chrome_console` without `url`/`clear`/`clearAfterRead`, `chrome_get_web_content` without `url`, `chrome_owner_tabs` `list`, `chrome_gif_recorder` `status`) working.
- **Viewer API phase 1: agent identity, bearer token, and `GET /view/tabs`** ([#48](https://github.com/MokuTeam/MokuTab/issues/48)). MCP sessions read `X-MokuTab-Agent-Pane` and `X-MokuTab-Agent-Session` (and `mokutab-stdio` forwards `MOKUTAB_AGENT_PANE` and `MOKUTAB_AGENT_SESSION` across upstream rebuilds), stamping them with `mcp_session_started` onto leased and opened tabs. On start, the bridge writes a fresh 32-byte hex token (mode `0600`) to `<data dir>/view-token` (refused on `/file`) and serves `GET /view/tabs` (with optional `?pane=` and `?session=` filters, coalesced and cached 2 s per profile with a 3 s timeout) across every connected profile, refusing any browser `Origin`, omitting `/view/*` from bridge MCP activity, and requiring `Authorization: Bearer <token>`. `mokutab-bridge doctor` notes a Claude Code `mokutab` registration missing `X-MokuTab-Agent-Pane`, and `docs/VIEWER-API.md` documents the full v1 contract including planned phase 2 stream and takeover messages.

### Fixed

- **Self-update only runs from the global npm install** ([#46](https://github.com/MokuTeam/MokuTab/issues/46)). A bridge running from a repo checkout, a local `node_modules` install, a linked package or any other non-global install (such as pnpm/yarn global or an npx cache) previously flagged updates and ran `npm install -g` on restart, replacing the registered native host with the global package. Both `update-checker.ts` and `apply-update.cjs` now skip any install outside `node_modules` as a fast path, then verify that the resolved package directory (via `fs.realpathSync.native` on Windows) matches `<npm root -g>/@mokuhub/mokutab-bridge`, failing closed on any verification error. Non-global installs leave `update-pending.json` untouched; verification errors in `apply-update.cjs` record an attempt toward backoff and the 3-attempt cap; and `MOKUTAB_SELF_UPDATE=0` turns both halves off.

## bridge 2.7.1 · shared 2.7.1 (2026-12-07)

### Changed

- The docs and the welcome page give the tool counts that 2.7.0 already served: 55 core tools, `tool_count` 55 with Workato off and 156 with it on (55 core, 97 Workato and the four old names). They still said 53 and 154.

### Fixed

- **NetSuite session probe treated a dashboard-publish notice on `card.nl` as a live session.** When `card.nl` returns no probe identity or matches the dashboard-publish notice text (`publishing a dashboard`), `probeNsSession` now confirms on `userprefs.nl` under the same probe quiet window, reporting a login redirect there as `dead` and a notice or unreadable body as `unknown`.
- **Self-update restart no longer hangs while MCP clients hold HTTP connections open** ([#34](https://github.com/MokuTeam/MokuTab/issues/34)). `Server` now configures Fastify with `forceCloseConnections: true` and closes tracked MCP transports before `fastify.close()`, the update restart callback enforces a 5 s unref'd exit deadline (and exits 0 even if `stop()` rejects), and the idle poller triggers only one restart instead of repeating on every poll. Note: a host already running an older bridge version will still hang on its own restart; the fix takes effect starting from the version that includes it.
- **A job poll on another extension's page no longer says "Nothing was run"** ([#35](https://github.com/MokuTeam/MokuTab/issues/35)). A poll can only reach a foreign page after the tab left the document that held the job, so `chrome_javascript` with `job_id` now answers `state: "lost"` with kind `foreign_extension_page` and a message that the outcome is unknown and the state must be checked before the code runs again. The start path keeps its "Nothing was run" hint.
- **Profile lock and allowlist follow-ups** ([#36](https://github.com/MokuTeam/MokuTab/issues/36)). `chrome_reload_extension` no longer bypasses a session lock: a locked session reloads only its own profile and naming another is refused with `ProfileLocked`. A stdio proxy that rebuilds its upstream session (the bridge restarted) starts the new one pinned and locked to the profile of the last successful locked `chrome_switch_profile`, so the lock is not silently lost. The stdio proxy now sends the session profile as the `session_profile` query parameter instead of a header, so a profile name outside Latin-1 (such as "Работа") connects instead of failing every call; the `chrome_reload_extension` description says it follows the lock. `MOKUTAB_AGENT_PROFILES` and `MOKUTAB_SESSION_PROFILE` are documented with the process that reads each; the bridge logs the effective allowlist at start (a warning when the variable is set but names no profile) and `doctor` has an `Agent profile allowlist` line. Requests the extension itself starts (the NetSuite popup, transparent publish) are answered on the sender's own connection and are exempt from the allowlist, which governs tools.
- **`chrome_session_tabs close` keeps a leased tab the user took over, and honours `profile`** ([#37](https://github.com/MokuTeam/MokuTab/issues/37)). Leased tabs were closed unconditionally; the extension now re-checks right before closing and keeps a leased tab that is pinned, on the keep list, active in a focused window or held open by a leave-page prompt, with a reason. A pinned or listed tab has its lease released (the user took it over), the others keep their lease so the idle sweep retries. The user-visited check stays with tabs the session opened. `profile` was advertised but ignored: `list` and `close` now work on that profile only (`name` stays session-wide). The tool description changes, so `schema_revision` changes.
- **`chrome_owner_tabs` set names such as `__proto__`, `constructor` and `toString` no longer corrupt the service worker** ([#38](https://github.com/MokuTeam/MokuTab/issues/38)). The registry is now keyed without a prototype and looked up by own keys, so these are ordinary set names: the set is registered, listed and closed, and no object in the worker gains a `windowId`. The `chrome_owner_tabs` description now says that every set is forgotten when the browser starts (so `list` is empty after a restart even if Chrome restored the tabs and opening the set again opens new tabs), and so does the 2.7.0 entry. The description changes, so `schema_revision` changes.
- **The keep list textarea in the popup takes more than one line by typing** ([#39](https://github.com/MokuTeam/MokuTab/issues/39)). Typing a pattern, Enter and a second pattern gave one broken pattern: the normalized list was written back into the field on every keystroke, removing the new line, a `# comment` line and a trailing space and moving the caret to the end. The field now keeps your own text while it has focus, saves the normalized list as you type, and shows the normalized text on blur. `docs/TOOLS.md` says that the bulk `chrome_session_tabs` close keeps pinned and listed tabs.

## bridge 2.7.0 · shared 2.7.0 (2026-12-04)

### Added

- **Pinned tabs and a keep list survive idle tab auto-close.** Tab hygiene (the idle timeout and the grace after a session closes) never closes a pinned tab, with no setting. A per-profile "Never close tabs matching" list in the popup, empty by default, keeps tabs whose URL matches a pattern: one per line, compared with the URL without its scheme, `*` matches any run of characters, the host part ignores case, `#` starts a comment line, at most 50 patterns of 200 characters. The extension decides (`AGENT_TAB_INFO` reports `pinned` and `keep`; `AGENT_TAB_CLOSE` takes `skip_if_kept` and re-checks right before closing), and the bridge stops tracking such a tab instead of closing or retrying it. Explicit closes (`chrome_close_tabs`, `chrome_release_tab` with `keep_tab: false`) are unchanged, and an older extension keeps today's behaviour (bridge and extension both need this version for the protection). A pattern matches the URL without scheme and `user@`; write a port as `host:8443/*`.
- **`chrome_session_tabs`** ([#23](https://github.com/MokuTeam/MokuTab/issues/23)). `name` labels an MCP session (1 to 40 characters) and puts every tab it leases or opens into a Chrome tab group with that title, with a stable color per name; renaming retitles. `list` shows the session's tabs per profile. `close` releases every lease of the session and closes every tab it leased or opened, in all profiles, and reports closed and kept tabs with reasons. Another session's tabs, the user's tabs and adopted tabs (whose lease is only released) are never closed. A session without a name keeps today's behaviour. The extension gains the `tabGroups` permission: reload it after upgrading.
- **Profile allowlist, session lock and session profile** ([#22](https://github.com/MokuTeam/MokuTab/issues/22)), all opt-in. `MOKUTAB_AGENT_PROFILES` (a comma list) refuses any call that would reach another Chrome profile with `ProfileNotAllowed`, before anything is sent: explicit `profile`, the session pin, the default, the stdio native-host fallback, `chrome_switch_profile`, `chrome_fn_run`, `chrome_watch_start`, Workato and NetSuite tools. `chrome_switch_profile` takes `lock: true`: a locked session refuses another profile with `ProfileLocked`. `MOKUTAB_SESSION_PROFILE` on a stdio server, or the `X-MokuTab-Session-Profile` header or `session_profile` query parameter on the HTTP endpoint, starts a session pinned and locked. With none of them set, behaviour is unchanged.
- **`chrome_owner_tabs`** ([#24](https://github.com/MokuTeam/MokuTab/issues/24)). Named sets of tabs for the human owner that outlive the agent session: `open` and `add` (up to 20 tabs per call, one window, a tab group titled with the set), `note`, `list` and `close`. Each tab shows a banner with the set name and a plain-text note (up to 500 characters) and a Done button, and can outline elements matching a CSS selector (up to 20), again after a reload. Owner tabs belong to no session: tab hygiene, lease cleanup, session close and `chrome_session_tabs` never close them, and they are not reported as tabs the session opened. The registry is kept in the profile's `chrome.storage.local` and forgotten when the browser starts, so `list` is empty after a restart even if Chrome restored the tabs. A tab where nothing can be injected (`chrome://`) still opens with `banner: false`.

### Changed

- The `chrome_switch_profile` description and schema gain `lock`, so `schema_revision` changes.
- The `chrome_lease_tab` description points to `chrome_session_tabs` and `chrome_owner_tabs`, so `schema_revision` changes.

### Fixed

- **`chrome_javascript` on another extension's page** ([#21](https://github.com/MokuTeam/MokuTab/issues/21)). A tab on a `chrome-extension://` page of another extension (a password manager prompt after a login step, say) ended in `cdp_error: Cannot access a chrome-extension:// URL of different extension`. The tool now runs nothing there and returns the error kind `foreign_extension_page`, so an agent can tell that a person has to finish the prompt, and a function step reports the kind in its error text. A function can also branch before the step with a `url` condition such as `^chrome-extension://`. The `netsuite.login` function itself lives in the user's function registry, not in this repository.

## bridge 2.6.1 · shared 2.6.1 (2026-12-04)

### Added

- **Vault custom fields in browser functions.** A `vault` entry can be `{item, field: custom, name}`, so a login function can answer a security question from a Bitwarden text or hidden custom field. `name` takes `{prev.<step>}` refs (the question read from the page) or literal text, never params. The field is picked by an exact normalized match, else by word overlap with a clear winner; without one nothing is typed. The bridge types the value and redacts it from step values, errors and the reply, including the quoted echo of a fill.

## bridge 2.6.0 · shared 2.6.0 (2026-12-01)

### Added

- **Draft browser functions from session calls (`chrome_fn_draft`).** An in-memory per-session journal (dropped on session close; capped at 300 entries, 2 MB, 4 hours, and 64 KB per script) records successful browser calls with per-tool key allowlists: fill and typed values of the fill and type tools are never stored (named keys and chords stay literal), values of URL query parameters with secret-looking names are dropped, `{vault.*}` calls and `chrome_fn_run` calls are skipped, and `chrome_javascript` code and `chrome_search_page` queries are stored as sent. `chrome_fn_draft` lists recorded calls (`list: true`) or emits a validated YAML function draft (`yaml`, `definition`, `warnings`, `params`, or `saved_to` with `out_file`; inline replies cap at 64 KB) ready to parametrise, test inline with `chrome_fn_run(definition)`, and save with `chrome_fn_save`.

## bridge 2.5.0 · shared 2.5.0 (2026-11-30)

### Added

- **Tab hygiene for non-leased agent tabs.** Tabs opened by `chrome_navigate` (new tab or window) and page actions (`new_tabs`) are reported via a structured `opened_tab_ids` field (stripped by the bridge), tracked per session without enabling strict targeting, refreshed on use (including tabless calls), listed under `opened_tabs` in `chrome_list_profiles` and `chrome_lease_tab`, and moved to adopted lease rules if leased with `adopt_tab_id`.
- **Per-profile idle close setting in the extension popup.** Configurable per Chrome profile in `chrome.storage.local` ("Close idle agent tabs", default 30 minutes, range 5 to 1440, or `0`/Off) and pushed to the bridge with a per-browser-process run id (`chrome.storage.session`) on connect and on change via `tab_hygiene_set`. Setting Off disables all automatic tab closing while still forgetting closed sessions after grace, and a Chrome restart forgets stale tab ids without closing restored tabs.
- **Session-close grace and user safety.** Closing an MCP session (HTTP, SSE, or stdio) gives its leases and tracked tabs a 2-minute grace period (cancelled if used during grace, e.g. by a reconnected client passing its lease token). Auto-close skips and re-queues active tabs in focused windows, older extensions lacking `window_focused` (for tracked tabs), or transient errors; forgets gone tabs and user-visited tabs (`lastAccessed > last_used + 60 s`); and never closes adopted tabs or another session's leased tabs.
- **Inline runs in `chrome_fn_run`.** Pass `definition` instead of `name` to validate and run an unsaved browser function (up to 64 KB serialized) with the same preview/confirm write gate, vault refusal and run log (`inline: true`), without touching the registry. The reply includes a `save_hint` pointing to `chrome_fn_save`.

### Changed

- **Single bridge-wide sweep timer.** Replaced per-session sweep intervals with one unref'd bridge-wide timer that stops when nothing is tracked or leased.
- **Dynamic timeout messages.** `chrome_lease_tab`, `TabLeased` refusals, and tool descriptions reflect the profile's configured idle timeout instead of a hardcoded 30 minutes.

## bridge 2.4.4 · shared 2.4.4 (2026-11-30)

### Fixed

- **NetSuite transparent publish without an open tab.** `probeNsSession` extracts only the validated lower-case email (from the `EMAIL [...]` HTML comment first, else `user_name` in `api.fields.set`) and `user_role` from a live `card.nl` response and drops the HTML immediately. `nsTabIdentity` returns `no_tab: true` when no tab of the account host is open so `publish()` stops waiting at once instead of polling for 15 s. When probe and tab disagree, the probe identity wins (`user_source: "probe"`, `role: null`, `role_id` from probe), while a matching tab supplies the role name, `role_id`, and `user_source: "tab"`; `UserMismatch` checks against the chosen user, and `popupOpen` checks probe identity first, then tab, then remembered.

## bridge 2.4.3 · shared 2.4.3 (2026-11-30)

### Added

- **NetSuite operator config controls in `config.json`.** Optional `"netsuite"` section (re-read on change via mtime) with `deny_accounts`, `allow_accounts`, `profiles`, and `transparent_default` (default `true`). Excluded accounts return `account_excluded` and excluded profiles return `profile_excluded` in `netsuite_session_*` tools and popup requests, and are ignored in transparent mode and popup lists.
- **Popup toggle for automatic session sharing.** Added a "Share sessions automatically" switch in the NetSuite section that sets the per-profile `nsTransparent` override and reflects the bridge's `transparent_default` when unset.

### Changed

- **Updated NetSuite module documentation** in `app/native-server/README.md` with current transparent-mode timings, first-import behavior, heal watcher, `ns-expected-users.json` location, `netsuite.login` v15, and the new configuration keys.

## bridge 2.4.2 · shared 2.4.2 (2026-11-30)

### Fixed

- **NetSuite publish after a hand login took about 21 s.** The extension debounce is 1 s and the minimum interval 10 s; the bridge runs the liveness probe and the tab identity wait in parallel (1 s poll, 15 s at most) and counts loading tabs too. Expected 1 to 3 s.
- **A tab that lost the race stayed on the login page.** A tab that landed there while nothing was live keeps watching its account for 60 s and imports and navigates as soon as a live session appears.

## bridge 2.4.1 · shared 2.4.1 (2026-11-26)

### Fixed

- **`dist/run_host.sh` lost its exec bit in the npm package** when it was packed on Windows, so Chrome could not start the native host after an install with `--ignore-scripts`. It is now declared as the `mokutab-run-host` bin, which the packer always marks executable.

## bridge 2.4.0 · shared 2.4.0 (2026-11-26)

### Added

- **NetSuite sessions in the popup.** While the `netsuite` module is on, the popup lists the session store's live and dying sessions (account, user, time left, last activity) and opens one in a new tab, logged in, on a click. A session the profile already has is replaced only when a probe says it is logged out; another user's live session, or one that cannot be checked, is left alone. Two live users of one account are two rows.
- **`auto_renew` on publish.** An explicit `netsuite_session_publish` with a checked `vault_item` (which `netsuite.login` sends after a login) tells the store whether the item has a TOTP. Transparent publishes leave it out.

### Changed

- **Popup redesign.** A compact connection header, the NetSuite sessions list, module switches and the port, profile and MCP config folded into Settings.

## bridge 2.3.0 · shared 2.3.0 (2026-11-26)

### Added

- **NetSuite session store, transparent mode.** While the `netsuite` module is on, the extension reports, by host only, a new session cookie, a landing on the login page (tab or XHR), activity and a logout. The bridge publishes the new session (user from the open tab only, waiting up to 30 s for one and filling it in later otherwise; `login_at` only right after a login); on a landing it checks the profile's own session and replaces only a dead or missing one with the store's live session, then sends the tab on to its target (only for a profile that took the account once explicitly; one import per host per minute; a bounce is reported `import_bounced`); it touches the store at most every 2 minutes and reports a logout. Role and account switches report nothing. A profile can turn it off (`nsTransparent: false` in the extension storage).
- **`netsuite_session_status` names the users the profile expects** (`expected_users`).
- Modules can answer requests the extension sends on its own (`extensionRequests`); they are refused while the module is off.

## bridge 2.2.1 · shared 2.2.1 (2026-11-26)

### Fixed

- **A NetSuite login lock without a run_id.** The session store refuses a lock holder without one. The bridge now creates a run_id when the caller names none and sends the same on relock and unlock.
- **Failed optional function steps read as ok.** An optional step that failed is traced as `failed_optional` with its error; its value stays `{state: 'error'}`.

## bridge 2.2.0 · shared 2.2.0 (2026-11-26)

### Added

- **`MOKUTAB_BW_SESSION_FILE`.** The vault reads the Bitwarden session key from this file on every call (a bare key, or the last `BW_SESSION=` line, as a shell env file has it), after the Windows user environment and before `BW_SESSION`. A re-unlock that rewrites the file reaches a running bridge without a restart.
- **`MOKUTAB_BW_APPDATA`** sets bw's data dir. Without it, on Linux, when the host sets `XDG_CONFIG_HOME` per Chrome profile and that dir holds no bw login while `~/.config/Bitwarden CLI` does, the vault points bw there instead of failing with "You are not logged in".
- **`MOKUTAB_DEFAULT_PROFILE`** pins the bridge's default profile over `default-profile.json` and `chrome_switch_profile` (a switch still moves the active profile until the pinned one reconnects).
- **NetSuite module (off by default): a shared NetSuite session store client.** `netsuite_session_ensure` gives a profile the store's live session for an account (`imported`, `partial_import`, `already_live`, `already_live_unverified`, `none`, `locked_by`; `ProfileRequired` when several profiles are connected and none is named), `netsuite_session_publish` puts the profile's session into the store, `netsuite_session_status` lists what the store holds, and `netsuite_session_lock` / `netsuite_session_unlock` keep two machines from logging in at once. Results are metadata only (names, states, an 8-char fingerprint); cookie values travel only between the bridge, the extension and the store, never in a tool result. The store is reached with the token the store host writes to `<state dir>/ns-store-token` (optional second line: the base URL; `MOKUTAB_NS_STORE_URL` overrides it); without that file every tool answers `store_unconfigured`, and a 503, a timeout or any 5xx answers `no_store` (30 s back-off). The extension asks for the `cookies` permission.
- **Bridge tools in browser function steps.** A `tool` step may call `netsuite_session_ensure`, `_publish`, `_lock` and `_unlock`: they run in the bridge with the run's profile and no tab, refused while the NetSuite module is off. `optional: true` (on tool, navigate and wait_for steps) turns a failed step into the value `{state: "error", error}` and the run goes on, and a `when` condition may name one field of a step value (`step: store.state`).

### Changed

- **Server instructions budget.** Every on/off combination of modules is kept under 1800 bytes (was 1500), so the NetSuite line fits next to Workato's.

### Fixed

- **A default profile that no longer exists.** `default-profile.json` now records how long the default has been away. A remembered default that has been away for 7 days of bridge running time (a renamed or deleted profile; time with the bridge stopped or the machine asleep counts nothing) gives way to the profile that connects, which is saved as the new default. Before, the first profile to reconnect after every restart became the default without being saved.

## bridge 2.1.0 · shared 2.1.0 (2026-11-20)

Changes for clients that run tools from a script (Claude Code's code mode), where a failed script costs a full round trip: one result shape, coded errors, leases that hold across sessions.

### Changed

- **One JSON object per result.** Every result that carries JSON now leaves the bridge as one text block holding one object. A headline that used to sit on its own line ahead of the JSON is the `headline` key, a top-level array is under `items`, and the Workato context block is the `context` key of the same object instead of a second block. Text-only results (a snapshot, page text) and image results are unchanged. Before this, a script got an object from some tools, a string of two JSON lines from others, and the payload as a string inside a note from the rest. A client that read the FIRST text block and parsed a last JSON line needs to read the object instead. `workato_lookup_tables_list` now answers `{headline, items}` where it answered a bare array.
- **Failures are `{"error": {"code", "message"}}`.** The code is the name the refusal starts with (`TabNotFound`, `StrictTabs`, `ContextChanged`, `VersionConflict`, `WorkatoApiError` and so on), `ToolError` when it names none. Fields a failure came with stay beside `error`; a response body that followed the message is under `details`. The Workato dispatch codes now reach the caller from every Workato tool: they used to survive only where a handler printed them itself.
- **New codes for router failures:** `UnknownLease`, `ProfileNotConnected`, `CallTimeout`, `ProfileCallFailed`, `CallCancelled`, `TabLeased`.
- **A spilled result is a JSON file.** `auto_file` and `out_file` write the same object the call would have returned inline (without `context`), so the file parses as it is. A result of the headline-then-JSON form used to be written as a `.txt` that did not parse.
- **Leases are per bridge, not per MCP session.** A tab leased in one client session is refused to the others (`TabLeased`) when they name it, pin to it, adopt it, close it or start a watch on it, and a Workato call that names no tab no longer picks it. `chrome_list_profiles` lists other sessions' leased tabs without their tokens. A lease token works from any session.
- **Read-only Workato calls overlap on a tab.** The per-tab queue kept every call with a `tabId` strictly one at a time. Calls that only fetch from the page now run side by side and still take turns with calls that drive the page. Six parallel `workato_search_recipes` on one tab took 4.5 s before and 2.7 s after; the rest is Workato answering one session's requests mostly in sequence.
- **Shorter shared parameter descriptions.** `profile`, `lease`, `out_file`, `auto_file` and `auto_file_threshold_chars` are served on up to 150 tools each; their descriptions are now one short line. The served input schemas went from 216,412 to 195,745 characters.
- **Server instructions** say that JSON results are one object and that a large one is named in `saved_to`.
- **Lease tokens are 64 bits** (`L` and 16 hex digits, 8 before): a token now works from any session.

### Added

- **MCP tool annotations.** Every tool is served with `readOnlyHint`; the 46 tools that change nothing also carry `idempotentHint`, and the 10 that only remove something carry `destructiveHint`. Claude Code runs read-only calls in parallel with each other.
- `CORE_READ_ONLY_TOOL_NAMES`, `CORE_DESTRUCTIVE_TOOL_NAMES`, `WORKATO_READ_ONLY_TOOL_NAMES`, `WORKATO_DESTRUCTIVE_TOOL_NAMES` and `WORKATO_TAB_SHARED_TOOL_NAMES` in `@mokuhub/mokutab-shared`.
- Return shapes in the descriptions of `get_windows_and_tabs`, `chrome_list_profiles`, `workato_list_jobs`, `workato_list_folders`, `workato_lcap_apps_list`, `workato_lookup_tables_list` and `workato_data_tables_list`, each checked against a live call.

### Fixed

- `workato_data_tables_list` was described as returning an array; it returns `{tables, page, per_page, count, folder_id}`.

## bridge 2.0.1 · shared 2.0.1 (2026-10-20)

The first GitHub release of MokuTab. Everything that changed since WorkatoMCP 1.13.0 is in the 2.0.0 entry below; coming from 1.x, follow the [upgrade steps](https://github.com/MokuTeam/MokuTab#upgrade-from-workatomcp-1x).

### Fixed

- Every link to the repository (npm package metadata, popup, welcome page, README, plugin marketplace command) points at `github.com/MokuTeam/MokuTab`. 2.0.0 went to npm with links to a GitHub account that is not ours.

## bridge 2.0.0 · shared 2.0.0 (2026-10-20): `@mokuhub/mokutab-bridge` and `@mokuhub/mokutab-shared`, formerly `workatomcp-bridge` and `workatomcp-shared`

WorkatoMCP is now **MokuTab**, a MokuHub product: browser tools for AI agents that drive the user's own logged-in Chrome. The code is split into a core and modules, and Workato is the first module, switched on and off in the extension popup. Upstream features this project never used are gone. Read **Breaking changes** and **Migration** before upgrading a 1.x machine.

### Breaking changes

- **New packages and commands.** `workatomcp-bridge` is now `@mokuhub/mokutab-bridge`, with the commands `mokutab-bridge` and `mokutab-stdio`; `workatomcp-shared` is now `@mokuhub/mokutab-shared`. The old packages get no further releases. The new package keeps the old command names as aliases until 3.0, so npm refuses to install it over the old package (`EEXIST`): uninstall the old one first, as [Migration](#migration) says.
- **Registration key `mokutab`.** Claude Code registers the bridge as `mokutab`, so tools read `mcp__mokutab__chrome_snapshot`. A registration under the old key `workato` reaches the same URL and keeps working until it is removed, but permission allowlists that name `mcp__workato__*` need the new prefix.
- **Four tools renamed.** `workato_list_profiles`, `workato_switch_profile`, `workato_bridge_info` and `workato_reload_extension` are now the core tools `chrome_list_profiles`, `chrome_switch_profile`, `chrome_bridge_info` and `chrome_reload_extension`, with the same parameters. The old names stay until 3.0 as aliases kept by the Workato module. While it is on, `tools/list` carries each one after every other tool, as a copy of the new tool's served schema described as "Old name of <tool>, kept until 3.0.", and a call runs the new tool: the router swaps the name before routing, so the pin, strict mode, leases and auto-file treat both names alike. While Workato is off the old names are not listed, and a call is refused naming the new tool; nothing is sent.
- **Workato is off on a fresh install.** A machine that never ran 1.x serves the 52 core tools until Workato is switched on in the popup. An upgrade keeps it on (see the module switch below).
- **Data dir `~/.mokutab`.** The first start moves `~/.workatomcp` there.
- **Environment variables `MOKUTAB_*`.** Each `WORKATOMCP_*` name is still read when its replacement is unset, until 3.0.
- **`@mokuhub/mokutab-shared` API.** The four renamed tools moved from `TOOL_NAMES.WORKATO` to a new `TOOL_NAMES.BRIDGE` family, and the record-replay, agent chat and echo-route exports listed under Removed are gone.
- **Removed tools.** The `flow.*` tools and the unlisted tools the bridge used to forward by name are gone (see Removed). `chrome_read_page` no longer returns `markedElements`.
- **One extension ID.** The bridge accepts only this project's extension ID. A build with its own key needs its ID added to `EXTENSION_IDS`.

### Added

- **Module switch.** Workato is now a module, with a switch in the extension popup (**Modules**). The switch is one per machine, kept in the bridge in `~/.mokutab/config.json` (`{"modules": {"workato": true}}`), so every Chrome profile shows and changes the same value. The first 2.x start records an explicit value: off on a fresh install, on after an upgrade from 1.x, where an upgrade is a machine on which `~/.workatomcp` or the 1.x bridge state dir (`%LOCALAPPDATA%\mcp-chrome-bridge` on Windows) exists. An explicit value, the person's or an earlier start's, is never rewritten; with `MOKUTAB_DATA_DIR` set nothing is recorded, and a module the file does not mention is off. While Workato is off, `tools/list` serves the 52 core tools, the server instructions say the module is off, and a Workato call is refused by the bridge and by the extension with the module name and where to turn it on (never "Tool not found"). A change sends `notifications/tools/list_changed` to every open MCP session (the stdio proxy forwards it within 2 s); a client that ignores it picks the change up in its next session. The Workato content script (the optional-fields outline) does nothing while the module is off. With no bridge connected the popup switch is disabled. A malformed config file keeps the last good state and is reported in the bridge log. When a bridge connects, the extension forgets the state it stored until that bridge pushes its own, so a bridge older than the switch is never stuck with a stale "off".
- **Data dir move.** A bridge start renames `~/.workatomcp` to `~/.mokutab` when only the old one exists, before anything reads the data: one rename on one volume, so the function registry and `config.json` move whole or not at all. It never copies, never deletes and never fails the start. When the rename fails (an open handle on Windows: `EPERM` or `EBUSY`), that run keeps using `~/.workatomcp`, logs it to stderr and records it in the bridge state dir for `doctor`; the next start tries again. Until the move has happened, every process (`doctor` and the stdio proxy too) reads `~/.workatomcp`, so none sees half of the data. With both present, `~/.mokutab` wins. An override (`MOKUTAB_DATA_DIR`) is used as is and never moved.
- **Doctor checks for what 1.x leaves behind**, read-only, each with the command to run:
  - the old package still installed globally (`npm uninstall -g workatomcp-bridge`);
  - a native host manifest whose target is gone, or points into the old package (`mokutab-bridge register`);
  - a Claude Code registration (`~/.claude.json`, or `CLAUDE_CONFIG_DIR`) that reaches this bridge under the key `workato`, at user or project scope, with the `claude mcp add` and `claude mcp remove` commands for that scope. Only keys and scopes are reported, never the entries, and a `workato` server that is not this bridge is left alone;
  - the data dir: not moved yet, a move that failed (with the error, and how to free the handle or move it by hand with Chrome closed), or both dirs present (how to copy a function across and commit it by hand, since an uncommitted copy of a vault function does not run).
- Commands `mokutab-bridge` and `mokutab-stdio`. `workatomcp-bridge`, `workatomcp-stdio`, `mcp-chrome-bridge`, `chrome-mcp-bridge` and `mcp-chrome-stdio` stay as aliases of them until 3.0.
- `@mokuhub/mokutab-shared` exports `WORKATO_TOOL_ALIASES`, `aliasDescription` and `aliasOffMessage`.

### Changed

- **The name.** The MCP handshake says `MokuTab`, and so do the extension name, its action title, the popup and the page titles; the popup footer reads "browser tools for ai agents". The popup's MCP config copy and the welcome page register under the key `mokutab`, and the welcome page starts with the core tools and presents Workato as a module. The release zip is `mokutab-extension-X.zip`. The repository moves to `MokuTeam/MokuTab` (GitHub redirects the old URL). The native host id `com.chromemcp.nativehost`, the extension ID and the plugin marketplace id (`workato-mcp`, which installed plugins are keyed by) stay. `LICENSE` names MokuHub LLC as the copyright holder.
- **Environment variables.** Every bridge override that was `WORKATOMCP_*` is now `MOKUTAB_*`: `MOKUTAB_DATA_DIR`, `MOKUTAB_FN_DIR`, `MOKUTAB_FN_STATE_DIR`, `MOKUTAB_BW_PATH`, `MOKUTAB_STRICT_TABS`, `MOKUTAB_UPDATE_STATE_DIR`, `MOKUTAB_OPERATIONS_DIR`. The `WORKATOMCP_*` name each one replaced is still read when the new one is unset or blank, until 3.0.
- **Temp and log dirs.** Spilled results go to `<tmpdir>/mokutab-results`, the operations journal's fallback to `<tmpdir>/mokutab-operations`. The wrapper logs go to `%LOCALAPPDATA%\mokutab-bridge\logs` on Windows, `~/Library/Logs/mokutab-bridge` on macOS and `$XDG_STATE_HOME/mokutab-bridge/logs` (or `~/.local/state/mokutab-bridge/logs`) on Linux. The bridge state dir keeps its 1.x name (`%LOCALAPPDATA%\mcp-chrome-bridge`, `~/Library/Logs/mcp-chrome-bridge`, `$XDG_STATE_HOME/mcp-chrome-bridge`), so the update flag, the default profile, watches, the function run log and the operations journal stay where they are.
- **Function registry identity.** `chrome_fn_save` commits as `mokutab <mokutab@localhost>`. The vault gate lets a function read the vault only when a person made its last commit, and both `mokutab` and the 1.x `workatomcp` identity count as the machine, permanently, by name or by email, as author or committer: a function 1.x saved does not suddenly look hand-committed. The page-side markers follow the name, `__mokutab_fn` (the function runner's result) and `__mokutabJobs` (the async job store of `chrome_javascript`); a job started in a page before the extension reload is lost, as it already was.
- **Internal layout: core and modules.** Workato code moved behind a module interface on each side: `packages/shared/src/modules/workato` (names, schemas, instructions snippet), `app/native-server/src/modules/workato` (file IO, the recipe engine and mutators, callable schema, save with dependents, the operations journal, step schema, LCAP IO, datapill, py_eval lint, switch environment, recipe callers, and the workspace pin), `app/chrome-extension/entrypoints/background/modules/workato` (the executors, the context-block hook, the content-script gate). Core never imports a module, which a test on each side checks. `@mokuhub/mokutab-shared` adds `CORE_TOOL_NAMES`, `CORE_TOOL_SCHEMAS`, `MODULES` and the module message types; `TOOL_NAMES` and `TOOL_SCHEMAS` keep the whole catalogue (core first in `TOOL_SCHEMAS` now). Apart from the four new names, every schema is byte for byte what 1.13.0 served. The core bridge files lose the `workato` prefix (`auto-file.ts`, `bridge-info.ts`, `reload-extension.ts`).
- `chrome_bridge_info` counts and hashes the catalogue that is actually served: 52 tools with Workato off, 153 with it on (52 core, 97 Workato and the four aliases). Its `schema_revision` therefore differs from 1.13.0's. It no longer triggers the Workato workspace re-check after a profile reconnects (it never sends anything to the extension), and it does not take `out_file`.
- The function registry (`~/.mokutab/functions`) and the config file come from one data-dir helper, which the registry asks on every use, so a bridge that started before another process moved the data dir follows the move. `MOKUTAB_DATA_DIR` overrides the directory (the test setup uses it).
- On an extension update, the background removes the data only the removed features wrote: the `rr_*` storage keys, `agentTheme`, `userscripts` and `userscripts_disabled`, and the IndexedDB databases `rr_storage`, `rr_v3` and `element_marker_storage`.
- A bridge older than 2.0 still asks the extension for the record-replay flow list on every `tools/list`. The extension now answers at once with an empty list instead of leaving it to wait 20 s. This compatibility shim goes away in a later release.
- The bridge declares `zod` itself: the MCP SDK it loads lists it as a peer, and no other package declares it any more.

### Removed

- **Record-replay**: the recorder, both replay engines, saved flows, and the `flow.*` tools the bridge listed for published flows (there were none). Saved browser functions (`chrome_fn_*`) cover the same ground.
- **Unlisted tools** that the bridge forwarded by name but never listed: `chrome_userscript` and the options page that managed userscripts, `chrome_inject_script`, `chrome_send_command_to_inject_script`, `chrome_get_interactive_elements`, and direct calls to the network capture sub-tools (`chrome_network_capture` still drives them).
- **The element marker**: the "mark element" context menu, its overlay and its IndexedDB store. `chrome_read_page` no longer returns `markedElements`, which nothing could fill any more.
- The agent chat themes. The popup and the welcome page keep the default look.
- The bridge's `/ask-extension` echo route.
- **Shared package exports**: `rr-graph`, `step-types`, `labels`, `node-spec`, `node-spec-registry`, `node-specs-builtin` and `agent-types` are no longer exported, nor are `NativeMessageType.PROCESS_DATA` and `PROCESS_DATA_RESPONSE`. Record-replay, the agent chat and the echo route were their only users. This changes the package's public API.
- Dead code and dependencies: an empty content script, 132 unused UI strings, the unused `csrf.ts` helper and the four `*.stub.ts` planning files (their notes stay in `docs/design/plans/`), the flow builder and Quick Panel styles, `chalk`, `pino`, `zod` in the shared and extension packages, and the icon plugins, among others.
- Manifest permissions `contextMenus`, `alarms` and `declarativeNetRequest`, which only the removed code used, and `'wasm-unsafe-eval'` in the extension CSP with the cross-origin isolation headers (`cross_origin_embedder_policy`, `cross_origin_opener_policy`): nothing uses WebAssembly or SharedArrayBuffer since the semantic engine went in v1.3.

### Fixed

- **The bridge's origin check was a prefix match.** The extension WebSocket (`/ws-client`) and CORS on the HTTP routes accepted any origin starting with `http://127.0.0.1` (so `http://127.0.0.1.attacker.tld` too) and any `chrome-extension://` or `moz-extension://` origin. A page or another extension that got through could register under an existing profile name, replace the live socket and receive that profile's tool calls. Origins are now parsed and compared exactly. The WebSocket takes no Origin or this extension's id only, and refuses anything else with a 403 at the upgrade, logged to the bridge's stderr (it used to accept the socket and close it, so a refused client saw a working bridge and reconnected about twice a second, silently). CORS takes the same, plus `http://127.0.0.1` on any port for local debugging pages. `EXTENSION_IDS`, which the native-messaging manifest (`register`) also uses, holds only this project's id now; upstream's Web Store id `hbdgbgagpkpjffpklnamcljpakneikee` is gone. A build with its own extension key needs its id added there.
- **The HTTP routes ran for any caller.** CORS only withholds response headers, so `/file` (which reads a local file by path) and `/mcp` executed for a simple cross-origin request from any page, and a DNS-rebinding page is same-origin with the bridge. Every route now refuses, with a 403 before it runs and a line on stderr, a request whose Origin is present and not allowed, or whose Host is not `127.0.0.1:<port>` or `localhost:<port>` (the port the request came in on). MCP clients send no Origin and that Host, and keep working. `/file` takes the WebSocket's rule, no Origin or this extension only: no local page needs it.
- `chrome_read_page` falls back to the interactive-elements helper when the accessibility tree is too sparse, but the fallback never reached it: the accessibility helper answered the ping meant for the second helper, so it was not injected and the fallback failed. It now injects the helper and returns the elements.
- `doctor` and `report` did not find the wrapper logs: they looked in a `workatomcp-bridge` log dir while the wrappers wrote to `mcp-chrome-bridge`. All three now use `mokutab-bridge` (see Changed).

### Migration

WorkatoMCP 1.x is now MokuTab. Same extension ID, same native host, new package, new data dir and a new registration key. Upgrade in this order:

1. **Quit Chrome completely**, every profile. The running native host locks the old package's files on Windows.
2. **Remove the old package:** `npm uninstall -g workatomcp-bridge`. It must come before the install: the new package keeps the old command names (`workatomcp-bridge`, `workatomcp-stdio`, `mcp-chrome-bridge`, `chrome-mcp-bridge`, `mcp-chrome-stdio`) as aliases until 3.0, so installing over the old package fails with `EEXIST`. `--force` is not a workaround: a later uninstall of the old package deletes the shared command names.
3. **Install the new one:** `npm i -g @mokuhub/mokutab-bridge`. Postinstall registers the native host under the same id.
4. **Put the 2.0.0 extension in place:** unzip the release zip over the folder Chrome loads the extension from, or rebuild the repo (`app/chrome-extension/dist/chrome-mv3`). It has the same extension ID, so it replaces the old one in place and keeps its permissions, including the userScripts toggle.
5. **Start Chrome.** The first bridge start moves `~/.workatomcp` to `~/.mokutab`. If something holds that directory open, the move is retried at the next start; `mokutab-bridge doctor` says whether it happened.
6. **Re-register in Claude Code:** `claude mcp add --transport http -s user mokutab http://127.0.0.1:12306/mcp`, then `claude mcp remove workato -s user`, then restart the sessions. The old names of the four renamed tools (`workato_list_profiles`, `workato_switch_profile`, `workato_bridge_info`, `workato_reload_extension`) keep working until 3.0 while Workato is on. Permission allowlists that name `mcp__workato__*` need the new prefix `mcp__mokutab__*`.
7. **Check:** `mokutab-bridge doctor`. It flags what 1.x left behind: the old package, a native host manifest pointing into it, a Claude Code registration still under `workato` (user or project scope, with the command that removes it), and a data dir that has not moved.

Workato stays on after an upgrade: a machine where `~/.workatomcp` or the 1.x bridge state dir exists counts as one. Switch it off in the popup if you do not need it.

## bridge 1.13.0 · shared 1.11.0 (2026-10-19)

Browser flows saved once and run by name, logins without a subagent, and a py_eval check that agrees with Python.

### Added

- **Browser functions**: `chrome_fn_list`, `chrome_fn_get`, `chrome_fn_run`, `chrome_fn_save`, `chrome_fn_runs`. A function is a named, versioned sequence of steps (`navigate`, `wait_for`, `js`, `verify`, `tool`, `pause`, `finish`, `fail`) with JSON Schema params, kept as one YAML file in a private git registry (`~/.workatomcp/functions`, every save a commit). A run opens a window of its own and closes it at the end. A `write` or `send` without `confirm` returns a preview and a `run_id`, and the confirmed call commits exactly that in the same window; a failure at or after a commit is reported as `unknown` with a hint on how to check, never retried. Saves are refused on top of a newer version. Optional dedupe keys, host checks before commits, and a run log that records param hashes, not values. See [TOOLS.md](docs/TOOLS.md#browser-functions).
- **Logins from the vault**: a function can type values from the user's Bitwarden vault (`vault` in the definition, `"{vault.password}"` as a fill value). The bridge reads them with the `bw` CLI at the step that types them, only on pages that match the vault item's URIs, and scrubs them from everything it returns; no model sees them. Such functions are written and committed by a person: `chrome_fn_save` refuses them and a run requires the committed file. The first one, `netsuite.login`, replaces the login subagent.
- Extension messages `agent_tab_info` and `agent_tab_navigate`: a tab's URL and load state, and navigation that waits for the new page, through the tabs API only. Closing an agent tab reports whether it is really gone.

### Fixed

- The py_eval check refused valid Python and blocked recipe saves: a block opened by a multi-line `if (...):` condition (or a backslash continuation) read as "unexpected indent", and any tab in a file that also used spaces read as a TabError. The indentation check now follows CPython's tokenizer (both tab widths, statement ends across brackets and backslashes), and when a real Python compiles the code, the structural lint's findings become notes instead of blocking the save.
- `workato_test_recipe` refused recipes using JSON tools, Message templates or Lookup tables ("needs a connection"): those adapters, and Utilities, Webhooks, Data tables, XML tools, Lists and FileStorage, need none (`connection_required: false` in Workato's own meta). It now also refuses to test a RUNNING recipe, before anything is sent: a test ends with the recipe stopped, which would have left it, and its callers, broken.
- `workato_recipe_save_with_dependents` stopped the callers before the save's own checks ran (code_path, py_eval), so a refused save left them stopped until the restore. Those checks now run first; a refused tree stops nothing.
- Output redaction no longer hides ordinary fields whose names merely contain a short marker: `subsidiary` (holds `sid`) and `author` (holds `auth`) came back as `<redacted>`. `sid` and `auth` now match a word of the key; longer markers still match anywhere, so `cookies`, `credentials` or `passwordhash` stay redacted. The sanitizer moved to `workatomcp-shared` so the bridge redacts with the same rules.

## bridge 1.12.0 · shared 1.10.0 (2026-10-13)

Files that reach the disk intact, page scripts that outlive the call, and redaction that no longer swallows templates.

### Added

- **Extension releases**: pushing a `vX.Y.Z` tag (the extension version) publishes a GitHub release with `workatomcp-extension-X.Y.Z.zip`, built by GitHub Actions from that tag and attested (`gh attestation verify`). Installing the extension no longer needs a clone and a pnpm build.
- **`chrome_fetch_to_file`**: fetches a URL in the tab's page with the session cookies and writes the body straight to a local file (up to 40 MB). The bytes never enter the reply or the output redaction, so PDFs from print URLs, CSV exports and template sources arrive intact. The reply is a summary: path, size, sha256, status, content type, filename and the first bytes (`%PDF-1.4`). It replaces Blob plus `anchor.click()` downloads.
- **Async jobs in `chrome_javascript`**: `async_job:true` starts the code and returns a `job_id` at once; `job_id` with `wait_ms` polls it. A page whose main thread is blocked (a sync XHR) reports `busy` instead of timing the call out, and a job whose page navigated away reports `lost`.
- **`chrome_upload_file` by `uid`**: a file input from `chrome_snapshot` is reached by its uid, including inputs inside same-process iframes.

### Changed

- `chrome_javascript` with an explicit `out_file` writes the returned value itself to the file, unredacted, and returns its size and sha256. Inline results and automatic spills are still redacted.
- A full-page or element screenshot of a hidden tab in the shared agents window moves that tab into its own unfocused window first and reports `moved_to_window`. Leasing with `own_window` up front is no longer needed for screenshots. Tabs outside the agents window are never moved.
- `chrome_handle_download` says why it timed out: no download started (and that Chrome's "multiple automatic downloads" permission holds script-started ones silently), or which download started and how far it got. An interrupted download fails at once with its reason.

### Fixed

- The output redaction replaced any text with two `&`- or `;`-separated pieces containing `=` with `[BLOCKED: Cookie/query string data]`, which swallowed whole HTML templates and full URLs. Only a string that is itself a cookie, Set-Cookie or query string is blocked now, and URL paths are no longer taken for base64.
- `chrome_navigate` to a slow page (a PDF still being generated) reported the previous page with `navigated:false`, which read as "nothing happened". The reply now carries `pending_url` and a note not to navigate again.

## bridge 1.11.0 · shared 1.9.0 (2026-10-05)

Agents that sleep until a page changes instead of polling it.

### Added

- **Background watches**: `chrome_watch_start` runs an agent-written script in chosen tabs (by tab id or url pattern, any profile) every N seconds and records an event when the result changes: an array wakes only on items not seen before, any other value when it differs. The agent sleeps on `watch-wait` (a CLI that long-polls the bridge and exits with the events), so a quiet page costs no tokens. One wait can cover several watches. Watches survive bridge restarts and expire after `ttl_minutes`. Also `chrome_watch_list`, `chrome_watch_stop`, `chrome_watch_events`.
- Readings run through `chrome.userScripts` when "Allow User Scripts" is on for the extension (no debugging banner, page CSP does not apply), otherwise through the debugger.

## bridge 1.10.0 · shared 1.8.0 (2026-09-30)

Agents that know what their actions did. Ideas taken from chrome-devtools-mcp and browser-use.

### Added

- **Wait and report after every action**: clicks, fills, keys, `chrome_computer` and `chrome_navigate` wait for any navigation they started and for the DOM to go quiet, then report the final url and title, whether it navigated, an open JS dialog and tabs the action opened (`settle`, `settleTimeoutMs`). `chrome_navigate` now reports the page it landed on.
- **JS dialogs**: a dialog an action opens is reported at once ("the action ran and opened a confirm dialog ... answer it with chrome_handle_dialog") instead of hanging; input tools and `chrome_snapshot` refuse or report while one is open; `chrome_handle_dialog` answers it even though the page is blocked.
- **Snapshot**: uids stay the same while an element exists (a gone element or a navigated page is refused, never guessed); element state (value, checked, expanded, selected, disabled, required, url, select options); same-process iframes; clickable elements found by cursor; no 50k truncation (large results spill to a file).
- **Real clicks and smart fills**: `chrome_snapshot_click` scrolls into view, refuses a covered element naming what covers it, returns a select's options, and reports checkbox state; `chrome_snapshot_fill` handles select, combobox, checkbox, radio and switch and reads the value back. In a hidden leased tab both fall back to DOM events and direct value setting.
- New `chrome_snapshot_fill_form`, `chrome_act` (several uid actions in one call), `chrome_search_page`, `chrome_find_elements`; `chrome_javascript` takes `uids`; `chrome_get_web_content` reads in chunks (`startChar`, `maxChars`); `chrome_lease_tab adopt_tab_id` leases a tab an action opened.

### Fixed

- `chrome_navigate` with a tab failed on URLs Chrome cannot turn into a match pattern (an IP with a port).
- A call waiting behind a dialog-blocked call on the same tab could deadlock `chrome_handle_dialog`.

## bridge 1.9.0 · shared 1.7.0 (2026-09-29)

Parallel agents on one MCP server, in the same or different Chrome profiles.

### Added

- **`chrome_lease_tab` / `chrome_release_tab`**: each agent leases its own tab (in an unfocused agents window, or its own window with `own_window`) and passes `lease` on every call; the bridge turns it into the right profile and tabId and never activates the tab. While a session holds leases, a tab-targeting call without `lease` or tabId is refused (`WORKATOMCP_STRICT_TABS=1` makes that permanent). Idle leases expire after 30 minutes.
- `tabId` on `chrome_network_request`, `chrome_handle_dialog`, `performance_*` and `chrome_network_capture`.

### Fixed

- A stale or closed tabId is an error instead of a silent fallback to the active tab.
- Passing tabId no longer steals focus in `chrome_navigate` and `chrome_get_web_content`; `chrome_computer` keeps tabId in every delegated action; `chrome_screenshot` never captures a tab other than the target.
- Calls on the same tab run one at a time; snapshot UIDs keep counting across snapshots, and a uid from an older snapshot is refused.
- CDP attach/detach races; one network capture per tab, and stopping one no longer ends the others; `chrome_close_tabs` with no arguments is refused.
- A session pin no longer leaks its tabId into calls routed to another profile; a cancelled MCP call stops waiting.

## bridge 1.8.0 · shared 1.6.0 (2026-09-29)

Deployments, environment switching and a self-reloading dev loop. Endpoint evidence in [`docs/design/specs/2026-09-29-deploy-and-environments.md`](docs/design/specs/2026-09-29-deploy-and-environments.md).

### Added

- **`workato_reload_extension`**: reloads the unpacked extension in every connected Chrome profile, one at a time, and confirms each by its build stamp (`__BUILD_TIME__` against the `build-info.json` on disk). The profile that owns the bridge goes last; its reload restarts the bridge, so a rebuilt native-server goes live too. `check_only` reports stale profiles. Builds older than this tool need one manual reload.
- **`workato_switch_environment`**: switches a Chrome profile's Workato session to another environment (`/users/switch_environment`) and/or client workspace (`/users/switch_team`), then confirms with the session context. Every Workato tab in that profile moves.
- **`workato_deployments_list`**: a project's deployment history and deployable environments.
- **`workato_deploy_plan`**: drafts a deployment (a single recipe with its transitive deps, as the recipe page's "Deploy to" does, or a whole project) and returns the target-side diff, per-recipe step diffs with environment id remaps normalised away, and the running recipes a deploy would stop.
- **`workato_deploy_run`**: deploys a planned draft (`allow_writes`). With `allow_stop_running`, it handles Workato's "Recipes require action: stop" answer by stopping, deploying and restarting those recipes. Without it, it returns `status: "needs_stop"` and deploys nothing.

### Fixed

- **Profile registry.** A late close of a replaced socket no longer drops the reconnected profile. In-flight requests fail as soon as their socket closes, instead of waiting out 120 s. The default profile for unpinned calls is sticky and persisted (`default-profile.json` in the bridge state dir), so a reconnect or bridge restart no longer hands unpinned calls to whichever profile connected first.
- **Native host exit.** The host now exits 2 s after Chrome disconnects, even when open MCP streams keep the server from closing. Before, such a host lingered with its sockets open.

## bridge 1.7.0 · shared 1.5.0 (2026-09-09)

Connector discovery from a clean session: the full catalogue, the editor's own action list, and step schemas generated by the adapter instead of typed by hand. Endpoint evidence in [`docs/design/specs/2026-09-08-connector-catalogue-and-step-schema.md`](docs/design/specs/2026-09-08-connector-catalogue-and-step-schema.md) and [`skills/workato-recipes/platform-endpoints.md`](skills/workato-recipes/platform-endpoints.md).

### Added

- **`workato_step_schema`**: a step's real `extended_input_schema` and `extended_output_schema`, generated by the adapter. It wraps `POST /connections/<connection_id or adapter slug>/extended_schema.json`, the call the recipe editor's Setup panel makes after every input change, and returns `result.input` / `result.output` as `input_schema` / `output_schema`, the two arrays a step carries verbatim. Hand-writing them was where recipes broke: Workato accepts a step without them, reports `code_errors: []`, and then drops `declare_list.list_items` or `call_recipe.parameters` on readback, or fails the downstream datapill with `Unknown data field`. `adapter` and `operation` are required; `connection_id` is required when the adapter needs a connection and refused as missing before any call; a connectionless adapter is addressed by slug, as the editor does. `input` is the step input as it would be saved, `schema_drivers` names the meta fields flagged `extends_schema` that decide the result, and an empty result with a driver unset is reported in `note`, not as an error. `dynamic_pick_list_selection` is derived from `input` for every field whose meta `pick_list` is a string and reported as `dynamic_pick_list_selection_used`. Verified live on `workato_variable` / `declare_list` (both `list_items` arrays, matching what `auto_schema` derives), the clock trigger, Jira `get_issue` through a connection (the full 14 KB issue schema) and a custom SDK connector's `run_suiteql`.
- **`apply_to` on `workato_step_schema`** writes both non-empty arrays into `{recipe_id, step}` in ONE version through the same engine as `workato_recipe_set_extended_schema`, with `comment`, `expected_base_version_no`, `dry_run`, `verify_readback`, `restart_if_running` and `ensure_running` forwarded and the mutation summary returned under `applied`. Without it the response carries `apply_ops`, a ready `workato_recipe_apply` operations array with `step: "<as>"` left to fill. This delivers the `workato_recipe_refresh_schema` roadmap item.
- **A connection liveness probe, by accident of the same endpoint.** `extended_schema.json` reports failure as HTTP 200 with an `error` key, never a 4xx: `{"error": "HTTP status code 420"}` on both Salesforce connections of the probed workspace and `{"error": "invalid_grant"}` on a Google Sheets connection, all three with `authorization_status: "success"`. `workato_step_schema` turns that into an error that names the connection to re-authorize and says plainly that `success` does not rule it out; called with `input: {}` it is a sub-second, save-nothing check that a connection actually works. The editor's toolbar Refresh button is documented as NOT a substitute: it fires the same call per step and then `PUT /recipes/<id>.json`, which saves the recipe.

### Changed

- **`workato_apps_list` reads Workato's own connector catalogue.** Every app.workato.com page preloads `window.Workato.config.providers` from `/web_api/dynamic_app_config/<sha256>.js`: 338 standard connectors on 2026-09-08, each with title, aliases, categories, action and trigger counts, `config.required` and `deprecated`, per Workato deployment (the hash was identical on two unrelated workspaces) and served without a session. The tool reads the hash from the HTML of `/`, reduces the 320 KB file in the page so only the slim entries cross the bridge, caches them in the service worker by hash, and merges them with the certified community catalogue (178 entries), this workspace's SDK connectors and its connections. The 18 hard-coded built-in names and the `/integrations/meta` seed fetch are gone: all 18 are in the catalogue. Sources are now `connection`, `recipes`, `custom`, `builtin` (catalogue category `Workato` or `Recipe Tools`, 47 entries), `standard` and `certified`. `query` also matches categories; new `category`, `only_connected` and `include_deprecated` filters; deprecated catalogue entries (17) are hidden unless this workspace still uses them. A bare call returns a summary (`connected`, `custom`, `used_in_recipes`, `catalogue: {standard, builtin, certified, deprecated_hidden, categories}`) instead of 338 rows, and `limit` defaults to 50 once a query narrows the list.
- **The "no catalogue" claim is withdrawn** from the tool description, the response note, `docs/TOOLS.md` and the `workato-recipes` skill. The recipe editor's app picker issues no request because the catalogue is preloaded, not because there is none. An app absent from both catalogues is not available as a connector, and the guidance is now to say so and offer the HTTP connector or an SDK connector rather than to guess names against `/integrations/meta`. The array form of `workato_adapter_meta` still reports `not_found` for a name that is known.
- **`workato_adapter_meta` index mode matches the editor's action picker.** Operations flagged `deprecated: true` are hidden (Salesforce: 60 in meta, 27 deprecated, 33 shown) and counted as `deprecated_hidden` per adapter; `include_deprecated: true` shows them, and naming one with `operation:` still returns it, marked. Index entries carry `title_hint` and `aliases` when the connector sets them, the same text the editor's search box matches.
- **Server instructions** route "which app or adapter name" to `workato_apps_list`, "what an adapter can do" to `workato_adapter_meta`, and "a step's real input/output schema" to `workato_step_schema`.
- **Skill and docs**: `discovering-connectors.md` gains the catalogue facts, a step 4 on `workato_step_schema` with the `declare_list` example and the 420 semantics, and a second worked example (a typed list filled from Salesforce, then a loop) that uses generated schemas throughout; `code-tree.md` points the extended-schema rule at the generator; `platform-endpoints.md` gains the catalogue, the action-list and the schema-generation endpoints, with the Refresh-button save recorded as a side effect to avoid.

## bridge 1.6.1 · shared 1.4.0 (2026-09-08)

### Added

- **`workato_properties`**: read and write Workato account (environment) and project properties, the named configuration values a recipe resolves at job start. One tool, three actions: `list` (read-only, with a client-side `name` filter because the endpoint ignores every search parameter), `set` (an upsert by name: PUT when the name exists, POST when it does not, with `rename_to` and `expected_version_no`) and `delete` (by exact `name` or by `id`). `scope: "project"` takes `project_id`, which is the PROJECT id reported by `workato_list_folders`, not the folder id.
- Property writes carry the concurrency rules the endpoint actually enforces: `set` sends `last_version_no`, refuses a caller-supplied `expected_version_no` that no longer matches before anything is written, and reports Workato's `can't update a stale row` as a version conflict naming both versions. A successful update issues a NEW `id` and `version_no`, so the response also carries `previous: {id, version_no}`.
- Validation failures on this endpoint arrive as HTTP 200 with an error envelope (`{"error": {"details": {"name": ["has already been taken"]}}}`), which a status check alone reads as success. The tool parses the envelope on every path and reports the duplicate-name and stale-row cases by name.
- Sensitive property values are masked in the response (`XXXXXXXXXX` plus the last three characters, `value_masked: true`) unless `reveal: true` is passed. Workato flags a property sensitive when its name contains `password`, `key` or `secret`, but its JSON API returns the value in the clear regardless: the mask is this tool's, not the platform's.
- Endpoint capture behind it: [`docs/design/specs/2026-09-08-account-project-properties-endpoints.md`](docs/design/specs/2026-09-08-account-project-properties-endpoints.md), summarised for authoring in [`skills/workato-recipes/platform-endpoints.md`](skills/workato-recipes/platform-endpoints.md).

## bridge 1.6.0 · shared 1.3.0 (2026-09-07)

Recipe development efficiency: one guarded mutation engine, bounded reads, job and caller search that does not make an agent walk pages, recoverable multi-recipe saves, supported test execution, and a session that cannot silently change workspace. Implements [`docs/design/plans/2026-09-07-recipe-development-efficiency.md`](docs/design/plans/2026-09-07-recipe-development-efficiency.md); the endpoint captures behind it are in [`skills/workato-recipes/platform-endpoints.md`](skills/workato-recipes/platform-endpoints.md).

**Upgrade note: the bridge and the extension must be updated together.** The three legacy recipe mutators (`workato_recipe_add_step`, `workato_recipe_set_step_input`, `workato_recipe_map_datapill`) moved out of the extension and into the bridge, and `app/chrome-extension/entrypoints/background/tools/workato-recipe/` is deleted. An old bridge against a new extension would forward those names to an extension that no longer has them. A new bridge against an old extension is fine. Rebuild `packages/shared`, rebuild and reload the unpacked extension, and restart the MCP client: the server name, version, instructions and tool catalogue all changed at initialize.

### Recipe editing engine and batch apply

- **A shared mutation engine** (`workato-recipe-engine.ts`) behind every native recipe write: the surgical mutators, the batch tool, the three legacy names and the callable-schema tools now pull once with `view: "full"`, mutate a deep clone, renumber the whole tree when structure changed, derive schemas, validate locally, MERGE the pulled config, save once and summarize once. A stale caller-supplied `expected_base_version_no` is refused after the pull and before any operation runs, so operations are never computed against a tree the caller never saw.
- **`workato_recipe_apply`**: several recipe edits in ONE pull, validate, save, readback cycle, so five mappings create one version instead of five. Up to 50 ops: `set_input`, `delete_input`, `set_extended_schema`, `set_py_eval_code`, `map_datapill`, `derive_schema`, plus the structural ones the surgical tools never had, `insert_step`, `remove_step`, `move_step`, `set_loop_source`, `bind_connection`. Steps are addressed by number, `as` anchor, or uuid, and a number that appears twice in a tree an older renumbering bug corrupted is refused rather than resolved to the first hit. Every change is applied to a CLONE: one invalid operation refuses the whole batch before anything is written, naming the change index, the step and the reason. `dry_run` returns the same summary (validation, `changed_paths`, `would_save_version`) without saving; `idempotency_key` makes a retried batch return the stored summary instead of creating a second version. `remove_step` refuses while a datapill still references the node, and `force: true` names what it found; it also drops the `config` entry of a provider no remaining step uses, but only when that entry carries no `account_id`, because dropping a live binding is not a decision a step deletion should make.
- **Local validation covers what Workato accepts silently and then runs wrong**: globally sequential numbering including nested blocks, unique 8-hex `as` anchors, a `uuid` on every node the call creates (the live probe: a node without one is rejected with `code is invalid: line=0, uuid not present`), `else`/`elsif` last inside an `if` block, `catch` last inside `try`, `while_condition` first inside `repeat`, and a `foreach` whose `source` sits at the node root rather than under `input`. Those rules are errors on nodes the call created or changed and warnings on untouched nodes, so a recipe with a pre-existing quirk stays editable.
- **Mutation responses distinguish persisted, valid and verified**, alongside `changed_paths` and `version_no`. A save that stored a tree Workato rejects is persisted and NOT valid, and used to read exactly like a clean edit. `workato_ui_save_recipe_code` carries the same triple, plus `save_status: "persisted_invalid"` when `code_errors` is non-empty (`isError` stays false), `restart_skipped_invalid`, and `py_eval_warnings`.
- **`workato_recipe_validate`**: check a recipe locally, before a save creates a version. Workato has no validate-without-save endpoint (`validate.json` and `ready.json` are both 404), so the only way to learn a tree was wrong has been to save it and read `code_errors`. The tool runs the checks that need nobody's permission: structure, connection bindings (every connection-backed provider has a config entry carrying an `account_id`, the exact gap Workato reports only later and only in `state.json` as `account_id can't be blank`), datapill references (every `_dp` pill and every Variables `<uuid>:<as>` composite points at a step that exists and runs earlier, each break reported with the step and the exact path), and the two silent-strip rules on extended schemas. It takes `recipe_id` (pulls the saved recipe), `code_path` (a pulled file) or `code` (a tree you are about to save), and it never calls the save tool. Finding codes: `structure`, `config_absent`, `config_unparseable`, `config_entry_missing`, `account_id_missing`, `config_entry_unused`, `broken_datapill`, `broken_variable_reference`, `datapill_not_upstream`, `declaration_missing`, `missing_extended_schema`, `structured_input_no_schema`, `datapill_target_no_output_schema`.
- **Validation says what it does not cover**, in the response and in the tool description: `coverage` reports `formulas: false` and `runtime: false`, because formulas are Ruby and are not parsed and nothing is executed. A `valid: true` result means the local checks passed, not that the recipe runs.
- **Validation follows Workato rather than the authoring guidance where the two differ.** A non-hex `as` on an existing step is a WARNING, not an error: Workato does accept anchors such as `tjcall01`, and refusing them would strand a legacy recipe. A step inside a `catch` reading its own `catch.<as>.message` is not a forward reference, because the catch node is in scope for its own block. And a `catch` never needs an `extended_output_schema`, so `datapill_target_no_output_schema` does not fire on one.
- **Extended schemas are derived from the recipe's own declarations.** Workato drops a structured input whose `extended_input_schema` is missing, reports `code_errors: []`, and shows the loss only on readback; the same silence applies to an output a datapill reads. Those schemas are mechanical restatements of a declaration the step already carries, so `workato-recipe-schema.ts` derives them: `declare_list` and `insert_to_list` from `list_item_schema_json`, `declare_variable` and `update_variables` from `variables.schema` (the two composite forms resolve their declaring step through the `<uuid>:<as>[:<variable>]` lookup key), and the clock trigger's `trigger_every` from its own time unit. The declaration is the only source: a list holding three strings today says nothing about the type its author declared, so a missing declaration is refused with a reason rather than guessed from the current values. Evidence is reported per derivation, `verified` for `declare_list` and the clock trigger, `documented` for the other three.
- **`auto_schema`, on by default**, advertised on `workato_recipe_apply`, `workato_recipe_add_step` and `workato_recipe_set_step_input`, and applied by the engine to every other native mutator. Before each save it fills in the schemas the tree's declarations imply, corrects one that has drifted, and reports each as `derived_schemas: [{step, step_number, kind, fields, schemas, status, evidence, differences?}]` with `changed_paths` naming the schemas it wrote. The whole tree is covered, not only the edited steps, because a save rewrites the whole tree: an untouched `declare_list` with no schema loses its items on this save too. Agreement is compared structurally, never on `label` or `control_type`, so a save does not churn a schema that already works, and derived nodes are not marked as edited, so filling in a schema cannot promote an unrelated quirk into a refusal. `auto_schema: false` turns it off, and a `derive_schema` op does one step explicitly, replacing even an agreeing schema. `call_recipe`'s `input.parameters` is deliberately excluded: `workato_caller_bind` owns that key.
- **A clock trigger keeps its schedule.** Saving `{time_unit, trigger_every}` alone came back without `trigger_every`: the save reported `code_errors: []` and the readback showed the field gone (probed live, minutes and days alike, which contradicts what `code-tree.md` said). The derived schema declares it as the select Workato expects, with the value the step already carries always inside the option list.
- **The legacy mutators no longer unbind every connection in the recipe.** `workato_recipe_add_step`, `workato_recipe_set_step_input` and `workato_recipe_map_datapill` rebuilt the `config` array from the providers found in the code tree, which dropped `account_id` from every entry and reset `skip_validation`. Reproduced live in the audit: one added step silently unbound both Salesforce and NetSuite. All three now run through the engine, which MERGES the pulled config and only appends entries for a provider the recipe did not already use. A new provider gets its `account_id` when `connection_id` is given, and otherwise the response says `connection_binding: missing` rather than leaving a recipe that cannot start.
- **`workato_recipe_add_step` renumbers the whole tree and can insert into a nested block.** It renumbered only the top-level block, so an insert at position 0 gave a nested step and a top-level step the same number, and any `after_step` inside a `foreach`/`if`/`try` returned "not found". Insertion now takes an `anchor` (`after` / `before` / `into` with `first` / `last`), keeps `elsif`/`else`/`catch` at the tail of their parent block and a `while_condition` first, and repairs numbering left broken by an earlier save. Its `keyword` enum matches the code tree: `action`, `if`, `foreach`, `repeat`, `try`, `stop`. `repeat_each` and `return_result` were never keywords (a foreach is `foreach`, a return_result is an `action` named `return_result` on `workato_recipe_function`) and produced a malformed node with no `block`, `source` or `condition`. Only `recipe_id` is required now; `provider` and `action_name` are required at runtime for `keyword: "action"`.
- The three legacy mutators, plus `workato_recipe_delete_input_path`, `set_py_eval_code` and `set_extended_schema`, advertise the save modifiers their handler already forwarded: `expected_base_version_no`, `comment`, `verify_readback`, `restart_if_running`, `ensure_running`, and `dry_run` where it applies. `set_step_input`'s `step_number` also accepts a uuid, and `map_datapill`'s `path` supports the `name#size` accessor.
- **The optimistic lock fails closed.** `workato_ui_save_recipe_code` skipped the version check whenever the status probe failed, which is exactly the case where a stale tree can overwrite a newer one; when `expected_base_version_no` was requested and the current version cannot be read, the save is refused.
- **A save that Workato reports validation errors on no longer restarts the recipe.** The payload carries `save_status: "persisted_invalid"`, the automatic restart is skipped (`restart_skipped_invalid: true`, `running_after_save: false`), and the first line says the recipe is stopped rather than reading as a clean save.
- **py_eval shadowing warnings from a whole-tree file save reach the response.** `workato-file-io.ts` computed them into `args.py_eval_warnings` and nothing ever read them; the save payload now carries `py_eval_warnings`.
- **A version diff no longer invents added and removed steps.** Nodes without an `as` were keyed by walk order, so inserting one anonymous node near the top shifted every later one's counter: the diff named an untouched node as added and attributed the new node's content to the node that used to hold its number. Anonymous nodes are now keyed by their `uuid`, which survives an insertion above; every step header carries `uuid`, and the counter remains only for a node that has neither.

### Bounded reads, projection and grep

- **Projection parameters on `workato_pull_recipe`, independent of each other.** `include` picks the sections of a step view (`mappings`, `fields`, `datapills`, `schemas`, `code`; default `["mappings","fields"]`, so upstream pills are opt-in), `paths` returns exact values losslessly, `fields` filters by field name or label, `steps` reads several step refs against ONE snapshot, and `if_version` answers `{unchanged: true, version_no}` without transferring the recipe again. Every view now carries `version_no`, including a step view, which had none.
- **Every list has a limit, a total and a cursor.** `max_items` (default 60, hard maximum 500) and `budget_chars` (default 12000 for a step view, 60000 for compact and outline) apply to every list in the response, including the compact step tree. A list cut by either is cut at an item boundary, says `truncated: true`, and carries a `next_cursor` that continues without repeats. Exact `paths` reads are exempt: a lossless read stays lossless.
- **`field_query` is now `fields`, and a filter no longer removes the limit.** The old parameter lifted the 60-item cap on `fields` and `available_datapills` while returning every mapping uncapped, so the broad search that most needed a bound was the one without one. A filter now narrows the lists inside `max_items` and the budget. `field_query` remains as an alias with the same behaviour, and its schema text no longer claims that a field is matched by `ref` (fields match name and label; a datapill matches ref and label).
- **Compact and outline keep what the recipe actually does.** The allowlist copied `input` and dropped every other node-root key, which silently lost `source`, `repeat_mode`, `clear_scope`, `batch_size` and `comment`: a compact view of a loop did not say what the loop iterated. All of them are kept now, the loop source appears in the step header too, and if/else/try/catch structure is unchanged. Outline gains `input_keys`, the top-level input keys of each step, in place of the input it drops.
- **Long embedded values are previewed, not copied whole.** A compact recipe reached 94k characters because `list_item_schema_json`, `output_schema`, `code_output_schema_json`, sample documents and Python or SQL bodies were copied verbatim. Anything over 240 characters is now replaced by a marker that names the way back, `<<preview 240 of 9021 chars; path=input.code; read with step:"py01", paths:["input.code"]>>`, followed by the first 240 characters. `paths:[...]`, `include:["code"]` and `view:"full"` all return the value verbatim.
- **`workato_recipe_grep`**: find a string inside one recipe without pulling the recipe into context. The tree is already in the service worker after one fetch, so the search runs there and only the MATCHES come back, each with the step it belongs to (`number`, `as`, `keyword`, `provider`, `name`, `title`), the exact path, a bounded snippet and the full length of the value. The path it reports is the one `workato_pull_recipe(step, paths:[...])` reads back losslessly, so a hit turns straight into an exact read. `match` is `substring` (default, case-insensitive), `word` or `regex`; a regex is limited to 200 characters, refused when a quantifier is applied to a group that already contains one (the `(a+)+` shape behind every real hang), and run against the first 20000 characters of each value, because a service worker has no RegExp timeout. `scope: "all"` covers input, conditions, titles, descriptions, comments, the foreach source, the extended schemas, the picker selection that holds a called recipe's NAME (the id alone is in `input.flow_id`) and the job report columns on the trigger; `scope: "input"` searches the configured input only. `total_matches` counts matching values, one per value, so it means "places", not "hits".
- **A version-pinned snapshot cache in the service worker.** Metadata is fetched first and the code is then requested for that exact version (`code.json?mode=view&version_no=<n>`), so the two halves of the answer describe the same snapshot. A second read of the same version skips the code fetch and reports `cache_hit: true`. The cache is bounded (32 entries, 20 MB) and keyed by tab host, recipe and version, so a stale entry cannot be served: its key simply stops matching. `workato_list_jobs`, `workato_test_recipe` and `workato_recipe_callers` read through it as well, instead of issuing their own metadata and code pairs.
- **Every extension write path drops the recipe's cached snapshot.** `workato_ui_save_recipe_code`, the editor's Save button (`workato_ui_save_recipe`, which resolves the recipe id from the tab URL), rename, delete and copy all call `invalidateRecipeSnapshot`. A version-keyed entry could never have been served stale, but the memory was held until the LRU reached it, and a write path that does not invalidate is one refactor away from being wrong.
- **A step with no schema of its own now says what it accepts.** `workato_pull_recipe(step)` returned `fields: []` whenever the step's `extended_input_schema` was empty or absent, which reads as "this step takes nothing" rather than "the field list lives on the adapter". A step view that asks for fields now merges in the adapter's own input fields for that exact operation, read once per call from `/integrations/meta` and only for the steps that need it. Each field carries `provenance` (`static`, `dynamic` or `both`) and the view carries `fields_complete`: false when nothing could be read for the operation, and false when the adapter derives its input per connection or object, because a floor is not a whole set. Connectionless built-ins are covered like any other adapter.
- **A `foreach` no longer disappears from the datapills a step may reference.** `collectUpstreamDatapills` required a `provider`, and a loop node has none, so the current loop item, the pill most often needed inside the loop, was never offered. Loop nodes now contribute `foreach.<as>`. Visibility is also structural (document order) rather than numeric when the target step is known: ancestors and their earlier siblings are upstream, later siblings and other branches are not.
- `out_file` on `workato_pull_recipe` drops the new projection parameters along with `step` and `field_query`. The file gets the whole lossless tree, so a projection would either be ignored or cut what is written, and a partial recipe must not reach disk under a name that reads as complete.

### Jobs and search

- **`workato_list_jobs` searches jobs instead of making the agent walk pages.** `query` is Workato's own search and, measured against a retained job, it matches a contiguous case-insensitive substring of the job id or of a custom job-report column value only: not the error text, not the column labels, and never an erased job. The new `match` `{mode: exact|substring|regex, fields, value}` is a LOCAL scan applied to every job the walk sees, inside the page, so a 5000-job scan crosses the page boundary as a handful of matches. The two budgets are separate: `limit` caps matches RETURNED, `scan_budget` caps jobs SCANNED (default 500, max 5000). The local regex is always case-insensitive; there is no flags argument.
- **Every `workato_list_jobs` response says how much was actually looked at.** `coverage` carries search_mode, scanned, matched, erased_seen, the started_at window, complete, retention_boundary_reached, stopped_reason and a `next_cursor` taken from the last SCANNED job, so a scan that matched nothing is still resumable. The `summary` sentence refuses to call an incomplete scan an absence: zero matches with a filled budget says so, in words, next to the cursor that continues it.
- **A custom job date range.** `started_from` / `started_to` accept ISO-8601 with an offset, a bare `YYYY-MM-DD` (widened to 00:00:00 and 23:59:59) or a local `YYYY-MM-DDTHH:MM(:SS)` resolved in `timezone` (default UTC, an offset or an IANA name), and are sent as the `started_at_from` / `started_at_to` parameters the recipe Jobs page uses. That makes a November to December interval expressible. `started_at` also gained the `1.hour` and `24.hours` presets, and now REJECTS any other value: Workato ignores an unknown window silently and answers with the unfiltered scope, which reads as "no such jobs".
- **`workato_list_jobs` stops at the retention boundary.** Three consecutive erased jobs end the walk (`stop_on_erased: false` to continue), and the response says so. Verified across five recipes: the sweep is workspace-wide, not per recipe, so everything older than the boundary is erased too and scanning on spends pages for nothing. The boundary MOVES, so `coverage` describes the scan that produced it and never a workspace fact: on 2026-09-07 the first probe put it around Jul 16 to Jul 20, and by 19:45 UTC the same day a job from Aug 3 on recipe 72988590 was already erased.
- **An erased job no longer looks like an empty one.** A job swept by data retention stays in the list with `erased: true`, `report: null` and no `error` key even when it failed, and the slim shape coerced its title and columns to `''`, so unavailable data and empty data serialized identically and a failed job appeared to have no error. The slim job now carries `erased`, `zero_retention`, `is_test` and, for a called job, `calling_recipe_id` / `calling_job_id`, and reports title and report as `null` when erased.
- **An erased job's trace says the data is gone.** `/line_details` answers `[]` for a job swept by retention, and `workato_job_trace` projected that into a trace with zero steps: indistinguishable from a job that genuinely ran nothing. It now returns `{erased: true, zero_retention?, note, ...job header}` when the job metadata says the data was erased. `full: true` is unchanged, being a raw passthrough that carries `erased` on the job header already.
- **Report columns come back whole and labelled.** The slim job stopped at `custom_column_2` and renamed the columns to `col_0..col_2`, so columns 3 to 9 were dropped and nothing said what any of them meant. Every `custom_column_*` present is now returned, keyed by the label configured on the recipe trigger's `job_report_schema`, with `report_columns` listing the mapping, `report_columns_version` naming the version they came from, and unlabelled columns keeping their `custom_column_N` key. The labels are read from the version-pinned recipe snapshot rather than through an unpinned fetch behind a ten-minute cache, so a label changed inside that window is no longer served stale.
- **`fields` projection on `workato_list_jobs`**, for example `['id','started_at','status','report.Marker code']`. Unavailable data is reported as `null` with `erased: true`, never as an empty string, so a projected job cannot pass off "swept by retention" as "the field was blank".
- **Nested projection on `workato_job_trace`.** `paths` keeps only the requested paths inside each step's input and output (dots, `[N]`, `[]` for every element, `['a.b']` for a key with a dot), `max_items` previews long arrays as `{_array_preview, total, shown, items}` (default 20), and `fields` keeps only the requested keys per step. Projection runs before the summary is truncated, so the 500-character budget is spent on the data that was asked for, and the response echoes what it did under `projection`.
- **An explicit empty-value policy on `workato_job_trace`.** `empty: 'drop'` removes `undefined`, `null`, `''`, `{}` and `[]` and nothing else: `0` and `false` are diagnostic data and always survive, and arrays are mapped rather than filtered, so an element that prunes to `{}` keeps its index and every later index still means what it meant. Default stays `keep`. It is applied outside `stripSchemaNoise`, which re-stringifies embedded JSON, so a step's serialized input is never rewritten.
- **The `query` and `text` descriptions no longer promise searches Workato does not run.** `workato_list_jobs` claimed `query` was full-text over the job title AND error message; searching the error text of a retained failed job returns nothing. `workato_search_recipes` claimed `text` was a name substring match; it is a full-text search over name, description and the recipe's own action and trigger titles, which is why `ECO` answers with recipes whose steps say "New/updated records".
- **Explicit matching and filters on `workato_search_recipes`.** `match: name_substring | name_word | name_exact | name_regex` filters client-side over walked pages, `app` takes adapter technical names (one uses the server's `adapters=` filter, several are ANDed client-side), `running` filters client-side because Workato ignores the server parameter, and `max_pages` (default 5, max 50) bounds the walk while `coverage` reports pages_scanned, recipes_scanned, matched, complete and next_page. In the default full-text mode each hit carries `matched`, the highlighted name, description or action title with Workato's `<span class="text-highlight">` markup removed, so it is visible WHY a recipe came back. `sort` gains `relevance`.
- **A folder scope now means a folder.** `GET /web_api/mixed_assets.json` IGNORES `folder_id` outright: re-probed on 2026-09-07 with four variants (`folder_id`, `folder_ids[]`, `fid`, `project_id`), every one answered with the same workspace-wide list spanning four folders. Anything that passed a folder to that endpoint and read the result as one folder was scanning the whole workspace while reporting a folder. `workato_recipe_step_search(folder_ids)`, `workato_recipe_callers`' folder scopes, `workato_search_recipes(folder_id)` and `workato_recipe_save_with_dependents(scan_folder_id)` now resolve folder membership through `GET /dependency_graphs.json?asset_type=recipe&folder_id=<fid>`, the only exact membership list Workato offers, or by filtering the walked items client-side on their own `folder_id`, and report which under `coverage` / `scope`. Membership is exact, so a subfolder needs its own id from `workato_list_folders`.
- **Scope and an input query on `workato_recipe_step_search`.** `folder_ids` scans exactly those folders, `recipe_ids` reads exactly those recipes and skips the listing entirely, `input_query` with `input_match: substring|regex` keeps only steps whose serialized input matches, and `preview_chars` (default 2000) returns an oversized input as `input_preview` plus `input_chars` instead of the whole block. The response now carries `scope` and `coverage`, so a filled `limit`, `max_pages` or `max_recipes` is visible as an unfinished scan.
- **`workato_recipe_step_search` no longer reports a failed page as the end of the list.** A non-first list page that returned an HTTP error fell through with an empty item array, ending the walk as though the workspace held nothing more, while `pages_scanned` still counted it. A mid-walk failure now sets `incomplete` with the reason.

### Caller discovery

- **`workato_recipe_callers`**: who calls a recipe, with the evidence labelled. A long session found 2 of 5 callers in three folders after 68 calls, because the only discovery path was a folder scan that read page 1 and stopped. This combines three sources: Workato's own dependency graph (`GET /dependency_graphs/<id>.json?asset_type=recipe`, the Flow to Flow edges behind the Operations hub dependency page, one request and workspace-wide), a paged code scan that matches `call_recipe` / `call_recipe_async` `input.flow_id` and is the only source that can name the calling step, and `calling_recipe_id` off recent jobs, which is observed execution history and is labelled as such. Scope is the recipe's own folder by default, or `folder_ids`, a project, or the whole workspace; folder membership comes from the dependency-graph folder listing or a client-side `folder_id` filter, because the asset search ignores the parameter, and the candidate listing is narrowed server-side with `adapters=workato_recipe_function`. Also returns callees, connections, lookup tables and workflow-app pages from the graph, and optionally the transitive caller closure with any call cycle and the indirect callers with their depth.
- **Caller discovery says what it did not see.** `unresolved_dynamic_targets` lists call steps whose `flow_id` is a datapill or a formula, which no static scan can resolve; `failed_reads` names the recipes it could not open and why (deleted, moved, no permission); `scope` reports the folders listed, pages walked, recipes read and whether every listing reached its end; and `completeness` is `partial` with reasons whenever any of that applies. A list of N callers is never presented as proof that only N exist. A caller's `running` state is `null`, not `false`, when neither the listing nor the graph saw the recipe.
- A version-aware caller index, held in memory and in `chrome.storage.session`, keyed on the recipe list's `updated_at`. A repeated call re-reads only the recipes that actually changed, reuses anything this session already pulled from the snapshot cache (reported as `freshness.snapshot_reads`), and `refresh: true` forces a full re-read.
- **`workato_recipe_save_with_dependents` discovers callers instead of scanning one page of one folder.** `scan_folder_id` now runs `workato_recipe_callers` (one call, not one recipe pull per candidate) and keeps working unchanged; `scan_folder_ids`, `scan_project_id` and `scan_scope` widen the search to several folders, a project or the workspace. When discovery comes back partial, the save says so in its response instead of presenting the dependent list as complete.
- The `active_dependent_recipes_count` cross-check now fires on a refused dependent stop as well as on a failed save, and compares Workato's count against the callers this call actually discovered and stopped, naming the gap as a warning.

### Connection health and start diagnosis

- **`workato_recipe_connections`**: the connections one recipe is bound to, and whether they can still authenticate. Workato publishes no per-recipe connection endpoint, so the tool reads the recipe's `config` bindings, then each bound connection, then `/integrations/meta` for the providers that carry no `account_id`, and returns one entry per binding with `status` of `ok`, `lost`, `missing`, `not_required` or `unknown`, plus a verdict `{healthy, blocking, actions}`. `blocking` is `{provider, connection_id, status, reason}` and the actions are phrased the way the skill asks for them: a broken connection is named by id to re-authorize, never replaced by a request for a new one, and a provider whose adapter needs no connection is reported as `not_required` rather than as a hole. A `config` entry whose provider no step uses is reported as `unused`, left-over binding rather than a break, and never blocks. `healthy` is false on `unknown` too, because a diagnostic gap is not evidence of health. Credentials and the provider input bag never leave the tool: the response passes through `stripConnectionSecrets` and then a field whitelist.
- **A failed start now says why.** `POST start.json` answers `202 {"status":"enqueued"}` whether or not the recipe can start, and `/recipes/<id>.json` afterwards records nothing: no `stop_reason`, no `last_actionable_error`, no `requirements_errors`. The reason lives only in `/web_api/recipes/<id>/state.json`, which the editor polls right after the Start click. `workato_start_recipe` now reads it when a `wait: true` window ends without the state flipping, and returns an ERROR carrying `start_error` `{state, code_errors, config_errors, param_errors, requirements_errors, message}` that names the offending line and field. `config_errors` is normalized to `[{line_number, field, value, message}]` from either serialization Workato uses (positional arrays on later reads, objects on the read right after activation), and a config error about `account_id` also attaches a compact connection summary, so a disconnected connector is diagnosed in the same call instead of a browser hunt. `diagnosis_error` appears when the diagnostic read itself failed.
- **`workato_start_recipe` and `workato_stop_recipe` report how far the call got.** Every response carries `outcome`: `state_reached` when the recipe reports the state that was asked for, `accepted` when Workato took the request and the end state is NOT verified, `failed` when Workato refused to activate the recipe. A start that never reached running used to come back as a success with `state_flipped: false` buried in the JSON, which reads as restored to anything checking `isError` alone. `workato_stop_recipe` never reads `state.json`, so a stale start error is not reported as a stop failure.
- `workato_recipe_status` returns `activation` `{state, error_message?, config_errors?}`: the last activation attempt as Workato recorded it, or `activation_unavailable` when that read fails. No error there means no failed attempt on record, which is not the same as "this recipe can start"; there is no pre-start validation endpoint (`validate.json` and `ready.json` are both 404).

### Durable, recoverable operations

- **`workato_operation_status`**: a save that times out no longer loses the operation. `workato_recipe_save_with_dependents` stops several production callers, saves one callable and puts them back; each of those is a nested bridge call with a 120 s ceiling, and until now the list of what had been stopped lived only in a closure that died with the request. The whole sequence is now journalled to disk (one JSON file per operation in the bridge state directory, atomic tmp plus rename writes, 200 records or 7 days, `WORKATOMCP_OPERATIONS_DIR` to override), the phase is written BEFORE the call it describes so an interrupted call still leaves a trace, and every save response carries an `operation_id`. The tool reads that journal back locally, with no browser round trip: context, every affected recipe with the running state and version it had BEFORE the operation, phases with timestamps, the save outcome, and the reason anything was left stopped. `list: true` shows the recent operations, `refresh: true` adds one live `workato_recipe_status` per affected recipe plus a drift list.
- **`workato_operation_status(resume: true)` finishes an interrupted restore.** It re-reads every affected recipe, restarts ONLY the ones that were running before the operation and only when the callee's saved version is usable and the connections are healthy, leaves recipes that were already stopped stopped, and lists exact ids and reasons for anything it will not do. When the save's own outcome is unknown it is re-issued under the `expected_base_version_no` the journal recorded before the stops, so Workato answers `already_applied` instead of creating a second version, and refuses outright if somebody else saved in between. It never rolls back over another editor's version. A code tree passed inline cannot be re-issued (the journal stores a path or a hash, never a tree), which the response says in those words.
- **`workato_recipe_save_with_dependents(async: true)`** returns `{operation_id, phase}` immediately and keeps running in the bridge. The default stays synchronous, and its response carries the same `operation_id`.
- **A connection preflight before anything is stopped.** `workato_recipe_save_with_dependents` now calls `workato_recipe_connections` for the callee and for every running caller it is about to restart. A callee whose connections are broken is still SAVED, because a disconnected connector must not make a recipe uneditable, but it is not restarted and no caller is restarted against it; the response names the connection ids and the reasons. A caller whose own connections are broken is left stopped with its reason rather than started into a failure. A health read that FAILS is treated as a diagnostic gap and does not block a restart. `preflight_connections: false` skips the checks.
- **`workato_recipe_save_with_dependents` reads the lifecycle outcome instead of assuming it.** A restart is counted only when the start reports `state_reached`; an `accepted` start gets exactly one `workato_recipe_status` re-check and is then reported as FAILED, with the caller left stopped and named. The old helper checked `isError` alone, so a start that never reached running came back as "stopped and restored".
- **A persisted-but-broken save is no longer described as "nothing changed".** `persisted_invalid` (a new version exists, Workato reports validation errors) and `persisted_incomplete` (a new version exists, Workato dropped input keys) are both reported with the version number and the errors or dropped paths, and neither restarts callers against the callee. Only a save that genuinely created no version restores the callers. `isError` is true for `persisted_incomplete` and false for `persisted_invalid`.
- **The save carries a version lock taken before the stops.** `expected_base_version_no` now defaults to the callee's own version read during the preflight, so a retry after a timeout re-sends the same base version and cannot create a duplicate. An explicit value still wins. This is a behaviour change: a save that previously went through while somebody else had saved in between is now refused.
- **Dependents are revalidated after the stops.** When discovery was used and something was actually stopped, `workato_recipe_callers` runs once more; a caller that appeared in the meantime is stopped, restored with the rest, and reported as `late_discovered_caller_ids` rather than silently blocking the save.
- **An interrupted nested call is reported as interrupted, not as a generic failure.** The response names the phase, the exact recipe ids whose state is unknown, and the `operation_id` to poll or resume; nothing is rolled back blindly on a transport that just failed to answer. The old outer catch always called `restoreAll`.
- The save payload gains `operation_id`, `save_classification`, `expected_base_version_no`, `dropped`, `callee_connections_healthy`, `callee_connections_reason`, `late_discovered_caller_ids`, `discovery_completeness` and `discovery_reasons`; each `dependents[]` entry gains `restart_outcome`, `blocked_reason`, `connections_healthy` and `discovered_late`.

### Test execution

- **`workato_test_recipe`**: run a recipe's Test, with trigger input, from the tool layer. Until now the only way to feed an event into a recipe was to build a throwaway recipe and click Test in the browser. The mode is read from the trigger rather than promised for everything: a `workato_recipe_function` trigger takes `trigger_input` (sent as `trigger_event.parameters`, checked against the trigger's declared parameters first, so a typo is refused instead of arriving as an empty pill), a `clock` trigger runs immediately and accepts no input, a webhook or `workato_pub_sub` trigger arms a test that waits for a real event (`action: 'stop'` ends it), and any other trigger is refused before a request is sent. Workato's response carries no job id, so the tool records the test jobs that already exist, sends the PUT, and polls the test-job list; a wait that runs out returns status `pending` with the elapsed time and the job as it actually stands, never a guessed outcome. The recipe is not started and stays stopped afterwards with `stop_reason: test_run_stop`. `action: 'status'` reports `flow.testing` and the newest test job.
- **Testing is execution, so it is gated like one.** A test runs the recipe's real steps, so `allow_writes: true` is required whenever the recipe binds a connection-backed provider (a `config` entry carrying `account_id`, or a step provider the config does not describe at all). The refusal names the providers and happens before any HTTP. A recipe whose providers are all connectionless (logger, Variables, Event Streams, Scheduler, Python) runs without the flag, which is what makes a probe recipe cheap to run. The gate reads only the recipe under test: a connectionless recipe that calls a callee which does touch a connection is not caught.
- **Publishing to an Event Streams topic has no API, and the tools now say so.** The topics UI has no publish action and `POST /web_api/pub_sub/topics/<id>/messages.json` is a 404, so no `workato_publish_message` tool was added. The supported path, documented on `workato_test_recipe` and in the skill, is to test-run a recipe with a `workato_pub_sub` / `publish_to_topic` step whose input is `{topic_id, message}` plus a matching `extended_input_schema`. `workato_call_action` now states the matching limit: its endpoint needs a real connection id, an adapter name is rejected, so a connectionless step can only be executed inside a recipe test. `poll_now` is not an action either; the returned note points at `workato_api_request` with `PUT /recipes/<id>/poll_now.json {"id":<id>}`.

### Session context, routing and file locks

- **`workato_session_context`**: the cheap answer to "where would this call land?": tab, host, workspace, environment, user, from `/web_api/auth_user.json` and nothing else. `workato_whoami` returns roles, teams, membership and every available environment behind a debugger attach; this reads the five fields routing depends on through the ordinary script dispatch and caches them per tab for 60 s (`max_age_ms` up to 600000, `refresh` to bypass), dropping the entry the moment the tab navigates or closes.
- **Every successful `workato_*` response says where it ran.** One extra text block, `{"context":{"tab_id":..,"host":..,"workspace_id":..,"workspace_name":..,"environment":..}}`, under 200 bytes, with the routed profile added by the bridge, always last so existing parsers that read the first block are unaffected. Workato resolves the workspace from the tab's own session, so until now nothing in a response distinguished "recipe 123 in prod" from "recipe 123 in the sandbox". Resolving the context can never fail a call: when it cannot be read, the block is simply absent.
- **A pinned session pins the workspace, not just the tab.** `workato_switch_profile(profile, tabId)` now reads that tab's workspace and environment once and keeps the whole tuple (profile, tab, host, workspace, environment, pinned_at); `workato_list_profiles` returns it as `session_context` along with a `routing_note` about how calls are routed. Every later Workato call, top-level and nested, carries the pinned tab and an `expected_context`, so a multi-step operation can no longer read one tab and write another.
- **Writes verify the workspace before they act.** `workato_ui_save_recipe_code`, start/stop, non-GET `workato_api_request`, delete/rename/move/copy recipe, the nine lookup-table writes, the nine data-table writes and the four workflow-app writes (page save, widget patch, page create, page delete) check the target tab against the expected context and refuse with `ContextMismatch`, naming expected and actual, before anything is fetched or written. They already refused a stale tab id; they could still write into the wrong workspace through a valid tab.
- **A pinned profile is never routed around.** A failed call to a pinned profile is reported, naming that profile and the connected ones, instead of being re-sent to another profile or to the legacy native-messaging host. With no profile pinned the bridge default is still used, but a failure there is reported too. The stdio host stays reachable only when no Chrome profile is connected at all, and the response says that is what happened.
- **A profile that reconnects is re-checked.** The registry now carries a generation counter; a pinned session re-reads its tab's context after any connect or disconnect and refuses the call with `ContextChanged` when the workspace or environment moved.
- `resolveTabId` throws when an explicit tab is gone or is no longer a logged-in Workato app tab, instead of silently falling through to whatever other Workato tab is open. That fallthrough is how a save aimed at a closed pinned tab could land in another workspace. `findWorkatoTab` also takes a `windowId` now, so window-scoped resolution lives in the dispatcher rather than inside one tool.
- **Recipe files record where they came from.** `workato_pull_recipe(out_file)` writes an `origin` block (pulled_at, profile, tab, host, workspace id and name, environment, folder). The push reads it back: a save into a different workspace is refused unless `allow_context_mismatch: true`.
- **A file save defaults to the version it was pulled from.** `workato_ui_save_recipe_code(code_path)` sets `expected_base_version_no` from the file's `version_no` when the caller gives none, so a file edited yesterday can no longer overwrite today's version by omission. `ignore_file_version: true` is the deliberate override. A file whose `recipe_id` is not the recipe being saved is refused outright rather than written under the wrong id.

### Transport and auto-file

- **A generic `out_file` and an auto-file mode for large read results.** Only `workato_pull_recipe`, `workato_lcap_page_get`, `workato_api_request` and `workato_adapter_meta` had a way out of the context: everything else returned its whole payload, so a broad job trace or step search was paid for in tokens. Every Workato read tool (jobs, traces, recipe and step search, callers, grep, connections, version diff, recipe status, apps, pick lists, queries, actions, lookup and data tables) plus `chrome_screenshot` now serves `out_file`, `auto_file` and `auto_file_threshold_chars`, injected into the served schemas rather than repeated per tool. With `out_file` the full text goes to that path; with `auto_file` (on by default for the read tools, off for `chrome_screenshot`) it goes to a per-session file under the temp directory once the result passes 60,000 characters. What comes back is a summary: `saved_to`, `bytes`, `content_type`, `version_no`, the top-level keys, the item count of each array, and any truncation flag the payload carried (`truncated`, `truncated_fields`, `total_bytes`, `total_items`, `total_count`, `has_more`, `next_page`, `next_cursor`, `limit`, `coverage`, `search_mode`, `warning`), copied verbatim so a partial result cannot read as complete. Nothing is written for a failed call, and the four tools that already own an `out_file` hook keep their exact behaviour.
- **`chrome_screenshot(out_file)`** writes the decoded image bytes to a path of your choosing, unlike `savePng`, which can only reach Chrome's Downloads folder. It writes the compressed JPEG the image block carries; the image still comes back inline unless `no_inline` is set.
- **A screenshot is returned as an image, not as base64 inside a text block.** `storeBase64: true` used to serialize the whole capture into JSON text: expensive to carry, and no client renders it. `chrome_screenshot` and `chrome_computer` (`screenshot` and `zoom`) now return an MCP `image` block plus a small metadata block (tabId, url, name, width, height, mimeType, bytes, fileSaved, fullPath); the base64 payload never appears in text. The record-replay screenshot node and action handler read the image block, and `chrome_computer` scales clicks from the compressed image the client actually sees.
- **`storeBase64` and `savePng` compose.** `storeBase64: true` returned before the save branch, so a caller who asked for both got only the image and a `fileSaved: false` that was not true of the request. The schema also claimed `fullPage` defaults to true while the handler defaults it to false, and implied the two output flags were independent when they were not. Both descriptions now match the code.

### Server identity, CI and tooling

- **`workato_bridge_info`**: which build is actually answering. Runs entirely in the local bridge, so it still answers when the extension is disconnected, and returns `bridge_version`, `shared_version`, `tool_count`, `schema_revision` (a stable 12-hex hash of the served catalogue, canonicalized so array order and key order cannot move it), `connected_profiles`, `session_context`, `default_profile`, `node_version` and `platform`, plus `versions_read` naming the manifest each version came from. A missing tool or a parameter rejected as unknown is usually a bridge or an unpacked extension that was not reloaded after an upgrade; comparing one `schema_revision` against a working session's names that instead of guessing at it.
- **The MCP handshake identifies the real build.** The server reports `WorkatoMCP` and the bridge version read from the `package.json` that ships in `dist`, instead of the inherited `ChromeMcpServer 1.0.0`, which matched no release of anything. An unreadable manifest reports `0.0.0-unknown` rather than a version anyone should trust.
- **Server instructions.** The handshake now carries a task-to-tool table under 1500 bytes: one field to change goes to `workato_recipe_set_input_path`, several edits or any structural change to `workato_recipe_apply`, finding a field to `workato_recipe_grep`, a job to `workato_job_trace` with `paths`, jobs to `workato_list_jobs` with a date range or `match`, callers to `workato_recipe_callers`, connection health to `workato_recipe_connections`, a pre-save check to `workato_recipe_validate`, a long save to `workato_recipe_save_with_dependents` then `workato_operation_status`, a fixture to `workato_test_recipe`, the target workspace to `workato_session_context`, the running build to `workato_bridge_info`. A client with lazy tool discovery sees tool NAMES before it sees any schema, so the guidance has to live where it is read first.
- **Tests gate CI.** `.github/workflows/ci.yml` runs the extension vitest suite and the bridge jest suite after Lint. Bridge coverage thresholds stay off in CI: a red test should fail the build, a percentage should not.
- **A post-build bundle check.** `pnpm --filter workatomcp-extension check:bundle` (chained after `wxt build`, so `pnpm build` and `pnpm build:extension` both run it) fails when the built background script contains a `function _<name>InPage` helper or an `_asyncToGenerator` wrapper around an in-page function, for any name other than the two service-worker helpers that never reach a page. The es2015 target rewrites an `async` in-page function into a pair, only half of which crosses into the tab; that cost three smoke tests to find the first time and is now caught at build.
- **A tool-name drift guard.** A bridge jest test asserts that every literal in `WORKATO_RECIPE_MUTATOR_TOOLS`, `READ_TOOLS` and the other bridge-side name sets, and every `'workato_*'` string in the MCP sources, exists in `TOOL_NAMES`. A name that drifts used to fall through to the extension and come back as "Tool X not found" at runtime. A genuine provider literal (`workato_pub_sub`, `workato_recipe_function`, `workato_variable`) is allowlisted separately.
- **A description budget test.** Every served tool description is asserted under 2048 bytes, and no Workato tool or property description may contain an em-dash or en-dash. `workato_apps_list` was 2245 bytes, over the 2 KB a client allows for one tool; it is now 1947 with every load-bearing rule kept (no connection means stop and ask, Workato's own connectors are named nothing like they are called, there is no catalogue of the standard connectors). Seventy dashes and twelve en-dash numeric ranges were replaced across the Workato catalogue, so `10000-110000` uses the same hyphen everywhere.
- The root `package.json` version tracks the bridge (1.5.0). It had been left at 1.4.2 through two releases, so nothing at the repository root said which release the tree was.
- The `lint`, `lint:fix` and `format` scripts in `packages/shared` and `app/native-server` use double-quoted globs. Single quotes are not stripped by cmd.exe, so eslint received a pattern with the quotes in it and `pnpm lint` failed on Windows with "No files matching the pattern".

### Safety fixes

- **`workato_call_action` no longer auto-retries a write.** The dispatcher retries once on a timeout, which is right for a read and doubles anything else: a timed-out `create_record` could be applied twice. The tool now passes `retryOnTimeout: false` whenever its own gate does not classify the action as read-only.
- **`workato_search_connections(full: true)` strips secrets.** The slim shape whitelists fields, but the raw list items were returned as Workato sent them, the one path out of the connection tools that had no strip. It now runs `stripConnectionSecrets` like the single-connection read.

### Documentation

- `skills/workato-recipes/platform-endpoints.md`: the live-verified Workato web endpoints behind this release, captured 2026-09-07 in a Development environment. Jobs search parameters and erased semantics, job detail and `line_details`, the dependency graph (recipe, lookup table, folder listing, types), `mixed_assets` and what it ignores server-side, recipe metadata, pinned `code.json`, `status.json` and `state.json` with both `config_errors` serializations, start and stop 202 semantics, `test.json` / `stop_test.json` / `poll_now.json` / `sample_output.json`, connection health fields, Event Streams topic CRUD, activity logs, queue stats, and the routes that are 404. Each entry names the tool that wraps it, or a ready-to-paste `workato_api_request` call where none does.
- `skills/workato-recipes/SKILL.md` gains a task-to-tool table, and cites `workato_recipe_connections` as the connection check on an existing recipe. `code-tree.md` records the clock trigger's `extended_input_schema`, the uuid requirement, `input.flow_id` as the whole static call graph, that a topic can only be published to from a recipe step, that Variables and List schemas are now derived automatically, and what a compact view keeps and previews. `discovering-connectors.md` no longer says `workato_recipe_add_step` deduplicates the config.
- `docs/TOOLS.md` covers all 94 Workato tools, `docs/ARCHITECTURE.md` documents the session tuple, the mutation engine, the operations journal, auto-file and the snapshot cache, and `docs/design/specs/2026-09-07-recipe-development-efficiency-implementation.md` records what shipped against the plan and where it departed from it.
- A live smoke test on 2026-09-07 exercised, against a real workspace: the `add_step` audit reproduction; `workato_recipe_apply` batching, `dry_run`, idempotency, the stale-lock refusal and the `remove_step` guard; the file version lock, the recipe id mismatch refusal and `ignore_file_version`; start-failure diagnosis with `config_errors` and the connections summary; `workato_recipe_status` `activation`; `workato_recipe_connections`; `workato_recipe_callers` (three callers of 76902508); `workato_recipe_grep`; `workato_list_jobs` `query`, `match`, the date range, `timezone`, the erased boundary and report labels; `workato_job_trace` on an erased job and its projection; `workato_search_recipes` in `fulltext` and `name_substring`; `workato_test_recipe` in `input` and `unsupported` modes; `workato_recipe_save_with_dependents` with its journal; `workato_operation_status` `list`, `refresh` and `resume`; the `chrome_screenshot` image block and `out_file`; `workato_session_context` and the context block; and `workato_bridge_info`. Still unverified live: a genuinely disconnected connection (the `lost` branch of `workato_recipe_connections`), job `match` on the `title` field, and the three `documented`-tier schema derivations.

## bridge 1.5.0 · shared 1.2.0 (2026-08-26)

### Added

- **`workato_apps_list`**: which apps this workspace can build a step with, and their TECHNICAL adapter names. `workato_adapter_meta` describes one connector in full but only once its name is known, and the name is exactly what cannot be guessed for a custom connector (`netsuite_rest_connector_5105163_1745592003`). Merges connections, the adapters already used by recipes here, this workspace's SDK connectors and Workato's certified catalogue into one list, tagging each app with where it came from and sorting the immediately usable ones first. The response states the limit rather than hiding it: Workato publishes no catalogue of its standard connectors — the recipe editor compiles that list into its own bundle and makes no request for it — so absence from this list is not proof an app does not exist, and the way to test a guessed name is the array form of `workato_adapter_meta`.
- **`workato_recipe_step_search`**: real steps from real recipes, as templates. Meta says what a field is called; it cannot say what a working value looks like, and that only exists in the recipes already running in the workspace. Scans the recipe list (each item already carries `trigger_application` and `action_applications`, so candidates are found without opening them), reads the matches and walks the tree at any depth, so a step nested inside an if / repeat_each / try block is found too. Zero results is reported as a normal answer with the scan size, not as an error.
- **`workato_apps_list` carries Workato's own built-in connectors**, whose display name and adapter name share almost nothing: HTTP is `rest`, Workato Event Streams is `workato_pub_sub`, Scheduler is `clock`, Python snippets is `py_eval`, Workflow apps is `workato_workflow_task`. Guessing from the display name returns an empty meta document, indistinguishable from "no such app": `workato_event_streams` and `event_streams` both resolve to nothing. Only the list of NAMES is fixed in the tool; title, aliases, categories and connection_required are read live from `/integrations/meta` on every call, so a rename shows up immediately and no stale copy is shipped. Verified live: "event stream", "pub/sub", "HTTP", "scheduler", "python", "approval", "lookup table" and "csv" each resolve to exactly one right adapter.
- **`workato_pick_list`**: resolve a DYNAMIC pick list against a real connection. `workato_adapter_meta` returns a static select's values inline, but when a field's `pick_list` is a string the values are not in the meta document at all: they are the customer's own Salesforce objects, NetSuite record types, Slack channels, fetched per connection. This was the last thing standing between "the agent knows the field" and "the agent can fill the field". Found by capturing the editor: `POST /connections/<id>/pick_list.json`, whose body is the field definition itself. Verified live: salesforce `all_sobjects` answers with 2567 pairs, and the parameterised `sobject_field_values_list` answers Hot/Warm/Cold for Account.Rating. Two traps carried into the tool: the response is label-FIRST like every other Workato list, and a parameterised list needs its params EVALUATED, because the field shows them as formulas (the value appears wrapped in quotes) and the quoted form fails with `bad URI (is not URI?)`. Quotes copied by mistake are stripped and reported.
- **No connection is a stop-and-ask, not a workaround.** These tools deliberately cannot create a connection: it means handing over the customer's credentials. `workato_apps_list` and the skill now say to raise it before writing the step, because a step needs its provider's `account_id` in the recipe `config` and that id does not exist until the connection does. An app with no `connection` source, or one whose `authorization_status` is not `success` (`connection_lost` reads as working right up until the recipe runs), is a blocker; a `builtin` with `connection_required: false` is not.
- `dynamicPickListSelection` is documented in `code-tree.md`: a field fed by a dynamic pick list is written twice, in `input` and in `dynamicPickListSelection` under the same name. Writing only `input` saves cleanly and leaves the editor showing an empty picker.
- `skills/workato-recipes/discovering-connectors.md`: the ladder from "the recipe should send an email" to a step that works, with no example to copy — finding the adapter name, listing operations, reading an operation's real field surface, and what `connection_required` means for the recipe `config`.

### Fixed

- **`workato_adapter_meta` no longer drops the parts of a field that decide whether the step works.** The slim view kept `control_type: "select"` but threw away the values behind it. Workato stores pick lists label-first, so `email_type` accepts `"html"` and not the `"HTML"` the UI shows — and takes the wrong string silently. Fields now carry `options` (value and label), `default`, `properties` for the item fields of an object or array, and `toggle_field` for the alternative form of a field that accepts either shape. `field_grep` searches nested names too. Found by taking a connector this workspace had never used and checking what an agent would actually have written.
- `workato_adapter_meta` returns the adapter's own `title`, `aliases` and `categories`, which is what confirms a guessed name landed on the right app, and `connection_required` — false means the connector needs no connection at all and its `config` entry carries no `account_id`. Verified against a live recipe whose config holds `email` without one beside `salesforce` with one.

### Fixed

- **`out_file` wrote a truncated document and reported it as whole.** On `workato_api_request` the native-server asked for the body with `max_bytes: 200_000`, which is exactly where the extension clamps, so a larger response reached disk cut short under a `bytes_written` count that read as complete. `workato_adapter_meta(out_file)` was worse: raw mode caps at 20k chars and its own note tells the caller to use `out_file`, which then wrote the same 20k. Both now signal "no cap" explicitly, and the writer adds an INCOMPLETE warning if a truncated body ever reaches it anyway. Found while pulling a 681 KB recipe.

### Changed

- `workato_recipe_step_search` requires a step `keyword` and skips `keyword: "application"`, because a recipe's `config` entries carry `provider` too and are connection bindings, not steps. Disabled steps come back with `skip: true` rather than being passed off as live examples.
- `stripConnectionSecrets` takes an opt-in key allowlist. A connection's `url` can embed credentials, which is why it is denied by default; a recipe step's `url` is the endpoint being called and the most useful line of an HTTP example. Step search opts `url` / `uri` / `path` / `endpoint` back in and redacts any credentials left in the userinfo part.
- `skills/workato-recipes/code-tree.md` states the general rule for `account_id` in `config` (`connection_required` on the adapter) instead of a fixed list of system providers, which had omitted `email`.

## bridge 1.4.2 · shared 1.1.2 (2026-08-26)

### Changed

- **The merged-row check is a warning, not a refusal.** Smoke-testing 1.4.1 against a live page disproved the assumption behind it: two full-width text widgets moved onto one row do not overlap. The renderer stacks them (`top: 0px` then `top: 32px`), the container keeps its height, and the container after it keeps its own `top`. Refusing that save blocked a layout that works, so the check now warns that an overflowing row will stack rather than sit side by side, and lets the save through. The refusal that stays is the row COLLAPSE, which is the shape that actually broke a live form.

## bridge 1.4.1 · shared 1.1.1 (2026-08-26)

### Fixed

- **`workato_lcap_page_save` no longer refuses ordinary side-by-side layout.** The row-merge guard judged the fact that widgets moved onto one row, so it blocked a normal edit: the live forms carry three 4-wide fields in a row. It now judges the merged row's width and refuses only when the widths sum past the 12 column grid, which is when the widgets actually overlap and the layout's height collapses. The message names the column count. Found by smoke-testing the family against a live page, where the guard rejected a page that rendered correctly.
- **The row-collapse guard had stopped firing.** Widening the internal placement map from a row number to `{row, width}` left the collapse check comparing objects, so `Math.max` produced `NaN` and the deleted-divider regression passed silently. A broken guard looks exactly like a working one until something real breaks; the existing regression test caught it.

## bridge 1.4.0 · shared 1.1.0 (2026-08-26)

### Added

- **Workflow App (LCAP) page tools.** `workato_lcap_apps_list`, `workato_lcap_page_get` (widget index by default, `view:"full"` or `out_file` for the whole tree), `workato_lcap_page_save`, `workato_lcap_page_validate`, `workato_lcap_widget_patch`, `workato_lcap_page_create`, `workato_lcap_page_delete`. A page is a JSON tree with no partial update, and every failure mode in it is silent, so the save path carries the guards: it refuses while the page's builder is open (the builder's own Save overwrites an API write), refuses a widget id disappearing, refuses a layout whose row extent collapses (the failure that leaves later containers with no computed `top`, stacked at 0, with valid JSON and no error anywhere), refuses an unparseable `_dp` payload, validates `visible` expressions against the opcode table and per-opcode arity, and probes the rendered page afterwards. `workato_lcap_widget_patch` is the safe subset: presentation props only, with `id`, `handlers`, `appFunctionOptions`, `visible` and `layout` refused.
- `workato_api_request`: raw authenticated call against the Workato app host under the user's session, for endpoints no dedicated tool covers yet. Same-origin paths only, CSRF attached automatically and never echoed back, `allow_writes` required for anything other than GET or HEAD, large responses to `out_file`.
- `workato_adapter_meta`: read an adapter's real trigger and action definitions from `/integrations/meta`. Returns an operation index by default; field lists arrive with `operation` or `field_grep`. This is the authority on field names, and it replaces guess-save-pull-check cycles.
- `workato_recipe_save_with_dependents`: stop the dependent recipes, save the callee, restore each dependent to the state it was in. Refuses to run blind: Workato exposes only a dependent _count_, and only as a stop-time error, so the call needs `dependent_recipe_ids` or `scan_folder_id` rather than reporting "could not look" as "there are none".
- `workato_callable_schema_set` and `workato_caller_bind`: write the four coupled artefacts of a callable recipe in one call, and bind a caller to it. The schema setter migrates values found flat on `return_result.input` under the `result` wrapper, which is the shape that produces a silent `result: null` in every caller.
- `workato_datapill`: build a datapill reference in any of the three dialects (recipe step, page widget, page variable), interpolated or formula mode, compact by construction.
- `workato_lookup_table_row_upsert`: update by key column or create, refusing on multiple matches instead of picking one.
- `skills/workato-recipes/workflow-apps.md`: the Workflow App page format, confirmed against a live page rather than inferred, including the full conditional-`visible` opcode table, the handler shapes, and the app-function trigger markers.

### Changed

- `run_suiteql` and `run_query` are read-only in `workato_call_action`, so a schema probe no longer needs `allow_writes: true`.
- A save now refuses a `_dp('...')` payload that is not parseable JSON. Compaction already fixed the spacing case; a corrupt payload used to pass through and resolve to nothing.
- py_eval code is compiled and linted before it is pushed, on both `workato_recipe_set_py_eval_code` and full-tree saves. Without python on PATH the response says the syntax was not verified rather than implying a pass. Names that shadow a declared `code_input` key are warned about.
- `Tab not found` now names the Chrome profile as a likely cause, and a Workato 404 says it can mean the wrong workspace or environment for that tab rather than a missing object.
- `workato_job_trace`'s description states that the untruncated read is `detail:"full"` together with `lines:[N]`, and that there is no `step` parameter.

### Fixed

- `workato_adapter_meta`'s `out_file` was declared in the schema but not implemented on the bridge side, so it silently did nothing.

## bridge 1.3.12 (2026-08-18)

### Added

- **Bridge self-update.** The running bridge polls the npm registry every 4 hours (same-major versions only) and flags newer releases; the `run_host` wrappers apply the pending install via `apply-update.cjs` before the next host launch, when nothing locks the package directory. Once an update is pending and the MCP surface has been idle for 10 minutes, the host restarts itself so the extension's reconnect respawns it on the new version, with no user action. Failed installs back off and give up after 3 attempts (see `update.log` in the bridge state directory); a running host never blocks on the updater.

## bridge 1.3.11 · shared 1.0.10 (2026-08-18)

### Added

- `workato_copy_recipe`: clone a recipe into any folder (`POST /recipes/<id>/copy.json`); returns the new recipe id. A timed-out copy is verified against the destination folder's recipe list instead of being retried blind.
- `workato_delete_recipe`: permanently delete a recipe (`DELETE /recipes/<id>.json`). Pre-reads the recipe, fails fast when it does not exist, and refuses a running recipe until it is stopped; a timed-out delete is verified via the recipe 404ing.

## bridge 1.3.10 · shared 1.0.9 — 2026-08-05

### Fixed

- **Silent input strip is no longer silent.** Every `workato_ui_save_recipe_code` save (and so every `workato_recipe_*` mutator) reads the tree back and compares it with what was sent. When Workato accepts a save but drops dynamic input keys the step has no `extended_input_schema` for — `py_eval` `code_input.data`, `call_recipe` `parameters`, `update_object` custom fields, data-table columns, `declare_variable` `variables` — the tool now fails with `save_status: "persisted_incomplete"` and names the dropped paths instead of reporting a clean save of empty data. `verify_readback: false` opts out.
- **Datapills survive `json.dumps` spacing.** Workato matches `#{_dp('<json>')}` byte-for-byte, so a pill payload with spaces after `:` / `,` saved fine and then resolved to nothing. Pill payloads are now re-serialized compactly before the save; the response reports `datapills_normalized`.
- **A recipe that was already stopped no longer stays down quietly.** `restart_if_running` only ever restored what the save itself stopped. The response now carries `was_running` and says out loud when the recipe is left stopped; the new `ensure_running` flag starts it regardless of the state it was in.
- **`chrome_javascript` no longer reports finished work as a failure.** The default timeout went from 15 s to 60 s (the 16 s ceiling cut off page scripts whose fetches then landed anyway), and a timeout response now warns that the script was not cancelled and that a blind retry can execute it twice.
- **Retrying a save whose response timed out no longer duplicates versions.** A version-drift check now compares the stored tree with the one being written and returns `save_status: "already_applied"` when the earlier attempt had in fact landed, instead of a false `expected_base_version_no` conflict.
- **The `workato_recipe_*` mutators no longer swallow the save's own report.** Their summary now carries `save_status`, `was_running`, `restarted` / `restart_error`, `verification_error`, `value_mismatches`, and `datapills_normalized`, and calls out a recipe left stopped, a failed restart, or an unverified readback on the first line — previously all of it was flattened into a clean-looking "updated recipe N". They also accept `verify_readback`, so a mutator caller has the same opt-out the save tool gives.
- **A save that landed without a readable `version_no` says "version unknown"** instead of printing the literal word `undefined`. The payload carries `version_no_unknown: true`, and the timeout path re-probes the status once before giving up on the number. That path also reuses the readback it already fetched rather than requesting the same tree twice.

### Other

- Documentation overhaul: rewritten README, full tool reference, architecture and troubleshooting guides, security policy, contribution guide, and CI.
- Upstream leftovers removed from the tree (parent-project READMEs, translated docs, prebuilt release archive, scratch files). Attribution retained via `LICENSE.upstream`.

## bridge 1.3.9 · shared 1.0.8 — 2026-07-23

### Added

- `workato_repeat_job` — re-run one or more jobs by master job id.

## bridge 1.3.8 · shared 1.0.7 — 2026-07-15

### Added

- Project and folder management: `workato_list_folders`, `workato_create_folder`, `workato_update_folder`, `workato_delete_folder`, `workato_move_recipe`, `workato_create_project`, `workato_update_project`.

### Changed

- The extension now builds to `dist/` instead of WXT's default `.output/`, so "Load unpacked" works without hunting for a hidden folder on macOS.

## bridge 1.3.7 · shared 1.0.6 — 2026-07-14

### Added

- `workato_recipe_status` — cheap live-state read for post-write verification.
- `workato_recipe_version_diff` — changed steps only, between any two saved versions.
- `workato_ui_save_recipe_code` gained `restart_if_running` (atomic stop → save → verify → restart), `comment`, and `expected_base_version_no` (optimistic locking).
- `workato_job_trace` gained `lines`, `line_range`, and `detail: "full"` for exact per-step payloads.
- `workato_search_connections` gained a `provider` filter.
- `get_windows_and_tabs` gained a `filter` substring parameter.
- Configurable `timeout_ms` on `pull_recipe`, `list_jobs`, `job_trace`, and `version_diff`.

### Changed

- Unified tab resolution across every Workato tool family: explicit `tabId` → pinned session tab → Workato tab in window → any Workato app tab. Never the focused tab.
- Reads auto-retry once on a 30 s timeout and report `retried: true`; long calls are excluded so the bridge's 120 s ceiling isn't blown.
- `workato_list_jobs` returns partial results with `partial: true`, `scanned_through`, and `next_cursor` instead of dying mid-pagination.
- Nested step editing: `set_step_input` and `map_datapill` accept `as` anchors and dotted paths, search nested blocks recursively, and support current-item pills.
- `workato_job_trace` strips `output_schema` / `extended_*_schema` noise from summaries.

### Fixed

- Writes that time out are now verified by re-reading state (`save_status: "succeeded_after_timeout"`) instead of being reported as failures or blindly retried.

## bridge 1.3.6 · shared 1.0.5 — 2026-06-11

### Added

- `workato_set_version_comment` — annotate a specific recipe version.

## bridge 1.3.5 — 2026-06-05

### Added

- Recipe control tools: `workato_rename_recipe`, `workato_start_recipe`, `workato_stop_recipe`.

## bridge 1.3.4 · shared 1.0.3 — 2026-06-04

### Fixed

- Workato calls are pinned to the selected tab, ending the focus-drift bug where a call could land in an unrelated page.

## bridge 1.3.3 — 2026-05-29

### Fixed

- Shell scripts are forced to LF line endings so the bridge runs on macOS and Linux after an npm install from a Windows-authored publish.

## bridge 1.3.2 · shared 1.0.2 — 2026-05-26

### Changed

- `workato_run_query` timeout raised to 90 s with proper abort handling and a configurable `timeout_ms`.

## bridge 1.3.1 — 2026-05-23

### Added

- WebSocket-based Chrome profile aggregation with dynamic context switching (`workato_list_profiles`, `workato_switch_profile`).
- Theme-adaptive extension popup.

### Fixed

- Fastify SSE and streamable-HTTP `/mcp` routes hung without `reply.hijack`.
- Multi-profile bridge stability.

## Workato tool families — 2026-05-11 → 2026-05-21

The initial fork work, before npm publishing began.

### Added

- **Recipes and jobs** — `workato_pull_recipe`, `workato_job_trace`.
- **Discovery** — `workato_search_recipes`, `workato_search_connections`, `workato_get_connection` (secrets stripped on every path), `workato_list_jobs`.
- **Connector execution** — `workato_run_query` (SOQL / SuiteQL / SQL through any connection) and `workato_call_action`, the universal action runner behind a write-safety gate that refuses non-read-shaped actions unless `allow_writes: true`.
- **Recipe editor automation** — the 11-tool `workato_ui_*` family, including `workato_ui_create_recipe` and `workato_ui_save_recipe_code`.
- **Code-side mutators** — `workato_recipe_add_step`, `set_step_input`, `map_datapill`, then the universal set: `set_input_path`, `delete_input_path`, `set_py_eval_code`, `set_extended_schema`.
- **Lookup tables** — 11-tool CRUD family including `workato_lookup_table_import_csv` with `csv_path` streaming through the bridge.
- **Data tables** — 12-tool CRUD family for the newer relational data tables.
- **Session** — `workato_whoami`.
- **File round-trip** — `out_file` / `code_path` so large recipes never enter the model's context.
- **`workato_pull_recipe` views** — `compact`, `outline`, `step`, and `full`, with datapill shortening and field queries.
- **`workato-recipes` skill** — recipe code-tree schemas and the complete Workato formula reference, published through this repo's Claude Code marketplace manifest.

### Fixed

- CSRF token is read from the `XSRF-TOKEN-V2` cookie, since editor pages carry no meta tag.
- Non-app Workato subdomains are ignored when resolving the session tab.

## Fork point — 2026-05-11

Forked from [hangwin/mcp-chrome](https://github.com/hangwin/mcp-chrome) at its MIT-licensed state, keeping the extension shell, native-messaging bridge, MCP transports, and browser-automation tools. See [LICENSE.upstream](LICENSE.upstream).
