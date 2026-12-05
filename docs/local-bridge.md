# Local agent bridge

The live editor API ([live-editor-api.md](./live-editor-api.md)) is available
inside the browser page. A separate CLI process cannot reach it directly, so the
app can optionally connect to a loopback-only Node companion. The companion
pairs one CLI request stream to one browser tab and forwards the unchanged DSL
JSON plus inspect/result wrappers.

Source:

- `src/scripting/bridgeProtocol.ts` — shared envelope types and limits.
- `src/scripting/bridgeClient.ts` — browser-side outbound connection.
- `src/ui/BridgePanel.tsx` — connection, pairing and revoke controls.
- `scripts/bridge/server.mjs` — companion and minimal WebSocket server.
- `scripts/bridge/protocol-selftest.mjs` — pair/forward self-test only; the real
  CLI is `lowpoly-modler-y4p.4`.

## Transport choice

| Option | Result |
| --- | --- |
| Browser accepts inbound connections | Not workable. Branches cannot listen on a port, and static pages have no listener to bind. |
| Browser polls a companion over HTTP | Works, but adds latency, one request per poll, and still needs a companion. |
| Browser opens an outbound WebSocket to a companion | Chosen. The static page remains a client, the companion stays loopback-only, and request/result routing is explicit. |

The browser never binds a port. It opens one outbound WebSocket to
`ws://127.0.0.1:8787/browser` by default. The companion binds `127.0.0.1` only;
there is no host option. A static page served from any HTTP server can use the
same bridge as the Vite dev server as long as its exact origin is allowlisted.

Run the companion:

```bash
node scripts/bridge/server.mjs
# or narrow the browser origins:
node scripts/bridge/server.mjs --port 8787 \
  --origin http://localhost:5173 \
  --origin http://127.0.0.1:8000
```

If any `--origin` is supplied, only those origins are accepted. Otherwise the
development defaults are `http://localhost:5173`, `http://127.0.0.1:5173`,
`http://localhost:4173` and `http://127.0.0.1:4173`.

When the companion is not running, the panel stays offline and the browser
console remains a complete manual path:

```js
window.lowpolyEditorApi.inspect()
window.lowpolyEditorApi.execute({
  dslVersion: 1,
  baseRevision: 3,
  label: 'Manual resize',
  commands: [
    { type: 'resize-part', partId: 'part-box', axis: 'y', factor: 1.5 },
  ],
})
```

## Endpoints

Both endpoints use one-time or per-connection authentication; neither carries a
token in the URL.

| Path | Client | Authentication |
| --- | --- | --- |
| `/browser` | app page | Loopback source/Host plus an exact allowlisted `Origin`. |
| `/cli` | local CLI | No `Origin` header (cross-site pages always send one), then a one-time pairing code. |

The companion rejects non-loopback remote addresses, non-loopback `Host`
headers (DNS-rebinding guard), unknown paths, invalid WebSocket handshakes and
browser origins that are not allowlisted. CLI connections are rejected when a
browser `Origin` header is present, which blocks cross-site WebSocket requests
from a page.

## Pairing contract

1. The browser connects to `/browser`. The companion assigns a tab id and sends
   `welcome`, then a 12-character one-time pairing code.
2. The panel shows the code. A CLI connects to `/cli` and sends
   `{ "type": "pair", "code": "...", "clientName": "..." }`.
3. The companion atomically checks that the code is unused, unexpired and still
   bound to a connected tab, marks it used, and returns a 256-bit opaque
   `sessionToken`.
4. The token is bound to that CLI WebSocket and that tab. Every request must
   include it; it is never written to a file, URL, query string or browser
   storage. The CLI must pair again after reconnecting.
5. Pairing is one client per tab. A paired tab rejects another pair with
   `tab-busy`. The panel shows the client name and a **Revoke client** button;
   disconnecting the panel or closing the tab tears down the client too.

Pairing codes expire after 2 minutes and are single-use. Requesting a new code
invalidates the previous one. Replaying a used code returns `pairing-used`; an
expired code returns `pairing-expired`. Failed pair attempts are limited to five
per CLI socket.

Session tokens are in-memory only. They are invalidated by revoke, client
disconnect, tab disconnect or companion shutdown, so copying a token to another
connection cannot replay it.

## Messages

Browser-bound wrapper:

```json
{ "type": "request", "requestId": "req-...", "action": "inspect" }
```

```json
{
  "type": "request",
  "requestId": "req-...",
  "action": "execute",
  "batch": { "dslVersion": 1, "baseRevision": 7, "commands": [] }
}
```

`batch` is the exact validated DSL object from
[edit-dsl.md](./edit-dsl.md), unchanged. Browser replies use
`inspect-result` with the `SceneInspection`, or `apply-result` with the exact
`EditBatchResult`. A browser-side failure uses `request-error`.

CLI requests are `{ "type": "inspect", "token": "...", "clientRequestId": "..." }`
and `{ "type": "apply", "token": "...", "batch": {...}, "clientRequestId": "..." }`.
The `clientRequestId` is optional and echoed back for correlation. The
companion generates the authoritative `requestId`.

Bridge failures are structured (`type: "error"` for the CLI,
`type: "bridge-error"` for the browser) with a stable `code`: `malformed`,
`too-large`, `unauthorized`, `pairing-invalid`, `pairing-expired`,
`pairing-used`, `tab-busy`, `tab-disconnected`, `request-timeout`,
`bridge-busy`, `revoked`, `unknown-message` or `bridge-error`. DSL validation
errors stay in the unchanged `EditBatchResult` returned by the editor.

## Limits, timeouts and reconnect

| Limit | Value |
| --- | --- |
| One WebSocket text message | 512 KiB |
| Pending requests per tab | 8 |
| Pairing code lifetime | 2 minutes |
| CLI pairing window | 10 seconds |
| Request answer timeout | 10 seconds |
| Heartbeat interval / dead-tab timeout | 15 / 45 seconds |

Oversized frames close the socket with WebSocket code `1009`. Fragmented,
binary, masked-server or reserved-bit frames are rejected. The companion parses
only complete JSON objects and never evaluates payloads.

The browser does not automatically reconnect. Reconnecting creates a new tab id
and a new pairing code, so the user must pair again; this avoids reusing an old
session token. The panel visibly moves to `Disconnected` on close and offers an
explicit **Connect** button. CLI reconnect behavior is the same: pair again,
then read the revision with `inspect` before mutating.

## Minimal self-test

This is a protocol check, not the final CLI. Copy the code from the panel:

```bash
node scripts/bridge/protocol-selftest.mjs --code <pairing-code>
node scripts/bridge/protocol-selftest.mjs --code <pairing-code> --batch edit.json
```

It pairs, prints one inspection and optionally forwards one DSL batch. The
inspect/apply command with stable exit codes and stdin/file handling belongs to
`lowpoly-modler-y4p.4`.
