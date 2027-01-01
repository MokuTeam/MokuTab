# Viewer API (v1)

Local HTTP and WebSocket API for watching tabs held by AI agents across every connected Chrome profile, viewing frames, and taking over input.

- **Phase 1 (built):** agent identity headers, bearer token file, and `GET /view/tabs`.
- **Phase 2 (built):** `WS /view/stream` and human input takeover.
- **A turn (built, off by default):** `WS /view/turn`, one tab for a person alone, for example for a sign-in from a phone. `MOKUTAB_VIEW_TURN=1` turns it on.

## Agent identity

An MCP client may send two headers on its MCP requests (`/mcp` or `/sse`), both opaque identifiers of the agent process:

- `X-MokuTab-Agent-Pane`: opaque terminal or pane identifier (for example `w1:p3`).
- `X-MokuTab-Agent-Session`: opaque agent session identifier (for example `0b6f0c1e-0000-4000-8000-000000000000`).

The bridge reads both headers when an MCP session is created, trims whitespace, and stamps them together with `mcp_session_started` onto every tab lease (`chrome_lease_tab`) and opened tab (`opened_tab_ids`) created by that MCP session.

- Missing, empty, over 200 characters, or containing non-printable ASCII characters: stored as `null`.
- Existing MCP tool responses (`chrome_list_profiles`, `chrome_lease_tab`, `chrome_session_tabs`, `chrome_bridge_info`) do not change.
- Identity headers are routing metadata for a viewer, not authentication: any local process on the machine can send any header value.

### Registering Claude Code

Claude Code expands `${VAR}` in header values when it connects. Register with single quotes so the shell does not expand variables at registration time:

```bash
claude mcp add --transport http -s user mokutab http://127.0.0.1:12306/mcp --header 'X-MokuTab-Agent-Pane: ${MY_PANE_ID:-}' --header 'X-MokuTab-Agent-Session: ${MY_SESSION_ID:-}'
```

`mokutab-bridge doctor` prints a note (not a failure) when a Claude Code `mokutab` registration omits `X-MokuTab-Agent-Pane`.

### Stdio proxy (`mokutab-stdio`)

When using the stdio proxy, set `MOKUTAB_AGENT_PANE` and `MOKUTAB_AGENT_SESSION` in the proxy's environment. It forwards non-empty valid values as `X-MokuTab-Agent-Pane` and `X-MokuTab-Agent-Session` on its upstream Streamable HTTP transport and preserves them across upstream session rebuilds.

## Access and token

On every start, after the HTTP server begins listening, the bridge generates 32 random bytes (64 lowercase hex characters) and writes them atomically (temp file with mode `0600` renamed into place) to `<data dir>/view-token`:

| OS      | Default token path                  |
| ------- | ----------------------------------- |
| Linux   | `~/.mokutab/view-token`             |
| macOS   | `~/.mokutab/view-token`             |
| Windows | `%USERPROFILE%\.mokutab\view-token` |

If `MOKUTAB_DATA_DIR` is set, the token lives at `$MOKUTAB_DATA_DIR/view-token`. Otherwise `<data dir>` is `~/.mokutab` (`%USERPROFILE%\.mokutab` on Windows) on every OS, or `~/.workatomcp` on a 1.x install that never moved.

- Every `/view/*` request must present `Authorization: Bearer <token>`. Missing, malformed, or wrong tokens receive `401 Unauthorized` with the same response body (`{ "error": "unauthorized" }`). Tokens are compared with `crypto.timingSafeEqual`. Because the bridge generates a new token on every start, a client should re-read the token file after a `401` and retry.
- If the bridge fails to write `view-token` on start, when it can, the bridge removes a stale `view-token` it could not replace (a read-only data dir keeps the old one) and logs one line to stderr without the token; every `/view/*` request returns `401`.
- The token is never logged and never included in a URL, tool result, or error message. `/file` refuses requests targeting `view-token` or its temporary write files.
- Every `/view/*` route refuses any request carrying an `Origin` header (`403 Forbidden`) before authentication and CORS, on top of the bridge's `Host` header check (`127.0.0.1:<port>` or `localhost:<port>`). Only local non-browser clients (such as a local dashboard server or CLI) can call `/view/*`.
- `/view/*` requests do not count as bridge MCP activity, so viewer polling does not block idle bridge updates.

