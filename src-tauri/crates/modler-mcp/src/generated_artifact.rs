//! Private staging receipt resolution for generated components.

use std::fs::{self, OpenOptions};
use std::io::Read;
#[cfg(unix)]
use std::os::unix::fs::MetadataExt;
#[cfg(unix)]
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use base64::Engine;
use flate2::{Decompress, FlushDecompress, Status};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};

pub const MAX_COMPRESSED_BYTES: usize = 320 * 1024;
pub const MAX_DECODED_BYTES: usize = 4 * 1024 * 1024;
pub const MAX_FRAME_BYTES: usize = 512 * 1024;
pub const ARTIFACT_TTL_MS: u64 = 30 * 60 * 1000;
const ID_BYTES: usize = 32;

fn error(message: &str) -> String {
    message.to_owned()
}
fn safe_id(value: &str) -> bool {
    value.len() == ID_BYTES
        && value
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}
fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
        .min(u64::MAX as u128) as u64
}

fn root_from_env() -> Result<PathBuf, String> {
    let root = std::env::var_os("MODLER_GENERATED_ARTIFACT_DIR")
        .ok_or_else(|| error("generated artifact staging is not configured"))?;
    let path = PathBuf::from(root);
    let metadata = fs::symlink_metadata(&path)
        .map_err(|_| error("generated artifact staging is unavailable"))?;
    validate_root(&path, &metadata)?;
    Ok(path)
}

pub fn is_configured() -> bool {
    root_from_env().is_ok()
}

fn validate_root(path: &Path, metadata: &fs::Metadata) -> Result<(), String> {
    if !metadata.is_dir()
        || metadata.file_type().is_symlink()
        || metadata.mode() & 0o077 != 0
        || metadata.uid() != unsafe { libc::geteuid() }
    {
        return Err(error(
            "generated artifact staging must be a private directory",
        ));
    }
    if path.as_os_str().is_empty() {
        return Err(error("generated artifact staging is unavailable"));
    }
    Ok(())
}

fn decode_zlib(bytes: &[u8]) -> Result<Vec<u8>, String> {
    let mut decoder = Decompress::new(true);
    let mut output = vec![0; MAX_DECODED_BYTES + 1];
    let status = match decoder.decompress(bytes, &mut output, FlushDecompress::Finish) {
        Ok(status) => status,
        Err(_) if decoder.total_out() as usize > MAX_DECODED_BYTES => {
            return Err(error("artifact decoded size exceeds limit"))
        }
        Err(_) => return Err(error("artifact zlib stream is invalid")),
    };
    let produced = decoder.total_out() as usize;
    if produced > MAX_DECODED_BYTES {
        return Err(error("artifact decoded size exceeds limit"));
    }
    if status != Status::StreamEnd {
        return Err(error("artifact zlib stream is incomplete"));
    }
    if decoder.total_in() as usize != bytes.len() {
        return Err(error("artifact contains trailing data"));
    }
    output.truncate(produced);
    Ok(output)
}

