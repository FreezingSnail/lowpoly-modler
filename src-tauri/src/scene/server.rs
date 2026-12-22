//! User-private Unix socket listener for the desktop scene bridge.

use std::io::{self, Write};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;
#[cfg(test)]
use std::time::Instant;

use modler_scene_ipc::endpoint::{
    ensure_private_dir, prepare_socket_path, remove_owned_socket_after_listener, require_same_user,
    set_socket_owner_only, EndpointLock,
};
use modler_scene_ipc::{
    encode_frame, is_recovery_inspection, read_envelope, AttachmentFrame, Envelope, ErrorFrame,
    FrameError, RequestAction, RequestFrame, RequestPayload, ResultFrame,
    INSPECTION_TOO_LARGE_MESSAGE, MAX_INSPECTION_RESPONSE_BYTES, MAX_REQUEST_BYTES,
    MAX_RESPONSE_BYTES, PROTOCOL_VERSION,
};

use super::{AttachmentControl, SceneManager};

struct SocketControl {
    writer: Arc<Mutex<UnixStream>>,
}

impl AttachmentControl for SocketControl {
    fn signal_end(&self, attachment_id: &str, code: &str) {
        let message = match code {
            modler_scene_ipc::codes::PROJECT_REPLACED => {
                "The project was replaced. A full inspection may reconnect."
            }
            modler_scene_ipc::codes::SCENE_RESET => {
                "The editor session changed. Inspect the active project to reconnect."
            }
            modler_scene_ipc::codes::ACCESS_DENIED => "The scene connection was disconnected.",
            _ => "The scene attachment ended.",
        };
        let _ = write_value(
            &self.writer,
            &Envelope::Attachment(AttachmentFrame {
                state: modler_scene_ipc::AttachmentState::Ended,
                attachment_id: attachment_id.to_owned(),
                code: Some(code.to_owned()),
                message: Some(message.to_owned()),
            }),
        );
    }

    fn close(&self) {
        if let Ok(writer) = self.writer.lock() {
            let _ = writer.shutdown(std::net::Shutdown::Both);
        }
    }
}

/// Exact `new_project` payload shape: `{baseRevision, template}` with a
/// JavaScript-safe non-negative integer revision and a built-in template
/// name. No path, destination or force fields are accepted.
fn valid_new_project_payload(payload: &serde_json::Map<String, serde_json::Value>) -> bool {
    use serde_json::Value;

    payload.len() == 2
        && matches!(
            payload.get("baseRevision"),
            Some(Value::Number(number))
                if number.as_u64().is_some_and(|revision| revision <= 9_007_199_254_740_991)
        )
        && matches!(
            payload.get("template"),
            Some(Value::String(template)) if template == "blank" || template == "prop-starter"
        )
}

/// Exact picker payload shape shared by `open_project` and
/// `import_model`: `{baseRevision}` plus an optional string `requestId`
/// poll token. The revision is a JavaScript-safe non-negative integer;
/// no path or destination fields are accepted.
fn valid_open_project_payload(payload: &serde_json::Map<String, serde_json::Value>) -> bool {
    use serde_json::Value;

    let keys_ok = payload.len() == 1 && payload.contains_key("baseRevision")
        || payload.len() == 2
            && payload.contains_key("baseRevision")
            && payload.contains_key("requestId");
    keys_ok
        && matches!(
            payload.get("baseRevision"),
            Some(Value::Number(number))
                if number.as_u64().is_some_and(|revision| revision <= 9_007_199_254_740_991)
        )
        && match payload.get("requestId") {
            None => true,
            Some(Value::String(request_id)) => !request_id.is_empty() && request_id.len() <= 128,
            Some(_) => false,
        }
}

/// Exact `assign_normal_map` payload shape: a start
/// `{baseRevision, textureId}` plus optional `directXInput`/`strength`/
/// `enabled`, or a poll `{baseRevision, requestId}`. No path, filename,
/// destination or image-bytes fields are accepted.
fn valid_assign_normal_map_payload(payload: &serde_json::Map<String, serde_json::Value>) -> bool {
    use serde_json::Value;

    let revision_ok = matches!(
        payload.get("baseRevision"),
        Some(Value::Number(number))
            if number.as_u64().is_some_and(|revision| revision <= 9_007_199_254_740_991)
    );
    if !revision_ok {
        return false;
    }
    if payload.contains_key("requestId") {
        return payload.len() == 2
            && matches!(
                payload.get("requestId"),
                Some(Value::String(request_id))
                    if !request_id.is_empty() && request_id.len() <= 128
            );
    }
    let keys_ok = payload.keys().all(|key| {
        matches!(
            key.as_str(),
            "baseRevision" | "textureId" | "directXInput" | "strength" | "enabled"
        )
    });
    let texture_ok = matches!(
        payload.get("textureId"),
        Some(Value::String(texture_id)) if !texture_id.trim().is_empty()
    );
    let flags_ok = matches!(payload.get("directXInput"), None | Some(Value::Bool(_)))
        && matches!(payload.get("enabled"), None | Some(Value::Bool(_)));
    let strength_ok = match payload.get("strength") {
        None => true,
        Some(Value::Number(number)) => number
            .as_f64()
            .is_some_and(|strength| strength.is_finite() && (0.0..=4.0).contains(&strength)),
        Some(_) => false,
    };
    keys_ok && texture_ok && flags_ok && strength_ok
}

fn valid_generated_component_payload(payload: &serde_json::Map<String, serde_json::Value>) -> bool {
    use serde_json::Value;
    let allowed = [
        "mode",
        "operation",
        "generation",
        "baseRevision",
        "artifactId",
        "digest",
        "compressedBytes",
        "parentGroupId",
        "translation",
        "targetRootId",
    ];
    (7..=10).contains(&payload.len())
        && payload.keys().all(|key| allowed.contains(&key.as_str()))
        && matches!(payload.get("mode"), Some(Value::String(mode)) if mode == "preflight" || mode == "apply")
        && matches!(payload.get("operation"), Some(Value::String(operation)) if operation == "create" || operation == "regenerate")
        && matches!(payload.get("generation"), Some(Value::String(generation)) if !generation.is_empty() && generation.len() <= 128)
        && matches!(payload.get("baseRevision"), Some(Value::Number(number)) if number.as_u64().is_some_and(|n| n <= 9_007_199_254_740_991))
        && matches!(payload.get("artifactId"), Some(Value::String(id)) if id.len() == 32 && id.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase()))
        && matches!(payload.get("digest"), Some(Value::String(digest)) if digest.len() == 64 && digest.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase()))
        && matches!(payload.get("compressedBytes"), Some(Value::String(bytes)) if !bytes.is_empty() && bytes.len() <= 440_000 && bytes.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'+' || b == b'/' || b == b'='))
        && (payload.get("parentGroupId").is_none()
            || matches!(payload.get("parentGroupId"), Some(Value::String(parent)) if !parent.trim().is_empty() && parent.len() <= 128))
        && matches!(payload.get("translation"), None | Some(Value::Object(_)))
        && payload
            .get("translation")
            .and_then(serde_json::Value::as_object)
            .is_none_or(|translation| {
                translation.len() == 3
                    && ["x", "y", "z"].iter().all(|key| {
                        translation
                            .get(*key)
                            .and_then(serde_json::Value::as_f64)
                            .is_some_and(f64::is_finite)
                    })
            })
        && (payload.get("operation").and_then(Value::as_str) != Some("regenerate")
            || matches!(payload.get("targetRootId"), Some(Value::String(target)) if !target.trim().is_empty() && target.len() <= 128))
        && (payload.get("operation").and_then(Value::as_str) != Some("regenerate")
            || (!payload.contains_key("parentGroupId") && !payload.contains_key("translation")))
        && (payload.get("operation").and_then(Value::as_str) != Some("create")
            || payload.get("targetRootId").is_none())
        && payload.get("targetRootId").is_none_or(|target| {
            target
                .as_str()
                .is_some_and(|value| !value.trim().is_empty() && value.len() <= 128)
        })
}

fn write_frame(writer: &Arc<Mutex<UnixStream>>, frame: &[u8]) -> io::Result<()> {
    let mut writer = writer
        .lock()
        .map_err(|_| io::Error::new(io::ErrorKind::Other, "scene writer poisoned"))?;
    writer.write_all(frame)?;
    writer.flush()
}

fn write_value(writer: &Arc<Mutex<UnixStream>>, envelope: &Envelope) -> io::Result<()> {
    let frame = encode_frame(envelope, MAX_RESPONSE_BYTES).map_err(|error| {
        io::Error::new(io::ErrorKind::InvalidData, format!("scene frame: {error}"))
    })?;
    write_frame(writer, &frame)
}

fn send_error(
    writer: &Arc<Mutex<UnixStream>>,
    id: Option<String>,
    code: &str,
    message: impl Into<String>,
) {
    let _ = write_value(
        writer,
        &Envelope::Error(ErrorFrame {
            id,
            code: code.to_owned(),
            message: message.into(),
            details: None,
        }),
    );
}

/// Outcome of writing one renderer-originated reply.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ReplyWrite {
    /// The packed reply fit the bound and was written to the socket.
    Written,
    /// The packed reply exceeded the bound; a small correlated error was sent.
    TooLarge,
    /// Encoding or writing failed; no recovery may be claimed.
    Failed,
}

/// Encode and write one renderer reply under the response bound.
///
/// Both `Result` and `Error` replies share this path so an oversized error
/// cannot be silently dropped. An oversized reply becomes a small correlated
/// `scene-too-large` error and the connection remains usable.
fn write_reply(
    writer: &Arc<Mutex<UnixStream>>,
    request_id: &str,
    action: RequestAction,
    reply: &Envelope,
) -> ReplyWrite {
    let (limit, size_error) = if action == RequestAction::Inspect {
        (MAX_INSPECTION_RESPONSE_BYTES, INSPECTION_TOO_LARGE_MESSAGE)
    } else {
        (
            MAX_RESPONSE_BYTES,
            "The scene response exceeds the response bound.",
        )
    };
    match encode_frame(reply, limit) {
        Ok(frame) => match write_frame(writer, &frame) {
            Ok(()) => ReplyWrite::Written,
            Err(_) => ReplyWrite::Failed,
        },
        Err(FrameError::TooLarge { .. }) => {
            send_error(
                writer,
                Some(request_id.to_owned()),
                modler_scene_ipc::codes::SCENE_TOO_LARGE,
                size_error,
            );
            ReplyWrite::TooLarge
        }
        Err(error) => {
            send_error(
                writer,
                Some(request_id.to_owned()),
                modler_scene_ipc::codes::INCOMPATIBLE,
                format!("The scene response could not be encoded: {error}"),
            );
            ReplyWrite::Failed
        }
    }
}