### Limits

The bearer token and `Origin` refusal keep web pages and DNS rebinding out of `/view/*`, and mode `0600` restricts the token file to the current OS user. They do **not** keep out local processes of other OS users on the same machine, because `/mcp` itself needs no token, nor are they a boundary against agents running as the same OS user, which can already read the token file and drive any tab through MCP tools.

## `GET /view/tabs[?pane=<id>][&session=<id>]`

Phase 1 (built). Returns all active leased and opened tabs from open MCP sessions across every connected Chrome profile in a single response.

Query parameters (optional, exact match):

- `pane`: return only tabs whose `pane` equals `<id>`.
- `session`: return only tabs whose `session` equals `<id>`.
- Passing an empty value (`?pane=`) or repeating a parameter (`?pane=a&pane=b`) returns `400 Bad Request` with `{ "error": "bad filter" }`.

### Response example

```json
{
  "version": 1,
  "tabs": [
    {
      "pane": "w1:p3",
      "session": "0b6f0c1e-0000-4000-8000-000000000000",
      "mcp_session_started": "2026-12-07T17:00:00.000Z",
      "profile": "work",
      "tab_id": 123,
      "window_id": 45,
      "url": "https://example.com/",
      "title": "Example",
      "kind": "lease",
      "since": "2026-12-07T17:05:00.000Z",
      "holder": {
        "kind": "agent",
        "since": "2026-12-07T17:05:00.000Z"
      }
    }
  ]
}
```

### Fields

- `version`: contract version (`1`).
- `tabs`: array of active tab entries:
  - `pane`: `X-MokuTab-Agent-Pane` of the holding MCP session, or `null`.
  - `session`: `X-MokuTab-Agent-Session` of the holding MCP session, or `null`.
  - `mcp_session_started`: ISO 8601 timestamp when that MCP session started. Distinguishes reused pane ids across sequential sessions.
  - `profile`: Chrome profile name (e.g. `"work"`).
  - `tab_id`: Chrome tab ID.
  - `window_id`: Chrome window ID, or `null` if unavailable.
  - `url`, `title`: live URL and title from the connected profile, or `null` if unavailable.
  - `kind`: `"lease"` (created by `chrome_lease_tab`) or `"opened"` (tracked from `opened_tab_ids`).
  - `since`: ISO 8601 timestamp when the lease or tracked tab entry was created; restarts when a reconnecting session reclaims the lease or tab (never earlier than `mcp_session_started`).
  - `holder`: `{ "kind": "agent" | "person", "since": "<ISO 8601>" }`. While a person holds control in `/view/stream`, `holder.kind` is `"person"` and `holder.since` is the time `take` was granted; otherwise `holder.kind` is `"agent"` and `holder.since` matches `since`.

Tabs belonging to MCP sessions that have closed or entered their close grace period are omitted. When a connected profile answers, any leased or opened tab missing from its live tab list is omitted as gone; only a profile that is disconnected or does not answer within 3 s keeps its tabs with `url: null` and `title: null`.

### Polling

Each `GET /view/tabs` request issues at most one `get_windows_and_tabs` query per connected profile with matching tabs, coalesced across concurrent requests (single-flight) and cached for 2 s. A profile that does not answer within 3 s yields `url: null` and `title: null` for its tabs. Polling every 5 s while a viewer page is open is fine for v1 and does not count as bridge activity. A change counter for long-polling can be added later without breaking v1.

### Client examples

