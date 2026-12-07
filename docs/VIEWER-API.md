# Viewer API (v1)

Local HTTP and WebSocket API for watching tabs held by AI agents across every connected Chrome profile, and (in phase 2) viewing frames and taking over input.

- **Phase 1 (built):** agent identity headers, bearer token file, and `GET /view/tabs`.
- **Phase 2 (not built yet):** `WS /view/stream` and human input takeover.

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
  - `holder`: `{ "kind": "agent" | "person", "since": "<ISO 8601>" }`. In phase 1 `holder.kind` is always `"agent"` and `holder.since` matches `since`.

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

## `WS /view/stream?profile=<p>&tab_id=<n>[&max_width=<n>][&max_height=<n>][&quality=<n>]` (not built yet, phase 2)

Planned for phase 2. Streams live screencast frames for a single tab and accepts input events while a person holds control. Any number of viewers may watch the same tab concurrently.

Authentication and origin rules match `/view/tabs`: `Authorization: Bearer <token>` header is required, and any `Origin` header is refused before upgrade.

Query parameters:

- `profile` (required): Chrome profile name.
- `tab_id` (required): Chrome tab ID.
- `max_width` (optional, default `1280`): maximum frame width in pixels, passed to `Page.startScreencast`.
- `max_height` (optional, default `800`): maximum frame height in pixels, passed to `Page.startScreencast`.
- `quality` (optional, default `60`, range `1` to `100`): JPEG compression quality, passed to `Page.startScreencast`.

### Server to client messages (not built yet)

- `{ "type": "frame", "data": "<base64 jpeg>", "width": 1280, "height": 800, "device_scale": 1, "viewport_width": 1280, "viewport_height": 800, "page_scale_factor": 1, "offset_top": 0, "ts": 1733591100000 }`
  - `width` and `height` are the encoded JPEG image dimensions (which may be scaled down via `max_width` and `max_height`).
  - `viewport_width` and `viewport_height` are the page viewport dimensions in CSS pixels (from the screencast metadata `deviceWidth` and `deviceHeight`), alongside `page_scale_factor` and `offset_top`.
- `{ "type": "meta", "url": "https://example.com/", "title": "Example" }`
- `{ "type": "control", "holder": "agent" | "person" }`
- `{ "type": "error", "code": "no_tab" | "no_profile" | "not_painting" | "debugger_unavailable" | "held_by_other_viewer" | "tab_closed" | "profile_gone", "message": "..." }`
  - `held_by_other_viewer`: returned if `take` is sent while another viewer already holds control; leaves current control unchanged.
  - `tab_closed`: sent if the watched tab closes mid-stream, followed by closing the WebSocket.
  - `profile_gone`: sent if the Chrome profile disconnects mid-stream, followed by closing the WebSocket.

Frames will come from CDP `Page.startScreencast` through the extension's shared debugger session manager under its own owner tag, so agent tool calls continue working. Screencast stops when the WebSocket closes.

### Client to server messages (not built yet)

- `{ "type": "ack", "ts": 1733591100000 }` (the server waits for frame acks before sending further frames)
- `{ "type": "take" }`: request human takeover of the tab (returns `held_by_other_viewer` if another viewer already holds it)
- `{ "type": "release" }`: hand control back to the agent
- Input events mirror CDP (`Input.dispatchMouseEvent`, `Input.dispatchKeyEvent`, `Input.insertText`), accepted only while `holder` is `"person"`. `x` and `y` are CSS pixels of the viewport (`viewport_width`, `viewport_height`), not the scaled JPEG `width` and `height`. `modifiers` is the CDP bit mask (`Alt = 1`, `Ctrl = 2`, `Meta = 4`, `Shift = 8`):
  - `mouse`: `{ "type": "mouse", "event": "down" | "up" | "move", "x": 420, "y": 310, "button": "left" | "middle" | "right" | "none", "click_count": 1, "modifiers": 0 }`
  - `wheel`: `{ "type": "wheel", "x": 420, "y": 310, "delta_x": 0, "delta_y": 120, "modifiers": 0 }`
  - `key`: `{ "type": "key", "event": "down" | "up", "key": "Enter", "code": "Enter", "text"?: "\r", "key_code": 13, "modifiers": 0 }`
  - `text`: `{ "type": "text", "text": "123456" }` (pastes a string such as a 2FA code via `Input.insertText`)

## Takeover (not built yet, phase 2)

Planned for phase 2. While a person holds control of a tab (`holder.kind === "person"`):

- Acting agent calls on that tab (clicks, typing, navigation, `chrome_javascript`, function runs) are refused with `held_by_person` (`"a person has control of this tab; retry later"`).
- Read calls (screenshots, snapshots, page reads) remain allowed.
- Control returns to the agent on `{ "type": "release" }`, when the viewer WebSocket closes, or after 10 minutes without input.