/// Bind and start the scene listener. Failure here leaves normal editing intact.
pub fn start(manager: SceneManager) -> Result<PathBuf, String> {
    let config = manager.config().clone();
    let path = config.endpoint.clone();
    let parent = path
        .parent()
        .ok_or_else(|| "scene socket path has no parent directory".to_owned())?
        .to_path_buf();

    ensure_private_dir(&parent).map_err(|error| error.to_string())?;
    let lock = EndpointLock::acquire(&parent).map_err(|error| error.to_string())?;
    prepare_socket_path(&path).map_err(|error| error.to_string())?;

    let listener = UnixListener::bind(&path).map_err(|error| error.to_string())?;
    set_socket_owner_only(&path).map_err(|error| error.to_string())?;
    listener
        .set_nonblocking(true)
        .map_err(|error| error.to_string())?;

    let thread_manager = manager.clone();
    let thread_path = path.clone();
    let handle = std::thread::Builder::new()
        .name("modler-scene-socket".to_owned())
        .spawn(move || accept_loop(listener, thread_manager, thread_path, lock))
        .map_err(|error| error.to_string())?;
    manager.store_server_thread(handle);
    Ok(path)
}

fn accept_loop(listener: UnixListener, manager: SceneManager, path: PathBuf, lock: EndpointLock) {
    loop {
        if manager.is_stopped() {
            break;
        }
        match listener.accept() {
            Ok((stream, _)) => {
                if stream.set_nonblocking(false).is_err() {
                    continue;
                }
                let connection_manager = manager.clone();
                std::thread::Builder::new()
                    .name("modler-scene-connection".to_owned())
                    .spawn(move || {
                        let _ = handle_connection(stream, connection_manager);
                    })
                    .ok();
            }
            Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                std::thread::sleep(Duration::from_millis(40));
            }
            Err(_) if manager.is_stopped() => break,
            Err(_) => std::thread::sleep(Duration::from_millis(100)),
        }
    }

    drop(listener);
    let removal = remove_owned_socket_after_listener(&path);
    if let Err(error) = removal {
        eprintln!(
            "scene endpoint cleanup failed for {}: {error}",
            path.display()
        );
    }
    drop(lock);
}

