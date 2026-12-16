//! Loopback WebSocket listener and pairing lifecycle for protocol v1.
//!
//! One window owns one listener and serves one authenticated peer. A valid
//! `hello` consumes the pairing attempt: the `welcome` plus binary seed are
//! sent as soon as the seed is staged, `ready` opens frame intake, and each
//! accepted frame stays unacknowledged until the webview reports its final
//! disposition through `texture_ack_update`.

use std::io;
use std::net::{TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError};
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};

use super::protocol::{self, ClientMessage, ProtocolLimits, WelcomeTexture, PROTOCOL_PATH};
use super::wire::{self, ClientFrame, FrameError, MessageReader};
use super::{
    checksum32, epoch_ms_now, status_locked, AckPending, Inner, LinkPhase, ServerCommand,
    ServerHandle, TextureConfig, TextureEvent, TextureManager, TextureUpdate,
};

const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(5);

/// Bind the loopback endpoint and start its pairing thread.
pub(crate) fn spawn(
    manager: TextureManager,
    config: TextureConfig,
) -> Result<ServerHandle, String> {
    let listener = TcpListener::bind(("127.0.0.1", 0))
        .map_err(|error| format!("could not bind the loopback texture endpoint: {error}"))?;
    listener
        .set_nonblocking(true)
        .map_err(|error| format!("could not configure the texture endpoint: {error}"))?;
    let port = listener
        .local_addr()
        .map_err(|error| format!("could not read the texture endpoint address: {error}"))?
        .port();
    let token = wire::random_token(24)
        .map_err(|error| format!("could not create pairing token: {error}"))?;
    let expires_at = Instant::now() + config.pairing_ttl;
    let (command, commands) = mpsc::channel();
    let stop = Arc::new(AtomicBool::new(false));

    let worker_manager = manager.clone();
    let worker_token = token.clone();
    let worker_stop = stop.clone();
    let worker_config = config.clone();
    thread::Builder::new()
        .name("texture-endpoint".to_owned())
        .spawn(move || {
            run(
                listener,
                worker_manager,
                worker_token,
                worker_config,
                worker_stop,
                commands,
            );
        })
        .map_err(|error| format!("could not start the texture endpoint: {error}"))?;

    Ok(ServerHandle {
        url: format!("ws://127.0.0.1:{port}{PROTOCOL_PATH}"),
        code: format!("LPM1:{port}:{token}"),
        token,
        expires_at,
        stop,
        command,
    })
}

fn run(
    listener: TcpListener,
    manager: TextureManager,
    token: String,
    config: TextureConfig,
    stop: Arc<AtomicBool>,
    commands: Receiver<ServerCommand>,
) {
    let expires_at = Instant::now() + config.pairing_ttl;
    while !stop.load(Ordering::SeqCst) {
        if Instant::now() >= expires_at {
            finish_pairing(&manager, &token, "expired");
            return;
        }
        match listener.accept() {
            Ok((stream, _)) => {
                if handle_pending(
                    &manager, &token, &config, &stop, stream, &commands, expires_at,
                ) {
                    // One authenticated peer ended; the endpoint is done.
                    return;
                }
            }
            Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                thread::sleep(Duration::from_millis(20));
            }
            Err(_) => {
                finish_pairing(&manager, &token, "accept-failed");
                return;
            }
        }
    }
    finish_pairing(&manager, &token, "stopped");
}

