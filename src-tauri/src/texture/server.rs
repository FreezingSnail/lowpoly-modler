//! Loopback WebSocket listener and pairing lifecycle.

use std::io;
use std::net::{TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError};
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};

use serde_json::{json, Value};

use super::wire::{self, ClientFrame, FrameError};
use super::{
    checksum32, epoch_ms_now, status_locked, Inner, LinkPhase, ServerCommand, ServerHandle,
    TextureConfig, TextureEvent, TextureManager, TextureUpdate, PROTOCOL_VERSION,
};

const MAX_METADATA_BYTES: usize = 64 * 1024;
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
        url: format!("ws://127.0.0.1:{port}/texture"),
        code: format!("lpm1:{port}:{token}"),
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
                if handle_pending(&manager, &token, &config, &stop, stream, &commands, expires_at)
                {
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

/// Handle one accepted TCP connection. Returns true after an authenticated
/// connection completes (the single-connection lifetime is over); false lets
/// the pairing loop accept another attempt.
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

    if wire::accept_handshake(&mut stream, "/texture").is_err() {
        return false;
    }

    let hello = match wire::read_frame(&mut stream, MAX_METADATA_BYTES) {
        Ok(ClientFrame::Text(text)) => text,
        Ok(_) => {
            wire::reject_handshake(&mut stream, "401 Unauthorized");
            return false;
        }
        Err(_) => {
            wire::reject_handshake(&mut stream, "401 Unauthorized");
            return false;
        }
    };
    let Some(message) = parse_json(&hello) else {
        send_error(&mut stream, "invalid-hello", "hello must be a JSON object");
        return false;
    };
    if json_string(&message, "type").as_deref() != Some("hello") {
        send_error(&mut stream, "invalid-hello", "expected hello");
        return false;
    }
    if Instant::now() >= expires_at {
        send_error(&mut stream, "expired", "the pairing code expired");
        finish_pairing(manager, token, "expired");
        return false;
    }
    if json_string(&message, "token").as_deref() != Some(token) {
        send_error(&mut stream, "invalid-token", "the pairing code is not valid");
        return false;
    }
    if json_u64(&message, "protocol") != Some(PROTOCOL_VERSION as u64) {
        send_error(
            &mut stream,
            "incompatible",
            "unsupported texture protocol version",
        );
        return false;
    }

    let document_id = json_u64(&message, "documentId");
    {
        let Ok(mut inner) = manager.inner().lock() else {
            return false;
        };
        if !is_current(&inner, token) {
            return false;
        }
        inner.phase = LinkPhase::Connected;
        inner.document_id = document_id;
        let status = status_locked(&inner);
        drop(inner);
        manager.emit(TextureEvent::Status { status });
    }

    let _ = stream.set_read_timeout(Some(Duration::from_millis(250)));
    let _ = wire::write_text(
        &mut stream,
        &json!({
            "type": "hello-ack",
            "protocol": PROTOCOL_VERSION,
            "maxTextureBytes": config.max_texture_bytes,
        })
        .to_string(),
    );

    let end_reason = connection_loop(manager, token, config, stop, stream, commands);
    finish_pairing(manager, token, end_reason);
    true
}