fn handle_connection(mut stream: UnixStream, manager: SceneManager) -> Result<(), String> {
    require_same_user(&stream).map_err(|error| error.to_string())?;
    let writer =
        Arc::new(Mutex::new(stream.try_clone().map_err(|error| {
            format!("could not clone scene socket: {error}")
        })?));

    let hello_timeout = manager.config().hello_timeout;
    stream
        .set_read_timeout(Some(hello_timeout))
        .map_err(|error| error.to_string())?;

    let hello = match read_envelope(&mut stream, MAX_REQUEST_BYTES) {
        Ok(Envelope::Hello(hello)) => hello,
        Ok(_) => {
            send_error(
                &writer,
                None,
                modler_scene_ipc::codes::INCOMPATIBLE,
                "The first scene frame must be a hello.",
            );
            return Ok(());
        }
        Err(error) => {
            if matches!(error, modler_scene_ipc::FrameError::TooLarge { .. }) {
                send_error(
                    &writer,
                    None,
                    modler_scene_ipc::codes::SCENE_TOO_LARGE,
                    "The hello frame exceeds the scene limit.",
                );
            }
            return Err(error.to_string());
        }
    };

    if hello.version != PROTOCOL_VERSION {
        send_error(
            &writer,
            None,
            modler_scene_ipc::codes::INCOMPATIBLE,
            format!(
                "Scene protocol {} is not supported; this app uses {}.",
                hello.version, PROTOCOL_VERSION
            ),
        );
        return Ok(());
    }
    let control = Arc::new(SocketControl {
        writer: writer.clone(),
    });
    let attachment = match (hello.attach_ticket, hello.delegation) {
        (Some(ticket), Some(delegation)) => {
            manager.attach_with_ticket_delegated(hello.client_name, control, &ticket, delegation)
        }
        (Some(ticket), None) => manager.attach_with_ticket(hello.client_name, control, &ticket),
        (None, Some(delegation)) => {
            manager.attach_delegated(hello.client_name, control, delegation)
        }
        (None, None) => manager.attach(hello.client_name, control),
    };
    let attachment_id = match attachment {
        Ok(id) => id,
        Err(error) => {
            send_error(&writer, None, error.code, error.message);
            return Ok(());
        }
    };

    let call_timeout = manager.config().call_timeout;
    let outcome = (|| -> Result<(), String> {
        stream
            .set_read_timeout(None)
            .map_err(|error| error.to_string())?;
        write_value(
            &writer,
            &Envelope::Attachment(AttachmentFrame {
                state: modler_scene_ipc::AttachmentState::Approved,
                attachment_id: attachment_id.clone(),
                code: None,
                message: None,
            }),
        )
        .map_err(|error| error.to_string())?;

        loop {
            let envelope = match read_envelope(&mut stream, MAX_REQUEST_BYTES) {
                Ok(envelope) => envelope,
                Err(modler_scene_ipc::FrameError::TooLarge { .. }) => {
                    send_error(
                        &writer,
                        None,
                        modler_scene_ipc::codes::SCENE_TOO_LARGE,
                        "The scene request exceeds the request bound.",
                    );
                    return Ok(());
                }
                Err(error) => return Err(error.to_string()),
            };

            let request = match envelope {
                Envelope::Request(RequestFrame {
                    id,
                    action,
                    batch,
                    query,
                    render,
                    export,
                    save,
                    snapshot,
                    new_project,
                    open_project,
                    import_model,
                    insert_component,
                    assign_normal_map,
                }) => {
                    if id.is_empty() || id.len() > 256 {
                        send_error(
                            &writer,
                            Some(id),
                            modler_scene_ipc::codes::INCOMPATIBLE,
                            "The request id is invalid.",
                        );
                        continue;
                    }
                    let (
                        batch,
                        query,
                        render,
                        export,
                        save,
                        snapshot,
                        new_project,
                        open_project,
                        import_model,
                        insert_component,
                        assign_normal_map,
                        recovery_inspect,
                    ) = match action {
                        RequestAction::Inspect => {
                            if batch.is_some() {
                                send_error(
                                    &writer,
                                    Some(id),
                                    modler_scene_ipc::codes::INCOMPATIBLE,
                                    "inspect_scene does not accept a batch.",
                                );
                                continue;
                            }
                            if render.is_some() {
                                send_error(
                                    &writer,
                                    Some(id),
                                    modler_scene_ipc::codes::INCOMPATIBLE,
                                    "inspect_scene does not accept a render request.",
                                );
                                continue;
                            }
                            if export.is_some() {
                                send_error(
                                    &writer,
                                    Some(id),
                                    modler_scene_ipc::codes::INCOMPATIBLE,
                                    "inspect_scene does not accept an export request.",
                                );
                                continue;
                            }
                            if save.is_some()
                                || snapshot.is_some()
                                || new_project.is_some()
                                || open_project.is_some()
                                || import_model.is_some()
                                || insert_component.is_some()
                                || assign_normal_map.is_some()
                            {
                                send_error(
                                    &writer,
                                    Some(id),
                                    modler_scene_ipc::codes::INCOMPATIBLE,
                                    "inspect_scene does not accept a save, snapshot or new project or open project or import model or insert component request.",
                                );
                                continue;
                            }
                            let query = match query {
                                None => None,
                                Some(RequestPayload::Object(query)) => Some(query),
                                Some(RequestPayload::Null) => {
                                    send_error(
                                        &writer,
                                        Some(id),
                                        modler_scene_ipc::codes::INCOMPATIBLE,
                                        "The inspection query must be an object.",
                                    );
                                    continue;
                                }
                            };
                            let recovery_inspect = is_recovery_inspection(query.as_ref());
                            (
                                None,
                                query,
                                None,
                                None,
                                None,
                                None,
                                None,
                                None,
                                None,
                                None,
                                None,
                                recovery_inspect,
                            )
                        }
                        RequestAction::Apply => {
                            if query.is_some() {
                                send_error(
                                    &writer,
                                    Some(id),
                                    modler_scene_ipc::codes::INCOMPATIBLE,
                                    "apply_edits does not accept an inspection query.",
                                );
                                continue;
                            }
                            if render.is_some() {
                                send_error(
                                    &writer,
                                    Some(id),
                                    modler_scene_ipc::codes::INCOMPATIBLE,
                                    "apply_edits does not accept a render request.",
                                );
                                continue;
                            }
                            if export.is_some() {
                                send_error(
                                    &writer,
                                    Some(id),
                                    modler_scene_ipc::codes::INCOMPATIBLE,
                                    "apply_edits does not accept an export request.",
                                );
                                continue;
                            }
                            if save.is_some()
                                || snapshot.is_some()
                                || new_project.is_some()
                                || open_project.is_some()
                                || import_model.is_some()
                                || insert_component.is_some()
                                || assign_normal_map.is_some()
                            {
                                send_error(
                                    &writer,
                                    Some(id),
                                    modler_scene_ipc::codes::INCOMPATIBLE,
                                    "apply_edits does not accept a save, snapshot or new project or open project or import model or insert component request.",
                                );
                                continue;
                            }
                            let batch = match batch {
                                Some(RequestPayload::Object(batch)) => batch,
                                _ => {
                                    send_error(
                                        &writer,
                                        Some(id),
                                        modler_scene_ipc::codes::INCOMPATIBLE,
                                        "apply_edits requires an edit batch.",
                                    );
                                    continue;
                                }
                            };
                            (
                                Some(batch),
                                None,
                                None,
                                None,
                                None,
                                None,
                                None,
                                None,
                                None,
                                None,
                                None,
                                false,
                            )
                        }
                        RequestAction::Render => {
                            if batch.is_some()
                                || query.is_some()
                                || export.is_some()
                                || save.is_some()
                                || snapshot.is_some()
                                || new_project.is_some()
                                || open_project.is_some()
                                || import_model.is_some()
                                || insert_component.is_some()
                                || assign_normal_map.is_some()
                            {
                                send_error(
                                    &writer,
                                    Some(id),
                                    modler_scene_ipc::codes::INCOMPATIBLE,
                                    "render_scene does not accept a batch, inspection query, export, save, snapshot or new project or open project or import model or insert component request.",
                                );
                                continue;
                            }
                            let render = match render {
                                Some(RequestPayload::Object(render)) => render,
                                _ => {
                                    send_error(
                                        &writer,
                                        Some(id),
                                        modler_scene_ipc::codes::INCOMPATIBLE,
                                        "render_scene requires a render request.",
                                    );
                                    continue;
                                }
                            };
                            (
                                None,
                                None,
                                Some(render),
                                None,
                                None,
                                None,
                                None,
                                None,
                                None,
                                None,
                                None,
                                false,
                            )
                        }
                        RequestAction::Export => {
                            if batch.is_some()
                                || query.is_some()
                                || render.is_some()
                                || save.is_some()
                                || snapshot.is_some()
                                || new_project.is_some()
                                || open_project.is_some()
                                || import_model.is_some()
                                || insert_component.is_some()
                                || assign_normal_map.is_some()
                            {
                                send_error(
                                    &writer,
                                    Some(id),
                                    modler_scene_ipc::codes::INCOMPATIBLE,
                                    "export_scene does not accept a batch, inspection query, render, save, snapshot or new project or open project or import model or insert component request.",
                                );
                                continue;
                            }
                            let export = match export {
                                Some(RequestPayload::Object(export)) => export,
                                _ => {
                                    send_error(
                                        &writer,
                                        Some(id),
                                        modler_scene_ipc::codes::INCOMPATIBLE,
                                        "export_scene requires an export request.",
                                    );
                                    continue;
                                }
                            };
                            (
                                None,
                                None,
                                None,
                                Some(export),
                                None,
                                None,
                                None,
                                None,
                                None,
                                None,
                                None,
                                false,
                            )
                        }
                        RequestAction::SaveProject => {
                            if batch.is_some()
                                || query.is_some()
                                || render.is_some()
                                || export.is_some()
                                || snapshot.is_some()
                                || new_project.is_some()
                                || open_project.is_some()
                                || import_model.is_some()
                                || insert_component.is_some()
                                || assign_normal_map.is_some()
                            {
                                send_error(
                                    &writer,
                                    Some(id),
                                    modler_scene_ipc::codes::INCOMPATIBLE,
                                    "save_project does not accept a batch, inspection query, render, export, snapshot or new project or open project or import model or insert component request.",
                                );
                                continue;
                            }
                            let save = match save {
                                Some(RequestPayload::Object(save)) => save,
                                _ => {
                                    send_error(
                                        &writer,
                                        Some(id),
                                        modler_scene_ipc::codes::INCOMPATIBLE,
                                        "save_project requires a save request.",
                                    );
                                    continue;
                                }
                            };
                            (
                                None,
                                None,
                                None,
                                None,
                                Some(save),
                                None,
                                None,
                                None,
                                None,
                                None,
                                None,
                                false,
                            )
                        }
                        RequestAction::SnapshotProject => {
                            if batch.is_some()
                                || query.is_some()
                                || render.is_some()
                                || export.is_some()
                                || save.is_some()
                                || new_project.is_some()
                                || open_project.is_some()
                                || import_model.is_some()
                                || insert_component.is_some()
                                || assign_normal_map.is_some()
                            {
                                send_error(
                                    &writer,
                                    Some(id),
                                    modler_scene_ipc::codes::INCOMPATIBLE,
                                    "snapshot_project does not accept a batch, inspection query, render, export, save or new project or open project or import model or insert component request.",
                                );
                                continue;
                            }
                            let snapshot = match snapshot {
                                Some(RequestPayload::Object(snapshot)) => snapshot,
                                _ => {
                                    send_error(
                                        &writer,
                                        Some(id),
                                        modler_scene_ipc::codes::INCOMPATIBLE,
                                        "snapshot_project requires a snapshot request.",
                                    );
                                    continue;
                                }
                            };
                            (
                                None,
                                None,
                                None,
                                None,
                                None,
                                Some(snapshot),
                                None,
                                None,
                                None,
                                None,
                                None,
                                false,
                            )
                        }
                        RequestAction::NewProject => {
                            if batch.is_some()
                                || query.is_some()
                                || render.is_some()
                                || export.is_some()
                                || save.is_some()
                                || snapshot.is_some()
                                || open_project.is_some()
                                || import_model.is_some()
                                || insert_component.is_some()
                                || assign_normal_map.is_some()
                            {
                                send_error(
                                    &writer,
                                    Some(id),
                                    modler_scene_ipc::codes::INCOMPATIBLE,
                                    "new_project does not accept a batch, inspection query, render, export, save, snapshot or open project or import model or insert component request.",
                                );
                                continue;
                            }
                            let new_project = match new_project {
                                Some(RequestPayload::Object(new_project))
                                    if valid_new_project_payload(&new_project) =>
                                {
                                    new_project
                                }
                                _ => {
                                    send_error(
                                        &writer,
                                        Some(id),
                                        modler_scene_ipc::codes::INCOMPATIBLE,
                                        "new_project requires exactly {baseRevision, template} with a built-in template.",
                                    );
                                    continue;
                                }
                            };
                            (
                                None,
                                None,
                                None,
                                None,
                                None,
                                None,
                                Some(new_project),
                                None,
                                None,
                                None,
                                None,
                                false,
                            )
                        }
                        RequestAction::OpenProject => {
                            if batch.is_some()
                                || query.is_some()
                                || render.is_some()
                                || export.is_some()
                                || save.is_some()
                                || snapshot.is_some()
                                || new_project.is_some()
                                || import_model.is_some()
                                || insert_component.is_some()
                                || assign_normal_map.is_some()
                            {
                                send_error(
                                        &writer,
                                        Some(id),
                                        modler_scene_ipc::codes::INCOMPATIBLE,
                                        "open_project does not accept a batch, inspection query, render, export, save, snapshot, new project or import model or insert component request.",
                                    );
                                continue;
                            }
                            let open_project = match open_project {
                                Some(RequestPayload::Object(open_project))
                                    if valid_open_project_payload(&open_project) =>
                                {
                                    open_project
                                }
                                _ => {
                                    send_error(
                                            &writer,
                                            Some(id),
                                            modler_scene_ipc::codes::INCOMPATIBLE,
                                            "open_project requires {baseRevision} with an optional string requestId.",
                                        );
                                    continue;
                                }
                            };
                            (
                                None,
                                None,
                                None,
                                None,
                                None,
                                None,
                                None,
                                Some(open_project),
                                None,
                                None,
                                None,
                                false,
                            )
                        }
                        RequestAction::ImportModel => {
                            if batch.is_some()
                                || query.is_some()
                                || render.is_some()
                                || export.is_some()
                                || save.is_some()
                                || snapshot.is_some()
                                || new_project.is_some()
                                || open_project.is_some()
                                || insert_component.is_some()
                                || assign_normal_map.is_some()
                            {
                                send_error(
                                        &writer,
                                        Some(id),
                                        modler_scene_ipc::codes::INCOMPATIBLE,
                                        "import_model does not accept a batch, inspection query, render, export, save, snapshot, new project, open project or insert component request.",
                                    );
                                continue;
                            }
                            let import_model = match import_model {
                                Some(RequestPayload::Object(import_model))
                                    if valid_open_project_payload(&import_model) =>
                                {
                                    import_model
                                }
                                _ => {
                                    send_error(
                                            &writer,
                                            Some(id),
                                            modler_scene_ipc::codes::INCOMPATIBLE,
                                            "import_model requires {baseRevision} with an optional string requestId.",
                                        );
                                    continue;
                                }
                            };
                            (
                                None,
                                None,
                                None,
                                None,
                                None,
                                None,
                                None,
                                None,
                                Some(import_model),
                                None,
                                None,
                                false,
                            )
                        }
                        RequestAction::GeneratedComponent => {
                            if batch.is_some()
                                || render.is_some()
                                || export.is_some()
                                || save.is_some()
                                || snapshot.is_some()
                                || new_project.is_some()
                                || open_project.is_some()
                                || import_model.is_some()
                                || insert_component.is_some()
                                || assign_normal_map.is_some()
                            {
                                send_error(
                                    &writer,
                                    Some(id),
                                    modler_scene_ipc::codes::INCOMPATIBLE,
                                    "generatedComponent accepts only its query payload.",
                                );
                                continue;
                            }
                            let generated = match query {
                                Some(RequestPayload::Object(generated))
                                    if valid_generated_component_payload(&generated) =>
                                {
                                    generated
                                }
                                _ => {
                                    send_error(&writer, Some(id), modler_scene_ipc::codes::INCOMPATIBLE,
                                        "generatedComponent requires bounded mode, operation, generation, baseRevision and verified artifact fields.");
                                    continue;
                                }
                            };
                            (
                                None,
                                Some(generated),
                                None,
                                None,
                                None,
                                None,
                                None,
                                None,
                                None,
                                None,
                                None,
                                false,
                            )
                        }
                        RequestAction::CameraView | RequestAction::BakeNormals => {
                            if batch.is_some()
                                || render.is_some()
                                || export.is_some()
                                || save.is_some()
                                || snapshot.is_some()
                                || new_project.is_some()
                                || open_project.is_some()
                                || import_model.is_some()
                                || insert_component.is_some()
                                || assign_normal_map.is_some()
                            {
                                send_error(
                                        &writer,
                                        Some(id),
                                        modler_scene_ipc::codes::INCOMPATIBLE,
                                        "This action does not accept a batch, render, export, save, snapshot, new project, open project, import model or insert component request.",
                                    );
                                continue;
                            }
                            let bake = match query {
                                Some(RequestPayload::Object(bake)) => bake,
                                _ => {
                                    send_error(
                                        &writer,
                                        Some(id),
                                        modler_scene_ipc::codes::INCOMPATIBLE,
                                        "This action requires a query object.",
                                    );
                                    continue;
                                }
                            };
                            (
                                None,
                                Some(bake),
                                None,
                                None,
                                None,
                                None,
                                None,
                                None,
                                None,
                                None,
                                None,
                                false,
                            )
                        }
                        RequestAction::InsertComponent => {
                            if batch.is_some()
                                || query.is_some()
                                || render.is_some()
                                || export.is_some()
                                || save.is_some()
                                || snapshot.is_some()
                                || new_project.is_some()
                                || open_project.is_some()
                                || import_model.is_some()
                                || assign_normal_map.is_some()
                            {
                                send_error(
                                        &writer,
                                        Some(id),
                                        modler_scene_ipc::codes::INCOMPATIBLE,
                                        "insert_component does not accept a batch, inspection query, render, export, save, snapshot, new project, open project, import model or assign normal map request.",
                                    );
                                continue;
                            }
                            let insert_component = match insert_component {
                                Some(RequestPayload::Object(insert_component))
                                    if valid_open_project_payload(&insert_component) =>
                                {
                                    insert_component
                                }
                                _ => {
                                    send_error(
                                            &writer,
                                            Some(id),
                                            modler_scene_ipc::codes::INCOMPATIBLE,
                                            "insert_component requires {baseRevision} with an optional string requestId.",
                                        );
                                    continue;
                                }
                            };
                            (
                                None,
                                None,
                                None,
                                None,
                                None,
                                None,
                                None,
                                None,
                                None,
                                Some(insert_component),
                                None,
                                false,
                            )
                        }
                        RequestAction::AssignNormalMap => {
                            if batch.is_some()
                                || query.is_some()
                                || render.is_some()
                                || export.is_some()
                                || save.is_some()
                                || snapshot.is_some()
                                || new_project.is_some()
                                || open_project.is_some()
                                || import_model.is_some()
                                || insert_component.is_some()
                            {
                                send_error(
                                        &writer,
                                        Some(id),
                                        modler_scene_ipc::codes::INCOMPATIBLE,
                                        "assign_normal_map does not accept a batch, inspection query, render, export, save, snapshot, new project, open project, import model or insert component request.",
                                    );
                                continue;
                            }
                            let assign_normal_map = match assign_normal_map {
                                Some(RequestPayload::Object(assign_normal_map))
                                    if valid_assign_normal_map_payload(&assign_normal_map) =>
                                {
                                    assign_normal_map
                                }
                                _ => {
                                    send_error(
                                            &writer,
                                            Some(id),
                                            modler_scene_ipc::codes::INCOMPATIBLE,
                                            "assign_normal_map requires {baseRevision, textureId} to start or {baseRevision, requestId} to poll, with optional directXInput, strength (0-4) and enabled.",
                                        );
                                    continue;
                                }
                            };
                            (
                                None,
                                None,
                                None,
                                None,
                                None,
                                None,
                                None,
                                None,
                                None,
                                None,
                                Some(assign_normal_map),
                                false,
                            )
                        }
                    };
                    (
                        id,
                        action,
                        batch,
                        query,
                        render,
                        export,
                        save,
                        snapshot,
                        new_project,
                        open_project,
                        import_model,
                        insert_component,
                        assign_normal_map,
                        recovery_inspect,
                    )
                }
                Envelope::Hello(_) => {
                    send_error(
                        &writer,
                        None,
                        modler_scene_ipc::codes::INCOMPATIBLE,
                        "A scene connection has only one hello.",
                    );
                    return Ok(());
                }
                _ => {
                    send_error(
                        &writer,
                        None,
                        modler_scene_ipc::codes::INCOMPATIBLE,
                        "Only scene request frames are accepted after hello.",
                    );
                    continue;
                }
            };

            let (
                request_id,
                action,
                batch,
                query,
                render,
                export,
                save,
                snapshot,
                new_project,
                open_project,
                import_model,
                insert_component,
                assign_normal_map,
                recovery_inspect,
            ) = request;
            let expires_at = super::now_millis() + call_timeout.as_millis() as u64;
            // A timed-out bake commit (8ya.2) may have applied: report the
            // same unknown-outcome code as a timed-out Apply.
            let bake_commit = action == RequestAction::BakeNormals
                && query
                    .as_ref()
                    .and_then(|payload| payload.get("action"))
                    .and_then(serde_json::Value::as_str)
                    == Some("commit");
            let generated_apply = action == RequestAction::GeneratedComponent
                && query
                    .as_ref()
                    .and_then(|payload| payload.get("mode"))
                    .and_then(serde_json::Value::as_str)
                    == Some("apply");
            let receiver = match manager.dispatch_render(
                &attachment_id,
                &request_id,
                action,
                batch,
                query,
                render,
                export,
                save,
                snapshot,
                new_project,
                open_project,
                import_model,
                insert_component,
                assign_normal_map,
                expires_at,
            ) {
                Ok(receiver) => receiver,
                Err(error) => {
                    send_error(&writer, Some(request_id), error.code, error.message);
                    if matches!(
                        error.code,
                        modler_scene_ipc::codes::SESSION_ENDED
                            | modler_scene_ipc::codes::SCENE_RESET
                            | modler_scene_ipc::codes::PROJECT_REPLACED
                    ) {
                        return Ok(());
                    }
                    continue;
                }
            };

            match receiver.recv_timeout(call_timeout) {
                Ok(super::ReplyOutcome::Result(data)) => {
                    let envelope = Envelope::Result(ResultFrame {
                        id: request_id.clone(),
                        data,
                    });
                    if write_reply(&writer, &request_id, action, &envelope) == ReplyWrite::Written
                        && recovery_inspect
                    {
                        // Only a written recovery success releases the unknown
                        // edit barrier. Detail or oversized replies do not.
                        manager.confirm_recovery_inspection(&attachment_id);
                    }
                }
                Ok(super::ReplyOutcome::Error {
                    code,
                    message,
                    details,
                }) => {
                    let terminal = matches!(
                        code.as_str(),
                        modler_scene_ipc::codes::SESSION_ENDED
                            | modler_scene_ipc::codes::SCENE_RESET
                            | modler_scene_ipc::codes::PROJECT_REPLACED
                    );
                    let envelope = Envelope::Error(ErrorFrame {
                        id: Some(request_id.clone()),
                        code,
                        message,
                        details,
                    });
                    let _ = write_reply(&writer, &request_id, action, &envelope);
                    if terminal {
                        return Ok(());
                    }
                }
                Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
                    manager.dispatch_timed_out(&attachment_id, &request_id);
                    let may_commit =
                        action == RequestAction::Apply || bake_commit || generated_apply;
                    let code = if may_commit {
                        modler_scene_ipc::codes::EDIT_OUTCOME_UNKNOWN
                    } else {
                        modler_scene_ipc::codes::TIMEOUT
                    };
                    send_error(
                        &writer,
                        Some(request_id),
                        code,
                        if may_commit {
                            "The edit may have committed, but the app did not return a result. Inspect before editing again."
                        } else {
                            "The app did not return a scene result before the deadline."
                        },
                    );
                }
                Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
                    send_error(
                        &writer,
                        Some(request_id),
                        modler_scene_ipc::codes::SESSION_ENDED,
                        "The scene attachment ended before a result arrived.",
                    );
                    return Ok(());
                }
            }
        }
    })();

    manager.attachment_closed(&attachment_id);
    outcome
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn generated_component_router_payload_is_exact_and_bounded() {
        let valid = serde_json::from_value::<serde_json::Map<String, serde_json::Value>>(
            serde_json::json!({
                "mode":"preflight", "operation":"create", "generation":"project#1.0.session.0", "baseRevision":12,
                "artifactId":"0123456789abcdef0123456789abcdef", "digest":"a".repeat(64),
                "compressedBytes":"eA=="
            }),
        )
        .unwrap();
        assert!(valid_generated_component_payload(&valid));
        let mut extra = valid.clone();
        extra.insert("path".into(), serde_json::json!("/tmp/model"));
        assert!(!valid_generated_component_payload(&extra));
        let mut oversized = valid;
        oversized.insert(
            "compressedBytes".into(),
            serde_json::json!("A".repeat(440_001)),
        );
        assert!(!valid_generated_component_payload(&oversized));
    }
    use modler_scene_ipc::endpoint::effective_uid;
    use modler_scene_ipc::{
        read_envelope, write_envelope, AttachmentFrame, HelloFrame, RequestFrame,
    };
    use std::io::Read;
    use std::path::Path;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::Mutex;

    use serde_json::Map;

    static COUNTER: AtomicU64 = AtomicU64::new(0);

    #[test]
    fn open_project_payload_requires_exact_fields_and_string_request_id() {
        use serde_json::json;
        let valid =
            |value: serde_json::Value| valid_open_project_payload(value.as_object().unwrap());
        assert!(valid(json!({ "baseRevision": 7 })));
        assert!(valid(json!({ "baseRevision": 7, "requestId": "open-1" })));
        assert!(!valid(json!({})));
        assert!(!valid(json!({ "requestId": "open-1" })));
        assert!(!valid(json!({ "baseRevision": 7, "requestId": 42 })));
        assert!(!valid(json!({ "baseRevision": 7, "requestId": "" })));
        assert!(!valid(
            json!({ "baseRevision": 7, "path": "/tmp/x.lowpoly" })
        ));
        assert!(!valid(json!({ "baseRevision": -1 })));
        assert!(!valid(json!({ "baseRevision": 7.5 })));
    }

    #[test]
    fn assign_normal_map_payload_requires_start_or_poll_shape() {
        use serde_json::json;
        let valid =
            |value: serde_json::Value| valid_assign_normal_map_payload(value.as_object().unwrap());
        assert!(valid(json!({ "baseRevision": 7, "textureId": "page" })));
        assert!(valid(json!({
            "baseRevision": 7, "textureId": "page", "directXInput": true,
            "strength": 1.5, "enabled": false
        })));
        assert!(valid(
            json!({ "baseRevision": 7, "requestId": "normal-map-1" })
        ));
        assert!(!valid(json!({ "baseRevision": 7 })));
        assert!(!valid(json!({ "textureId": "page" })));
        assert!(!valid(json!({ "baseRevision": 7, "textureId": "  " })));
        assert!(!valid(
            json!({ "baseRevision": 7, "textureId": "page", "path": "/tmp/x.png" })
        ));
        assert!(!valid(
            json!({ "baseRevision": 7, "textureId": "page", "bytes": [1] })
        ));
        assert!(!valid(
            json!({ "baseRevision": 7, "textureId": "page", "strength": 5 })
        ));
        assert!(!valid(
            json!({ "baseRevision": 7, "textureId": "page", "directXInput": "yes" })
        ));
        assert!(!valid(json!({
            "baseRevision": 7, "requestId": "normal-map-1", "textureId": "page"
        })));
        assert!(!valid(json!({ "baseRevision": -1, "textureId": "page" })));
    }

    #[test]
    fn new_project_payload_requires_exact_fields_and_builtin_template() {
        use serde_json::json;
        let valid =
            |value: serde_json::Value| valid_new_project_payload(value.as_object().unwrap());
        assert!(valid(json!({ "baseRevision": 7, "template": "blank" })));
        assert!(valid(
            json!({ "baseRevision": 0, "template": "prop-starter" })
        ));
        assert!(!valid(json!({ "baseRevision": 7 })));
        assert!(!valid(json!({ "template": "blank" })));
        assert!(!valid(json!({ "baseRevision": 7, "template": "nope" })));
        assert!(!valid(
            json!({ "baseRevision": 7, "template": "blank", "force": true })
        ));
        assert!(!valid(
            json!({ "baseRevision": 7, "template": "blank", "path": "/tmp/x" })
        ));
        assert!(!valid(json!({ "baseRevision": -1, "template": "blank" })));
        assert!(!valid(json!({ "baseRevision": 7.5, "template": "blank" })));
    }

    struct Fixture {
        dir: PathBuf,
        path: PathBuf,
    }

    impl Fixture {
        fn new() -> Self {
            let base = PathBuf::from("/tmp/modler-scene-server-tests");
            std::fs::create_dir_all(&base).unwrap();
            let dir = base.join(format!(
                "u{}-{}",
                effective_uid(),
                COUNTER.fetch_add(1, Ordering::SeqCst)
            ));
            modler_scene_ipc::endpoint::ensure_private_dir(&dir).unwrap();
            let path = dir.join("scene-v1.sock");
            Self { dir, path }
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    #[derive(Default)]
    struct Sink {
        requests: Mutex<Vec<super::super::SceneRequestEvent>>,
        states: Mutex<Vec<super::super::SceneStateSnapshot>>,
    }

    impl super::super::SceneEventSink for Sink {
        fn send(&self, event: &super::super::SceneEvent) -> Result<(), String> {
            match event {
                super::super::SceneEvent::Request { request } => {
                    self.requests.lock().unwrap().push(request.clone());
                }
                super::super::SceneEvent::State { state } => {
                    self.states.lock().unwrap().push(state.clone());
                }
            }
            Ok(())
        }
    }

    fn manager(path: &Path) -> super::super::SceneManager {
        super::super::SceneManager::new(super::super::SceneConfig {
            endpoint: path.to_path_buf(),
            hello_timeout: Duration::from_millis(120),
            call_timeout: Duration::from_millis(200),
            agent_ticket_timeout: Duration::from_secs(60),
        })
    }

    fn connect(path: &Path) -> UnixStream {
        let stream = UnixStream::connect(path).unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(1)))
            .unwrap();
        stream
    }

    fn hello(stream: &mut UnixStream, version: u32) -> Envelope {
        hello_with_ticket(stream, version, None)
    }

    fn hello_with_ticket(stream: &mut UnixStream, version: u32, ticket: Option<&str>) -> Envelope {
        write_envelope(
            &mut *stream,
            &Envelope::Hello(HelloFrame {
                version,
                client_name: "modler-mcp-test".to_owned(),
                attach_ticket: ticket.map(str::to_owned),
                delegation: None,
            }),
            MAX_REQUEST_BYTES,
        )
        .unwrap();
        read_envelope(stream, MAX_RESPONSE_BYTES).unwrap()
    }

    fn hello_delegated(
        stream: &mut UnixStream,
        role: modler_scene_ipc::DelegationRole,
        run: &str,
        specialist: &str,
    ) -> Envelope {
        write_envelope(
            &mut *stream,
            &Envelope::Hello(HelloFrame {
                version: PROTOCOL_VERSION,
                client_name: "modler-mcp-delegated".to_owned(),
                attach_ticket: None,
                delegation: Some(modler_scene_ipc::DelegationFrame {
                    version: modler_scene_ipc::DELEGATION_VERSION,
                    run_id: run.to_owned(),
                    specialist_id: specialist.to_owned(),
                    role,
                }),
            }),
            MAX_REQUEST_BYTES,
        )
        .unwrap();
        read_envelope(stream, MAX_RESPONSE_BYTES).unwrap()
    }

    #[test]
    fn socket_connects_and_dispatches_without_ui_approval() {
        let fixture = Fixture::new();
        let manager = manager(&fixture.path);
        let sink = Arc::new(Sink::default());
        manager.register("main", 1, "Test".to_owned(), sink.clone());
        start(manager.clone()).unwrap();

        let mut stream = connect(&fixture.path);
        let Envelope::Attachment(AttachmentFrame {
            state,
            attachment_id,
            ..
        }) = hello(&mut stream, PROTOCOL_VERSION)
        else {
            panic!("expected attachment");
        };
        assert_eq!(state, modler_scene_ipc::AttachmentState::Approved);

        let snapshot = manager
            .snapshot("main", &sink.states.lock().unwrap()[0].registration_id)
            .unwrap();

        write_envelope(
            &mut stream,
            &Envelope::Request(RequestFrame {
                id: "request-1".to_owned(),
                action: RequestAction::Inspect,
                batch: None,
                query: None,
                render: None,
                export: None,
                save: None,
                snapshot: None,
                new_project: None,
                open_project: None,
                import_model: None,
                insert_component: None,
                assign_normal_map: None,
            }),
            MAX_REQUEST_BYTES,
        )
        .unwrap();

        let request = {
            let deadline = Instant::now() + Duration::from_secs(1);
            loop {
                if let Some(request) = sink.requests.lock().unwrap().pop() {
                    break request;
                }
                assert!(Instant::now() < deadline, "no request forwarded");
                std::thread::sleep(Duration::from_millis(5));
            }
        };
        assert_eq!(request.request_id, "request-1");

        manager
            .reply(
                "main",
                &snapshot.registration_id,
                1,
                &attachment_id,
                "request-1",
                super::super::SceneReplyPayload::Result {
                    data: serde_json::Map::from_iter([(
                        "revision".to_owned(),
                        serde_json::Value::from(7),
                    )]),
                },
            )
            .unwrap();

        let Envelope::Result(result) = read_envelope(&mut stream, MAX_RESPONSE_BYTES).unwrap()
        else {
            panic!("expected result");
        };
        assert_eq!(result.id, "request-1");
        assert_eq!(result.data["revision"], 7);

        manager.shutdown();
    }

    #[test]
    fn host_disconnect_releases_the_grant() {
        let fixture = Fixture::new();
        let manager = manager(&fixture.path);
        let sink = Arc::new(Sink::default());
        let initial = manager.register("main", 1, "Test".to_owned(), sink);
        start(manager.clone()).unwrap();

        let mut stream = connect(&fixture.path);
        let Envelope::Attachment(AttachmentFrame {
            state: modler_scene_ipc::AttachmentState::Approved,
            ..
        }) = hello(&mut stream, PROTOCOL_VERSION)
        else {
            panic!("expected attachment");
        };
        assert!(manager
            .snapshot("main", &initial.registration_id)
            .unwrap()
            .active_grant
            .is_some());

        drop(stream);

        let deadline = Instant::now() + Duration::from_secs(1);
        loop {
            if manager
                .snapshot("main", &initial.registration_id)
                .unwrap()
                .active_grant
                .is_none()
            {
                break;
            }
            assert!(
                Instant::now() < deadline,
                "host disconnect left the grant active"
            );
            std::thread::sleep(Duration::from_millis(5));
        }

        manager.shutdown();
    }

    #[test]
    fn hello_version_mismatch_and_invalid_ticket_fail_closed() {
        let fixture = Fixture::new();
        let manager = manager(&fixture.path);
        let sink = Arc::new(Sink::default());
        let snapshot = manager.register("main", 1, "Test".to_owned(), sink.clone());
        start(manager.clone()).unwrap();

        let mut wrong = connect(&fixture.path);
        let Envelope::Error(error) = hello(&mut wrong, 99) else {
            panic!("expected incompatible error");
        };
        assert_eq!(error.code, modler_scene_ipc::codes::INCOMPATIBLE);

        let mut invalid = connect(&fixture.path);
        let Envelope::Error(error) =
            hello_with_ticket(&mut invalid, PROTOCOL_VERSION, Some("not-a-ticket"))
        else {
            panic!("expected invalid ticket error");
        };
        assert_eq!(error.code, modler_scene_ipc::codes::ACCESS_DENIED);
        assert!(manager
            .snapshot("main", &snapshot.registration_id)
            .unwrap()
            .active_grant
            .is_none());

        manager.shutdown();
    }

    #[test]
    fn reserved_ticket_reports_starting_then_claims_over_the_socket() {
        let fixture = Fixture::new();
        let manager = manager(&fixture.path);
        let sink = Arc::new(Sink::default());
        let snapshot = manager.register("main", 1, "Test".to_owned(), sink.clone());
        start(manager.clone()).unwrap();
        let ticket = manager
            .reserve_agent_ticket("main", &snapshot.registration_id, 1, "acp-session-1")
            .unwrap();

        let mut early = connect(&fixture.path);
        let Envelope::Error(error) = hello_with_ticket(&mut early, PROTOCOL_VERSION, Some(&ticket))
        else {
            panic!("expected agent-starting error");
        };
        assert_eq!(error.code, modler_scene_ipc::codes::AGENT_STARTING);

        manager.activate_agent_ticket("acp-session-1").unwrap();
        let mut stream = connect(&fixture.path);
        let Envelope::Attachment(attachment) =
            hello_with_ticket(&mut stream, PROTOCOL_VERSION, Some(&ticket))
        else {
            panic!("expected approved attachment");
        };
        let attachment_id = attachment.attachment_id.clone();
        assert_eq!(
            attachment.state,
            modler_scene_ipc::AttachmentState::Approved
        );

        write_envelope(
            &mut stream,
            &Envelope::Request(RequestFrame {
                id: "request-1".to_owned(),
                action: RequestAction::Inspect,
                batch: None,
                query: None,
                render: None,
                export: None,
                save: None,
                snapshot: None,
                new_project: None,
                open_project: None,
                import_model: None,
                insert_component: None,
                assign_normal_map: None,
            }),
            MAX_REQUEST_BYTES,
        )
        .unwrap();
        let request = {
            let deadline = Instant::now() + Duration::from_secs(1);
            loop {
                if let Some(request) = sink.requests.lock().unwrap().pop() {
                    break request;
                }
                assert!(Instant::now() < deadline, "no request forwarded");
                std::thread::sleep(Duration::from_millis(5));
            }
        };
        manager
            .reply(
                "main",
                &snapshot.registration_id,
                1,
                &attachment_id,
                &request.request_id,
                super::super::SceneReplyPayload::Result {
                    data: serde_json::Map::from_iter([(
                        "revision".to_owned(),
                        serde_json::Value::from(9),
                    )]),
                },
            )
            .unwrap();
        let Envelope::Result(result) = read_envelope(&mut stream, MAX_RESPONSE_BYTES).unwrap()
        else {
            panic!("expected result");
        };
        assert_eq!(result.data["revision"], 9);

        manager.shutdown();
    }

    #[test]
    fn hello_timeout_closes_without_creating_an_attachment() {
        let fixture = Fixture::new();
        let manager = manager(&fixture.path);
        start(manager.clone()).unwrap();

        let mut stream = connect(&fixture.path);
        stream
            .set_read_timeout(Some(Duration::from_millis(500)))
            .unwrap();
        let mut byte = [0u8; 1];
        let result = stream.read(&mut byte);
        match result {
            Ok(0) => {}
            Ok(_) => panic!("expected EOF, got a byte"),
            Err(error) => assert!(matches!(
                error.kind(),
                io::ErrorKind::UnexpectedEof
                    | io::ErrorKind::ConnectionReset
                    | io::ErrorKind::WouldBlock
                    | io::ErrorKind::TimedOut
            )),
        }

        manager.shutdown();
    }

    #[test]
    fn render_request_reaches_the_renderer_and_returns_png_data() {
        let fixture = Fixture::new();
        let manager = manager(&fixture.path);
        let sink = Arc::new(Sink::default());
        manager.register("main", 1, "Test".to_owned(), sink.clone());
        start(manager.clone()).unwrap();

        let mut stream = connect(&fixture.path);
        let Envelope::Attachment(AttachmentFrame { attachment_id, .. }) =
            hello(&mut stream, PROTOCOL_VERSION)
        else {
            panic!("expected attachment");
        };
        let registration_id = sink.states.lock().unwrap()[0].registration_id.clone();

        let render = Map::from_iter([
            ("baseRevision".to_owned(), serde_json::Value::from(1)),
            ("width".to_owned(), serde_json::Value::from(16)),
            ("height".to_owned(), serde_json::Value::from(16)),
            ("yawDegrees".to_owned(), serde_json::Value::from(45)),
            ("tiltDegrees".to_owned(), serde_json::Value::from(-20)),
        ]);
        write_envelope(
            &mut stream,
            &Envelope::Request(RequestFrame {
                id: "render-1".to_owned(),
                action: RequestAction::Render,
                batch: None,
                query: None,
                render: Some(RequestPayload::Object(render.clone())),
                export: None,
                save: None,
                snapshot: None,
                new_project: None,
                open_project: None,
                import_model: None,
                insert_component: None,
                assign_normal_map: None,
            }),
            MAX_REQUEST_BYTES,
        )
        .unwrap();

        let request = next_request(&sink);
        assert_eq!(request.action, RequestAction::Render);
        assert_eq!(request.render, Some(render));
        manager
            .reply(
                "main",
                &registration_id,
                1,
                &attachment_id,
                "render-1",
                super::super::SceneReplyPayload::Result {
                    data: Map::from_iter([
                        ("ok".to_owned(), serde_json::Value::Bool(true)),
                        ("revision".to_owned(), serde_json::Value::from(1)),
                        ("width".to_owned(), serde_json::Value::from(16)),
                        ("height".to_owned(), serde_json::Value::from(16)),
                        (
                            "png".to_owned(),
                            serde_json::Value::String("iVBORw0KGgo=".to_owned()),
                        ),
                    ]),
                },
            )
            .unwrap();

        let Envelope::Result(result) = receive(&mut stream) else {
            panic!("expected render result");
        };
        assert_eq!(result.id, "render-1");
        assert_eq!(result.data["png"], "iVBORw0KGgo=");

        manager.shutdown();
    }

    #[test]
    fn export_request_reaches_the_renderer_and_returns_glb_data() {
        let fixture = Fixture::new();
        let manager = manager(&fixture.path);
        let sink = Arc::new(Sink::default());
        manager.register("main", 1, "Test".to_owned(), sink.clone());
        start(manager.clone()).unwrap();

        let mut stream = connect(&fixture.path);
        let Envelope::Attachment(AttachmentFrame { attachment_id, .. }) =
            hello(&mut stream, PROTOCOL_VERSION)
        else {
            panic!("expected attachment");
        };
        let registration_id = sink.states.lock().unwrap()[0].registration_id.clone();

        let export = Map::from_iter([
            ("baseRevision".to_owned(), serde_json::Value::from(1)),
            ("mode".to_owned(), serde_json::Value::from("model-only")),
            (
                "rootGroupId".to_owned(),
                serde_json::Value::from("g-splitter"),
            ),
        ]);
        write_envelope(
            &mut stream,
            &Envelope::Request(RequestFrame {
                id: "export-1".to_owned(),
                action: RequestAction::Export,
                batch: None,
                query: None,
                render: None,
                export: Some(RequestPayload::Object(export.clone())),
                save: None,
                snapshot: None,
                new_project: None,
                open_project: None,
                import_model: None,
                insert_component: None,
                assign_normal_map: None,
            }),
            MAX_REQUEST_BYTES,
        )
        .unwrap();

        let request = next_request(&sink);
        assert_eq!(request.action, RequestAction::Export);
        assert_eq!(request.export, Some(export));
        manager
            .reply(
                "main",
                &registration_id,
                1,
                &attachment_id,
                "export-1",
                super::super::SceneReplyPayload::Result {
                    data: Map::from_iter([
                        ("ok".to_owned(), serde_json::Value::Bool(true)),
                        ("revision".to_owned(), serde_json::Value::from(1)),
                        (
                            "filename".to_owned(),
                            serde_json::Value::String("Test.glb".to_owned()),
                        ),
                        (
                            "mediaType".to_owned(),
                            serde_json::Value::String("model/gltf-binary".to_owned()),
                        ),
                        ("byteLength".to_owned(), serde_json::Value::from(4)),
                        (
                            "glb".to_owned(),
                            serde_json::Value::String("Z2xURg==".to_owned()),
                        ),
                    ]),
                },
            )
            .unwrap();

        let Envelope::Result(result) = receive(&mut stream) else {
            panic!("expected export result");
        };
        assert_eq!(result.id, "export-1");
        assert_eq!(result.data["glb"], "Z2xURg==");

        manager.shutdown();
    }

    #[test]
    fn dispatched_apply_timeout_reports_unknown_outcome_over_the_socket() {
        let fixture = Fixture::new();
        let manager = manager(&fixture.path);
        let sink = Arc::new(Sink::default());
        manager.register("main", 1, "Test".to_owned(), sink.clone());
        start(manager.clone()).unwrap();

        let mut stream = connect(&fixture.path);
        let Envelope::Attachment(AttachmentFrame {
            state: modler_scene_ipc::AttachmentState::Approved,
            ..
        }) = hello(&mut stream, PROTOCOL_VERSION)
        else {
            panic!("expected attachment");
        };

        let mut batch = serde_json::Map::new();
        batch.insert("dslVersion".to_owned(), serde_json::Value::from(1));
        write_envelope(
            &mut stream,
            &Envelope::Request(RequestFrame {
                id: "apply-1".to_owned(),
                action: RequestAction::Apply,
                batch: Some(RequestPayload::Object(batch)),
                query: None,
                render: None,
                export: None,
                save: None,
                snapshot: None,
                new_project: None,
                open_project: None,
                import_model: None,
                insert_component: None,
                assign_normal_map: None,
            }),
            MAX_REQUEST_BYTES,
        )
        .unwrap();

        let Envelope::Error(error) = read_envelope(&mut stream, MAX_RESPONSE_BYTES).unwrap() else {
            panic!("expected timeout error");
        };
        assert_eq!(error.id.as_deref(), Some("apply-1"));
        assert_eq!(error.code, modler_scene_ipc::codes::EDIT_OUTCOME_UNKNOWN);

        manager.shutdown();
    }

    #[test]
    fn shutdown_removes_the_socket_only_after_the_listener_stops() {
        let fixture = Fixture::new();
        let manager = manager(&fixture.path);
        start(manager.clone()).unwrap();
        assert!(fixture.path.exists());
        manager.shutdown();

        let deadline = Instant::now() + Duration::from_secs(3);
        while fixture.path.exists() && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(10));
        }
        if fixture.path.exists() {
            eprintln!(
                "socket still present: {:?}",
                std::fs::symlink_metadata(&fixture.path)
            );
        }
        assert!(!fixture.path.exists());
    }

    fn next_request(sink: &Sink) -> super::super::SceneRequestEvent {
        let deadline = Instant::now() + Duration::from_secs(1);
        loop {
            if let Some(request) = sink.requests.lock().unwrap().pop() {
                return request;
            }
            assert!(Instant::now() < deadline, "no request forwarded");
            std::thread::sleep(Duration::from_millis(5));
        }
    }

    fn receive(stream: &mut UnixStream) -> Envelope {
        read_envelope(stream, MAX_RESPONSE_BYTES).unwrap()
    }

    #[test]
    fn inspect_and_apply_payload_pairing_rejects_explicit_nulls_before_dispatch() {
        let fixture = Fixture::new();
        let manager = manager(&fixture.path);
        let sink = Arc::new(Sink::default());
        let snapshot = manager.register("main", 1, "Test".to_owned(), sink.clone());
        start(manager.clone()).unwrap();

        let mut stream = connect(&fixture.path);
        let Envelope::Attachment(AttachmentFrame {
            state,
            attachment_id,
            ..
        }) = hello(&mut stream, PROTOCOL_VERSION)
        else {
            panic!("expected attachment");
        };
        assert_eq!(state, modler_scene_ipc::AttachmentState::Approved);

        // Inspect forbids a batch, including an explicit null payload.
        for batch in [Some(RequestPayload::Null)] {
            write_envelope(
                &mut stream,
                &Envelope::Request(RequestFrame {
                    id: "inspect-batch".to_owned(),
                    action: RequestAction::Inspect,
                    batch,
                    query: None,
                    render: None,
                    export: None,
                    save: None,
                    snapshot: None,
                    new_project: None,
                    open_project: None,
                    import_model: None,
                    insert_component: None,
                    assign_normal_map: None,
                }),
                MAX_REQUEST_BYTES,
            )
            .unwrap();
            let Envelope::Error(error) = receive(&mut stream) else {
                panic!("expected incompatible error");
            };
            assert_eq!(error.id.as_deref(), Some("inspect-batch"));
            assert_eq!(error.code, modler_scene_ipc::codes::INCOMPATIBLE);
        }

        // Apply requires an object batch and forbids a query.
        for (id, batch, query) in [
            ("apply-null-batch", Some(RequestPayload::Null), None),
            (
                "apply-query",
                Some(RequestPayload::Object(serde_json::Map::new())),
                Some(RequestPayload::Object(serde_json::Map::from_iter([(
                    "kind".to_owned(),
                    serde_json::Value::String("clips".to_owned()),
                )]))),
            ),
        ] {
            write_envelope(
                &mut stream,
                &Envelope::Request(RequestFrame {
                    id: id.to_owned(),
                    action: RequestAction::Apply,
                    batch,
                    query,
                    render: None,
                    export: None,
                    save: None,
                    snapshot: None,
                    new_project: None,
                    open_project: None,
                    import_model: None,
                    insert_component: None,
                    assign_normal_map: None,
                }),
                MAX_REQUEST_BYTES,
            )
            .unwrap();
            let Envelope::Error(error) = receive(&mut stream) else {
                panic!("expected incompatible error");
            };
            assert_eq!(error.id.as_deref(), Some(id));
            assert_eq!(error.code, modler_scene_ipc::codes::INCOMPATIBLE);
        }

        // Inspect accepts exactly one query object and forwards it unchanged.
        let query = serde_json::Map::from_iter([
            (
                "kind".to_owned(),
                serde_json::Value::String("keys".to_owned()),
            ),
            (
                "clipId".to_owned(),
                serde_json::Value::String("clip-a".to_owned()),
            ),
        ]);
        write_envelope(
            &mut stream,
            &Envelope::Request(RequestFrame {
                id: "inspect-query".to_owned(),
                action: RequestAction::Inspect,
                batch: None,
                query: Some(RequestPayload::Object(query.clone())),
                render: None,
                export: None,
                save: None,
                snapshot: None,
                new_project: None,
                open_project: None,
                import_model: None,
                insert_component: None,
                assign_normal_map: None,
            }),
            MAX_REQUEST_BYTES,
        )
        .unwrap();
        let forwarded = next_request(&sink);
        assert_eq!(forwarded.request_id, "inspect-query");
        assert_eq!(forwarded.action, RequestAction::Inspect);
        assert!(forwarded.batch.is_none());
        assert_eq!(forwarded.query, Some(query));
        manager
            .reply(
                "main",
                &snapshot.registration_id,
                1,
                &attachment_id,
                "inspect-query",
                super::super::SceneReplyPayload::Result {
                    data: serde_json::Map::from_iter([(
                        "revision".to_owned(),
                        serde_json::Value::from(11),
                    )]),
                },
            )
            .unwrap();
        let Envelope::Result(result) = receive(&mut stream) else {
            panic!("expected detail result");
        };
        assert_eq!(result.data["revision"], 11);

        // An explicit null query is not an object.
        write_envelope(
            &mut stream,
            &Envelope::Request(RequestFrame {
                id: "inspect-null-query".to_owned(),
                action: RequestAction::Inspect,
                batch: None,
                query: Some(RequestPayload::Null),
                render: None,
                export: None,
                save: None,
                snapshot: None,
                new_project: None,
                open_project: None,
                import_model: None,
                insert_component: None,
                assign_normal_map: None,
            }),
            MAX_REQUEST_BYTES,
        )
        .unwrap();
        let Envelope::Error(error) = receive(&mut stream) else {
            panic!("expected incompatible error");
        };
        assert_eq!(error.id.as_deref(), Some("inspect-null-query"));

        manager.shutdown();
    }

    #[test]
    fn oversized_inspection_keeps_the_barrier_until_a_summary_succeeds() {
        let fixture = Fixture::new();
        let manager = manager(&fixture.path);
        let sink = Arc::new(Sink::default());
        let snapshot = manager.register("main", 1, "Test".to_owned(), sink.clone());
        start(manager.clone()).unwrap();

        let mut stream = connect(&fixture.path);
        let Envelope::Attachment(AttachmentFrame {
            state: modler_scene_ipc::AttachmentState::Approved,
            attachment_id,
            ..
        }) = hello(&mut stream, PROTOCOL_VERSION)
        else {
            panic!("expected attachment");
        };

        // Lose one apply result so the attachment starts unknown.
        write_envelope(
            &mut stream,
            &Envelope::Request(RequestFrame {
                id: "apply-lost".to_owned(),
                action: RequestAction::Apply,
                batch: Some(RequestPayload::Object(serde_json::Map::from_iter([(
                    "dslVersion".to_owned(),
                    serde_json::Value::from(1),
                )]))),
                query: None,
                render: None,
                export: None,
                save: None,
                snapshot: None,
                new_project: None,
                open_project: None,
                import_model: None,
                insert_component: None,
                assign_normal_map: None,
            }),
            MAX_REQUEST_BYTES,
        )
        .unwrap();
        let _ = next_request(&sink);
        let Envelope::Error(error) = receive(&mut stream) else {
            panic!("expected lost edit");
        };
        assert_eq!(error.code, modler_scene_ipc::codes::EDIT_OUTCOME_UNKNOWN);

        // A full inspect whose packed reply exceeds the bound becomes a small
        // correlated error and must not recover the lost edit.
        write_envelope(
            &mut stream,
            &Envelope::Request(RequestFrame {
                id: "inspect-huge".to_owned(),
                action: RequestAction::Inspect,
                batch: None,
                query: None,
                render: None,
                export: None,
                save: None,
                snapshot: None,
                new_project: None,
                open_project: None,
                import_model: None,
                insert_component: None,
                assign_normal_map: None,
            }),
            MAX_REQUEST_BYTES,
        )
        .unwrap();
        let _ = next_request(&sink);
        manager
            .reply(
                "main",
                &snapshot.registration_id,
                1,
                &attachment_id,
                "inspect-huge",
                super::super::SceneReplyPayload::Result {
                    data: serde_json::Map::from_iter([(
                        "blob".to_owned(),
                        serde_json::Value::String("x".repeat(MAX_INSPECTION_RESPONSE_BYTES + 128)),
                    )]),
                },
            )
            .unwrap();
        let Envelope::Error(error) = receive(&mut stream) else {
            panic!("expected scene-too-large error");
        };
        assert_eq!(error.id.as_deref(), Some("inspect-huge"));
        assert_eq!(error.code, modler_scene_ipc::codes::SCENE_TOO_LARGE);

        // An oversized renderer Error reply must take the same bounded path and
        // must not recover the lost edit either.
        write_envelope(
            &mut stream,
            &Envelope::Request(RequestFrame {
                id: "inspect-huge-error".to_owned(),
                action: RequestAction::Inspect,
                batch: None,
                query: None,
                render: None,
                export: None,
                save: None,
                snapshot: None,
                new_project: None,
                open_project: None,
                import_model: None,
                insert_component: None,
                assign_normal_map: None,
            }),
            MAX_REQUEST_BYTES,
        )
        .unwrap();
        let _ = next_request(&sink);
        manager
            .reply(
                "main",
                &snapshot.registration_id,
                1,
                &attachment_id,
                "inspect-huge-error",
                super::super::SceneReplyPayload::Error {
                    code: modler_scene_ipc::codes::INCOMPATIBLE.to_owned(),
                    message: "x".repeat(MAX_INSPECTION_RESPONSE_BYTES + 128),
                    details: None,
                },
            )
            .unwrap();
        let Envelope::Error(error) = receive(&mut stream) else {
            panic!("expected scene-too-large error for an oversized error reply");
        };
        assert_eq!(error.id.as_deref(), Some("inspect-huge-error"));
        assert_eq!(error.code, modler_scene_ipc::codes::SCENE_TOO_LARGE);

        // The barrier holds: the next apply is rejected without forwarding.
        write_envelope(
            &mut stream,
            &Envelope::Request(RequestFrame {
                id: "apply-blocked".to_owned(),
                action: RequestAction::Apply,
                batch: Some(RequestPayload::Object(serde_json::Map::from_iter([(
                    "dslVersion".to_owned(),
                    serde_json::Value::from(1),
                )]))),
                query: None,
                render: None,
                export: None,
                save: None,
                snapshot: None,
                new_project: None,
                open_project: None,
                import_model: None,
                insert_component: None,
                assign_normal_map: None,
            }),
            MAX_REQUEST_BYTES,
        )
        .unwrap();
        let Envelope::Error(error) = receive(&mut stream) else {
            panic!("expected unknown outcome");
        };
        assert_eq!(error.id.as_deref(), Some("apply-blocked"));
        assert_eq!(error.code, modler_scene_ipc::codes::EDIT_OUTCOME_UNKNOWN);

        // A first-page summary recovers, and the socket stays usable.
        write_envelope(
            &mut stream,
            &Envelope::Request(RequestFrame {
                id: "inspect-small".to_owned(),
                action: RequestAction::Inspect,
                batch: None,
                query: Some(RequestPayload::Object(serde_json::Map::from_iter([(
                    "kind".to_owned(),
                    serde_json::Value::from("summary"),
                )]))),
                render: None,
                export: None,
                save: None,
                snapshot: None,
                new_project: None,
                open_project: None,
                import_model: None,
                insert_component: None,
                assign_normal_map: None,
            }),
            MAX_REQUEST_BYTES,
        )
        .unwrap();
        let _ = next_request(&sink);
        manager
            .reply(
                "main",
                &snapshot.registration_id,
                1,
                &attachment_id,
                "inspect-small",
                super::super::SceneReplyPayload::Result {
                    data: serde_json::Map::from_iter([(
                        "revision".to_owned(),
                        serde_json::Value::from(12),
                    )]),
                },
            )
            .unwrap();
        let Envelope::Result(result) = receive(&mut stream) else {
            panic!("expected recovery result");
        };
        assert_eq!(result.data["revision"], 12);

        write_envelope(
            &mut stream,
            &Envelope::Request(RequestFrame {
                id: "apply-recovered".to_owned(),
                action: RequestAction::Apply,
                batch: Some(RequestPayload::Object(serde_json::Map::from_iter([(
                    "dslVersion".to_owned(),
                    serde_json::Value::from(1),
                )]))),
                query: None,
                render: None,
                export: None,
                save: None,
                snapshot: None,
                new_project: None,
                open_project: None,
                import_model: None,
                insert_component: None,
                assign_normal_map: None,
            }),
            MAX_REQUEST_BYTES,
        )
        .unwrap();
        let forwarded = next_request(&sink);
        assert_eq!(forwarded.request_id, "apply-recovered");
        manager
            .reply(
                "main",
                &snapshot.registration_id,
                1,
                &attachment_id,
                "apply-recovered",
                super::super::SceneReplyPayload::Result {
                    data: serde_json::Map::from_iter([(
                        "ok".to_owned(),
                        serde_json::Value::Bool(true),
                    )]),
                },
            )
            .unwrap();
        let Envelope::Result(result) = receive(&mut stream) else {
            panic!("expected apply result");
        };
        assert_eq!(result.data["ok"], true);

        manager.shutdown();
    }

    #[test]
    fn project_replacement_signals_reason_and_serves_a_fresh_grant() {
        let fixture = Fixture::new();
        let manager = manager(&fixture.path);
        let sink = Arc::new(Sink::default());
        let initial = manager.register("main", 1, "First project".to_owned(), sink.clone());
        start(manager.clone()).unwrap();

        let mut old = connect(&fixture.path);
        let Envelope::Attachment(AttachmentFrame {
            state,
            attachment_id: old_attachment,
            ..
        }) = hello(&mut old, PROTOCOL_VERSION)
        else {
            panic!("expected first attachment");
        };
        assert_eq!(state, modler_scene_ipc::AttachmentState::Approved);

        manager
            .project_changed(
                "main",
                &initial.registration_id,
                2,
                "Replacement project".to_owned(),
            )
            .unwrap();

        // The idle old attachment learns the machine-readable reason before
        // the socket is torn down, so a helper can distinguish replacement
        // from a deliberate disconnect or a bare EOF.
        let Envelope::Attachment(ended) = receive(&mut old) else {
            panic!("expected replacement end signal");
        };
        assert_eq!(ended.state, modler_scene_ipc::AttachmentState::Ended);
        assert_eq!(
            ended.code.as_deref(),
            Some(modler_scene_ipc::codes::PROJECT_REPLACED)
        );
        assert!(manager
            .snapshot("main", &initial.registration_id)
            .unwrap()
            .active_grant
            .is_none());

        // A fresh connection establishes the replacement grant and inspects
        // the new project generation.
        let mut replacement = connect(&fixture.path);
        let Envelope::Attachment(AttachmentFrame {
            state,
            attachment_id: new_attachment,
            ..
        }) = hello(&mut replacement, PROTOCOL_VERSION)
        else {
            panic!("expected replacement attachment");
        };
        assert_eq!(state, modler_scene_ipc::AttachmentState::Approved);
        assert_ne!(new_attachment, old_attachment);

        write_envelope(
            &mut replacement,
            &Envelope::Request(RequestFrame {
                id: "inspect-replacement".to_owned(),
                action: RequestAction::Inspect,
                batch: None,
                query: None,
                render: None,
                export: None,
                save: None,
                snapshot: None,
                new_project: None,
                open_project: None,
                import_model: None,
                insert_component: None,
                assign_normal_map: None,
            }),
            MAX_REQUEST_BYTES,
        )
        .unwrap();
        let forwarded = next_request(&sink);
        assert_eq!(forwarded.request_id, "inspect-replacement");
        assert_eq!(forwarded.attachment_id, new_attachment);
        manager
            .reply(
                "main",
                &initial.registration_id,
                2,
                &new_attachment,
                "inspect-replacement",
                super::super::SceneReplyPayload::Result {
                    data: serde_json::Map::from_iter([(
                        "revision".to_owned(),
                        serde_json::Value::from(12),
                    )]),
                },
            )
            .unwrap();
        let Envelope::Result(result) = receive(&mut replacement) else {
            panic!("expected replacement inspection");
        };
        assert_eq!(result.data["revision"], 12);

        manager.shutdown();
    }

    #[test]
    fn delegated_socket_race_serializes_writes_and_releases_ownership() {
        let fixture = Fixture::new();
        let manager = manager(&fixture.path);
        let sink = Arc::new(Sink::default());
        let initial = manager.register("main", 1, "Test".to_owned(), sink.clone());
        start(manager.clone()).unwrap();

        let mut owner = connect(&fixture.path);
        let Envelope::Attachment(AttachmentFrame {
            state: modler_scene_ipc::AttachmentState::Approved,
            attachment_id: owner_attachment,
            ..
        }) = hello_delegated(
            &mut owner,
            modler_scene_ipc::DelegationRole::Blockout,
            "run-1",
            "blockout-a",
        )
        else {
            panic!("expected owner attachment");
        };
        let mut loser = connect(&fixture.path);
        let Envelope::Attachment(AttachmentFrame {
            state: modler_scene_ipc::AttachmentState::Approved,
            attachment_id: loser_attachment,
            ..
        }) = hello_delegated(
            &mut loser,
            modler_scene_ipc::DelegationRole::Geometry,
            "run-1",
            "geometry-b",
        )
        else {
            panic!("expected reader attachment");
        };
        assert_ne!(owner_attachment, loser_attachment);

        let batch = |base_revision: u64| {
            RequestPayload::Object(serde_json::Map::from_iter([
                ("dslVersion".to_owned(), serde_json::Value::from(1)),
                (
                    "baseRevision".to_owned(),
                    serde_json::Value::from(base_revision),
                ),
                (
                    "commands".to_owned(),
                    serde_json::json!([{ "type": "add-part" }]),
                ),
            ]))
        };
        write_envelope(
            &mut owner,
            &Envelope::Request(RequestFrame {
                id: "apply-owner".to_owned(),
                action: RequestAction::Apply,
                batch: Some(batch(7)),
                query: None,
                render: None,
                export: None,
                save: None,
                snapshot: None,
                new_project: None,
                open_project: None,
                import_model: None,
                insert_component: None,
                assign_normal_map: None,
            }),
            MAX_REQUEST_BYTES,
        )
        .unwrap();
        let forwarded = next_request(&sink);
        assert_eq!(forwarded.request_id, "apply-owner");
        assert!(forwarded.ownership_lease_id.is_some());

        write_envelope(
            &mut loser,
            &Envelope::Request(RequestFrame {
                id: "apply-loser".to_owned(),
                action: RequestAction::Apply,
                batch: Some(batch(7)),
                query: None,
                render: None,
                export: None,
                save: None,
                snapshot: None,
                new_project: None,
                open_project: None,
                import_model: None,
                insert_component: None,
                assign_normal_map: None,
            }),
            MAX_REQUEST_BYTES,
        )
        .unwrap();
        let Envelope::Error(error) = receive(&mut loser) else {
            panic!("expected ownership conflict");
        };
        assert_eq!(
            error.code,
            modler_scene_ipc::codes::WRITE_OWNERSHIP_CONFLICT
        );

        manager
            .reply(
                "main",
                &initial.registration_id,
                1,
                &owner_attachment,
                "apply-owner",
                super::super::SceneReplyPayload::Result {
                    data: serde_json::Map::from_iter([(
                        "revision".to_owned(),
                        serde_json::Value::from(8),
                    )]),
                },
            )
            .unwrap();
        let Envelope::Result(result) = receive(&mut owner) else {
            panic!("expected owner result");
        };
        assert_eq!(result.data["revision"], 8);

        // Dropping the owner socket releases ownership so the replacement
        // worker can acquire and commit without a stale late completion.
        drop(owner);
        let deadline = Instant::now() + Duration::from_secs(1);
        loop {
            if manager
                .snapshot("main", &initial.registration_id)
                .unwrap()
                .delegated_write_owner
                .is_none()
            {
                break;
            }
            assert!(Instant::now() < deadline, "ownership was not released");
            std::thread::sleep(Duration::from_millis(5));
        }
        write_envelope(
            &mut loser,
            &Envelope::Request(RequestFrame {
                id: "apply-next".to_owned(),
                action: RequestAction::Apply,
                batch: Some(batch(8)),
                query: None,
                render: None,
                export: None,
                save: None,
                snapshot: None,
                new_project: None,
                open_project: None,
                import_model: None,
                insert_component: None,
                assign_normal_map: None,
            }),
            MAX_REQUEST_BYTES,
        )
        .unwrap();
        let next = next_request(&sink);
        assert_eq!(next.request_id, "apply-next");
        assert_eq!(next.attachment_id, loser_attachment);
        assert!(next.ownership_lease_id.is_some());

        manager.shutdown();
    }
}