/// Handle one accepted TCP connection before authentication. Returns true
/// after an authenticated connection completes (the single-connection
/// lifetime is over); false lets the pairing loop accept another attempt.
/// A failed hello never consumes the pairing token.
fn handle_pending(
    manager: &TextureManager,
    token: &str,
    config: &TextureConfig,
    stop: &Arc<AtomicBool>,
    stream: TcpStream,
    commands: &Receiver<ServerCommand>,
    expires_at: Instant,
) -> bool {
    let mut stream = stream;
    let _ = stream.set_nonblocking(false);
    let _ = stream.set_read_timeout(Some(HANDSHAKE_TIMEOUT));
    let _ = stream.set_write_timeout(Some(HANDSHAKE_TIMEOUT));

    if wire::accept_handshake(&mut stream, PROTOCOL_PATH).is_err() {
        return false;
    }

    let _ = stream.set_read_timeout(Some(protocol::HELLO_TIMEOUT));
    let hello_text = match wire::read_frame(&mut stream, protocol::MAX_JSON_BYTES) {
        Ok(ClientFrame::Text(text)) => text,
        Ok(ClientFrame::Ping(payload)) => {
            let _ = wire::write_frame(&mut stream, 0xA, &payload);
            return false;
        }
        Ok(_) => {
            send_error(&mut stream, protocol::FAULT_BAD_MESSAGE, None, None);
            wire::write_close(&mut stream);
            return false;
        }
        Err(FrameError::TooLarge) => {
            wire::write_close_code(&mut stream, 1009);
            return false;
        }
        Err(_) => return false,
    };

    let message = match protocol::parse_client_message(&hello_text) {
        Ok(message) => message,
        Err(protocol::FAULT_FRAME_TOO_LARGE) => {
            wire::write_close_code(&mut stream, 1009);
            return false;
        }
        Err(fault) => {
            send_error(&mut stream, fault, None, None);
            wire::write_close(&mut stream);
            return false;
        }
    };
    let (hello_token, versions, client) = match message {
        ClientMessage::Hello {
            token: hello_token,
            versions,
            client,
        } => (hello_token, versions, client),
        _ => {
            send_error(&mut stream, protocol::FAULT_BAD_MESSAGE, None, None);
            wire::write_close(&mut stream);
            return false;
        }
    };
    if !versions.contains(&protocol::PROTOCOL_VERSION) {
        send_error(&mut stream, protocol::FAULT_UNSUPPORTED_VERSION, None, None);
        wire::write_close(&mut stream);
        return false;
    }
    if Instant::now() >= expires_at {
        send_error(&mut stream, protocol::FAULT_UNAUTHORIZED, None, None);
        wire::write_close(&mut stream);
        finish_pairing(manager, token, "expired");
        return false;
    }
    if hello_token != token {
        send_error(&mut stream, protocol::FAULT_UNAUTHORIZED, None, None);
        wire::write_close(&mut stream);
        return false;
    }

    let session_id = match wire::random_token(16) {
        Ok(session_id) => session_id,
        Err(_) => return false,
    };
    {
        let Ok(mut inner) = manager.inner().lock() else {
            return false;
        };
        if !is_current(&inner, token) {
            return false;
        }
        inner.phase = LinkPhase::Connected;
        inner.session_id = Some(session_id.clone());
        inner.client_name = Some(client.name.clone());
        inner.ack_pending = None;
        let status = status_locked(&inner);
        drop(inner);
        manager.emit(TextureEvent::Status { status });
    }

    let end_reason = connection_loop(manager, token, config, stop, stream, commands, &session_id);
    finish_pairing(manager, token, end_reason);
    true
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum WorkerState {
    AwaitingSeed,
    AwaitingReady { deadline: Instant },
    Linked,
}

#[derive(Debug, Clone, Copy)]
struct FrameMeta {
    seq: u32,
    width: u32,
    height: u32,
    byte_length: usize,
}

fn connection_loop(
    manager: &TextureManager,
    token: &str,
    config: &TextureConfig,
    stop: &Arc<AtomicBool>,
    mut stream: TcpStream,
    commands: &Receiver<ServerCommand>,
    session_id: &str,
) -> &'static str {
    let reader_stream = match stream.try_clone() {
        Ok(stream) => stream,
        Err(_) => return "connection-failed",
    };
    let max_payload = config.max_texture_bytes;
    let (inbound_tx, inbound_rx) = mpsc::channel();
    thread::Builder::new()
        .name("texture-reader".to_owned())
        .spawn(move || {
            let mut reader = reader_stream;
            let mut messages = MessageReader::new();
            loop {
                match messages.read_message(&mut reader, max_payload) {
                    Ok(frame) => {
                        if inbound_tx.send(Ok(frame)).is_err() {
                            return;
                        }
                    }
                    Err(FrameError::Io(error))
                        if matches!(
                            error.kind(),
                            io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut
                        ) =>
                    {
                        continue;
                    }
                    Err(error) => {
                        let _ = inbound_tx.send(Err(error));
                        return;
                    }
                }
            }
        })
        .ok();

    let mut state = WorkerState::AwaitingSeed;
    let mut expected: Option<(u32, u32)> = None;
    let mut frame_meta: Option<FrameMeta> = None;
    let mut last_seq: u32 = 0;
    let mut ack_pending: Option<(u32, Instant)> = None;

    loop {
        if stop.load(Ordering::SeqCst) {
            send_status(
                &mut stream,
                session_id,
                "disconnected",
                protocol::FAULT_DISCONNECTED,
            );
            wire::write_close(&mut stream);
            return "stopped";
        }

        if let WorkerState::AwaitingReady { deadline } = state {
            if Instant::now() >= deadline {
                send_status(
                    &mut stream,
                    session_id,
                    "disconnected",
                    protocol::FAULT_DISCONNECTED,
                );
                wire::write_close(&mut stream);
                return "ready-timeout";
            }
        }
        if let Some((seq, deadline)) = ack_pending {
            if Instant::now() >= deadline {
                manager.expire_ack(session_id, seq as u64);
                send_status(
                    &mut stream,
                    session_id,
                    "paused",
                    protocol::FAULT_EDITOR_BUSY,
                );
                wire::write_close(&mut stream);
                return "apply-timeout";
            }
        }

        while let Ok(command) = commands.try_recv() {
            match command {
                ServerCommand::Stop => {
                    send_status(
                        &mut stream,
                        session_id,
                        "disconnected",
                        protocol::FAULT_DISCONNECTED,
                    );
                    wire::write_close(&mut stream);
                    return "stopped";
                }
                ServerCommand::Pause(fault) => {
                    send_status(&mut stream, session_id, "paused", &fault);
                    wire::write_close(&mut stream);
                    return "paused";
                }
                ServerCommand::EndSession { state, reason } => {
                    send_status(&mut stream, session_id, &state, &reason);
                    wire::write_close(&mut stream);
                    return if state == "paused" { "paused" } else { "ended" };
                }
                ServerCommand::AckFrame {
                    session_id: ack_session,
                    seq,
                    outcome,
                } => {
                    if ack_session == session_id {
                        if let Some((pending_seq, _)) = ack_pending {
                            if pending_seq as u64 == seq {
                                ack_pending = None;
                                let _ = wire::write_text(
                                    &mut stream,
                                    &protocol::frame_ack_message(session_id, pending_seq, &outcome),
                                );
                            }
                        }
                    }
                }
                ServerCommand::SendSeed {
                    width,
                    height,
                    pixels,
                    name,
                    shared,
                } => {
                    let expected_len = protocol::expected_byte_length(width, height);
                    if width == 0
                        || height == 0
                        || expected_len != Some(pixels.len())
                        || pixels.len() > config.max_texture_bytes
                    {
                        send_error(
                            &mut stream,
                            protocol::FAULT_BAD_MESSAGE,
                            Some(session_id),
                            None,
                        );
                        continue;
                    }
                    let welcome = protocol::welcome_message(
                        session_id,
                        &WelcomeTexture {
                            name,
                            width,
                            height,
                            byte_length: pixels.len(),
                            shared,
                        },
                        limits_of(config),
                    );
                    if wire::write_text(&mut stream, &welcome).is_err()
                        || wire::write_binary(&mut stream, &pixels).is_err()
                    {
                        return "write-failed";
                    }
                    expected = Some((width, height));
                    state = WorkerState::AwaitingReady {
                        deadline: Instant::now() + config.ready_timeout,
                    };
                }
            }
        }

        match inbound_rx.recv_timeout(Duration::from_millis(20)) {
            Ok(Ok(ClientFrame::Text(text))) => {
                if text.len() > protocol::MAX_JSON_BYTES {
                    wire::write_close_code(&mut stream, 1009);
                    return "frame-too-large";
                }
                // Any new text message invalidates a header left by an earlier
                // frame message, so a rejected header can never pair with a
                // later binary payload.
                frame_meta = None;
                let message = match protocol::parse_client_message(&text) {
                    Ok(message) => message,
                    Err(fault) => {
                        send_error(&mut stream, fault, Some(session_id), None);
                        wire::write_close(&mut stream);
                        return "bad-message";
                    }
                };
                match message {
                    ClientMessage::Ready {
                        session_id: ready_session,
                    } => {
                        if !matches!(state, WorkerState::AwaitingReady { .. }) {
                            send_error(
                                &mut stream,
                                protocol::FAULT_UNEXPECTED_FRAME,
                                Some(session_id),
                                None,
                            );
                            wire::write_close(&mut stream);
                            return "unexpected-frame";
                        }
                        if ready_session != session_id {
                            send_error(
                                &mut stream,
                                protocol::FAULT_BAD_MESSAGE,
                                Some(session_id),
                                None,
                            );
                            wire::write_close(&mut stream);
                            return "bad-message";
                        }
                        let Some((width, height)) = expected else {
                            send_error(
                                &mut stream,
                                protocol::FAULT_UNEXPECTED_FRAME,
                                Some(session_id),
                                None,
                            );
                            wire::write_close(&mut stream);
                            return "unexpected-frame";
                        };
                        state = WorkerState::Linked;
                        {
                            let Ok(mut inner) = manager.inner().lock() else {
                                return "state-poisoned";
                            };
                            if !is_current(&inner, token) {
                                return "stopped";
                            }
                            inner.phase = LinkPhase::Linked { width, height };
                            let status = status_locked(&inner);
                            drop(inner);
                            manager.emit(TextureEvent::Status { status });
                        }
                    }
                    ClientMessage::Frame {
                        session_id: frame_session,
                        seq,
                        width,
                        height,
                        byte_length,
                    } => {
                        if state != WorkerState::Linked {
                            send_error(
                                &mut stream,
                                protocol::FAULT_UNEXPECTED_FRAME,
                                Some(session_id),
                                Some(seq),
                            );
                            wire::write_close(&mut stream);
                            return "unexpected-frame";
                        }
                        if frame_session != session_id {
                            send_error(
                                &mut stream,
                                protocol::FAULT_BAD_MESSAGE,
                                Some(session_id),
                                Some(seq),
                            );
                            wire::write_close(&mut stream);
                            return "bad-message";
                        }
                        if seq <= last_seq {
                            send_error(
                                &mut stream,
                                protocol::FAULT_STALE_SEQUENCE,
                                Some(session_id),
                                Some(seq),
                            );
                            wire::write_close(&mut stream);
                            return "stale-sequence";
                        }
                        if ack_pending.is_some() {
                            send_error(
                                &mut stream,
                                protocol::FAULT_EDITOR_BUSY,
                                Some(session_id),
                                Some(seq),
                            );
                            wire::write_close(&mut stream);
                            return "editor-busy";
                        }
                        if expected != Some((width, height))
                            || protocol::expected_byte_length(width, height) != Some(byte_length)
                        {
                            send_error(
                                &mut stream,
                                protocol::FAULT_WRONG_SIZE,
                                Some(session_id),
                                Some(seq),
                            );
                            wire::write_close(&mut stream);
                            return "wrong-size";
                        }
                        if byte_length > config.max_texture_bytes {
                            send_error(
                                &mut stream,
                                protocol::FAULT_FRAME_TOO_LARGE,
                                Some(session_id),
                                Some(seq),
                            );
                            wire::write_close_code(&mut stream, 1009);
                            return "frame-too-large";
                        }
                        frame_meta = Some(FrameMeta {
                            seq,
                            width,
                            height,
                            byte_length,
                        });
                    }
                    ClientMessage::Pause {
                        session_id: pause_session,
                        reason,
                    } => {
                        if pause_session != session_id {
                            send_error(
                                &mut stream,
                                protocol::FAULT_BAD_MESSAGE,
                                Some(session_id),
                                None,
                            );
                            wire::write_close(&mut stream);
                            return "bad-message";
                        }
                        manager.pause_internal(session_id, &reason);
                        send_status(&mut stream, session_id, "paused", &reason);
                        wire::write_close(&mut stream);
                        return "paused";
                    }
                    ClientMessage::Disconnect {
                        session_id: disconnect_session,
                    } => {
                        if disconnect_session != session_id {
                            send_error(
                                &mut stream,
                                protocol::FAULT_BAD_MESSAGE,
                                Some(session_id),
                                None,
                            );
                            wire::write_close(&mut stream);
                            return "bad-message";
                        }
                        send_status(
                            &mut stream,
                            session_id,
                            "disconnected",
                            protocol::FAULT_DISCONNECTED,
                        );
                        wire::write_close(&mut stream);
                        return "peer-disconnect";
                    }
                    ClientMessage::Hello { .. } => {
                        send_error(
                            &mut stream,
                            protocol::FAULT_UNEXPECTED_FRAME,
                            Some(session_id),
                            None,
                        );
                        wire::write_close(&mut stream);
                        return "unexpected-frame";
                    }
                }
            }
            Ok(Ok(ClientFrame::Binary(bytes))) => {
                let Some(meta) = frame_meta.take() else {
                    send_error(
                        &mut stream,
                        protocol::FAULT_UNEXPECTED_FRAME,
                        Some(session_id),
                        None,
                    );
                    wire::write_close(&mut stream);
                    return "unexpected-frame";
                };
                match accept_frame(manager, token, config, session_id, meta, bytes) {
                    Ok(()) => {
                        last_seq = meta.seq;
                        ack_pending = Some((meta.seq, Instant::now() + config.apply_timeout));
                    }
                    Err(fault) => {
                        send_error(&mut stream, fault, Some(session_id), Some(meta.seq));
                        if fault == protocol::FAULT_FRAME_TOO_LARGE {
                            wire::write_close_code(&mut stream, 1009);
                        } else {
                            wire::write_close(&mut stream);
                        }
                        return fault;
                    }
                }
            }
            Ok(Ok(ClientFrame::Ping(payload))) => {
                let _ = wire::write_frame(&mut stream, 0xA, &payload);
            }
            Ok(Ok(ClientFrame::Pong(_))) => {}
            Ok(Ok(ClientFrame::Close)) => {
                wire::write_close(&mut stream);
                return "closed";
            }
            Ok(Err(FrameError::TooLarge)) => {
                wire::write_close_code(&mut stream, 1009);
                return "frame-too-large";
            }
            Ok(Err(_)) => {
                wire::write_close_code(&mut stream, 1002);
                return "protocol-error";
            }
            Err(RecvTimeoutError::Timeout) => {}
            Err(RecvTimeoutError::Disconnected) => return "closed",
        }
    }
}