```bash
DATA_DIR="${MOKUTAB_DATA_DIR:-$( [ -d ~/.mokutab ] || [ ! -d ~/.workatomcp ] && echo ~/.mokutab || echo ~/.workatomcp )}"
TOKEN=$(cat "$DATA_DIR/view-token")
curl -s -H "Authorization: Bearer $TOKEN" "http://127.0.0.1:12306/view/tabs"
```

```js
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function resolveDataDir() {
  if (process.env.MOKUTAB_DATA_DIR?.trim())
    return path.resolve(process.env.MOKUTAB_DATA_DIR.trim());
  const current = path.join(os.homedir(), '.mokutab');
  const legacy = path.join(os.homedir(), '.workatomcp');
  return !fs.existsSync(current) && fs.existsSync(legacy) ? legacy : current;
}

const token = fs.readFileSync(path.join(resolveDataDir(), 'view-token'), 'utf8').trim();
const res = await fetch('http://127.0.0.1:12306/view/tabs?pane=w1:p3', {
  headers: { Authorization: `Bearer ${token}` },
});
const data = await res.json();
```

## `WS /view/stream?profile=<p>&tab_id=<n>[&max_width=<n>][&max_height=<n>][&quality=<n>]`

Phase 2 (built). Streams live frames for a single tab and accepts input events while a person holds control. Any number of viewers (up to the bridge limit) may watch the same tab concurrently; one shared capture runs per watched tab.

Authentication, origin, and query checks run before the WebSocket upgrade:

- Any `Origin` header receives `403 Forbidden` (no socket).
- Missing or invalid `Authorization: Bearer <token>` receives `401 Unauthorized` (no socket).
- Missing or invalid query parameters receive `400 Bad Request` (no socket).
- Maximum concurrent streams per bridge is `8`. A 9th viewer receives `{ "type": "error", "code": "too_many_streams", "message": "..." }` and the socket closes.

Query parameters:

- `profile` (required): non-empty Chrome profile name.
- `tab_id` (required): Chrome tab ID (non-negative integer).
- `max_width` (optional, default `1280`, range `100` to `3840`): upper bound on frame width in pixels for the shared capture.
- `max_height` (optional, default `800`, range `100` to `3840`): upper bound on frame height in pixels for the shared capture.
- `quality` (optional, default `60`, range `1` to `100`): JPEG compression quality.

The extension runs one shared capture per watched tab. `max_width`, `max_height`, and `quality` act as an upper bound: when multiple viewers watch the same tab, frames fit the largest `max_width x max_height` (and highest `quality`) among active viewers with no separate per-viewer transcoding tiers.

### Visible vs. hidden tab capture

The extension attaches to the watched tab through its shared debugger session manager under its own owner tag (`"viewer"`), so agent tool calls on the tab continue working and the tag detaches only when the last viewer leaves. Watching a tab **never activates a tab, focuses a window, or moves a tab**; once a person takes control, sending a `mouse` `down` (`Input.dispatchMouseEvent` `mousePressed`) can cause Chromium itself to focus the hosting browser window and bring the agent window to the front on a desktop (without activating a background tab or moving any tab).

