mod files;

use tauri::{
    plugin::{Builder as PluginBuilder, TauriPlugin},
    Runtime,
};

/// Keep the editor webview on trusted local app content.
fn navigation_policy<R: Runtime>() -> TauriPlugin<R> {
    PluginBuilder::new("navigation-policy")
        .on_navigation(|_, url| {
            if url.scheme() == "tauri" {
                return true;
            }
            cfg!(debug_assertions)
                && matches!(url.scheme(), "http" | "https")
                && matches!(url.host_str(), Some("127.0.0.1") | Some("localhost"))
        })
        .build()
}

/// Start the desktop shell around the existing Vite editor bundle.
///
/// The shell owns the native window, the user-selected project/export file
/// dialogs, and the matching byte reads/writes. Scene editing, document
/// formats and rendering stay in the TypeScript app.
pub fn run() {
    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(navigation_policy())
        .invoke_handler(tauri::generate_handler![
            files::open_project_file,
            files::save_project_file,
            files::save_glb_file
        ]);

    #[cfg(feature = "wdio-webdriver")]
    let builder = builder
        .plugin(tauri_plugin_wdio::init())
        .plugin(tauri_plugin_wdio_webdriver::init());

    builder
        .run(tauri::generate_context!())
        .expect("error while running Lowpoly Modler");
}
