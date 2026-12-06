/**
 * Desktop runtime detection.
 *
 * The same Vite bundle runs in a browser and inside the Tauri WKWebView. Tauri
 * injects `isTauri` before the app loads, so this check stays a single runtime
 * branch and avoids pulling desktop-only APIs into the browser path.
 */

import { isTauri } from '@tauri-apps/api/core'

/** True when the page is hosted by the Tauri desktop shell. */
export function isDesktopRuntime(): boolean {
  return isTauri()
}