- **Visible tab (`document.visibilityState === "visible"`):** `Page.startScreencast` (`format: "jpeg"`, `quality`, `maxWidth`, `maxHeight`), capped at **10 fps** per tab by forwarding at most one screencast frame every `100 ms` (keeping only the newest frame when Chrome delivers faster bursts, while acking every frame in `100 ms` batches). Frames carry `"source": "screencast"`.
- **Hidden tab (background tab, occluded window, or minimized window):** Chrome suspends screencast frames on hidden tabs, so `Page.startScreencast` is stopped and the extension polls `Page.captureScreenshot` clipped to the viewport and scaled to fit `max_width x max_height` (accounting for device pixel ratio) on a fixed timer at **2 fps** (`500 ms`) while watching and **5 fps** (`200 ms`) while held by a person. Any screencast frames or `Page.screencastVisibilityChanged` events triggered transiently by screenshot capture are ignored while polling. Frames carry `"source": "screenshot"`.
- Visibility transitions switch from screencast to screenshot polling on `Page.screencastVisibilityChanged` (`visible: false`) or `tabs.onActivated`, and return to screencast only when the tab itself becomes visible (`tabs.onActivated` or active/non-minimized/`document.visibilityState` checks before each poll tick). On a silent visible page, the stalled-screencast probe backs off (`1.5 s`, `3 s`, `6 s`, staying below the `10 s` `not_painting` window): it takes one `Page.captureScreenshot` and waits up to `500 ms` for the triggered screencast frame. On a static page where Chrome triggers that frame (or consecutive screenshot hashes match), nothing goes to viewers and an internal extension-to-bridge heartbeat resets `not_painting`; if no screencast frame arrives and content changed, it forwards the screenshot and restarts `Page.startScreencast`; if the screenshot fails, nothing is reset and `not_painting` fires after `10 s`.
- The newest frame per tab is cached on the bridge, so a viewer joining a static tab receives the latest frame right away.

### Server to client messages

- `{ "type": "frame", "format": "jpeg", "data": "<base64 jpeg>", "width": 1280, "height": 800, "device_scale": 1, "viewport_width": 1280, "viewport_height": 800, "page_scale_factor": 1, "offset_top": 0, "ts": 1733591100000, "source": "screencast" }`
  - `width` and `height` are the encoded JPEG image dimensions (scaled down to fit the shared `max_width` and `max_height`).
  - `viewport_width` and `viewport_height` are the page viewport dimensions in CSS pixels (from `Page.screencastFrame` metadata or `Page.getLayoutMetrics`), alongside `page_scale_factor` and `offset_top`.
  - `source`: `"screencast"` when captured from `Page.startScreencast`, `"screenshot"` when polled via `Page.captureScreenshot` on a hidden tab.
- `{ "type": "meta", "url": "https://example.com/", "title": "Example", "width": 1280, "height": 800 }` (sent on start, with `width` and `height` included when initial viewport dimensions are known, and whenever URL or title changes).
- `{ "type": "control", "holder": "agent" }` or `{ "type": "control", "holder": "person", "since": "<ISO 8601>" }` (sent on attach and broadcast to every viewer of the tab on `take`, `release`, disconnect, or idle timeout).
- `{ "type": "error", "code": "no_tab" | "no_profile" | "not_painting" | "debugger_unavailable" | "held_by_other_viewer" | "not_holder" | "too_many_streams" | "tab_closed" | "profile_gone" | "input_failed" | "bad_message" | "invalid_input", "message": "..." }`
  - `no_tab`: returned when `tab_id` does not exist when starting the stream, followed by closing the WebSocket.
  - `no_profile`: returned when `profile` is not connected at connect time, followed by closing the WebSocket.
  - `debugger_unavailable`: returned if attaching Chrome's debugger fails (for example the page is restricted like `chrome://`) or if the debugger detaches mid-stream, followed by closing the WebSocket.
  - `held_by_other_viewer`: returned if `take` is sent while another viewer already holds control; leaves current control unchanged.
  - `not_holder`: returned if input (`mouse`, `wheel`, `key`, `text`) is sent by a viewer that does not currently hold control; nothing is sent to the browser.
  - `too_many_streams`: returned when opening a 9th concurrent stream on the bridge, followed by closing the socket.
  - `not_painting`: sent whenever 10 s elapse without a frame from either capture source (on initial attach or mid-stream, unless suppressed after initial paint by a live visible static page confirmed via the backed-off stall probe).
  - `input_failed`: sent with fixed text (never echoing client payload) if delivering a holder's input event to the browser fails.
  - `tab_closed`: sent if the watched tab is closed mid-stream, followed by closing the WebSocket.
  - `profile_gone`: sent if the Chrome profile disconnects or reconnects mid-stream (or disconnects during start), followed by closing the WebSocket.

### Client to server messages

