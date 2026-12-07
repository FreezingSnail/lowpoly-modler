//! User-private Unix socket listener for the desktop scene bridge.

use std::io::{self, Write};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use modler_scene_ipc::endpoint::{
    ensure_private_dir, prepare_socket_path, remove_owned_socket_after_listener, require_same_user,
    set_socket_owner_only, EndpointLock,
};
use modler_scene_ipc::{
    encode_frame, read_envelope, AttachmentFrame, Envelope, ErrorFrame, FrameError, RequestAction,
    RequestFrame, RequestPayload, ResultFrame, MAX_REQUEST_BYTES, MAX_RESPONSE_BYTES,
    PROTOCOL_VERSION,
};

use super::{AttachmentControl, SceneManager};

struct SocketControl {
    writer: Arc<Mutex<UnixStream>>,
}

impl AttachmentControl for SocketControl {
    fn close(&self) {
        if let Ok(writer) = self.writer.lock() {
            let _ = writer.shutdown(std::net::Shutdown::Both);
        }
    }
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
        }),
    );
}

fn send_attachment(
    writer: &Arc<Mutex<UnixStream>>,
    attachment_id: String,
    state: modler_scene_ipc::AttachmentState,
    code: Option<&str>,
    message: Option<&str>,
) {
    let _ = write_value(
        writer,
        &Envelope::Attachment(AttachmentFrame {
            state,
            attachment_id,
            code: code.map(str::to_owned),
            message: message.map(str::to_owned),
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
fn write_reply(writer: &Arc<Mutex<UnixStream>>, request_id: &str, reply: &Envelope) -> ReplyWrite {
    match encode_frame(reply, MAX_RESPONSE_BYTES) {
        Ok(frame) => match write_frame(writer, &frame) {
            Ok(()) => ReplyWrite::Written,
            Err(_) => ReplyWrite::Failed,
        },
        Err(FrameError::TooLarge { .. }) => {
            send_error(
                writer,
                Some(request_id.to_owned()),
                modler_scene_ipc::codes::SCENE_TOO_LARGE,
                "The scene response exceeds the response bound.",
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

fn read_timeout_error(error: &io::Error) -> bool {
    matches!(
        error.kind(),
        io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut
    )
}
/// establishing ownership; individual connection failures stay on stderr.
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
    let (attachment_id, state) = match hello.attach_ticket {
        Some(ticket) => match manager.attach_with_ticket(hello.client_name, control, &ticket) {
            Ok(created) => created,
            Err(error) => {
                send_error(&writer, None, error.code, error.message);
                return Ok(());
            }
        },
        None => match manager.attach(hello.client_name, control) {
            Ok(created) => created,
            Err(error) => {
                send_error(&writer, None, error.code, error.message);
                return Ok(());
            }
        },
    };
    if state == modler_scene_ipc::AttachmentState::Pending {
        send_attachment(
            &writer,
            attachment_id.clone(),
            state,
            Some(modler_scene_ipc::codes::APPROVAL_REQUIRED),
            Some("Approve this MCP connection in the Modler project window."),
        );
    } else {
        send_attachment(&writer, attachment_id.clone(), state, None, None);
    }

    let call_timeout = manager.config().call_timeout;
    let outcome = (|| -> Result<(), String> {
        loop {
            let Some(deadline) = manager.pending_deadline(&attachment_id) else {
                break;
            };
            let state = manager.attachment_state(&attachment_id);
            let pending = state == Some(modler_scene_ipc::AttachmentState::Pending);

            if pending {
                let remaining = deadline.saturating_duration_since(Instant::now());
                if remaining.is_zero() {
                    manager.expire_attachment(&attachment_id);
                    send_error(
                        &writer,
                        None,
                        modler_scene_ipc::codes::APPROVAL_REQUIRED,
                        "The pending approval expired.",
                    );
                    return Ok(());
                }
                stream
                    .set_read_timeout(Some(remaining))
                    .map_err(|error| error.to_string())?;
            } else {
                stream
                    .set_read_timeout(None)
                    .map_err(|error| error.to_string())?;
            }

            let envelope = match read_envelope(&mut stream, MAX_REQUEST_BYTES) {
                Ok(envelope) => envelope,
                Err(modler_scene_ipc::FrameError::Io(error)) if read_timeout_error(&error) => {
                    if manager.attachment_state(&attachment_id)
                        == Some(modler_scene_ipc::AttachmentState::Pending)
                    {
                        manager.expire_attachment(&attachment_id);
                        send_error(
                            &writer,
                            None,
                            modler_scene_ipc::codes::APPROVAL_REQUIRED,
                            "The pending approval expired.",
                        );
                        return Ok(());
                    }
                    continue;
                }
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
                    let (batch, query, full_inspect) = match action {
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
                            let full_inspect = query.is_none();
                            (None, query, full_inspect)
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
                            (Some(batch), None, false)
                        }
                    };
                    (id, action, batch, query, full_inspect)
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

            let (request_id, action, batch, query, full_inspect) = request;
            let expires_at = super::now_millis() + call_timeout.as_millis() as u64;
            let receiver = match manager.dispatch(
                &attachment_id,
                &request_id,
                action,
                batch,
                query,
                expires_at,
            ) {
                Ok(receiver) => receiver,
                Err(error) => {
                    send_error(&writer, Some(request_id), error.code, error.message);
                    if error.code == modler_scene_ipc::codes::SESSION_ENDED {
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
                    if write_reply(&writer, &request_id, &envelope) == ReplyWrite::Written
                        && full_inspect
                    {
                        // Only a written full, query-free success releases the
                        // unknown edit barrier. Detail or oversized replies do not.
                        manager.confirm_full_inspect(&attachment_id);
                    }
                }
                Ok(super::ReplyOutcome::Error { code, message }) => {
                    let session_ended = code == modler_scene_ipc::codes::SESSION_ENDED;
                    let envelope = Envelope::Error(ErrorFrame {
                        id: Some(request_id.clone()),
                        code,
                        message,
                    });
                    let _ = write_reply(&writer, &request_id, &envelope);
                    if session_ended {
                        return Ok(());
                    }
                }
                Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
                    manager.dispatch_timed_out(&attachment_id, &request_id);
                    let code = if action == RequestAction::Apply {
                        modler_scene_ipc::codes::EDIT_OUTCOME_UNKNOWN
                    } else {
                        modler_scene_ipc::codes::TIMEOUT
                    };
                    send_error(
                        &writer,
                        Some(request_id),
                        code,
                        if action == RequestAction::Apply {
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
        Ok(())
    })();

    manager.attachment_closed(&attachment_id);
    outcome
}

#[cfg(test)]
mod tests {
    use super::*;
    use modler_scene_ipc::endpoint::effective_uid;
    use modler_scene_ipc::{
        read_envelope, write_envelope, AttachmentFrame, HelloFrame, RequestFrame,
    };
    use std::io::Read;
    use std::path::Path;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::Mutex;

    static COUNTER: AtomicU64 = AtomicU64::new(0);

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
            pending_timeout: Duration::from_secs(2),
            call_timeout: Duration::from_millis(200),
            max_pending: 8,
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
            }),
            MAX_REQUEST_BYTES,
        )
        .unwrap();
        read_envelope(stream, MAX_RESPONSE_BYTES).unwrap()
    }

    #[test]
    fn socket_approval_dispatch_and_reply_use_the_normal_path() {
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
            panic!("expected pending attachment");
        };
        assert_eq!(state, modler_scene_ipc::AttachmentState::Pending);

        let snapshot = manager
            .snapshot("main", &sink.states.lock().unwrap()[0].registration_id)
            .unwrap();
        manager
            .approval("main", &snapshot.registration_id, 1, &attachment_id, true)
            .unwrap();

        write_envelope(
            &mut stream,
            &Envelope::Request(RequestFrame {
                id: "request-1".to_owned(),
                action: RequestAction::Inspect,
                batch: None,
                query: None,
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
    fn host_disconnect_releases_the_approved_grant() {
        let fixture = Fixture::new();
        let manager = manager(&fixture.path);
        let sink = Arc::new(Sink::default());
        let initial = manager.register("main", 1, "Test".to_owned(), sink);
        start(manager.clone()).unwrap();

        let mut stream = connect(&fixture.path);
        let Envelope::Attachment(AttachmentFrame { attachment_id, .. }) =
            hello(&mut stream, PROTOCOL_VERSION)
        else {
            panic!("expected attachment");
        };
        manager
            .approval("main", &initial.registration_id, 1, &attachment_id, true)
            .unwrap();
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
    fn dispatched_apply_timeout_reports_unknown_outcome_over_the_socket() {
        let fixture = Fixture::new();
        let manager = manager(&fixture.path);
        let sink = Arc::new(Sink::default());
        let initial = manager.register("main", 1, "Test".to_owned(), sink.clone());
        start(manager.clone()).unwrap();

        let mut stream = connect(&fixture.path);
        let Envelope::Attachment(AttachmentFrame { attachment_id, .. }) =
            hello(&mut stream, PROTOCOL_VERSION)
        else {
            panic!("expected attachment");
        };
        manager
            .approval("main", &initial.registration_id, 1, &attachment_id, true)
            .unwrap();

        let mut batch = serde_json::Map::new();
        batch.insert("dslVersion".to_owned(), serde_json::Value::from(1));
        write_envelope(
            &mut stream,
            &Envelope::Request(RequestFrame {
                id: "apply-1".to_owned(),
                action: RequestAction::Apply,
                batch: Some(RequestPayload::Object(batch)),
                query: None,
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
        let Envelope::Attachment(AttachmentFrame { attachment_id, .. }) =
            hello(&mut stream, PROTOCOL_VERSION)
        else {
            panic!("expected attachment");
        };
        manager
            .approval("main", &snapshot.registration_id, 1, &attachment_id, true)
            .unwrap();

        // Inspect forbids a batch, including an explicit null payload.
        for batch in [Some(RequestPayload::Null)] {
            write_envelope(
                &mut stream,
                &Envelope::Request(RequestFrame {
                    id: "inspect-batch".to_owned(),
                    action: RequestAction::Inspect,
                    batch,
                    query: None,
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
    fn oversized_full_inspect_reply_returns_scene_too_large_and_keeps_the_barrier() {
        let fixture = Fixture::new();
        let manager = manager(&fixture.path);
        let sink = Arc::new(Sink::default());
        let snapshot = manager.register("main", 1, "Test".to_owned(), sink.clone());
        start(manager.clone()).unwrap();

        let mut stream = connect(&fixture.path);
        let Envelope::Attachment(AttachmentFrame { attachment_id, .. }) =
            hello(&mut stream, PROTOCOL_VERSION)
        else {
            panic!("expected attachment");
        };
        manager
            .approval("main", &snapshot.registration_id, 1, &attachment_id, true)
            .unwrap();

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
                "inspect-huge",
                super::super::SceneReplyPayload::Result {
                    data: serde_json::Map::from_iter([(
                        "blob".to_owned(),
                        serde_json::Value::String("x".repeat(MAX_RESPONSE_BYTES + 128)),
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
                "inspect-huge-error",
                super::super::SceneReplyPayload::Error {
                    code: modler_scene_ipc::codes::INCOMPATIBLE.to_owned(),
                    message: "x".repeat(MAX_RESPONSE_BYTES + 128),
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
            }),
            MAX_REQUEST_BYTES,
        )
        .unwrap();
        let Envelope::Error(error) = receive(&mut stream) else {
            panic!("expected unknown outcome");
        };
        assert_eq!(error.id.as_deref(), Some("apply-blocked"));
        assert_eq!(error.code, modler_scene_ipc::codes::EDIT_OUTCOME_UNKNOWN);

        // A small full inspection recovers, and the socket stays usable.
        write_envelope(
            &mut stream,
            &Envelope::Request(RequestFrame {
                id: "inspect-small".to_owned(),
                action: RequestAction::Inspect,
                batch: None,
                query: None,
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
}