fn limits_of(config: &TextureConfig) -> ProtocolLimits {
    ProtocolLimits {
        max_pixel_bytes: config.max_texture_bytes,
        min_frame_interval_ms: protocol::MIN_FRAME_INTERVAL_MS,
        apply_timeout_ms: config.apply_timeout.as_millis() as u64,
    }
}

fn accept_frame(
    manager: &TextureManager,
    token: &str,
    config: &TextureConfig,
    session_id: &str,
    meta: FrameMeta,
    bytes: Vec<u8>,
) -> Result<(), &'static str> {
    if bytes.len() != meta.byte_length || bytes.len() > config.max_texture_bytes {
        return Err(protocol::FAULT_WRONG_SIZE);
    }
    let checksum = checksum32(&bytes);
    let received_at_ms = epoch_ms_now();
    {
        let mut inner = manager
            .inner()
            .lock()
            .map_err(|_| protocol::FAULT_BAD_MESSAGE)?;
        if !is_current(&inner, token) {
            return Err(protocol::FAULT_DISCONNECTED);
        }
        if matches!(inner.phase, LinkPhase::Paused { .. }) {
            return Err(protocol::FAULT_EDITOR_BUSY);
        }
        let Some((width, height)) = inner.expected else {
            return Err(protocol::FAULT_UNEXPECTED_FRAME);
        };
        if meta.width != width || meta.height != height {
            return Err(protocol::FAULT_WRONG_SIZE);
        }
        if meta.seq as u64 <= inner.last_seq {
            return Err(protocol::FAULT_STALE_SEQUENCE);
        }
        if inner.ack_pending.is_some() {
            return Err(protocol::FAULT_EDITOR_BUSY);
        }
        inner.last_seq = meta.seq as u64;
        inner.ack_pending = Some(AckPending {
            session_id: session_id.to_owned(),
            seq: meta.seq as u64,
            received_at: Instant::now(),
        });
        inner.pending = Some(TextureUpdate {
            session_id: session_id.to_owned(),
            seq: meta.seq as u64,
            width: meta.width,
            height: meta.height,
            checksum,
            byte_length: bytes.len(),
            bytes,
            received_at_ms,
        });
    }

    manager.emit(TextureEvent::Frame {
        session_id: session_id.to_owned(),
        seq: meta.seq as u64,
        width: meta.width,
        height: meta.height,
        byte_length: meta.byte_length,
        checksum,
    });
    Ok(())
}