- `{ "type": "ack", "ts": 1733591100000 }` (flow control allows at most 1 unacked frame per viewer; any frames produced before `ack` collapse to the newest frame rather than queueing, and the newest pending frame is sent when `ack` arrives with a matching `ts`; mismatched `ts` acks are ignored).
- `{ "type": "take" }`: request human takeover of the tab (returns `held_by_other_viewer` if another viewer already holds it). Turns on `Emulation.setFocusEmulationEnabled` for the tab so hidden tabs accept keyboard focus and input.
- `{ "type": "release" }`: hand control back to the agent and turn off `Emulation.setFocusEmulationEnabled`.
- Input events mirror CDP (`Input.dispatchMouseEvent`, `Input.dispatchKeyEvent`, `Input.insertText`), accepted only while the sending viewer holds control (`not_holder` otherwise). `x` and `y` are CSS pixels of the viewport (`viewport_width`, `viewport_height`), not the scaled JPEG `width` and `height`. `modifiers` is the CDP bit mask (`Alt = 1`, `Ctrl = 2`, `Meta = 4`, `Shift = 8`). Typed text and key values are never logged, stored, or echoed:
  - `mouse`: `{ "type": "mouse", "event": "down" | "up" | "move", "x": 420, "y": 310, "button": "left" | "middle" | "right" | "none", "click_count": 1, "modifiers": 0 }` (the extension tracks pressed mouse buttons so `mouseMoved` carries the CDP `buttons` bitmask for drags and text selection; note that `mouse` `down` can cause Chromium to focus the hosting browser window on a desktop).
  - `wheel`: `{ "type": "wheel", "x": 420, "y": 310, "delta_x": 0, "delta_y": 120, "modifiers": 0 }`
  - `key`: `{ "type": "key", "event": "down" | "up", "key": "Enter", "code": "Enter", "text"?: "\r", "key_code": 13, "modifiers": 0 }`
  - `text`: `{ "type": "text", "text": "123456" }` (paste route via `Input.insertText`, not for editing shortcuts; use `key` with `modifiers` for shortcuts).

## Takeover

Phase 2 (built). While a person holds control of a tab (`holder.kind === "person"`):

- Acting agent calls targeting that tab (explicit `tabId`, leases, session pins, browser functions, owner set `close`, URL/id-resolved tabless calls, and tabless `chrome_navigate` while the active tab is held) are refused with error code `held_by_person` and message `"a person has control of this tab; retry later"`.
- Calls waiting in a tab's execution queue re-check `held_by_person` right before running; a call already executing when `take` arrives finishes without cancellation.
- Auto-close and session-close cleanup leave held tabs open.
- `chrome_network_capture` with `action: "stop"` stays refused on a held tab because stopping tears down active capture listeners and buffers, mutating capture state.
- Plain `chrome_screenshot` (no `fullPage` or `selector`) captures a hidden held tab over CDP where it is. No screenshot moves a tab.
- Read-only and observe-only calls stay allowed while a tab is held:
  - Every tool declared with `readOnlyHint: true` (for example `chrome_read_page`, `chrome_snapshot`, `chrome_search_page`, `chrome_find_elements`, `get_windows_and_tabs`).
  - `chrome_screenshot` without `fullPage` or `selector` (plain viewport screenshot).
  - `chrome_console` without `url`, `clear`, or `clearAfterRead`.
  - `chrome_get_web_content` without `url`.
  - `chrome_owner_tabs` with `action: "list"`.
  - `chrome_gif_recorder` with `action: "status"`.
- Control returns to the agent on `{ "type": "release" }`, when the holding viewer WebSocket closes, or after 10 minutes without input.

## `WS /view/turn`

Off unless the bridge runs with `MOKUTAB_VIEW_TURN=1` in its environment (the Chrome host wrapper or bridge service, read at its start). Without it the route is not there and answers `404`, as in a bridge that is older than the route.

