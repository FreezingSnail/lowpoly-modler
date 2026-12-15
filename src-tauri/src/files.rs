use std::fs::{File, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::Serialize;
use tauri_plugin_dialog::DialogExt;

const PROJECT_EXTENSION: &str = "lowpoly";
const GLB_EXTENSION: &str = "glb";
const SPRITE_SHEET_EXTENSION: &str = "png";
const GIF_EXTENSION: &str = "gif";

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

/// The active authorized MCP save destination: the project file the user
/// opened or last saved through a native dialog in this app process. The
/// path never leaves Rust — the webview and MCP callers only learn whether
/// one exists and whether a write to it succeeded. A fresh New project
/// clears it (see `clear_active_project_file`) so an MCP save can never
/// overwrite the previously opened file.
static ACTIVE_PROJECT_PATH: OnceLock<Mutex<Option<PathBuf>>> = OnceLock::new();

/// Depth-1 stack of the destination replaced by the most recent
/// `remember_active_project_path`: `None` is an empty stack, `Some(prev)`
/// restores `prev` (which may itself be `None` — no destination before).
/// The MCP `open_project` flow reads a picked file (remembering it as the
/// destination) before the editor decodes it; when those bytes are
/// discarded (corrupt, stale, or superseded by newer edits) the previous
/// destination is restored instead of stranding saves on the picked file.
/// UI opens push too, which is harmless: the next remember overwrites.
static PREVIOUS_PROJECT_PATH: OnceLock<Mutex<Option<Option<PathBuf>>>> = OnceLock::new();

fn active_project_path() -> std::sync::MutexGuard<'static, Option<PathBuf>> {
    ACTIVE_PROJECT_PATH
        .get_or_init(|| Mutex::new(None))
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn previous_project_path() -> std::sync::MutexGuard<'static, Option<Option<PathBuf>>> {
    PREVIOUS_PROJECT_PATH
        .get_or_init(|| Mutex::new(None))
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn remember_active_project_path(path: PathBuf) {
    let mut current = active_project_path();
    *previous_project_path() = Some(current.clone());
    *current = Some(path);
}

fn restore_active_project_path() {
    let previous = previous_project_path().take();
    if let Some(previous) = previous {
        *active_project_path() = previous;
    }
}

fn clear_active_project_path() {
    *active_project_path() = None;
    *previous_project_path() = None;
}

fn current_active_project_path() -> Option<PathBuf> {
    active_project_path().clone()
}

/// Write `bytes` to the active authorized destination, if any. `Ok(None)`
/// means no destination was ever authorized (or it was cleared by New);
/// the atomic staged write otherwise replaces the destination.
fn save_active_project(bytes: &[u8]) -> Result<Option<String>, String> {
    match current_active_project_path() {
        None => Ok(None),
        Some(path) => write_project_atomically(&path, bytes).map(Some),
    }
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

static STAGING_COUNTER: AtomicU64 = AtomicU64::new(0);

/// Build a uniquely named staging path beside the destination, so the staged
/// write stays on the same filesystem as the final rename.
fn staging_path_for(path: &Path) -> PathBuf {
    let directory = path
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    let counter = STAGING_COUNTER.fetch_add(1, Ordering::SeqCst);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_nanos())
        .unwrap_or(0);
    directory.join(format!(
        ".{}.tmp-{}-{counter}-{nanos}",
        display_name(path),
        std::process::id()
    ))
}

/// Create the staging file exclusively, retrying with a fresh name when the
/// generated path is already taken.
fn create_staging_file(path: &Path) -> io::Result<(PathBuf, File)> {
    let mut last_error = None;
    for _ in 0..32 {
        let staging_path = staging_path_for(path);
        match OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&staging_path)
        {
            Ok(file) => return Ok((staging_path, file)),
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {
                last_error = Some(error);
            }
            Err(error) => return Err(error),
        }
    }
    Err(last_error.unwrap_or_else(|| {
        io::Error::new(
            io::ErrorKind::AlreadyExists,
            "could not create a unique staging file",
        )
    }))
}

/// Stage the complete write beside `path`, then publish it with a single
/// rename over the destination. On any failure the staging file is removed
/// and the previous destination, if any, is left untouched. `std::fs::rename`
/// replaces an existing file on both Unix and Windows.
fn write_staged_atomically<F>(path: &Path, stage_write: F) -> Result<String, String>
where
    F: FnOnce(&mut File) -> io::Result<()>,
{
    let (staging_path, mut staged_file) = create_staging_file(path)
        .map_err(|error| format!("Could not write the selected file: {error}"))?;
    let staged_result = stage_write(&mut staged_file).and_then(|()| staged_file.flush());
    drop(staged_file);
    if let Err(error) = staged_result {
        let _ = std::fs::remove_file(&staging_path);
        return Err(format!("Could not write the selected file: {error}"));
    }
    if let Err(error) = std::fs::rename(&staging_path, path) {
        let _ = std::fs::remove_file(&staging_path);
        return Err(format!("Could not write the selected file: {error}"));
    }
    Ok(display_name(path))
}

