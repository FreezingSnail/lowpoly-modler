mod files;
#[cfg(feature = "normal-bake-native")]
pub mod normal_bake;
pub mod mcp_setup;
pub mod scene;
pub mod texture;

pub mod acp;

use tauri::{
    plugin::{Builder as PluginBuilder, TauriPlugin},
    Manager, Runtime, WindowEvent,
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
        .setup(|app| {
            let manager = scene::SceneManager::new(scene::SceneConfig::default());
            app.manage(manager.clone());
            if let Err(error) = scene::start_server(manager.clone()) {
                eprintln!("scene bridge unavailable: {error}");
            }
            let config_dir = app
                .path()
                .app_config_dir()
                .unwrap_or_else(|_| app.path().app_local_data_dir().unwrap_or_default());
            let data_dir = app.path().app_local_data_dir().unwrap_or_default();
            app.manage(acp::AcpManager::for_app(&config_dir, &data_dir, manager));
            app.manage(texture::TextureManager::new(
                texture::TextureConfig::default(),
            ));
            #[cfg(feature = "normal-bake-native")]
            app.manage(std::sync::Arc::new(normal_bake::NativeBakeJobs::new()));
            Ok(())
        })
        .on_window_event(|window, event| {
            if matches!(event, WindowEvent::Destroyed) {
                if let Some(manager) = window.app_handle().try_state::<scene::SceneManager>() {
                    manager.invalidate_window(window.label());
                }
                if let Some(manager) = window.app_handle().try_state::<acp::AcpManager>() {
                    manager.window_destroyed(window.label());
                }
                #[cfg(feature = "normal-bake-native")]
                if let Some(jobs) = window
                    .app_handle()
                    .try_state::<std::sync::Arc<normal_bake::NativeBakeJobs>>()
                {
                    jobs.window_destroyed(window.label());
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            files::open_project_file,
            files::activate_project_file,
            files::open_png_file,
            files::save_project_file,
            files::save_active_project_file,
            files::active_project_file_token,
            files::has_active_project_file,
            files::clear_active_project_file,
            files::restore_active_project_file,
            files::save_glb_file,
            files::save_sprites_file,
            files::save_gif_file,
            files::save_apng_file,
            files::save_webp_file,
            files::save_webm_file,
            mcp_setup::mcp_setup_command,
            mcp_setup::mcp_setup_capabilities,
            scene::scene_subscribe,
            scene::scene_project_changed,
            scene::scene_revoke,
            scene::scene_reply,
            scene::scene_unsubscribe,
            acp::acp_profiles,
            acp::acp_choose_executable,
            acp::acp_subscribe,
            acp::acp_start,
            acp::acp_prompt,
            acp::acp_set_config,
            acp::acp_cancel,
            acp::acp_permission,
            acp::acp_stop,
            texture::texture_start_pairing,
            texture::texture_stop_pairing,
            texture::texture_status,
            texture::texture_send_seed,
            texture::texture_take_update,
            texture::texture_set_paused,
            texture::texture_ack_update,
            texture::texture_end_session,
            texture::texture_subscribe,
            #[cfg(feature = "normal-bake-native")]
            normal_bake::normal_bake_job,
            #[cfg(feature = "normal-bake-native")]
            normal_bake::normal_bake_cancel
        ]);

    // Don't steal focus on launch: only activate when no other app is
    // active, so `tauri dev` rebuilds don't yank the user out of their
    // editor/terminal. Explicit window focus still activates normally.
    #[cfg(target_os = "macos")]
    let builder = builder.activate_ignoring_other_apps(false);

    #[cfg(feature = "wdio-webdriver")]
    let builder = builder
        .plugin(tauri_plugin_wdio::init())
        .plugin(tauri_plugin_wdio_webdriver::init());

    let app = builder
        .build(tauri::generate_context!())
        .expect("error while building Lowpoly Modler");

    app.run(|app_handle, event| {
        if let tauri::RunEvent::Exit = event {
            if let Some(manager) = app_handle.try_state::<scene::SceneManager>() {
                manager.shutdown();
            }
            if let Some(manager) = app_handle.try_state::<acp::AcpManager>() {
                manager.shutdown();
            }
            if let Some(manager) = app_handle.try_state::<texture::TextureManager>() {
                manager.shutdown();
            }
            #[cfg(feature = "normal-bake-native")]
            if let Some(jobs) = app_handle.try_state::<std::sync::Arc<normal_bake::NativeBakeJobs>>() {
                jobs.shutdown();
            }
        }
    });
}