A person does one step in a tab from another screen: a sign-in, a code, a consent. The client of this socket (a local dashboard server) gets Chrome's debugger for that tab and its pop-ups, from a fixed list of commands. For every tool, list, viewer, capture and recording the tab does not exist meanwhile. A turn lasts as long as the socket.

Token and `Origin` rules are those of every `/view/*` route. Unlike the other routes, an open turn counts as activity: the bridge does not restart for an update in the middle. At most 8 turns at a time; more than one per profile is fine.

All messages are JSON objects.

### Opening

The first message opens the tab:

- `{ "open": "new", "profile": "work" }`: a fresh tab with `about:blank`, without an opener, in the agents window. The HTTP cache and service workers are off in it. Go to the first page with `Page.navigate` once the size is set. The tab is closed at the end; the sign-in stays in the profile.
- `{ "open": "tab", "profile": "work", "tab_id": 123 }`: a tab that an agent has leased, as it stands. The agent gets it back at the end.

The answer is `{ "opened": 123 }`, after at most 30 seconds, or one refusal, after which the socket closes: `{ "error": "<text>", "code": "<code>" }`.

| code            | meaning                                                        |
| --------------- | -------------------------------------------------------------- |
| `bad_request`   | the first message does not open a tab, or none came in 30 s    |
| `no_profile`    | the profile is not connected                                   |
| `not_leased`    | no agent has leased this tab                                   |
| `held`          | a person has the tab already, here or in `/view/stream`        |
| `too_many`      | 8 turns are open                                               |
| `old_extension` | the extension of this profile does not know turns              |
| `failed`        | the extension could not open it, for example no web page in it |

### Commands

`{ "id": 1, "method": "Page.reload", "params": {}, "tab": 124, "session": "<id>", "loader": "<loaderId>" }` is answered with `{ "id": 1, "result": {} }` or `{ "id": 1, "error": "<text>" }`. Without `tab` it goes to the tab that was opened; `session` names a frame of another site. Answers can come in another order. Some commands answer only when a dialog of the page is closed, so set no short time limit.