fn is_current(inner: &Inner, token: &str) -> bool {
    inner
        .handle
        .as_ref()
        .map(|handle| handle.token == token)
        .unwrap_or(false)
}

fn finish_pairing(manager: &TextureManager, token: &str, reason: &'static str) {
    let status = {
        let Ok(mut inner) = manager.inner().lock() else {
            return;
        };
        if !is_current(&inner, token) {
            return;
        }
        if matches!(inner.phase, LinkPhase::Paused { .. }) {
            // A pause is terminal for this session but not a disconnect: keep
            // the published fault already recorded as the reason.
            if inner.reason.is_none() {
                inner.reason = Some(reason.to_owned());
            }
        } else {
            inner.phase = LinkPhase::Disconnected;
            // A terminal fault recorded by end_session/pause stays published;
            // internal finish reasons only fill in when no fault was recorded.
            if inner.reason.is_none() {
                inner.reason = Some(reason.to_owned());
            }
        }
        inner.pending = None;
        inner.ack_pending = None;
        status_locked(&inner)
    };
    manager.emit(TextureEvent::Status { status });
}

fn send_error(stream: &mut TcpStream, code: &str, session_id: Option<&str>, seq: Option<u32>) {
    let _ = wire::write_text(stream, &protocol::error_message(code, session_id, seq));
}

fn send_status(stream: &mut TcpStream, session_id: &str, state: &str, reason: &str) {
    let _ = wire::write_text(stream, &protocol::status_message(session_id, state, reason));
}