fn validate_package(bytes: &[u8]) -> Result<(), String> {
    let value: Value =
        serde_json::from_slice(bytes).map_err(|_| error("artifact package JSON is invalid"))?;
    let object = value
        .as_object()
        .ok_or_else(|| error("artifact package must be an object"))?;
    let required = [
        "format",
        "modelKey",
        "instanceKey",
        "generatorVersion",
        "logicalIds",
        "rootId",
        "chunks",
    ];
    if object.len() != required.len() || required.iter().any(|key| !object.contains_key(*key)) {
        return Err(error("artifact package fields are invalid"));
    }
    if object.get("format").and_then(Value::as_str) != Some("modler-generated-v1") {
        return Err(error("artifact format is unsupported"));
    }
    for key in ["modelKey", "instanceKey", "generatorVersion", "rootId"] {
        if !object
            .get(key)
            .and_then(Value::as_str)
            .is_some_and(|value| !value.is_empty() && value.len() <= 128)
        {
            return Err(error("artifact package identity is invalid"));
        }
    }
    let ids = object
        .get("logicalIds")
        .and_then(Value::as_object)
        .ok_or_else(|| error("artifact logical ID table is invalid"))?;
    if ids.is_empty()
        || ids.len() > 512
        || ids.values().any(|id| {
            !id.as_str()
                .is_some_and(|value| !value.is_empty() && value.len() <= 128)
        })
    {
        return Err(error("artifact logical ID table exceeds limits"));
    }
    let mut unique_ids = std::collections::HashSet::new();
    if ids
        .values()
        .any(|id| !unique_ids.insert(id.as_str().unwrap_or_default()))
        || !ids
            .values()
            .any(|id| id.as_str() == object.get("rootId").and_then(Value::as_str))
    {
        return Err(error("artifact logical IDs collide or omit the root"));
    }
    let chunks = object
        .get("chunks")
        .and_then(Value::as_array)
        .ok_or_else(|| error("artifact chunks are invalid"))?;
    if chunks.is_empty() || chunks.len() > 4 {
        return Err(error("artifact chunk count exceeds limit"));
    }
    let mut total_commands = 0usize;
    let mut total_faces = 0usize;
    let mut total_corners = 0usize;
    for chunk in chunks {
        let commands = chunk
            .as_object()
            .and_then(|value| value.get("commands"))
            .and_then(Value::as_array)
            .ok_or_else(|| error("artifact command chunk is invalid"))?;
        if commands.is_empty() || commands.len() > 64 {
            return Err(error("artifact command chunk exceeds limit"));
        }
        total_commands += commands.len();
        for command in commands {
            let command = command
                .as_object()
                .ok_or_else(|| error("artifact command is invalid"))?;
            let kind = command
                .get("type")
                .and_then(Value::as_str)
                .ok_or_else(|| error("artifact command type is missing"))?;
            if !matches!(kind, "create-group" | "add-mesh") {
                return Err(error("artifact contains an unsupported command"));
            }
            let allowed: &[&str] = if kind == "create-group" {
                &[
                    "type",
                    "groupId",
                    "name",
                    "parentGroupId",
                    "position",
                    "rotation",
                    "scale",
                ]
            } else {
                &[
                    "type",
                    "partId",
                    "name",
                    "parentGroupId",
                    "position",
                    "rotation",
                    "scale",
                    "vertices",
                    "faces",
                    "baseColor",
                ]
            };
            if command.keys().any(|key| !allowed.contains(&key.as_str())) {
                return Err(error("artifact command contains an unsupported field"));
            }
            if kind == "add-mesh" {
                let faces = command
                    .get("faces")
                    .and_then(Value::as_array)
                    .ok_or_else(|| error("artifact mesh faces are invalid"))?;
                total_faces += faces.len();
                let corners: usize = faces
                    .iter()
                    .filter_map(Value::as_object)
                    .filter_map(|face| face.get("indices").and_then(Value::as_array))
                    .map(Vec::len)
                    .sum();
                total_corners += corners;
            }
        }
    }
    if total_commands > 256 || total_faces > 12_288 || total_corners > 32_768 {
        return Err(error("artifact geometry exceeds command or face limits"));
    }
    Ok(())
}

/// Verify the short receipt and return an IPC-safe payload with compressed bytes.
pub fn resolve(payload: Map<String, Value>) -> Result<Map<String, Value>, String> {
    resolve_from_root(payload, root_from_env()?, now_ms())
}