fn write_project_atomically(path: &Path, bytes: &[u8]) -> Result<String, String> {
    write_staged_atomically(path, |staged_file| staged_file.write_all(bytes))
}

/// Project saves and GLB deliveries publish atomically through a sibling
/// staging file and one rename, so a cancel or write failure never leaves a
/// partial destination. Sprite-sheet and GIF exports keep their existing
/// direct write.
fn write_saved_file(extension: &str, path: &Path, bytes: &[u8]) -> Result<String, String> {
    if extension == PROJECT_EXTENSION || extension == GLB_EXTENSION {
        write_project_atomically(path, bytes)
    } else {
        write_selected(path, bytes)
    }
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
    let picked = read_project(&path)?;
    remember_active_project_path(path);
    Ok(Some(picked))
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

/// Pick and read one `.png` normal map (MCP `assign_normal_map`). Unlike
/// the project dialog the picked path is NOT remembered as the active
/// save destination — assigning a normal map must never retarget saves.
#[tauri::command]
pub async fn open_png_file(app: tauri::AppHandle) -> Result<Option<PickedProjectFile>, String> {
    #[cfg(feature = "wdio-webdriver")]
    match wdio_mode().as_str() {
        "cancel" => return Ok(None),
        "fail" => return Err("Injected WDIO open failure".to_string()),
        "success" | "invalid" => {
            return read_project(&wdio_path("LOWPOLY_WDIO_OPEN_PATH")?).map(Some)
        }
        _ => {}
    }

    let picked = app
        .dialog()
        .file()
        .set_title("Open Normal Map")
        .add_filter("PNG image", &["png"])
        .blocking_pick_file();

    let Some(file_path) = picked else {
        return Ok(None);
    };
    let path = file_path
        .into_path()
        .map_err(|error| format!("Could not use the selected PNG path: {error}"))?;
    read_project(&path).map(Some)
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
                GIF_EXTENSION => "LOWPOLY_WDIO_GIF_PATH",
                _ => "LOWPOLY_WDIO_SAVE_PATH",
            };
            let path = wdio_path(variable)?;
            let saved = write_saved_file(extension, &path, &bytes);
            if saved.is_ok() && extension == PROJECT_EXTENSION {
                remember_active_project_path(path);
            }
            return saved.map(Some);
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
    let saved = write_saved_file(extension, &path, &bytes);
    if saved.is_ok() && extension == PROJECT_EXTENSION {
        remember_active_project_path(path);
    }
    saved.map(Some)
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

/// Whether an authorized active project destination exists. The path
/// itself is never returned to the webview or any MCP caller.
#[tauri::command]
pub fn has_active_project_file() -> bool {
    current_active_project_path().is_some()
}

/// Forget the active project destination (a fresh New project). Later
/// dialog saves re-authorize a destination. Also drops any restorable
/// previous destination, so a late MCP-open restore can never resurrect
/// a destination the fresh project intentionally forgot.
#[tauri::command]
pub fn clear_active_project_file() {
    clear_active_project_path();
}

/// Restore the destination remembered before the most recent native-dialog
/// read (depth-1 stack). Used by the MCP `open_project` flow when picked
/// bytes were read but discarded. No-op when the stack is empty. The path
/// itself never leaves Rust.
#[tauri::command]
pub fn restore_active_project_file() {
    restore_active_project_path();
}

/// Write project bytes to the active authorized destination without a
/// dialog. `Ok(None)` reports that no destination exists; the caller maps
/// that to the `unsaved` outcome and must not fall back to a dialog.
#[tauri::command]
pub async fn save_active_project_file(bytes: Vec<u8>) -> Result<Option<String>, String> {
    #[cfg(feature = "wdio-webdriver")]
    if wdio_mode() == "success" {
        if let Ok(path) = wdio_path("LOWPOLY_WDIO_SAVE_PATH") {
            let saved = write_saved_file(PROJECT_EXTENSION, &path, &bytes);
            if saved.is_ok() {
                remember_active_project_path(path);
            }
            return saved.map(Some);
        }
    }
    save_active_project(&bytes)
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

#[tauri::command]
pub async fn save_gif_file(
    app: tauri::AppHandle,
    suggested_name: String,
    bytes: Vec<u8>,
) -> Result<Option<String>, String> {
    save_file(
        app,
        "Export GIF",
        "GIF image",
        GIF_EXTENSION,
        &suggested_name,
        bytes,
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;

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
    fn keeps_a_suggested_gif_name_and_adds_the_extension_when_missing() {
        assert_eq!(
            keep_extension(
                PathBuf::from("/tmp/model-walk.gif"),
                GIF_EXTENSION
            ),
            PathBuf::from("/tmp/model-walk.gif")
        );
        assert_eq!(
            keep_extension(PathBuf::from("/tmp/model-walk"), GIF_EXTENSION),
            PathBuf::from("/tmp/model-walk.gif")
        );
    }

    #[test]
    fn gif_write_creates_the_selected_file_with_exact_bytes() {
        let dir = TestDir::new("gif create");
        let path = dir.0.join("model-walk.gif");
        let bytes: &[u8] = b"GIF89a\x01\x00\x01\x00";

        assert_eq!(
            write_saved_file(GIF_EXTENSION, &path, bytes).unwrap(),
            "model-walk.gif"
        );
        assert_eq!(std::fs::read(&path).unwrap(), bytes);
        assert_eq!(dir.entries(), vec!["model-walk.gif".to_string()]);
    }

    #[test]
    fn gif_write_failure_is_actionable_and_creates_no_file() {
        let dir = TestDir::new("gif failure");
        let path = dir.0.join("missing").join("model-walk.gif");

        let result = write_saved_file(GIF_EXTENSION, &path, b"GIF89a");
        let message = result.unwrap_err();
        assert!(
            message.starts_with("Could not write the selected file:"),
            "unexpected message: {message}"
        );
        assert!(!path.exists());
    }

    #[test]
    fn glb_write_is_atomic_and_leaves_no_staging_file() {
        let dir = TestDir::new("glb atomic");
        let path = dir.0.join("model.glb");
        std::fs::write(&path, b"old glb").unwrap();

        assert_eq!(
            write_saved_file(GLB_EXTENSION, &path, b"new glb bytes").unwrap(),
            "model.glb"
        );
        assert_eq!(std::fs::read(&path).unwrap(), b"new glb bytes");
        assert_eq!(dir.entries(), vec!["model.glb".to_string()]);
    }

    #[test]
    fn glb_delivery_preserves_the_active_project_destination() {
        let _guard = ACTIVE_PATH_TEST_LOCK.lock().unwrap();
        let dir = TestDir::new("glb destination");
        let project = dir.0.join("model.lowpoly");
        let glb = dir.0.join("model.glb");

        clear_active_project_path();
        remember_active_project_path(project.clone());
        write_saved_file(GLB_EXTENSION, &glb, b"glb bytes").unwrap();

        assert_eq!(current_active_project_path(), Some(project));
        clear_active_project_path();
    }

    #[test]
    fn failed_glb_write_creates_no_destination_or_staging() {
        let dir = TestDir::new("glb failure");
        let path = dir.0.join("missing").join("model.glb");

        let result = write_saved_file(GLB_EXTENSION, &path, b"glb");
        let message = result.unwrap_err();
        assert!(
            message.starts_with("Could not write the selected file:"),
            "unexpected message: {message}"
        );
        assert!(!path.exists());
    }

    #[test]
    fn reports_the_selected_file_name() {
        assert_eq!(
            display_name(Path::new("/tmp/My Project.lowpoly")),
            "My Project.lowpoly"
        );
    }

    static TEST_DIR_COUNTER: AtomicU64 = AtomicU64::new(0);

    /// Serializes tests that mutate the process-wide active destination.
    static ACTIVE_PATH_TEST_LOCK: Mutex<()> = Mutex::new(());

    struct TestDir(PathBuf);

    impl TestDir {
        fn new(label: &str) -> Self {
            let id = format!(
                "{}-{}-{}",
                std::process::id(),
                TEST_DIR_COUNTER.fetch_add(1, Ordering::SeqCst),
                label.replace('/', "-")
            );
            let path = Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("target")
                .join("files-tests")
                .join(id);
            std::fs::create_dir_all(&path).unwrap();
            Self(path)
        }

        fn entries(&self) -> Vec<String> {
            let mut names: Vec<String> = std::fs::read_dir(&self.0)
                .unwrap()
                .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
                .collect();
            names.sort();
            names
        }
    }

    impl Drop for TestDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn staging_paths_are_unique_siblings_of_the_destination() {
        let path = Path::new("/tmp/project/model.lowpoly");
        let first = staging_path_for(path);
        let second = staging_path_for(path);
        assert_ne!(first, second);
        assert_eq!(first.parent(), path.parent());
        assert_eq!(second.parent(), path.parent());
    }

    #[test]
    fn atomic_project_write_creates_a_new_file_without_staging_leftovers() {
        let dir = TestDir::new("create");
        let path = dir.0.join("model.lowpoly");

        assert_eq!(
            write_project_atomically(&path, b"new archive").unwrap(),
            "model.lowpoly"
        );
        assert_eq!(std::fs::read(&path).unwrap(), b"new archive");
        assert_eq!(dir.entries(), vec!["model.lowpoly".to_string()]);
    }

    #[test]
    fn atomic_project_write_overwrites_the_existing_file() {
        let dir = TestDir::new("overwrite");
        let path = dir.0.join("model.lowpoly");
        std::fs::write(&path, b"old archive").unwrap();

        assert_eq!(
            write_project_atomically(&path, b"new archive").unwrap(),
            "model.lowpoly"
        );
        assert_eq!(std::fs::read(&path).unwrap(), b"new archive");
        assert_eq!(dir.entries(), vec!["model.lowpoly".to_string()]);
    }

    #[test]
    fn failed_staged_write_preserves_exact_old_bytes_and_removes_staging() {
        let dir = TestDir::new("failed overwrite");
        let path = dir.0.join("model.lowpoly");
        let old_bytes: Vec<u8> = vec![0x50, 0x4b, 0, 0xff, 1, 2];
        std::fs::write(&path, &old_bytes).unwrap();
        let staging_existed = Cell::new(false);

        let result = write_staged_atomically(&path, |staged_file| {
            staging_existed.set(dir.entries().iter().any(|name| name != "model.lowpoly"));
            staged_file.write_all(b"partial new archive")?;
            Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "injected staged-write failure",
            ))
        });

        assert_eq!(
            result.unwrap_err(),
            "Could not write the selected file: injected staged-write failure"
        );
        assert!(
            staging_existed.get(),
            "failure injected after staging started"
        );
        assert_eq!(std::fs::read(&path).unwrap(), old_bytes);
        assert_eq!(dir.entries(), vec!["model.lowpoly".to_string()]);
    }

    #[test]
    fn failed_staged_write_for_a_new_file_creates_no_destination_or_staging() {
        let dir = TestDir::new("failed create");
        let path = dir.0.join("model.lowpoly");

        let result = write_staged_atomically(&path, |staged_file| {
            staged_file.write_all(b"partial new archive")?;
            Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "injected staged-write failure",
            ))
        });

        assert_eq!(
            result.unwrap_err(),
            "Could not write the selected file: injected staged-write failure"
        );
        assert!(!path.exists());
        assert!(dir.entries().is_empty());
    }

    #[test]
    fn active_project_destination_saves_atomically_and_clears() {
        let _guard = ACTIVE_PATH_TEST_LOCK.lock().unwrap();
        let dir = TestDir::new("active destination");
        let path = dir.0.join("model.lowpoly");

        clear_active_project_path();
        assert!(current_active_project_path().is_none());
        assert_eq!(save_active_project(b"new archive").unwrap(), None);

        remember_active_project_path(path.clone());
        assert_eq!(current_active_project_path(), Some(path.clone()));
        assert_eq!(
            save_active_project(b"new archive").unwrap(),
            Some("model.lowpoly".to_string())
        );
        assert_eq!(std::fs::read(&path).unwrap(), b"new archive");

        clear_active_project_path();
        assert_eq!(save_active_project(b"later archive").unwrap(), None);
        assert_eq!(std::fs::read(&path).unwrap(), b"new archive");

        // Depth-1 restore stack (MCP open_project discarded picks):
        // remember A, remember B, restore returns saves to A.
        let other = dir.0.join("other.lowpoly");
        restore_active_project_path();
        assert_eq!(current_active_project_path(), None);
        remember_active_project_path(path.clone());
        remember_active_project_path(other.clone());
        assert_eq!(current_active_project_path(), Some(other.clone()));
        restore_active_project_path();
        assert_eq!(current_active_project_path(), Some(path.clone()));
        assert_eq!(
            save_active_project(b"restored archive").unwrap(),
            Some("model.lowpoly".to_string())
        );
        assert_eq!(std::fs::read(&path).unwrap(), b"restored archive");
        // Stack is now empty: a second restore is a no-op.
        restore_active_project_path();
        assert_eq!(current_active_project_path(), Some(path.clone()));
        // Remembering over a destination pushes it; clearing drops both
        // the destination and the restorable previous entry.
        remember_active_project_path(other.clone());
        clear_active_project_path();
        restore_active_project_path();
        assert_eq!(current_active_project_path(), None);
    }
}
