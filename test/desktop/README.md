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
