use std::path::{Path, PathBuf};

use serde::Serialize;
use tauri_plugin_dialog::DialogExt;

const PROJECT_EXTENSION: &str = "lowpoly";
const GLB_EXTENSION: &str = "glb";
const SPRITE_SHEET_EXTENSION: &str = "png";

#[derive(Serialize)]
pub struct PickedProjectFile {
    filename: String,
    bytes: Vec<u8>,
}

fn display_name(path: &Path) -> String {
    path.file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_else(|| format!("project.{PROJECT_EXTENSION}"))
}

fn keep_extension(mut path: PathBuf, extension: &str) -> PathBuf {
    if path.extension().is_none() {
        path.set_extension(extension);
    }
    path
}

fn read_project(path: &Path) -> Result<PickedProjectFile, String> {
    let bytes = std::fs::read(path)
        .map_err(|error| format!("Could not read the selected project: {error}"))?;
    Ok(PickedProjectFile {
        filename: display_name(path),
        bytes,
    })
}

fn write_selected(path: &Path, bytes: &[u8]) -> Result<String, String> {
    std::fs::write(path, bytes)
        .map_err(|error| format!("Could not write the selected file: {error}"))?;
    Ok(display_name(path))
}

/// Test-only deterministic file outcomes for the embedded WebDriver smoke.
/// These branches are compiled only with the `wdio-webdriver` feature.
#[cfg(feature = "wdio-webdriver")]
fn wdio_mode() -> String {
    std::env::var("LOWPOLY_WDIO_FILE_MODE").unwrap_or_default()
}

#[cfg(feature = "wdio-webdriver")]
fn wdio_path(variable: &str) -> Result<PathBuf, String> {
    std::env::var_os(variable)
        .map(PathBuf::from)
        .ok_or_else(|| format!("WDIO test path {variable} is not set"))
}

fn open_via_native_dialog(app: tauri::AppHandle) -> Result<Option<PickedProjectFile>, String> {
    let picked = app
        .dialog()
        .file()
        .set_title("Open Project")
        .add_filter("Lowpoly project", &[PROJECT_EXTENSION])
        .blocking_pick_file();

    let Some(file_path) = picked else {
        return Ok(None);
    };
    let path = file_path
        .into_path()
        .map_err(|error| format!("Could not use the selected project path: {error}"))?;
    read_project(&path).map(Some)
}

/// Pick and read one `.lowpoly` project. The dialog and read happen in the
/// native command so the webview only receives the selected bytes.
#[tauri::command]
pub async fn open_project_file(app: tauri::AppHandle) -> Result<Option<PickedProjectFile>, String> {
    #[cfg(feature = "wdio-webdriver")]
    match wdio_mode().as_str() {
        "cancel" => return Ok(None),
        "fail" => return Err("Injected WDIO open failure".to_string()),
        "success" | "invalid" => {
            return read_project(&wdio_path("LOWPOLY_WDIO_OPEN_PATH")?).map(Some)
        }
        _ => {}
    }

    open_via_native_dialog(app)
}

async fn save_file(
    app: tauri::AppHandle,
    title: &str,
    filter_name: &str,
    extension: &str,
    suggested_name: &str,
    bytes: Vec<u8>,
) -> Result<Option<String>, String> {
    #[cfg(feature = "wdio-webdriver")]
    match wdio_mode().as_str() {
        "cancel" => return Ok(None),
        "fail" => return Err(format!("Injected WDIO {extension} save failure")),
        "success" => {
            let variable = match extension {
                GLB_EXTENSION => "LOWPOLY_WDIO_GLB_PATH",
                SPRITE_SHEET_EXTENSION => "LOWPOLY_WDIO_SPRITES_PATH",
                _ => "LOWPOLY_WDIO_SAVE_PATH",
            };
            return write_selected(&wdio_path(variable)?, &bytes).map(Some);
        }
        _ => {}
    }

    let picked = app
        .dialog()
        .file()
        .set_title(title)
        .set_file_name(suggested_name)
        .add_filter(filter_name, &[extension])
        .blocking_save_file();

    let Some(file_path) = picked else {
        return Ok(None);
    };
    let path = file_path
        .into_path()
        .map_err(|error| format!("Could not use the selected save path: {error}"))?;
    let path = keep_extension(path, extension);
    write_selected(&path, &bytes).map(Some)
}

#[tauri::command]
pub async fn save_project_file(
    app: tauri::AppHandle,
    suggested_name: String,
    bytes: Vec<u8>,
) -> Result<Option<String>, String> {
    save_file(
        app,
        "Save Project",
        "Lowpoly project",
        PROJECT_EXTENSION,
        &suggested_name,
        bytes,
    )
    .await
}

#[tauri::command]
pub async fn save_glb_file(
    app: tauri::AppHandle,
    suggested_name: String,
    bytes: Vec<u8>,
) -> Result<Option<String>, String> {
    save_file(
        app,
        "Export GLB",
        "glTF binary",
        GLB_EXTENSION,
        &suggested_name,
        bytes,
    )
    .await
}

#[tauri::command]
pub async fn save_sprites_file(
    app: tauri::AppHandle,
    suggested_name: String,
    bytes: Vec<u8>,
) -> Result<Option<String>, String> {
    save_file(
        app,
        "Export Sprite Sheet",
        "PNG image",
        SPRITE_SHEET_EXTENSION,
        &suggested_name,
        bytes,
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_an_existing_extension() {
        assert_eq!(
            keep_extension(PathBuf::from("/tmp/model.lowpoly"), PROJECT_EXTENSION),
            PathBuf::from("/tmp/model.lowpoly")
        );
    }

    #[test]
    fn adds_the_extension_when_missing() {
        assert_eq!(
            keep_extension(PathBuf::from("/tmp/model"), PROJECT_EXTENSION),
            PathBuf::from("/tmp/model.lowpoly")
        );
    }

    #[test]
    fn keeps_a_suggested_sprite_sheet_png_name() {
        assert_eq!(
            keep_extension(
                PathBuf::from("/tmp/model-sprites.png"),
                SPRITE_SHEET_EXTENSION
            ),
            PathBuf::from("/tmp/model-sprites.png")
        );
        assert_eq!(
            keep_extension(PathBuf::from("/tmp/model-sprites"), SPRITE_SHEET_EXTENSION),
            PathBuf::from("/tmp/model-sprites.png")
        );
    }

    #[test]
    fn reports_the_selected_file_name() {
        assert_eq!(
            display_name(Path::new("/tmp/My Project.lowpoly")),
            "My Project.lowpoly"
        );
    }
}
