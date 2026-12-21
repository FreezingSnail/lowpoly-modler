use std::fs::{File, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, MutexGuard, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::Serialize;
use tauri::http::HeaderMap;
use tauri::ipc::{InvokeBody, Request};
use tauri_plugin_dialog::DialogExt;

const PROJECT_EXTENSION: &str = "lowpoly";
const GLB_EXTENSION: &str = "glb";
const SPRITE_SHEET_EXTENSION: &str = "png";
const GIF_EXTENSION: &str = "gif";
const APNG_EXTENSION: &str = "apng";
const WEBP_EXTENSION: &str = "webp";
const WEBM_EXTENSION: &str = "webm";

/// Bounded, ASCII-safe metadata headers for raw binary write requests.
const DISPLAY_NAME_HEADER: &str = "x-lowpoly-display-name";
const DESTINATION_TOKEN_HEADER: &str = "x-lowpoly-destination-token";
const MAX_DISPLAY_NAME_BYTES: usize = 1024;
/// Worst-case percent-encoding of `MAX_DISPLAY_NAME_BYTES` UTF-8 bytes.
const MAX_ENCODED_DISPLAY_NAME_LEN: usize = MAX_DISPLAY_NAME_BYTES * 3;
const MAX_DESTINATION_TOKEN_LEN: usize = 20;

fn raw_request_bytes(body: &InvokeBody) -> Result<&[u8], String> {
    match body {
        InvokeBody::Raw(bytes) => Ok(bytes.as_slice()),
        InvokeBody::Json(_) => {
            Err("Could not read the write payload: expected a raw binary request body".to_string())
        }
    }
}

pub(crate) fn request_bytes<'a>(request: &'a Request<'_>) -> Result<&'a [u8], String> {
    raw_request_bytes(request.body())
}

fn hex_value(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

fn percent_decode_display_name(raw: &str) -> Result<Vec<u8>, String> {
    let bytes = raw.as_bytes();
    let mut decoded = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        match bytes[index] {
            b'%' => {
                if index + 2 >= bytes.len() {
                    return Err(
                        "Could not use the suggested file name: invalid display name escaping"
                            .to_string(),
                    );
                }
                let high = hex_value(bytes[index + 1]).ok_or_else(|| {
                    "Could not use the suggested file name: invalid display name escaping"
                        .to_string()
                })?;
                let low = hex_value(bytes[index + 2]).ok_or_else(|| {
                    "Could not use the suggested file name: invalid display name escaping"
                        .to_string()
                })?;
                decoded.push((high << 4) | low);
                index += 3;
            }
            byte if !(0x21..=0x7e).contains(&byte) => {
                return Err(
                    "Could not use the suggested file name: invalid display name metadata encoding"
                        .to_string(),
                );
            }
            byte => {
                decoded.push(byte);
                index += 1;
            }
        }
    }
    Ok(decoded)
}

fn validate_display_name(name: &str) -> Result<(), String> {
    if name.trim().is_empty() {
        return Err("Could not use the suggested file name: display name is empty".to_string());
    }
    if name == "." || name == ".." {
        return Err(
            "Could not use the suggested file name: display name is not a file name".to_string(),
        );
    }
    if name.chars().any(|character| {
        character.is_control()
            || matches!(
                character,
                '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|'
            )
    }) {
        return Err(
            "Could not use the suggested file name: display name contains control or path characters"
                .to_string(),
        );
    }
    if name.len() > MAX_DISPLAY_NAME_BYTES {
        return Err("Could not use the suggested file name: display name is too long".to_string());
    }
    Ok(())
}

fn decode_display_name(raw: &str) -> Result<String, String> {
    if raw.len() > MAX_ENCODED_DISPLAY_NAME_LEN {
        return Err("Could not use the suggested file name: display name is too long".to_string());
    }
    let decoded = percent_decode_display_name(raw)?;
    if decoded.len() > MAX_DISPLAY_NAME_BYTES {
        return Err("Could not use the suggested file name: display name is too long".to_string());
    }
    let name = String::from_utf8(decoded).map_err(|_| {
        "Could not use the suggested file name: display name is not valid UTF-8".to_string()
    })?;
    validate_display_name(&name)?;
    Ok(name)
}

fn display_name_from_headers(headers: &HeaderMap) -> Result<String, String> {
    let value = headers.get(DISPLAY_NAME_HEADER).ok_or_else(|| {
        "Could not use the suggested file name: missing display name metadata".to_string()
    })?;
    let raw = value.to_str().map_err(|_| {
        "Could not use the suggested file name: invalid display name metadata encoding".to_string()
    })?;
    decode_display_name(raw)
}

fn request_display_name(request: &Request<'_>) -> Result<String, String> {
    display_name_from_headers(request.headers())
}

fn parse_destination_token(raw: &str) -> Result<u64, String> {
    if raw.is_empty()
        || raw.len() > MAX_DESTINATION_TOKEN_LEN
        || !raw.bytes().all(|byte| byte.is_ascii_digit())
        || raw.starts_with('0')
    {
        return Err(
            "Could not use the active project destination: invalid destination token metadata"
                .to_string(),
        );
    }
    raw.parse::<u64>().map_err(|_| {
        "Could not use the active project destination: invalid destination token metadata"
            .to_string()
    })
}

fn destination_token_from_headers(headers: &HeaderMap) -> Result<u64, String> {
    let value = headers.get(DESTINATION_TOKEN_HEADER).ok_or_else(|| {
        "Could not use the active project destination: missing destination token metadata"
            .to_string()
    })?;
    let raw = value.to_str().map_err(|_| {
        "Could not use the active project destination: invalid destination token metadata"
            .to_string()
    })?;
    parse_destination_token(raw)
}

fn request_destination_token(request: &Request<'_>) -> Result<u64, String> {
    destination_token_from_headers(request.headers())
}

#[derive(Serialize)]
pub struct PickedProjectFile {
    #[serde(rename = "pendingToken", skip_serializing_if = "Option::is_none")]
    pending_token: Option<String>,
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
/// one exists, a bounded destination token and whether a write to it
/// succeeded. A fresh New project clears it (see `clear_active_project_file`)
/// so an MCP save can never overwrite the previously opened file.
///
/// `previous` supports explicit restore of the last dialog destination.
/// Both UI and MCP opens keep a separate pending path until commit. A
/// component pick reads bytes without changing either destination.
///
/// `token` advances on every destination change. Active saves carry the
/// token they captured; a stalled save whose destination was replaced,
/// restored or cleared before the command runs is suppressed instead of
/// writing into the new destination.
#[derive(Default)]
struct ActiveProjectState {
    pending: Option<(u64, PathBuf)>,
    path: Option<PathBuf>,
    previous: Option<Option<PathBuf>>,
    token: u64,
}

static ACTIVE_PROJECT_STATE: OnceLock<Mutex<ActiveProjectState>> = OnceLock::new();

fn active_project_state() -> MutexGuard<'static, ActiveProjectState> {
    ACTIVE_PROJECT_STATE
        .get_or_init(|| Mutex::new(ActiveProjectState::default()))
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn next_destination_token(state: &mut ActiveProjectState) -> u64 {
    state.token = state.token.wrapping_add(1);
    if state.token == 0 {
        state.token = 1;
    }
    state.token
}

fn remember_active_project_path(path: PathBuf) {
    let mut state = active_project_state();
    state.previous = Some(state.path.clone());
    state.path = Some(path);
    next_destination_token(&mut state);
}

fn restore_active_project_path() {
    let mut state = active_project_state();
    let previous = state.previous.take();
    if let Some(previous) = previous {
        state.path = previous;
        next_destination_token(&mut state);
    }
}

fn clear_active_project_path() {
    let mut state = active_project_state();
    state.path = None;
    state.pending = None;
    state.previous = None;
    next_destination_token(&mut state);
}

fn current_active_project_path() -> Option<PathBuf> {
    active_project_state().path.clone()
}

fn current_active_project_token() -> Option<String> {
    let state = active_project_state();
    state.path.as_ref().map(|_| state.token.to_string())
}

/// Write `bytes` to the active authorized destination, if any. `Ok(None)`
/// means no destination was ever authorized (or it was cleared by New);
/// the atomic staged write otherwise replaces the destination.
#[cfg(test)]
fn save_active_project(bytes: &[u8]) -> Result<Option<String>, String> {
    match current_active_project_path() {
        None => Ok(None),
        Some(path) => write_project_atomically(&path, bytes).map(Some),
    }
}

/// Write `bytes` to the active destination only when `expected_token` still
/// identifies the current destination. A mismatch is a suppressed stale
/// write (`Ok(None)`), leaving the replaced/cleared destination untouched.
fn save_active_project_with_token(
    bytes: &[u8],
    expected_token: u64,
) -> Result<Option<String>, String> {
    let state = active_project_state();
    let Some(path) = state.path.clone() else {
        return Ok(None);
    };
    let current_token = state.token;
    drop(state);
    if current_token != expected_token {
        return Ok(None);
    }
    write_project_atomically(&path, bytes).map(Some)
}

fn read_project(path: &Path) -> Result<PickedProjectFile, String> {
    let bytes = std::fs::read(path)
        .map_err(|error| format!("Could not read the selected project: {error}"))?;
    Ok(PickedProjectFile {
        pending_token: None,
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
/// partial destination. Sprite-sheet exports keep their existing direct
/// write. Animated-export commands (GIF first, reusable for later formats)
/// use `write_export_file`, which refuses an existing destination instead of
/// silently overwriting it.
fn write_saved_file(extension: &str, path: &Path, bytes: &[u8]) -> Result<String, String> {
    if extension == PROJECT_EXTENSION || extension == GLB_EXTENSION {
        write_project_atomically(path, bytes)
    } else {
        write_selected(path, bytes)
    }
}

/// Create one new animated-export destination exclusively. Existing files
/// are rejected with a path-free error and left untouched, so the native
/// picker's explicit consent can never silently replace a file. A failed
/// write removes only the newly created destination.
fn write_export_file(_extension: &str, path: &Path, bytes: &[u8]) -> Result<String, String> {
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
        .map_err(|error| {
            if error.kind() == io::ErrorKind::AlreadyExists {
                "Could not write the selected file: the destination already exists".to_string()
            } else {
                format!("Could not write the selected file: {error}")
            }
        })?;
    if let Err(error) = file.write_all(bytes) {
        drop(file);
        let _ = std::fs::remove_file(path);
        return Err(format!("Could not write the selected file: {error}"));
    }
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

// A pending UI open must never redirect Save from the document still
// displayed during validation or Save / Discard / Cancel.
fn pick_project(path: PathBuf, stage: bool) -> Result<Option<PickedProjectFile>, String> {
    let mut picked = read_project(&path)?;
    if stage {
        static NEXT_PICK: AtomicU64 = AtomicU64::new(1);
        let token = NEXT_PICK.fetch_add(1, Ordering::Relaxed);
        active_project_state().pending = Some((token, path));
        picked.pending_token = Some(token.to_string());
    }
    Ok(Some(picked))
}

#[tauri::command]
pub fn activate_project_file(token: String) -> Result<(), String> {
    let expected = parse_destination_token(&token)?;
    let mut state = active_project_state();
    if state.pending.as_ref().map(|(id, _)| *id) != Some(expected) {
        return Err("The selected file is no longer pending".into());
    }
    state.path = state.pending.take().map(|(_, path)| path);
    state.previous = None;
    next_destination_token(&mut state);
    Ok(())
}

fn open_via_native_dialog(
    app: tauri::AppHandle,
    stage: bool,
) -> Result<Option<PickedProjectFile>, String> {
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
    pick_project(path, stage)
}

/// Pick and read one `.lowpoly` project. The dialog and read happen in the
/// native command so the webview only receives the selected bytes.
#[tauri::command]
pub async fn open_project_file(
    app: tauri::AppHandle,
    stage: bool,
) -> Result<Option<PickedProjectFile>, String> {
    #[cfg(feature = "wdio-webdriver")]
    match wdio_mode().as_str() {
        "cancel" => return Ok(None),
        "fail" => return Err("Injected WDIO open failure".to_string()),
        "success" | "invalid" => return pick_project(wdio_path("LOWPOLY_WDIO_OPEN_PATH")?, stage),
        _ => {}
    }

    open_via_native_dialog(app, stage)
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
    bytes: &[u8],
    allow_overwrite: bool,
) -> Result<Option<String>, String> {
    let write = |path: &Path| {
        if allow_overwrite {
            write_saved_file(extension, path, bytes)
        } else {
            write_export_file(extension, path, bytes)
        }
    };
    #[cfg(feature = "wdio-webdriver")]
    match wdio_mode().as_str() {
        "cancel" => return Ok(None),
        "fail" => return Err(format!("Injected WDIO {extension} save failure")),
        "success" => {
            let variable = match extension {
                GLB_EXTENSION => "LOWPOLY_WDIO_GLB_PATH",
                SPRITE_SHEET_EXTENSION => "LOWPOLY_WDIO_SPRITES_PATH",
                GIF_EXTENSION => "LOWPOLY_WDIO_GIF_PATH",
                APNG_EXTENSION => "LOWPOLY_WDIO_APNG_PATH",
                WEBP_EXTENSION => "LOWPOLY_WDIO_WEBP_PATH",
                WEBM_EXTENSION => "LOWPOLY_WDIO_WEBM_PATH",
                _ => "LOWPOLY_WDIO_SAVE_PATH",
            };
            let path = wdio_path(variable)?;
            let saved = write(&path);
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
    let saved = write(&path);
    if saved.is_ok() && extension == PROJECT_EXTENSION {
        remember_active_project_path(path);
    }
    saved.map(Some)
}

#[tauri::command]
pub async fn save_project_file(
    app: tauri::AppHandle,
    request: Request<'_>,
) -> Result<Option<String>, String> {
    let bytes = request_bytes(&request)?;
    let suggested_name = request_display_name(&request)?;
    save_file(
        app,
        "Save Project",
        "Lowpoly project",
        PROJECT_EXTENSION,
        &suggested_name,
        bytes,
        true,
    )
    .await
}

/// Whether an authorized active project destination exists. The path
/// itself is never returned to the webview or any MCP caller.
#[tauri::command]
pub fn has_active_project_file() -> bool {
    current_active_project_path().is_some()
}

/// Bounded path-free token identifying the current active destination
/// incarnation. Returns `None` when no destination exists.
#[tauri::command]
pub fn active_project_file_token() -> Option<String> {
    current_active_project_token()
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
/// dialog. `Ok(None)` reports that no destination exists or that the
/// destination token no longer matches (the caller maps that to `unsaved`
/// or a suppressed stale write and must not fall back to a dialog).
#[tauri::command]
pub async fn save_active_project_file(request: Request<'_>) -> Result<Option<String>, String> {
    let bytes = request_bytes(&request)?;
    let token = request_destination_token(&request)?;
    #[cfg(feature = "wdio-webdriver")]
    if wdio_mode() == "success" {
        if let Ok(path) = wdio_path("LOWPOLY_WDIO_SAVE_PATH") {
            let saved = write_saved_file(PROJECT_EXTENSION, &path, bytes);
            if saved.is_ok() {
                remember_active_project_path(path);
            }
            return saved.map(Some);
        }
    }
    save_active_project_with_token(bytes, token)
}

#[tauri::command]
pub async fn save_glb_file(
    app: tauri::AppHandle,
    request: Request<'_>,
) -> Result<Option<String>, String> {
    let bytes = request_bytes(&request)?;
    let suggested_name = request_display_name(&request)?;
    save_file(
        app,
        "Export GLB",
        "glTF binary",
        GLB_EXTENSION,
        &suggested_name,
        bytes,
        true,
    )
    .await
}

#[tauri::command]
pub async fn save_sprites_file(
    app: tauri::AppHandle,
    request: Request<'_>,
) -> Result<Option<String>, String> {
    let bytes = request_bytes(&request)?;
    let suggested_name = request_display_name(&request)?;
    save_file(
        app,
        "Export Sprite Sheet",
        "PNG image",
        SPRITE_SHEET_EXTENSION,
        &suggested_name,
        bytes,
        true,
    )
    .await
}

#[tauri::command]
pub async fn save_gif_file(
    app: tauri::AppHandle,
    request: Request<'_>,
) -> Result<Option<String>, String> {
    let bytes = request_bytes(&request)?;
    let suggested_name = request_display_name(&request)?;
    save_file(
        app,
        "Export GIF",
        "GIF image",
        GIF_EXTENSION,
        &suggested_name,
        bytes,
        false,
    )
    .await
}

#[tauri::command]
pub async fn save_apng_file(
    app: tauri::AppHandle,
    request: Request<'_>,
) -> Result<Option<String>, String> {
    let bytes = request_bytes(&request)?;
    let suggested_name = request_display_name(&request)?;
    save_file(
        app,
        "Export APNG",
        "APNG image",
        APNG_EXTENSION,
        &suggested_name,
        bytes,
        false,
    )
    .await
}

#[tauri::command]
pub async fn save_webp_file(
    app: tauri::AppHandle,
    request: Request<'_>,
) -> Result<Option<String>, String> {
    let bytes = request_bytes(&request)?;
    let suggested_name = request_display_name(&request)?;
    save_file(
        app,
        "Export WebP",
        "WebP image",
        WEBP_EXTENSION,
        &suggested_name,
        bytes,
        false,
    )
    .await
}

#[tauri::command]
pub async fn save_webm_file(
    app: tauri::AppHandle,
    request: Request<'_>,
) -> Result<Option<String>, String> {
    let bytes = request_bytes(&request)?;
    let suggested_name = request_display_name(&request)?;
    save_file(
        app,
        "Export WebM",
        "WebM video",
        WEBM_EXTENSION,
        &suggested_name,
        bytes,
        false,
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
            keep_extension(PathBuf::from("/tmp/model-walk.gif"), GIF_EXTENSION),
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
    fn gif_export_write_creates_a_new_file_with_exact_bytes() {
        let dir = TestDir::new("gif export create");
        let path = dir.0.join("model-walk.gif");
        let bytes: &[u8] = b"GIF89a\x01\x00\x01\x00";

        assert_eq!(
            write_export_file(GIF_EXTENSION, &path, bytes).unwrap(),
            "model-walk.gif"
        );
        assert_eq!(std::fs::read(&path).unwrap(), bytes);
        assert_eq!(dir.entries(), vec!["model-walk.gif".to_string()]);
    }

    #[test]
    fn gif_export_write_rejects_an_existing_destination_without_overwriting() {
        let dir = TestDir::new("gif export existing");
        let path = dir.0.join("model-walk.gif");
        let old_bytes: Vec<u8> = vec![0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 1, 2, 3];
        std::fs::write(&path, &old_bytes).unwrap();

        let result = write_export_file(GIF_EXTENSION, &path, b"new gif bytes");
        let message = result.unwrap_err();

        assert!(
            message.contains("already exists"),
            "unexpected message: {message}"
        );
        assert!(
            !message.contains(dir.0.to_string_lossy().as_ref()),
            "error must stay path-free: {message}"
        );
        assert_eq!(std::fs::read(&path).unwrap(), old_bytes);
        assert_eq!(dir.entries(), vec!["model-walk.gif".to_string()]);
    }

    #[test]
    fn gif_export_failure_reports_a_path_free_error_and_leaves_no_file() {
        let dir = TestDir::new("gif export failure");
        let path = dir.0.join("missing").join("model-walk.gif");

        let result = write_export_file(GIF_EXTENSION, &path, b"GIF89a");
        let message = result.unwrap_err();

        assert!(
            message.starts_with("Could not write the selected file:"),
            "unexpected message: {message}"
        );
        assert!(!message.contains(dir.0.to_string_lossy().as_ref()));
        assert!(!path.exists());
    }

    #[test]
    fn keeps_a_suggested_apng_name_and_adds_the_extension_when_missing() {
        assert_eq!(
            keep_extension(PathBuf::from("/tmp/model-walk.apng"), APNG_EXTENSION),
            PathBuf::from("/tmp/model-walk.apng")
        );
        assert_eq!(
            keep_extension(PathBuf::from("/tmp/model-walk"), APNG_EXTENSION),
            PathBuf::from("/tmp/model-walk.apng")
        );
    }

    #[test]
    fn apng_export_write_creates_a_new_file_with_exact_bytes() {
        let dir = TestDir::new("apng export create");
        let path = dir.0.join("model-walk.apng");
        let bytes: &[u8] = b"\x89PNG\r\n\x1a\n\x01\x02";

        assert_eq!(
            write_export_file(APNG_EXTENSION, &path, bytes).unwrap(),
            "model-walk.apng"
        );
        assert_eq!(std::fs::read(&path).unwrap(), bytes);
        assert_eq!(dir.entries(), vec!["model-walk.apng".to_string()]);
    }

    #[test]
    fn apng_export_write_rejects_an_existing_destination_without_overwriting() {
        let dir = TestDir::new("apng export existing");
        let path = dir.0.join("model-walk.apng");
        let old_bytes: Vec<u8> = vec![0x89, 0x50, 0x4e, 0x47, 1, 2, 3];
        std::fs::write(&path, &old_bytes).unwrap();

        let result = write_export_file(APNG_EXTENSION, &path, b"new apng bytes");
        let message = result.unwrap_err();

        assert!(
            message.contains("already exists"),
            "unexpected message: {message}"
        );
        assert!(
            !message.contains(dir.0.to_string_lossy().as_ref()),
            "error must stay path-free: {message}"
        );
        assert_eq!(std::fs::read(&path).unwrap(), old_bytes);
        assert_eq!(dir.entries(), vec!["model-walk.apng".to_string()]);
    }

    #[test]
    fn apng_export_failure_reports_a_path_free_error_and_leaves_no_file() {
        let dir = TestDir::new("apng export failure");
        let path = dir.0.join("missing").join("model-walk.apng");

        let result = write_export_file(APNG_EXTENSION, &path, b"\x89PNG");
        let message = result.unwrap_err();

        assert!(
            message.starts_with("Could not write the selected file:"),
            "unexpected message: {message}"
        );
        assert!(!message.contains(dir.0.to_string_lossy().as_ref()));
        assert!(!path.exists());
    }

    #[test]
    fn keeps_a_suggested_webp_name_and_adds_the_extension_when_missing() {
        assert_eq!(
            keep_extension(PathBuf::from("/tmp/model-walk.webp"), WEBP_EXTENSION),
            PathBuf::from("/tmp/model-walk.webp")
        );
        assert_eq!(
            keep_extension(PathBuf::from("/tmp/model-walk"), WEBP_EXTENSION),
            PathBuf::from("/tmp/model-walk.webp")
        );
    }

    #[test]
    fn webp_export_write_creates_a_new_file_with_exact_bytes() {
        let dir = TestDir::new("webp export create");
        let path = dir.0.join("model-walk.webp");
        let bytes: &[u8] = b"RIFF\x00\x00\x00\x00WEBP";

        assert_eq!(
            write_export_file(WEBP_EXTENSION, &path, bytes).unwrap(),
            "model-walk.webp"
        );
        assert_eq!(std::fs::read(&path).unwrap(), bytes);
        assert_eq!(dir.entries(), vec!["model-walk.webp".to_string()]);
    }

    #[test]
    fn webp_export_write_rejects_an_existing_destination_without_overwriting() {
        let dir = TestDir::new("webp export existing");
        let path = dir.0.join("model-walk.webp");
        let old_bytes: Vec<u8> = vec![0x52, 0x49, 0x46, 0x46, 1, 2, 3];
        std::fs::write(&path, &old_bytes).unwrap();

        let result = write_export_file(WEBP_EXTENSION, &path, b"new webp bytes");
        let message = result.unwrap_err();

        assert!(
            message.contains("already exists"),
            "unexpected message: {message}"
        );
        assert!(
            !message.contains(dir.0.to_string_lossy().as_ref()),
            "error must stay path-free: {message}"
        );
        assert_eq!(std::fs::read(&path).unwrap(), old_bytes);
        assert_eq!(dir.entries(), vec!["model-walk.webp".to_string()]);
    }

    #[test]
    fn webp_export_failure_reports_a_path_free_error_and_leaves_no_file() {
        let dir = TestDir::new("webp export failure");
        let path = dir.0.join("missing").join("model-walk.webp");

        let result = write_export_file(WEBP_EXTENSION, &path, b"RIFF");
        let message = result.unwrap_err();

        assert!(
            message.starts_with("Could not write the selected file:"),
            "unexpected message: {message}"
        );
        assert!(!message.contains(dir.0.to_string_lossy().as_ref()));
        assert!(!path.exists());
    }

    #[test]
    fn keeps_a_suggested_webm_name_and_adds_the_extension_when_missing() {
        assert_eq!(
            keep_extension(PathBuf::from("/tmp/model-walk.webm"), WEBM_EXTENSION),
            PathBuf::from("/tmp/model-walk.webm")
        );
        assert_eq!(
            keep_extension(PathBuf::from("/tmp/model-walk"), WEBM_EXTENSION),
            PathBuf::from("/tmp/model-walk.webm")
        );
    }

    #[test]
    fn webm_export_write_creates_a_new_file_with_exact_bytes() {
        let dir = TestDir::new("webm export create");
        let path = dir.0.join("model-walk.webm");
        let bytes: &[u8] = b"\x1a\x45\xdf\xa3webm";

        assert_eq!(
            write_export_file(WEBM_EXTENSION, &path, bytes).unwrap(),
            "model-walk.webm"
        );
        assert_eq!(std::fs::read(&path).unwrap(), bytes);
        assert_eq!(dir.entries(), vec!["model-walk.webm".to_string()]);
    }

    #[test]
    fn webm_export_write_rejects_an_existing_destination_without_overwriting() {
        let dir = TestDir::new("webm export existing");
        let path = dir.0.join("model-walk.webm");
        let old_bytes: Vec<u8> = vec![0x1a, 0x45, 0xdf, 0xa3, 1, 2, 3];
        std::fs::write(&path, &old_bytes).unwrap();

        let result = write_export_file(WEBM_EXTENSION, &path, b"new webm bytes");
        let message = result.unwrap_err();

        assert!(
            message.contains("already exists"),
            "unexpected message: {message}"
        );
        assert!(
            !message.contains(dir.0.to_string_lossy().as_ref()),
            "error must stay path-free: {message}"
        );
        assert_eq!(std::fs::read(&path).unwrap(), old_bytes);
        assert_eq!(dir.entries(), vec!["model-walk.webm".to_string()]);
    }

    #[test]
    fn webm_export_failure_reports_a_path_free_error_and_leaves_no_file() {
        let dir = TestDir::new("webm export failure");
        let path = dir.0.join("missing").join("model-walk.webm");

        let result = write_export_file(WEBM_EXTENSION, &path, b"\x1a\x45\xdf\xa3");
        let message = result.unwrap_err();

        assert!(
            message.starts_with("Could not write the selected file:"),
            "unexpected message: {message}"
        );
        assert!(!message.contains(dir.0.to_string_lossy().as_ref()));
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
    fn staged_open_preserves_save_target_until_commit() {
        let _guard = ACTIVE_PATH_TEST_LOCK.lock().unwrap();
        let dir = TestDir::new("pending open");
        let original = dir.0.join("a.lowpoly");
        let candidate = dir.0.join("b.lowpoly");
        std::fs::write(&candidate, b"untouched").unwrap();
        clear_active_project_path();
        remember_active_project_path(original.clone());
        let picked = pick_project(candidate.clone(), true).unwrap().unwrap();
        let component = dir.0.join("component.lowpoly");
        std::fs::write(&component, b"component").unwrap();
        assert!(pick_project(component, false)
            .unwrap()
            .unwrap()
            .pending_token
            .is_none());
        save_active_project(b"current").unwrap();
        assert_eq!(std::fs::read(original).unwrap(), b"current");
        assert_eq!(std::fs::read(&candidate).unwrap(), b"untouched");
        let token = picked.pending_token.unwrap();
        activate_project_file(token.clone()).unwrap();
        assert!(activate_project_file(token).is_err());
        assert_eq!(current_active_project_path(), Some(candidate));
        clear_active_project_path();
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

    fn fnv1a(bytes: &[u8]) -> u64 {
        let mut hash = 0xcbf29ce484222325u64;
        for byte in bytes {
            hash ^= u64::from(*byte);
            hash = hash.wrapping_mul(0x100000001b3);
        }
        hash
    }

    fn header_map(name: &'static str, value: &str) -> HeaderMap {
        let mut headers = HeaderMap::new();
        headers.insert(
            tauri::http::HeaderName::from_static(name),
            tauri::http::HeaderValue::from_str(value).unwrap(),
        );
        headers
    }

    fn display_headers(value: &str) -> HeaderMap {
        header_map(DISPLAY_NAME_HEADER, value)
    }

    fn token_headers(value: &str) -> HeaderMap {
        header_map(DESTINATION_TOKEN_HEADER, value)
    }

    #[test]
    fn raw_request_body_extracts_exact_bytes_and_rejects_json() {
        let raw = InvokeBody::Raw(vec![0, 1, 127, 128, 255]);
        assert_eq!(raw_request_bytes(&raw).unwrap(), &[0, 1, 127, 128, 255]);
        let empty = InvokeBody::Raw(Vec::new());
        assert_eq!(raw_request_bytes(&empty).unwrap(), &[] as &[u8]);
        let error =
            raw_request_bytes(&InvokeBody::Json(serde_json::json!({ "bytes": [1] }))).unwrap_err();
        assert!(
            error.contains("raw binary request body"),
            "unexpected message: {error}"
        );
    }

    #[test]
    fn display_name_metadata_decodes_unicode_and_preserves_extensions() {
        let headers = display_headers("%E6%8E%A2%E6%A4%9C%20project.lowpoly");
        assert_eq!(
            display_name_from_headers(&headers).unwrap(),
            "探検 project.lowpoly"
        );
        assert_eq!(
            keep_extension(PathBuf::from("/tmp/探検 project"), PROJECT_EXTENSION),
            PathBuf::from("/tmp/探検 project.lowpoly")
        );
        assert_eq!(
            keep_extension(
                PathBuf::from("/tmp/探検 project.lowpoly"),
                PROJECT_EXTENSION
            ),
            PathBuf::from("/tmp/探検 project.lowpoly")
        );
        assert_eq!(
            keep_extension(PathBuf::from("/tmp/探検-sprites"), SPRITE_SHEET_EXTENSION),
            PathBuf::from("/tmp/探検-sprites.png")
        );

        let dir = TestDir::new("unicode name");
        let path = dir.0.join("探検 project.lowpoly");
        let bytes = b"unicode archive bytes";
        assert_eq!(
            write_saved_file(PROJECT_EXTENSION, &path, bytes).unwrap(),
            "探検 project.lowpoly"
        );
        assert_eq!(std::fs::read(&path).unwrap(), bytes);
    }

    #[test]
    fn display_name_metadata_rejects_missing_and_invalid_values() {
        let missing = display_name_from_headers(&HeaderMap::new()).unwrap_err();
        assert!(
            missing.contains("missing display name metadata"),
            "{missing}"
        );

        let invalid = [
            "",
            "%20%20",
            "%2F",
            "%5C",
            "%3A",
            "%00",
            "%1F",
            "%7F",
            "%C2%85",
            "..",
            ".",
            "%2E%2E",
            "%2E",
            "../evil.lowpoly",
            "dir%2Fevil.lowpoly",
            "Crate project.lowpoly",
            "%",
            "%2",
            "%ZZ",
            "%FF",
            "%E6%8E",
        ];
        for raw in invalid {
            let result = display_name_from_headers(&display_headers(raw));
            assert!(
                result.as_ref().is_err_and(
                    |message| message.starts_with("Could not use the suggested file name:")
                ),
                "expected rejection for {raw:?}, got {result:?}"
            );
        }

        let too_long = "a".repeat(MAX_DISPLAY_NAME_BYTES + 1);
        let result = display_name_from_headers(&display_headers(&too_long));
        assert!(
            result
                .as_ref()
                .is_err_and(|message| message.contains("too long")),
            "expected length rejection, got {result:?}"
        );
        let too_long_encoded = "%41".repeat(MAX_DISPLAY_NAME_BYTES + 1);
        let result = display_name_from_headers(&display_headers(&too_long_encoded));
        assert!(
            result
                .as_ref()
                .is_err_and(|message| message.contains("too long")),
            "expected encoded length rejection, got {result:?}"
        );
    }

    #[test]
    fn destination_token_metadata_validates_format_and_bounds() {
        assert_eq!(
            destination_token_from_headers(&token_headers("42")).unwrap(),
            42
        );
        assert_eq!(
            destination_token_from_headers(&token_headers("18446744073709551615")).unwrap(),
            u64::MAX
        );

        let missing = destination_token_from_headers(&HeaderMap::new()).unwrap_err();
        assert!(
            missing.contains("missing destination token metadata"),
            "{missing}"
        );

        for raw in [
            "",
            "0",
            "01",
            "-1",
            "+1",
            "abc",
            "1 ",
            " 1",
            "123456789012345678901",
            "18446744073709551616",
        ] {
            let result = destination_token_from_headers(&token_headers(raw));
            assert!(
                result
                    .as_ref()
                    .is_err_and(|message| message.contains("invalid destination token metadata")),
                "expected token rejection for {raw:?}, got {result:?}"
            );
        }
    }

    #[test]
    fn empty_payload_writes_zero_bytes_atomically() {
        let dir = TestDir::new("empty payload");
        let path = dir.0.join("empty.glb");

        assert_eq!(
            write_saved_file(GLB_EXTENSION, &path, &[]).unwrap(),
            "empty.glb"
        );
        assert_eq!(std::fs::read(&path).unwrap(), b"");
        assert_eq!(dir.entries(), vec!["empty.glb".to_string()]);
    }

    #[test]
    fn large_payload_round_trips_with_matching_digest() {
        let dir = TestDir::new("large payload");
        let path = dir.0.join("large.lowpoly");
        let bytes: Vec<u8> = (0..1024 * 1024)
            .map(|index| ((index * 31 + 7) % 251) as u8)
            .collect();
        let expected_digest = fnv1a(&bytes);

        assert_eq!(
            write_saved_file(PROJECT_EXTENSION, &path, &bytes).unwrap(),
            "large.lowpoly"
        );
        let written = std::fs::read(&path).unwrap();
        assert_eq!(written, bytes);
        assert_eq!(fnv1a(&written), expected_digest);
        assert_eq!(dir.entries(), vec!["large.lowpoly".to_string()]);
    }

    #[test]
    fn destination_token_advances_on_every_change_and_clears() {
        let _guard = ACTIVE_PATH_TEST_LOCK.lock().unwrap();
        let dir = TestDir::new("destination token");
        let first = dir.0.join("first.lowpoly");
        let second = dir.0.join("second.lowpoly");

        clear_active_project_path();
        assert_eq!(current_active_project_token(), None);
        remember_active_project_path(first.clone());
        let first_token = current_active_project_token().unwrap();
        let first_value = parse_destination_token(&first_token).unwrap();
        assert!(first_value > 0);

        remember_active_project_path(second.clone());
        let second_token = current_active_project_token().unwrap();
        assert_ne!(first_token, second_token);
        let second_value = parse_destination_token(&second_token).unwrap();
        assert!(second_value > first_value);

        restore_active_project_path();
        let restored_token = current_active_project_token().unwrap();
        assert_ne!(restored_token, second_token);
        assert_eq!(current_active_project_path(), Some(first));
        // Empty restore stack is a no-op and keeps the same token.
        restore_active_project_path();
        assert_eq!(current_active_project_token(), Some(restored_token));

        clear_active_project_path();
        assert_eq!(current_active_project_token(), None);
    }

    #[test]
    fn stalled_active_save_across_replacement_is_suppressed() {
        let _guard = ACTIVE_PATH_TEST_LOCK.lock().unwrap();
        let dir = TestDir::new("stalled active save");
        let old_path = dir.0.join("old.lowpoly");
        let replacement = dir.0.join("replacement.lowpoly");
        std::fs::write(&old_path, b"old destination bytes").unwrap();
        std::fs::write(&replacement, b"new destination bytes").unwrap();

        clear_active_project_path();
        remember_active_project_path(old_path.clone());
        let old_token = parse_destination_token(&current_active_project_token().unwrap()).unwrap();
        remember_active_project_path(replacement.clone());
        let new_token = parse_destination_token(&current_active_project_token().unwrap()).unwrap();

        // Project replacement happened after the old save captured its token:
        // neither destination is touched.
        assert_eq!(
            save_active_project_with_token(b"stale old project", old_token).unwrap(),
            None
        );
        assert_eq!(std::fs::read(&old_path).unwrap(), b"old destination bytes");
        assert_eq!(
            std::fs::read(&replacement).unwrap(),
            b"new destination bytes"
        );

        // The replacement's own token writes atomically to its destination.
        assert_eq!(
            save_active_project_with_token(b"new project bytes", new_token).unwrap(),
            Some("replacement.lowpoly".to_string())
        );
        assert_eq!(std::fs::read(&replacement).unwrap(), b"new project bytes");
        assert_eq!(std::fs::read(&old_path).unwrap(), b"old destination bytes");

        // A cleared destination suppresses a stalled save with the old token.
        clear_active_project_path();
        assert_eq!(
            save_active_project_with_token(b"late bytes", new_token).unwrap(),
            None
        );
        assert_eq!(std::fs::read(&replacement).unwrap(), b"new project bytes");
        assert_eq!(dir.entries(), vec!["old.lowpoly", "replacement.lowpoly"]);
    }
}