Allowed are these commands of the [Chrome DevTools Protocol](https://chromedevtools.github.io/devtools-protocol/):

- `Input.dispatchTouchEvent`, `dispatchMouseEvent`, `dispatchKeyEvent`, `insertText`
- `Emulation.*`
- `Page.enable`, `navigate` (only `http` and `https`), `reload`, `stopLoading`, `getFrameTree`, `getLayoutMetrics`, `getNavigationHistory`, `navigateToHistoryEntry`, `captureScreenshot`, `startScreencast`, `stopScreencast`, `screencastFrameAck`, `handleJavaScriptDialog`, `setInterceptFileChooserDialog`
- `Fetch.enable`, `continueRequest`, `continueWithAuth`, `failRequest` (for the sign-in window of HTTP)

and one of MokuTab:

- `Turn.evaluate` with `{ "expression": "...", "frameId": "...", "awaitPromise": false }`: runs a script beside the page, in an isolated world. It shares the document, but no variables with the page. The result is `{ "value": ... }`, a plain JSON value. `frameId` is a frame of the same tab or session, by default its main frame.

**For one page only: `loader`.** The page can leave between the look of the client and its command, and a touch or a password would land on the next site. A command with `loader`, the `loaderId` of the main frame it was made for (from `Page.frameNavigated` or `Page.getFrameTree`), is refused with the error `page_changed` when the main frame of its tab shows another document now, or has started to go to one. Send it with every `Input.*` command and with every `Turn.evaluate` that changes something. A script runs in that document or not at all, so put a secret in with `Turn.evaluate`: an `Input.*` command can already be on its way inside Chrome when the page leaves, which is rare but not impossible. `loader` speaks of the main frame only: a frame inside that changes its page is not noticed. Input with `loader` goes in order: each command waits until Chrome has answered the press or release before it (a second at most), so that a tap cannot end on the next page. Chrome never answers a press when the page leaves in the same instant; MokuTab answers `page_changed` after a second. A refused touch end is sent on as a touch cancel, which clicks nowhere; without it the next touch would be lost. A navigation within the document changes nothing. Without `loader` nothing is checked.

No command of Chrome in this list gives the cookies of the browser or the content of the network. `Turn.evaluate` can read and do what a script of that page could, so the token is worth as much as the signed-in pages: keep it on the machine.

### Events

`{ "event": "Page.frameNavigated", "tab": 123, "session": "<id>", "params": {} }`. Events of the domains `Page`, `Input`, `Fetch` and `Inspector` come through; `Fetch.requestPaused` only with `requestId`, `frameId`, `resourceType` and `url`. MokuTab adds:

| event                | meaning                                                                                                                                                                                                        |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Turn.tabOpened`     | a pop-up `tab` belongs to the turn now, opened by `params.opener`. Set its size and start its screencast. Chrome can come to the front on the computer when it opens                                           |
| `Turn.tabRefused`    | a pop-up could not be made ready and was closed                                                                                                                                                                |
| `Turn.tabClosed`     | a pop-up is gone                                                                                                                                                                                               |
| `Turn.stayed`        | the main frame had started to go to another document and did not arrive (a download, an empty answer, a stop): `params.loaderId` is still there and good again. `Page.frameStoppedLoading` can come much later |
| `Turn.frameAttached` | a frame of another site: use `params.session` for commands in it, `params.frameId` is its frame. The page and `Turn.evaluate` of its parent cannot read it otherwise                                           |
| `Turn.frameDetached` | the frame of `params.session` is gone                                                                                                                                                                          |

The tab acts as a visible and focused one from the start, pop-ups too, although it stays hidden on the computer: MokuTab turns on `Emulation.setFocusEmulationEnabled` itself. Leave it on. Without it a hidden tab gives no screencast frames, leaves touches without an answer, and keeps the size of the turn after the end.

Chrome's window for a passkey is off from the start, in pop-ups too, because it is not in the picture and takes every touch: a request for a passkey stays unanswered, and the page offers another way. For that a pop-up can be loaded a second time when it opens. A passkey window that was open in an agent's tab before the turn stays.

When a page calls another program ("Open in the app"), Chrome takes the debugger away from the tab for a moment. MokuTab takes it up again by itself and repeats the last `Emulation.*`, `Page.startScreencast`, `Page.setInterceptFileChooserDialog` and `Fetch.enable`; commands wait meanwhile. Only the frames of other sites come again, with a new `session`.

### The end

Send `{ "close": true }` or close the socket. With `close` the last message is `{ "ended": "<reason>" }`, sent when the browser is as before; then the socket closes.

| reason           | meaning                                                    |
| ---------------- | ---------------------------------------------------------- |
| `closed`         | the client asked for it                                    |
| `tab_closed`     | the tab was closed in Chrome or by its page                |
| `canceled`       | Cancel on Chrome's debugging bar                           |
| `browser_gone`   | Chrome or the extension is gone; it puts itself back alone |
| `bridge_stopped` | the bridge stops or restarts                               |

The extension ends a turn by itself in each of these cases, also when the bridge is killed, the extension reloads or its worker starts again. A fresh tab and all pop-ups are closed without a question of the page; in an agent's tab size, touch, focus and screencast go back to what they were.

### What others see

- A tool that names the tab gets `held_by_person`; for all other tools it is not there. A tool that is at work in the tab when the turn opens loses it at that moment and gets no result.
- Cookies and storage belong to the profile, not to the tab: a sign-in counts for the whole profile from the moment the site sets its cookie.
- The addresses of a turn stay in Chrome's history like those of any other visit, but `chrome_history` and `chrome_handle_download` do not show them until Chrome is closed.
- `GET /view/tabs` lists a leased tab without its address and title, or not at all.
- Not covered: a script that an agent left in its own tab before the turn stays part of that page. For a password always open a `new` tab.
- Another local program of the same user is no stranger to Chrome's files, as described under [Limits](#limits). It can neither list the open turns nor join one.
