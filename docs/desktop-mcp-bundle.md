# Desktop MCP helper bundle

The macOS app contains the editor and the native stdio MCP helper. Users
install one `Lowpoly Modler.app`; OpenCode launches the helper from inside that
bundle.

## Bundle layout

```
Lowpoly Modler.app/
  Contents/
    MacOS/
      Lowpoly Modler      # Tauri app executable
      modler-mcp          # stdio MCP sidecar
    Resources/
```

Tauri's `externalBin` copies the staged helper next to the app executable.
`mcp_setup_command` resolves that sibling from `std::env::current_exe()`, so a
moved app keeps working without consulting the repository, the current
directory, `PATH` or a guessed `/Applications` path.

`mcp_setup_command` returns either:

```json
{
  "status": "ready",
  "executable": "$HOME/Applications/Moved Modler.app/Contents/MacOS/modler-mcp",
  "args": [],
  "development": false
}
```

or an unavailable result with a `code`, `message` and the same `development`
flag when the sibling is missing or not executable. `args` is an argv array;
callers never build a shell string. The external setup panel path resolves the
full default (`args` empty). In-app ACP sessions use the verified compact
command, which returns `args: ["--profile", "compact"]`; the sidecar also
accepts `--profile full|compact` or `MODLER_MCP_PROFILE` directly (default
`full`).

## Build

```sh
npm ci
npm run desktop:build
```

Tauri runs `beforeBuildCommand`, which:

1. runs `npm run desktop:stage-mcp -- --profile release`;
2. builds the Cargo package `modler-mcp` for the host target triple;
3. copies `src-tauri/target/<triple>/release/modler-mcp` to the
   target-suffixed Tauri input `src-tauri/binaries/modler-mcp-<triple>`;
4. builds the editor and bundles the app, with `build.rs` copying the sidecar
   to `src-tauri/target/release/modler-mcp` and the bundler placing it in
   `Contents/MacOS/modler-mcp`.

Both `src-tauri/binaries/` and Cargo's `target/` are generated and ignored by
git. A clean checkout creates them on demand; staging or copy failures stop the
build with a non-zero exit.

After copying, staging runs `modler-mcp-diagnose` against the staged file with
`--expected-schema-dir src-tauri/crates/modler-mcp/schema` for both the full
and compact profiles (`--catalog-profile compact` with the explicit compact
helper argv). The diagnostic checks the helper's `initialize` build identity
metadata (`buildId`, active profile, selected `catalogProfile` and canonical
`catalogFingerprint`) as well as the selected catalog schema, so a helper built
from stale inputs fails with the precise command/field mismatch, identity or
profile drift and the matching restage/restart instructions instead of
silently shipping. To inspect an existing staged helper without rebuilding it:

```sh
npm run desktop:stage-mcp -- --check
```

The first macOS target is `aarch64-apple-darwin`, which is also Apple Silicon's
`rustc` host triple.

To check the helper that an OpenCode configuration actually launches (for
example one copied into an app bundle outside the checkout), without committing
that machine-specific path:

```sh
npm run mcp:verify -- --config opencode.json
npm run mcp:verify -- --helper "$HOME/Applications/Lowpoly Modler.app/Contents/MacOS/modler-mcp"
```

`mcp:verify` runs `modler-mcp-diagnose --expected-schema-dir
src-tauri/crates/modler-mcp/schema` and reports either a stale helper with its
rebuild command (`npm run desktop:build` for a bundled app) and host reload
steps, or a cached host catalog when the helper is current but the host session
still shows fewer tools. For an explicit target:

```sh
npm run desktop:stage-mcp -- --profile release --target aarch64-apple-darwin
npm run desktop:build -- --target aarch64-apple-darwin
```

`--profile debug` stages the development helper.

## Development

```sh
npm run desktop:dev
```

`beforeDevCommand` stages the debug helper into the same target-suffixed input
before starting Vite and Cargo. Tauri's build script copies it to
`src-tauri/target/debug/modler-mcp`, next to the debug app executable, so
`mcp_setup_command` follows the same sibling rule. If the helper is not
staged, the command returns the development unavailable state instead of
inventing a path.

## Install, move and uninstall

Local install:

```sh
cp -R "src-tauri/target/release/bundle/macos/Lowpoly Modler.app" "$HOME/Applications/"
open "$HOME/Applications/Lowpoly Modler.app"
```

The same bundle works after moving it to another directory, including paths
with spaces. The helper path is recomputed at runtime; an OpenCode config
written for the old location must be recopied. macOS may also require resetting
the quarantine attribute for locally copied builds.

Uninstall by removing the app bundle. Runtime scene state lives in
`/tmp/lowpoly-modler-<uid>/` and is removed on app exit when possible; a stale
socket directory can be deleted after the app is closed.

## Signing status

`npm run desktop:build` produces a local ad-hoc-signed app. That is enough to
launch and validate the local bundle, but it is not a notarized public release.
A public distribution requires a Developer ID Application certificate,
hardened runtime, `codesign` of the app and embedded `modler-mcp`, and Apple
notarization. Signing credentials stay outside this repository.

## Verification

The installed user workflow (OpenCode, local connection, inspect/edit/inspect, Undo,
disconnect and recovery) is documented in
[desktop-mcp.md](./desktop-mcp.md).

```sh
# Unit and workspace gates
cd src-tauri && cargo fmt --all --check && cargo test --workspace
npm run typecheck && npm test

# Inspect the emitted sidecar
file "src-tauri/target/release/bundle/macos/Lowpoly Modler.app/Contents/MacOS/Lowpoly Modler"
file "src-tauri/target/release/bundle/macos/Lowpoly Modler.app/Contents/MacOS/modler-mcp"

# Verify the helper configured in the ignored local opencode.json
npm run mcp:verify -- --config opencode.json
# If the config passes `--profile compact`, mcp:verify infers the compact
# expected catalog automatically (or pass `--catalog-profile compact`).

# Drive the moved helper as a generic stdio MCP client without Node on PATH
MODLER_MCP_BUNDLED_PATH="$MOVED_APP/Contents/MacOS/modler-mcp" \
  cargo test -p modler-mcp --test stdio bundled_helper_discovery_and_clean_exit_without_node_on_path
```

The packaged WebDriver smoke can additionally invoke `mcp_setup_command` from
the real WKWebView; see `test/desktop/README.md`.

### Checking character workflow capabilities

Check the actual helper's build ID and catalog fingerprint before relying on a feature seen in the editor. For example, request `get_modeling_reference` with `{"topic":"command","name":"set-presentation"}`. The command should advertise `outputCameraId` both in its properties and as an independent alternative to setting the startup camera. The reference is embedded in the helper. An editor accepting a field does not prove a connected host advertises it.

Run `npm run mcp:schema:check` in the checkout and verify the configured executable with `npm run mcp:verify -- --config opencode.json`. Follow the verifier's rebuild guidance if stale, restart the host connection and repeat the lookup. Compare the fresh reference before changing schema sources. For solver and gesture operations check the query index for the active profile and role. Existing editor panels can be available even when an older helper only offers ordinary pose-key edits. Reference artwork stays in the editor.