fn connection_loop(
    manager: &TextureManager,
    token: &str,
    config: &TextureConfig,
    stop: &Arc<AtomicBool>,
    mut stream: TcpStream,
    commands: &Receiver<ServerCommand>,
) -> &'static str {
    let reader_stream = match stream.try_clone() {
        Ok(stream) => stream,
        Err(_) => return "connection-failed",
    };
    let max_payload = config.max_texture_bytes.saturating_add(MAX_METADATA_BYTES);
    let (inbound_tx, inbound_rx) = mpsc::channel();
    thread::Builder::new()
        .name("texture-reader".to_owned())
        .spawn(move || {
            let mut reader = reader_stream;
            loop {
                match wire::read_frame(&mut reader, max_payload) {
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

    let mut frame_meta: Option<FrameMeta> = None;
    loop {
        if stop.load(Ordering::SeqCst) {
            wire::write_close(&mut stream);
            return "stopped";
        }

        while let Ok(command) = commands.try_recv() {
            match command {
                ServerCommand::Stop => {
                    wire::write_close(&mut stream);
                    return "stopped";
                }
                ServerCommand::Pause(paused) => {
                    let _ = wire::write_text(
                        &mut stream,
                        &json!({ "type": "paused", "paused": paused }).to_string(),
                    );
                }
                ServerCommand::SendSeed {
                    width,
                    height,
                    pixels,
                } => {
                    let expected = width as usize * height as usize * 4;
                    if pixels.len() != expected
                        || expected > config.max_texture_bytes
                        || width == 0
                        || height == 0
                    {
                        send_error(
                            &mut stream,
                            "invalid-seed",
                            "seed dimensions and byte length do not match",
                        );
                        continue;
                    }
                    let metadata = json!({
                        "type": "link",
                        "protocol": PROTOCOL_VERSION,
                        "width": width,
                        "height": height,
                        "byteLength": pixels.len(),
                    });
                    if wire::write_text(&mut stream, &metadata.to_string()).is_err()
                        || wire::write_binary(&mut stream, &pixels).is_err()
                    {
                        return "write-failed";
                    }
                }
            }
        }

        match inbound_rx.recv_timeout(Duration::from_millis(20)) {
            Ok(Ok(ClientFrame::Text(text))) => {
                if let Some(reason) = handle_text(
                    manager,
                    token,
                    config,
                    &mut stream,
                    &text,
                    &mut frame_meta,
                ) {
                    return reason;
                }
            }
            Ok(Ok(ClientFrame::Binary(bytes))) => {
                let Some(meta) = frame_meta.take() else {
                    send_error(
                        &mut stream,
                        "unexpected-binary",
                        "a binary frame must follow frame metadata",
                    );
                    continue;
                };
                if let Err((code, message)) = accept_frame(manager, token, config, meta, bytes) {
                    send_error(&mut stream, code, &message);
                } else {
                    let _ = wire::write_text(
                        &mut stream,
                        &json!({ "type": "frame-ack", "seq": meta.seq }).to_string(),
                    );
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
            Ok(Err(_)) => return "protocol-error",
            Err(RecvTimeoutError::Timeout) => {}
            Err(RecvTimeoutError::Disconnected) => return "closed",
        }

        if Instant::now() >= pairing_expiry(manager, token) {
            wire::write_close(&mut stream);
            return "expired";
        }
    }
}

#[derive(Debug, Clone, Copy)]
struct FrameMeta {
    seq: u64,
    width: u32,
    height: u32,
    byte_length: usize,
}

fn handle_text(
    manager: &TextureManager,
    token: &str,
    config: &TextureConfig,
    stream: &mut TcpStream,
    text: &str,
    frame_meta: &mut Option<FrameMeta>,
) -> Option<&'static str> {
    let Some(message) = parse_json(text) else {
        send_error(stream, "invalid-message", "text frame must be a JSON object");
        return None;
    };
    let message_type = json_string(&message, "type").unwrap_or_default();
    // Any new text message invalidates a header left by an earlier frame
    // message, so a rejected or duplicate header can never pair with a later
    // binary payload.
    *frame_meta = None;
    match message_type.as_str() {
        "frame" => {
            let width = json_u64(&message, "width").unwrap_or(0) as u32;
            let height = json_u64(&message, "height").unwrap_or(0) as u32;
            let byte_length = json_u64(&message, "byteLength").unwrap_or(0) as usize;
            let seq = json_u64(&message, "seq").unwrap_or(0);
            if seq == 0 {
                send_error(stream, "invalid-seq", "frame sequence must start above zero");
                return None;
            }
            let Some((linked_width, linked_height)) = current_dimensions(manager, token) else {
                send_error(stream, "not-linked", "no linked texture dimensions");
                return None;
            };
            if width != linked_width || height != linked_height {
                send_error(
                    stream,
                    "wrong-dimensions",
                    "frame dimensions do not match the linked texture",
                );
                return None;
            }
            let expected = width as usize * height as usize * 4;
            if byte_length != expected || expected > config.max_texture_bytes {
                send_error(
                    stream,
                    "wrong-size",
                    "frame byte length does not match the linked texture",
                );
                return None;
            }
            *frame_meta = Some(FrameMeta {
                seq,
                width,
                height,
                byte_length,
            });
        }
        "linked" => {
            let width = json_u64(&message, "width").unwrap_or(0) as u32;
            let height = json_u64(&message, "height").unwrap_or(0) as u32;
            let document_id = json_u64(&message, "documentId");
            let expected = {
                let Ok(mut inner) = manager.inner().lock() else {
                    return None;
                };
                if !is_current(&inner, token) {
                    return Some("stopped");
                }
                let expected = inner.expected;
                if expected != Some((width, height)) {
                    drop(inner);
                    send_error(
                        stream,
                        "unexpected-link",
                        "linked sprite dimensions do not match the seed",
                    );
                    return None;
                }
                inner.phase = LinkPhase::Linked { width, height };
                inner.document_id = document_id.or(inner.document_id);
                let status = status_locked(&inner);
                drop(inner);
                manager.emit(TextureEvent::Status { status });
                expected
            };
            let _ = expected;
            let _ = wire::write_text(
                stream,
                &json!({ "type": "linked-ack", "width": width, "height": height })
                    .to_string(),
            );
        }
        "state" => {
            let status = manager.status();
            let _ = wire::write_text(
                stream,
                &json!({ "type": "modler-state", "status": status }).to_string(),
            );
        }
        "disconnect" => {
            return Some("peer-disconnect");
        }
        other => {
            let _ = other;
            send_error(stream, "unknown-message", "unsupported message type");
        }
    }
    None
}

fn accept_frame(
    manager: &TextureManager,
    token: &str,
    config: &TextureConfig,
    meta: FrameMeta,
    bytes: Vec<u8>,
) -> Result<(), (&'static str, String)> {
    if bytes.len() != meta.byte_length || bytes.len() > config.max_texture_bytes {
        return Err((
            "wrong-size",
            "binary frame length does not match its metadata".to_owned(),
        ));
    }
    let checksum = checksum32(&bytes);
    let received_at_ms = epoch_ms_now();
    {
        let mut inner = manager
            .inner()
            .lock()
            .map_err(|_| ("state-poisoned", "texture state is unavailable".to_owned()))?;
        if !is_current(&inner, token) {
            return Err(("stale-link", "the pairing session ended".to_owned()));
        }
        if matches!(inner.phase, LinkPhase::Paused { .. }) {
            return Err(("paused", "the link is paused".to_owned()));
        }
        let Some((width, height)) = inner.expected else {
            return Err(("not-linked", "no linked texture dimensions".to_owned()));
        };
        if meta.width != width || meta.height != height {
            return Err((
                "wrong-dimensions",
                "frame dimensions do not match the linked texture".to_owned(),
            ));
        }
        if meta.seq <= inner.last_seq {
            return Err((
                "stale-sequence",
                "frame sequence is not newer than the last accepted update".to_owned(),
            ));
        }
        inner.last_seq = meta.seq;
        inner.pending = Some(TextureUpdate {
            seq: meta.seq,
            width: meta.width,
            height: meta.height,
            checksum,
            byte_length: bytes.len(),
            bytes,
            received_at_ms,
        });
    }

    manager.emit(TextureEvent::Frame {
        seq: meta.seq,
        width: meta.width,
        height: meta.height,
        byte_length: meta.byte_length,
        checksum,
    });
    Ok(())
}

fn current_dimensions(manager: &TextureManager, token: &str) -> Option<(u32, u32)> {
    let inner = manager.inner().lock().ok()?;
    if !is_current(&inner, token) {
        return None;
    }
    match inner.phase {
        LinkPhase::Linked { width, height } | LinkPhase::Paused { width, height } => {
            Some((width, height))
        }
        _ => None,
    }
}

fn pairing_expiry(manager: &TextureManager, token: &str) -> Instant {
    if let Ok(inner) = manager.inner().lock() {
        if is_current(&inner, token) {
            if let LinkPhase::Pairing { expires_at } = inner.phase {
                return expires_at;
            }
        }
    }
    Instant::now() + Duration::from_secs(3600)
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
        inner.phase = LinkPhase::Disconnected;
        inner.reason = Some(reason.to_owned());
        inner.pending = None;
        status_locked(&inner)
    };
    manager.emit(TextureEvent::Status { status });
}

fn parse_json(text: &str) -> Option<Value> {
    serde_json::from_str::<Value>(text).ok().filter(Value::is_object)
}

fn json_string(value: &Value, key: &str) -> Option<String> {
    value.get(key)?.as_str().map(|text| text.to_owned())
}

fn json_u64(value: &Value, key: &str) -> Option<u64> {
    value.get(key)?.as_u64()
}

fn send_error(stream: &mut TcpStream, code: &str, message: &str) {
    let payload = json!({ "type": "error", "code": code, "message": message }).to_string();
    let _ = wire::write_text(stream, &payload);
}
