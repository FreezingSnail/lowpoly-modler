# External-texture reference client

An independent client for the Lowpoly Modler external-texture protocol v1
(see `docs/external-texture-protocol.md`). It needs no editor: give it a
connection code copied from Modler's Paint panel (**Edit in External App**)
and it pairs, receives the seeded texture, pushes one edited full frame,
waits for the final `frame-ack`, and disconnects.

```sh
node integrations/reference-client/reference-client.mjs 'LPM1:<port>:<token>'
```

Requires Node ≥ 22 (global `WebSocket`). The script prints one JSON line
with the session id, texture metadata, announced limits, seed and frame
SHA-256 hashes, and the acknowledgment.

As a library: `runReferenceClient({ code, mutate, WebSocketImpl })` from
`reference-client.mjs`. `mutate(seed, width, height)` builds the edited
frame (the default paints two pixels; real plugins composite their own
document). `fixtures/asymmetric-8x4.json` pins the conformance fixture
used by `scripts/external-texture-reference.test.mjs`.
