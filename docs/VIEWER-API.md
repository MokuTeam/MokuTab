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

If `MOKUTAB_DATA_DIR` is set, the token lives at `$MOKUTAB_DATA_DIR/view-token`.

- Every `/view/*` request must present `Authorization: Bearer <token>`. Missing, malformed, or wrong tokens receive `401 Unauthorized` with the same response body (`{ "error": "unauthorized" }`). Tokens are compared with `crypto.timingSafeEqual`.
- The token is never logged and never included in a URL, tool result, or error message.
- Every `/view/*` route refuses any request carrying an `Origin` header (`403 Forbidden`) before authentication and CORS, on top of the bridge's `Host` header check (`127.0.0.1:<port>` or `localhost:<port>`). Only local non-browser clients (such as a local dashboard server or CLI) can call `/view/*`.

### Limits

The bearer token keeps web pages and other OS users out. It is not a security boundary between the person running the bridge and agents running as the same OS user, which can already read the token file and drive any tab through the MCP tools.

## `GET /view/tabs[?pane=<id>][&session=<id>]`

Phase 1 (built). Returns all active leased and opened tabs from open MCP sessions across every connected Chrome profile in a single response.

Query parameters (optional, exact match):

- `pane`: return only tabs whose `pane` equals `<id>`.
- `session`: return only tabs whose `session` equals `<id>`.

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
  - `since`: ISO 8601 timestamp when the lease or tracked tab entry was created.
  - `holder`: `{ "kind": "agent" | "person", "since": "<ISO 8601>" }`. In phase 1 `holder.kind` is always `"agent"` and `holder.since` matches `since`.

Tabs belonging to MCP sessions that have closed or entered their close grace period are omitted.

### Client examples

```bash
TOKEN=$(cat ~/.mokutab/view-token)
curl -s -H "Authorization: Bearer $TOKEN" "http://127.0.0.1:12306/view/tabs"
```

```js
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const token = fs.readFileSync(path.join(os.homedir(), '.mokutab', 'view-token'), 'utf8').trim();
const res = await fetch('http://127.0.0.1:12306/view/tabs?pane=w1:p3', {
  headers: { Authorization: `Bearer ${token}` },
});
const data = await res.json();
```

## `WS /view/stream?profile=<p>&tab_id=<n>` (not built yet, phase 2)

Planned for phase 2. Streams live screencast frames for a single tab and accepts input events while a person holds control.

Authentication and origin rules match `/view/tabs`: `Authorization: Bearer <token>` header is required, and any `Origin` header is refused before upgrade.

### Server to client messages (not built yet)

- `{ "type": "frame", "data": "<base64 jpeg>", "width": 1280, "height": 800, "device_scale": 1, "ts": 1733591100000 }`
- `{ "type": "meta", "url": "https://example.com/", "title": "Example" }`
- `{ "type": "control", "holder": "agent" | "person" }`
- `{ "type": "error", "code": "no_tab" | "no_profile" | "not_painting" | "debugger_unavailable", "message": "..." }`

Frames will come from CDP `Page.startScreencast` through the extension's shared debugger session manager under its own owner tag, so agent tool calls continue working. Screencast stops when the WebSocket closes.

### Client to server messages (not built yet)

- `{ "type": "ack", "ts": 1733591100000 }` (the server waits for frame acks before sending further frames)
- `{ "type": "take" }`: request human takeover of the tab
- `{ "type": "release" }`: hand control back to the agent
- `{ "type": "mouse", ... }`: mouse input event, accepted only while `holder` is `"person"`
- `{ "type": "wheel", ... }`: wheel input event, accepted only while `holder` is `"person"`
- `{ "type": "key", ... }`: keyboard event, accepted only while `holder` is `"person"`
- `{ "type": "text", "text": "..." }`: text input event, accepted only while `holder` is `"person"`

## Takeover (not built yet, phase 2)

Planned for phase 2. While a person holds control of a tab (`holder.kind === "person"`):

- Acting agent calls on that tab (clicks, typing, navigation, `chrome_javascript`, function runs) are refused with `held_by_person` (`"a person has control of this tab; retry later"`).
- Read calls (screenshots, snapshots, page reads) remain allowed.
- Control returns to the agent on `{ "type": "release" }`, when the viewer WebSocket closes, or after 10 minutes without input.
