# Packaged Tauri WebDriver smoke

The smoke runs inside the packaged WKWebView through the official embedded
WebDriver server. It needs no screen-capture or Accessibility permission.

```sh
npm run desktop:test:build
npm run desktop:test
```

`desktop:test:build` produces a test-only release binary at
`src-tauri/target/wdio/release/lowpoly-modler`. It enables the
`wdio-webdriver` Cargo feature, the `@wdio/tauri-plugin` frontend bridge, and a
test-only `TAURI_CONFIG` capability. None of that is enabled by
`npm run build` or `npm run desktop:build`.

`desktop:test` runs four sessions:

- `success` drives the fixture through drawing, picking, shape pull, paint,
  undo, animation scrub, save/reopen, and GLB export.
- `cancel` checks Open/Save/Export cancellation keeps the document.
- `fail` checks Open/Save/Export failures keep the document.
- `invalid` checks invalid project bytes do not replace the open scene.

The test-only file branch in `src-tauri/src/files.rs` substitutes deterministic
paths for the native file pickers so the packaged app can run headlessly. The
production dialog commands and the same read/write helpers remain the default.
The native picker selection itself is not automated because it is outside the
webview.

Artifacts are written to `evidence/lowpoly-modler-300.6/wdio/`.

## Bundled MCP setup probe

`test/desktop/specs/mcp-setup.e2e.mjs` invokes the real `mcp_setup_command`
inside the packaged WKWebView. It is skipped unless an evidence path is set, so
the normal `desktop:test` suite is unchanged. To probe a moved install:

```sh
npm run desktop:test:build
cp src-tauri/target/wdio/release/lowpoly-modler "$MOVED.app/Contents/MacOS/Lowpoly Modler"
cp src-tauri/target/wdio/release/modler-mcp "$MOVED.app/Contents/MacOS/modler-mcp"

LOWPOLY_WDIO_APP="$MOVED.app/Contents/MacOS/Lowpoly Modler" \
LOWPOLY_MCP_EXPECTED_APP="$MOVED.app/Contents/MacOS/Lowpoly Modler" \
LOWPOLY_MCP_SETUP_EVIDENCE="$PWD/evidence/mcp-setup.json" \
npx wdio run wdio.tauri.conf.mjs --spec test/desktop/specs/mcp-setup.e2e.mjs
```