fn resolve_from_root(
    mut payload: Map<String, Value>,
    root: PathBuf,
    now: u64,
) -> Result<Map<String, Value>, String> {
    validate_root(
        &root,
        &fs::symlink_metadata(&root)
            .map_err(|_| error("generated artifact staging is unavailable"))?,
    )?;
    let artifact_id = payload
        .get("artifactId")
        .and_then(Value::as_str)
        .ok_or_else(|| error("artifactId is required"))?;
    let digest = payload
        .get("digest")
        .and_then(Value::as_str)
        .ok_or_else(|| error("digest is required"))?;
    let size = payload
        .get("compressedBytes")
        .and_then(Value::as_u64)
        .and_then(|v| usize::try_from(v).ok())
        .ok_or_else(|| error("compressedBytes is required"))?;
    let expiry = payload
        .get("expiresAt")
        .and_then(Value::as_u64)
        .ok_or_else(|| error("expiresAt is required"))?;
    if !safe_id(artifact_id)
        || digest.len() != 64
        || !digest
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
    {
        return Err(error("artifact receipt identifiers are invalid"));
    }
    if expiry < now {
        return Err(error("artifact receipt has expired"));
    }
    if expiry.saturating_sub(now) > ARTIFACT_TTL_MS {
        return Err(error("artifact receipt expiry exceeds the allowed TTL"));
    }
    if size == 0 || size > MAX_COMPRESSED_BYTES {
        return Err(error("artifact compressed size exceeds limit"));
    }
    let path = root.join(artifact_id);
    if path.parent() != Some(root.as_path()) {
        return Err(error("artifact path is invalid"));
    }
    let before = fs::symlink_metadata(&path).map_err(|_| error("artifact is unavailable"))?;
    if !before.is_file()
        || before.file_type().is_symlink()
        || before.len() != size as u64
        || before.nlink() != 1
    {
        return Err(error("artifact file is unsafe or has changed size"));
    }
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    options.custom_flags(libc::O_NOFOLLOW);
    let file = options
        .open(&path)
        .map_err(|_| error("artifact could not be opened"))?;
    let opened = file
        .metadata()
        .map_err(|_| error("artifact metadata is unavailable"))?;
    if !opened.is_file()
        || opened.len() != size as u64
        || opened.ino() != before.ino()
        || opened.uid() != unsafe { libc::geteuid() }
        || before.uid() != unsafe { libc::geteuid() }
    {
        return Err(error("artifact changed while opening"));
    }
    let modified = opened
        .modified()
        .map_err(|_| error("artifact modification time is unavailable"))?;
    let age_ms = SystemTime::now()
        .duration_since(modified)
        .map_err(|_| error("artifact file timestamp is invalid"))?
        .as_millis()
        .min(u64::MAX as u128) as u64;
    if age_ms > ARTIFACT_TTL_MS {
        return Err(error("artifact file has expired"));
    }
    let mut bytes = Vec::with_capacity(size);
    file.take(size as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| error("artifact could not be read"))?;
    if bytes.len() != size {
        return Err(error("artifact size changed while reading"));
    }
    let actual = format!("{:x}", Sha256::digest(&bytes));
    if actual != digest {
        return Err(error("artifact digest mismatch"));
    }
    let package = decode_zlib(&bytes)?;
    validate_package(&package)?;
    payload.insert(
        "compressedBytes".to_owned(),
        Value::String(base64::engine::general_purpose::STANDARD.encode(bytes)),
    );
    payload.remove("expiresAt");
    let encoded = serde_json::to_vec(&payload)
        .map_err(|_| error("generated request could not be encoded"))?;
    if encoded.len() > MAX_FRAME_BYTES - 4096 {
        return Err(error(
            "complete generated request exceeds native frame limit",
        ));
    }
    Ok(payload)
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::write::ZlibEncoder;
    use std::io::Write;
    use std::sync::atomic::{AtomicU64, Ordering};
    static NEXT: AtomicU64 = AtomicU64::new(0);
    fn temp_dir() -> PathBuf {
        let path = std::env::temp_dir().join(format!(
            "modler-artifact-test-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir(&path).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&path, fs::Permissions::from_mode(0o700)).unwrap();
        }
        path
    }
    fn receipt(id: &str, bytes: &[u8], digest: &str, expires: u64) -> Map<String, Value> {
        Map::from_iter([
            ("mode".into(), Value::String("preflight".into())),
            ("operation".into(), Value::String("create".into())),
            ("generation".into(), Value::from(1)),
            ("baseRevision".into(), Value::from(2)),
            ("artifactId".into(), Value::String(id.into())),
            ("digest".into(), Value::String(digest.into())),
            ("compressedBytes".into(), Value::from(bytes.len())),
            ("expiresAt".into(), Value::from(expires)),
        ])
    }
    fn compressed() -> Vec<u8> {
        let mut encoder = ZlibEncoder::new(Vec::new(), flate2::Compression::default());
        encoder.write_all(br#"{"format":"modler-generated-v1","modelKey":"crate","instanceKey":"one","generatorVersion":"1","logicalIds":{"root":"gen-one-root"},"rootId":"gen-one-root","chunks":[{"commands":[{"type":"create-group","groupId":"gen-one-root"}]}]}"#).unwrap();
        encoder.finish().unwrap()
    }
    #[test]
    fn bounded_zlib_rejects_trailing_and_overflow() {
        let bytes = compressed();
        let package = decode_zlib(&bytes).unwrap();
        assert!(validate_package(&package).is_ok());
        let mut trailing = bytes.clone();
        trailing.extend_from_slice(b"tail");
        assert_eq!(
            decode_zlib(&trailing).unwrap_err(),
            "artifact contains trailing data"
        );
    }

    #[test]
    fn receipt_resolves_only_verified_private_artifact_bytes() {
        let root = temp_dir();
        let now = now_ms();
        let expiry = now + ARTIFACT_TTL_MS;
        let id = "a".repeat(32);
        let bytes = compressed();
        fs::write(root.join(&id), &bytes).unwrap();
        let digest = format!("{:x}", Sha256::digest(&bytes));
        let resolved =
            resolve_from_root(receipt(&id, &bytes, &digest, expiry), root.clone(), now).unwrap();
        assert_eq!(
            resolved.get("compressedBytes").and_then(Value::as_str),
            Some(
                base64::engine::general_purpose::STANDARD
                    .encode(&bytes)
                    .as_str()
            )
        );
        assert_eq!(
            resolved.get("mode").and_then(Value::as_str),
            Some("preflight")
        );
        assert!(resolved.get("expiresAt").is_none());
        assert_eq!(
            resolve_from_root(
                receipt(&id, &bytes, &"0".repeat(64), expiry),
                root.clone(),
                now
            )
            .unwrap_err(),
            "artifact digest mismatch"
        );
        assert_eq!(
            resolve_from_root(receipt(&id, &bytes, &digest, now - 1), root.clone(), now)
                .unwrap_err(),
            "artifact receipt has expired"
        );
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn receipt_rejects_symlinks_insecure_roots_and_bad_streams() {
        let root = temp_dir();
        let now = now_ms();
        let expiry = now + ARTIFACT_TTL_MS;
        let id = "b".repeat(32);
        let bytes = compressed();
        let digest = format!("{:x}", Sha256::digest(&bytes));
        let target = root.join("target");
        fs::write(&target, &bytes).unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(&target, root.join(&id)).unwrap();
        assert!(
            resolve_from_root(receipt(&id, &bytes, &digest, expiry), root.clone(), now)
                .unwrap_err()
                .contains("unsafe")
        );
        fs::remove_file(root.join(&id)).unwrap();
        let mut trailing = bytes.clone();
        trailing.extend_from_slice(b"extra");
        fs::write(root.join(&id), &trailing).unwrap();
        let trailing_digest = format!("{:x}", Sha256::digest(&trailing));
        assert_eq!(
            resolve_from_root(
                receipt(&id, &trailing, &trailing_digest, expiry),
                root.clone(),
                now
            )
            .unwrap_err(),
            "artifact contains trailing data"
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&root, fs::Permissions::from_mode(0o755)).unwrap();
        }
        assert!(
            resolve_from_root(receipt(&id, &bytes, &digest, expiry), root.clone(), now)
                .unwrap_err()
                .contains("private directory")
        );
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn inflated_limit_and_complete_request_frame_limit_are_enforced() {
        let mut encoder = ZlibEncoder::new(Vec::new(), flate2::Compression::fast());
        encoder.write_all(&vec![0; MAX_DECODED_BYTES + 1]).unwrap();
        let expanded = encoder.finish().unwrap();
        assert_eq!(
            decode_zlib(&expanded).unwrap_err(),
            "artifact decoded size exceeds limit"
        );

        let bytes = compressed();
        let root = temp_dir();
        let now = now_ms();
        let expiry = now + ARTIFACT_TTL_MS;
        let id = "c".repeat(32);
        fs::write(root.join(&id), &bytes).unwrap();
        let digest = format!("{:x}", Sha256::digest(&bytes));
        let mut payload = receipt(&id, &bytes, &digest, expiry);
        payload.insert("padding".into(), Value::String("x".repeat(MAX_FRAME_BYTES)));
        assert_eq!(
            resolve_from_root(payload, root.clone(), now).unwrap_err(),
            "complete generated request exceeds native frame limit"
        );
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn forged_future_receipt_cannot_extend_file_lifetime() {
        let root = temp_dir();
        let now = now_ms();
        let bytes = compressed();
        let digest = format!("{:x}", Sha256::digest(&bytes));
        let id = "d".repeat(32);
        let path = root.join(&id);
        fs::write(&path, &bytes).unwrap();
        let file = fs::OpenOptions::new().write(true).open(&path).unwrap();
        let old = SystemTime::now() - std::time::Duration::from_millis(ARTIFACT_TTL_MS + 1000);
        file.set_times(fs::FileTimes::new().set_modified(old))
            .unwrap();
        assert_eq!(
            resolve_from_root(
                receipt(&id, &bytes, &digest, now + ARTIFACT_TTL_MS),
                root.clone(),
                now
            )
            .unwrap_err(),
            "artifact file has expired"
        );
        assert!(resolve_from_root(
            receipt(&id, &bytes, &digest, now + ARTIFACT_TTL_MS + 1),
            root.clone(),
            now
        )
        .unwrap_err()
        .contains("expiry exceeds"));
        fs::remove_dir_all(root).unwrap();
    }
}
