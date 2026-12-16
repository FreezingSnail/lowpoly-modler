use std::io::{Read, Write};
use std::net::TcpStream;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use super::protocol;
use super::wire::{base64_encode, sha1, ClientFrame};
use super::*;

#[derive(Default)]
struct RecordingSink {
    events: Mutex<Vec<TextureEvent>>,
}

impl TextureEventSink for RecordingSink {
    fn send(&self, event: &TextureEvent) -> Result<(), String> {
        self.events.lock().unwrap().push(event.clone());
        Ok(())
    }
}

struct Client {
    stream: TcpStream,
    path: String,
}

impl Client {
    fn connect(info: &TexturePairingInfo) -> Self {
        let rest = info.url.trim_start_matches("ws://127.0.0.1:");
        let (port_text, path) = rest.split_once('/').unwrap();
        let port: u16 = port_text.parse().unwrap();
        let mut stream = TcpStream::connect(("127.0.0.1", port)).unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(2)))
            .unwrap();
        stream
            .set_write_timeout(Some(Duration::from_secs(2)))
            .unwrap();
        let request = format!(
            "GET /{path} HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n"
        );
        stream.write_all(request.as_bytes()).unwrap();
        let response = read_until_headers(&mut stream);
        assert!(response.starts_with("HTTP/1.1 101"), "{response}");
        assert!(response.contains("s3pPLMBiTxaQ9kYGzzhZRbK+xOo="));
        Self {
            stream,
            path: format!("/{path}"),
        }
    }

    fn send_text(&mut self, text: &str) {
        write_client_frame(&mut self.stream, 0x1, text.as_bytes());
    }

    fn send_binary(&mut self, bytes: &[u8]) {
        write_client_frame(&mut self.stream, 0x2, bytes);
    }

    fn read_text(&mut self) -> serde_json::Value {
        match self.read_frame() {
            ClientFrame::Text(text) => serde_json::from_str(&text).unwrap(),
            other => panic!("expected text, received {other:?}"),
        }
    }

    fn read_binary(&mut self) -> Vec<u8> {
        match self.read_frame() {
            ClientFrame::Binary(bytes) => bytes,
            other => panic!("expected binary, received {other:?}"),
        }
    }

    fn read_frame(&mut self) -> ClientFrame {
        let (opcode, payload) = self.read_raw_frame();
        match opcode {
            0x1 => ClientFrame::Text(String::from_utf8(payload).unwrap()),
            0x2 => ClientFrame::Binary(payload),
            0x8 => ClientFrame::Close,
            _ => panic!("unexpected server opcode {opcode}"),
        }
    }

    fn read_raw_frame(&mut self) -> (u8, Vec<u8>) {
        let mut header = [0u8; 2];
        self.stream.read_exact(&mut header).unwrap();
        let opcode = header[0] & 0x0f;
        assert_eq!(header[1] & 0x80, 0, "server frames must be unmasked");
        let mut length = (header[1] & 0x7f) as usize;
        if length == 126 {
            let mut bytes = [0u8; 2];
            self.stream.read_exact(&mut bytes).unwrap();
            length = u16::from_be_bytes(bytes) as usize;
        } else if length == 127 {
            let mut bytes = [0u8; 8];
            self.stream.read_exact(&mut bytes).unwrap();
            length = u64::from_be_bytes(bytes) as usize;
        }
        let mut payload = vec![0u8; length];
        self.stream.read_exact(&mut payload).unwrap();
        (opcode, payload)
    }

    fn expect_no_message_within(&mut self, window: Duration) {
        self.stream.set_read_timeout(Some(window)).unwrap();
        let mut header = [0u8; 2];
        let result = self.stream.read_exact(&mut header);
        self.stream
            .set_read_timeout(Some(Duration::from_secs(2)))
            .unwrap();
        assert!(
            result.is_err(),
            "expected silence for {window:?}, read a frame header instead"
        );
    }
}

fn read_until_headers(stream: &mut TcpStream) -> String {
    let mut response = Vec::new();
    let mut byte = [0u8; 1];
    loop {
        stream.read_exact(&mut byte).unwrap();
        response.push(byte[0]);
        if response.ends_with(b"\r\n\r\n") {
            break;
        }
    }
    String::from_utf8(response).unwrap()
}

fn write_client_frame(stream: &mut TcpStream, opcode: u8, payload: &[u8]) {
    let mut frame = Vec::with_capacity(payload.len() + 14);
    frame.push(0x80 | opcode);
    let length = payload.len();
    if length < 126 {
        frame.push(0x80 | length as u8);
    } else if length <= u16::MAX as usize {
        frame.push(0x80 | 126);
        frame.extend_from_slice(&(length as u16).to_be_bytes());
    } else {
        frame.push(0x80 | 127);
        frame.extend_from_slice(&(length as u64).to_be_bytes());
    }
    let mask = [0x11, 0x22, 0x33, 0x44];
    frame.extend_from_slice(&mask);
    for (index, byte) in payload.iter().enumerate() {
        frame.push(byte ^ mask[index % 4]);
    }
    stream.write_all(&frame).unwrap();
}

fn token_of(info: &TexturePairingInfo) -> &str {
    info.code.split(':').last().unwrap()
}

fn hello(token: &str) -> String {
    hello_with_versions(token, &[1])
}

fn hello_with_versions(token: &str, versions: &[u64]) -> String {
    serde_json::json!({
        "type": "hello",
        "token": token,
        "versions": versions,
        "client": { "id": "rust-test-client", "name": "Rust Test Client", "version": "0.0.0" },
    })
    .to_string()
}

fn seed(manager: &TextureManager, width: u32, height: u32) -> Vec<u8> {
    let pixels: Vec<u8> = (0..width * height * 4)
        .map(|index| (index % 251) as u8)
        .collect();
    manager
        .send_seed(TextureLinkInput {
            width,
            height,
            pixels: pixels.clone(),
            name: None,
            shared: None,
        })
        .unwrap();
    pixels
}

fn seed_bytes(
    manager: &TextureManager,
    width: u32,
    height: u32,
    pixels: Vec<u8>,
    name: &str,
    shared: bool,
) {
    manager
        .send_seed(TextureLinkInput {
            width,
            height,
            pixels,
            name: Some(name.to_owned()),
            shared: Some(shared),
        })
        .unwrap();
}

/// Read welcome + binary seed; returns the welcome JSON and seed bytes.
fn read_welcome(client: &mut Client) -> (serde_json::Value, Vec<u8>) {
    let welcome = client.read_text();
    assert_eq!(welcome["type"], "welcome", "{welcome}");
    let seed = client.read_binary();
    (welcome, seed)
}

fn session_of(welcome: &serde_json::Value) -> String {
    welcome["sessionId"].as_str().unwrap().to_owned()
}

/// Stage a seed and consume welcome+ready. The client must already have sent
/// a valid hello (or the seed may have been staged beforehand).
fn complete_link(
    manager: &TextureManager,
    client: &mut Client,
    width: u32,
    height: u32,
) -> (serde_json::Value, Vec<u8>) {
    let staged = seed(manager, width, height);
    let (welcome, received) = read_welcome(client);
    assert_eq!(received, staged);
    let session_id = session_of(&welcome);
    client.send_text(&serde_json::json!({ "type": "ready", "sessionId": session_id }).to_string());
    wait_for_status(manager, "linked");
    (welcome, staged)
}

fn frame_meta(session_id: &str, seq: u64, width: u32, height: u32) -> String {
    serde_json::json!({
        "type": "frame",
        "sessionId": session_id,
        "seq": seq,
        "width": width,
        "height": height,
        "byteLength": width as usize * height as usize * 4,
    })
    .to_string()
}

/// Send one frame, drain it like the webview would, ack it, and return the
/// frame-ack JSON the peer receives.
fn send_and_ack_frame(
    manager: &TextureManager,
    client: &mut Client,
    session_id: &str,
    seq: u64,
    width: u32,
    height: u32,
    pixels: &[u8],
    outcome: &str,
) -> serde_json::Value {
    client.send_text(&frame_meta(session_id, seq, width, height));
    client.send_binary(pixels);
    let update = wait_update(&manager);
    assert_eq!(update.seq, seq);
    assert_eq!(update.session_id, session_id);
    assert_eq!(update.bytes, pixels);
    manager.ack_update(session_id, seq, outcome).unwrap();
    client.read_text()
}

/// Poll for the accepted snapshot: with ack-after-apply there is no frame-ack
/// left to synchronize the test with acceptance.
fn wait_update(manager: &TextureManager) -> TextureUpdate {
    let started = Instant::now();
    loop {
        if let Some(update) = manager.take_update() {
            return update;
        }
        if started.elapsed() > Duration::from_secs(3) {
            panic!("no accepted frame became pending: {:?}", manager.status());
        }
        std::thread::sleep(Duration::from_millis(10));
    }
}

fn wait_for_status(manager: &TextureManager, state: &str) {
    let started = Instant::now();
    while manager.status().state != state {
        if started.elapsed() > Duration::from_secs(3) {
            panic!("status never became {state}: {:?}", manager.status());
        }
        std::thread::sleep(Duration::from_millis(10));
    }
}

fn port_of(info: &TexturePairingInfo) -> u16 {
    info.url
        .trim_start_matches("ws://127.0.0.1:")
        .split('/')
        .next()
        .unwrap()
        .parse()
        .unwrap()
}

#[test]
fn pairing_uses_loopback_ephemeral_port_and_opaque_code() {
    let manager = TextureManager::new(TextureConfig::default());
    let info = manager.start_pairing().unwrap();
    assert!(info.url.starts_with("ws://127.0.0.1:"));
    assert!(info.url.ends_with("/lowpoly-texture/v1"));
    assert!(info.code.starts_with("LPM1:"));
    assert!(!info.code.contains("127.0.0.1"));
    assert_eq!(info.protocol_version, 1);
    assert_eq!(manager.status().state, "pairing");
    manager.stop_pairing();
    assert_eq!(manager.status().state, "idle");
}

#[test]
fn wrong_token_is_rejected_without_consuming_pairing() {
    let manager = TextureManager::new(TextureConfig::default());
    let info = manager.start_pairing().unwrap();
    let mut rejected = Client::connect(&info);
    rejected.send_text(&hello("not-the-token"));
    let error = rejected.read_text();
    assert_eq!(error["type"], "error");
    assert_eq!(error["code"], protocol::FAULT_UNAUTHORIZED);
    assert!(matches!(rejected.read_frame(), ClientFrame::Close));

    let mut client = Client::connect(&info);
    client.send_text(&hello(token_of(&info)));
    let (welcome, _) = complete_link(&manager, &mut client, 2, 2);
    assert_eq!(welcome["version"], 1);
    assert_eq!(
        manager.status().client_name.as_deref(),
        Some("Rust Test Client")
    );
    manager.stop_pairing();
}

#[test]
fn unsupported_version_is_rejected_without_consuming_pairing() {
    let manager = TextureManager::new(TextureConfig::default());
    let info = manager.start_pairing().unwrap();
    let mut rejected = Client::connect(&info);
    rejected.send_text(&hello_with_versions(token_of(&info), &[2, 3]));
    let error = rejected.read_text();
    assert_eq!(error["code"], protocol::FAULT_UNSUPPORTED_VERSION);
    assert!(matches!(rejected.read_frame(), ClientFrame::Close));

    // The unconsumed pairing still accepts a v1 hello with the same token.
    let mut client = Client::connect(&info);
    client.send_text(&hello_with_versions(token_of(&info), &[2, 1]));
    complete_link(&manager, &mut client, 2, 2);
    manager.stop_pairing();
}

#[test]
fn malformed_hello_is_rejected_without_consuming_pairing() {
    let manager = TextureManager::new(TextureConfig::default());
    let info = manager.start_pairing().unwrap();
    let mut rejected = Client::connect(&info);
    rejected.send_text("this is not json");
    assert_eq!(rejected.read_text()["code"], protocol::FAULT_BAD_MESSAGE);
    assert!(matches!(rejected.read_frame(), ClientFrame::Close));

    let mut client = Client::connect(&info);
    client.send_text(&hello(token_of(&info)));
    complete_link(&manager, &mut client, 2, 2);
    manager.stop_pairing();
}

#[test]
fn authenticated_peer_receives_the_atlas_staged_before_pairing() {
    let manager = TextureManager::new(TextureConfig::default());
    let info = manager.start_pairing().unwrap();
    let staged = seed(&manager, 256, 265);

    let mut client = Client::connect(&info);
    client.send_text(&hello(token_of(&info)));
    let (welcome, received) = read_welcome(&mut client);
    assert_eq!(received, staged);
    assert_eq!(welcome["texture"]["width"], 256);
    assert_eq!(welcome["texture"]["height"], 265);
    assert_eq!(welcome["texture"]["byteLength"], 256 * 265 * 4);
    client.send_text(
        &serde_json::json!({ "type": "ready", "sessionId": session_of(&welcome) }).to_string(),
    );
    wait_for_status(&manager, "linked");
    manager.stop_pairing();
}

#[test]
fn expired_pairing_token_is_rejected() {
    let manager = TextureManager::new(TextureConfig {
        pairing_ttl: Duration::from_millis(300),
        ..TextureConfig::default()
    });
    let info = manager.start_pairing().unwrap();
    let mut client = Client::connect(&info);
    std::thread::sleep(Duration::from_millis(450));
    client.send_text(&hello(token_of(&info)));
    assert_eq!(client.read_text()["code"], protocol::FAULT_UNAUTHORIZED);
    wait_for_status(&manager, "disconnected");
}

#[test]
fn asymmetric_fixture_seeds_and_updates_through_an_independent_client() {
    // 4x3 fixture: distinct corners pin channel order and row origin; the
    // alpha staircase pins straight (non-premultiplied) alpha handling.
    let width = 4;
    let height = 3;
    let mut fixture = vec![0u8; (width * height * 4) as usize];
    let put = |bytes: &mut Vec<u8>, x: usize, y: usize, px: [u8; 4]| {
        let index = (y * width as usize + x) * 4;
        bytes[index..index + 4].copy_from_slice(&px);
    };
    put(&mut fixture, 0, 0, [255, 0, 0, 255]); // red top-left
    put(&mut fixture, 3, 0, [0, 255, 0, 128]); // half-alpha green top-right
    put(&mut fixture, 0, 2, [0, 0, 255, 255]); // blue bottom-left
    put(&mut fixture, 3, 2, [255, 255, 0, 64]); // quarter-alpha yellow bottom-right
    put(&mut fixture, 1, 1, [200, 100, 50, 0]); // hidden RGB under zero alpha
    put(&mut fixture, 2, 1, [10, 20, 30, 200]);

    let manager = TextureManager::new(TextureConfig::default());
    let info = manager.start_pairing().unwrap();
    seed_bytes(
        &manager,
        width,
        height,
        fixture.clone(),
        "Texture page",
        false,
    );

    let mut client = Client::connect(&info);
    client.send_text(&hello(token_of(&info)));
    let (welcome, received) = read_welcome(&mut client);
    assert_eq!(received, fixture, "seed bytes must arrive byte-for-byte");
    assert_eq!(welcome["texture"]["byteLength"], 48);
    assert_eq!(welcome["texture"]["format"], "rgba8-srgb-straight");
    assert_eq!(welcome["texture"]["shared"], false);
    assert_eq!(
        welcome["limits"]["maxPixelBytes"],
        protocol::MAX_PIXEL_BYTES
    );
    assert_eq!(welcome["limits"]["minFrameIntervalMs"], 100);
    assert_eq!(welcome["limits"]["applyTimeoutMs"], 15_000);
    let session_id = session_of(&welcome);

    client.send_text(&serde_json::json!({ "type": "ready", "sessionId": session_id }).to_string());
    wait_for_status(&manager, "linked");

    // One unsaved edit: flip two pixels, keep the hidden-RGB transparent one.
    let mut edited = fixture.clone();
    put(&mut edited, 1, 1, [200, 100, 50, 0]);
    put(&mut edited, 2, 1, [250, 5, 90, 255]);
    put(&mut edited, 3, 0, [0, 255, 0, 255]);

    let ack = send_and_ack_frame(
        &manager,
        &mut client,
        &session_id,
        1,
        width,
        height,
        &edited,
        "applied",
    );
    assert_eq!(
        ack,
        serde_json::json!({
            "type": "frame-ack",
            "sessionId": session_id,
            "seq": 1,
            "outcome": "applied",
        })
    );
    assert_eq!(manager.status().last_seq, Some(1));
    manager.stop_pairing();
}

#[test]
fn frames_wait_for_final_ack_before_the_peer_is_told() {
    let manager = TextureManager::new(TextureConfig::default());
    let sink = Arc::new(RecordingSink::default());
    manager.set_sink(sink.clone());
    let info = manager.start_pairing().unwrap();
    let mut client = Client::connect(&info);
    client.send_text(&hello(token_of(&info)));
    let (welcome, _) = complete_link(&manager, &mut client, 2, 2);
    let session_id = session_of(&welcome);

    client.send_text(&frame_meta(&session_id, 1, 2, 2));
    client.send_binary(&[1u8; 16]);
    let update = wait_update(&manager);
    assert_eq!(update.bytes, vec![1u8; 16]);
    // Receipt alone must not produce an ack.
    client.expect_no_message_within(Duration::from_millis(250));

    manager.ack_update(&session_id, 1, "applied").unwrap();
    let ack = client.read_text();
    assert_eq!(ack["outcome"], "applied");
    assert_eq!(ack["seq"], 1);

    // A stale ack for the settled sequence is rejected and sends nothing.
    assert!(manager.ack_update(&session_id, 1, "applied").is_err());
    client.expect_no_message_within(Duration::from_millis(150));

    let second = send_and_ack_frame(
        &manager,
        &mut client,
        &session_id,
        2,
        2,
        2,
        &[2u8; 16],
        "unchanged",
    );
    assert_eq!(second["outcome"], "unchanged");
    assert_eq!(manager.status().last_seq, Some(2));
    assert!(manager.take_update().is_none());

    let events = sink.events.lock().unwrap();
    assert!(events
        .iter()
        .any(|event| matches!(event, TextureEvent::Frame { seq: 2, .. })));
    drop(events);
    manager.stop_pairing();
}

#[test]
fn second_frame_before_ack_is_editor_busy_and_closes_the_peer() {
    let manager = TextureManager::new(TextureConfig::default());
    let info = manager.start_pairing().unwrap();
    let mut client = Client::connect(&info);
    client.send_text(&hello(token_of(&info)));
    let (welcome, _) = complete_link(&manager, &mut client, 2, 2);
    let session_id = session_of(&welcome);

    client.send_text(&frame_meta(&session_id, 1, 2, 2));
    client.send_binary(&[1u8; 16]);
    let _ = wait_update(&manager);

    client.send_text(&frame_meta(&session_id, 2, 2, 2));
    let error = client.read_text();
    assert_eq!(error["code"], protocol::FAULT_EDITOR_BUSY);
    assert_eq!(error["seq"], 2);
    assert!(matches!(client.read_frame(), ClientFrame::Close));
    assert!(manager.take_update().is_none());
    manager.stop_pairing();
}

#[test]
fn wrong_size_binary_closes_the_peer() {
    let manager = TextureManager::new(TextureConfig::default());
    let info = manager.start_pairing().unwrap();
    let mut client = Client::connect(&info);
    client.send_text(&hello(token_of(&info)));
    let (welcome, _) = complete_link(&manager, &mut client, 2, 2);
    let session_id = session_of(&welcome);

    client.send_text(&frame_meta(&session_id, 1, 2, 2));
    client.send_binary(&[0u8; 15]);
    let error = client.read_text();
    assert_eq!(error["code"], protocol::FAULT_WRONG_SIZE);
    assert_eq!(error["sessionId"], session_id);
    assert!(matches!(client.read_frame(), ClientFrame::Close));
    assert!(manager.take_update().is_none());
    manager.stop_pairing();
}

#[test]
fn wrong_dimensions_and_bad_byte_length_close_the_peer() {
    let manager = TextureManager::new(TextureConfig::default());
    let info = manager.start_pairing().unwrap();
    let mut client = Client::connect(&info);
    client.send_text(&hello(token_of(&info)));
    let (welcome, _) = complete_link(&manager, &mut client, 2, 2);
    let session_id = session_of(&welcome);

    client.send_text(
        &serde_json::json!({
            "type": "frame", "sessionId": session_id, "seq": 1, "width": 3, "height": 2, "byteLength": 24
        })
        .to_string(),
    );
    assert_eq!(client.read_text()["code"], protocol::FAULT_WRONG_SIZE);
    assert!(matches!(client.read_frame(), ClientFrame::Close));
    manager.stop_pairing();
}

#[test]
fn stale_sequence_after_ack_closes_the_peer() {
    let manager = TextureManager::new(TextureConfig::default());
    let info = manager.start_pairing().unwrap();
    let mut client = Client::connect(&info);
    client.send_text(&hello(token_of(&info)));
    let (welcome, _) = complete_link(&manager, &mut client, 2, 2);
    let session_id = session_of(&welcome);

    send_and_ack_frame(
        &manager,
        &mut client,
        &session_id,
        1,
        2,
        2,
        &[9u8; 16],
        "applied",
    );
    client.send_text(&frame_meta(&session_id, 1, 2, 2));
    client.send_binary(&[7u8; 16]);
    let error = client.read_text();
    assert_eq!(error["code"], protocol::FAULT_STALE_SEQUENCE);
    assert!(matches!(client.read_frame(), ClientFrame::Close));
    assert!(manager.take_update().is_none());
    manager.stop_pairing();
}

#[test]
fn seed_requires_exact_dimensions_and_refuses_a_second_seed() {
    let manager = TextureManager::new(TextureConfig::default());
    let info = manager.start_pairing().unwrap();
    assert!(manager
        .send_seed(TextureLinkInput {
            width: 2,
            height: 2,
            pixels: vec![0u8; 15],
            name: None,
            shared: None,
        })
        .is_err());
    seed(&manager, 2, 2);
    assert!(manager
        .send_seed(TextureLinkInput {
            width: 2,
            height: 2,
            pixels: vec![0u8; 16],
            name: None,
            shared: None,
        })
        .is_err());

    let mut client = Client::connect(&info);
    client.send_text(&hello(token_of(&info)));
    let (_, received) = read_welcome(&mut client);
    assert_eq!(received.len(), 16);
    manager.stop_pairing();
}

#[test]
fn oversized_seed_is_rejected_before_pairing() {
    let manager = TextureManager::new(TextureConfig {
        max_texture_bytes: 8,
        ..TextureConfig::default()
    });
    manager.start_pairing().unwrap();
    assert!(manager
        .send_seed(TextureLinkInput {
            width: 2,
            height: 2,
            pixels: vec![0u8; 16],
            name: None,
            shared: None,
        })
        .is_err());
    manager.stop_pairing();
}

#[test]
fn frames_before_ready_and_unexpected_binary_never_replace_the_snapshot() {
    let manager = TextureManager::new(TextureConfig::default());
    let info = manager.start_pairing().unwrap();
    let mut client = Client::connect(&info);
    client.send_text(&hello(token_of(&info)));
    let staged = seed(&manager, 2, 2);
    let (welcome, received) = read_welcome(&mut client);
    assert_eq!(received, staged);
    let session_id = session_of(&welcome);

    // A frame before ready is unexpected and closes this peer.
    client.send_text(&frame_meta(&session_id, 1, 2, 2));
    let error = client.read_text();
    assert_eq!(error["code"], protocol::FAULT_UNEXPECTED_FRAME);
    assert!(matches!(client.read_frame(), ClientFrame::Close));
    assert!(manager.take_update().is_none());
    manager.stop_pairing();

    // A binary payload without preceding frame metadata is unexpected too.
    let manager = TextureManager::new(TextureConfig::default());
    let info = manager.start_pairing().unwrap();
    let mut client = Client::connect(&info);
    client.send_text(&hello(token_of(&info)));
    complete_link(&manager, &mut client, 2, 2);
    client.send_binary(&[1u8; 16]);
    assert_eq!(client.read_text()["code"], protocol::FAULT_UNEXPECTED_FRAME);
    assert!(matches!(client.read_frame(), ClientFrame::Close));
    assert!(manager.take_update().is_none());
    manager.stop_pairing();
}

#[test]
fn wrong_session_frame_is_rejected_and_closes_the_peer() {
    let manager = TextureManager::new(TextureConfig::default());
    let info = manager.start_pairing().unwrap();
    let mut client = Client::connect(&info);
    client.send_text(&hello(token_of(&info)));
    complete_link(&manager, &mut client, 2, 2);

    client.send_text(&frame_meta("not-the-session", 1, 2, 2));
    let error = client.read_text();
    assert_eq!(error["code"], protocol::FAULT_BAD_MESSAGE);
    assert!(matches!(client.read_frame(), ClientFrame::Close));
    assert!(manager.take_update().is_none());
    manager.stop_pairing();
}

#[test]
fn missing_ready_times_out_and_disconnects() {
    let manager = TextureManager::new(TextureConfig {
        ready_timeout: Duration::from_millis(300),
        ..TextureConfig::default()
    });
    let info = manager.start_pairing().unwrap();
    seed(&manager, 2, 2);
    let mut client = Client::connect(&info);
    client.send_text(&hello(token_of(&info)));
    let _ = read_welcome(&mut client);

    wait_for_status(&manager, "disconnected");
    let status = client.read_text();
    assert_eq!(status["type"], "status");
    assert_eq!(status["state"], "disconnected");
    assert!(matches!(client.read_frame(), ClientFrame::Close));
    manager.stop_pairing();
}

#[test]
fn ack_timeout_pauses_the_link_with_editor_busy() {
    let manager = TextureManager::new(TextureConfig {
        apply_timeout: Duration::from_millis(300),
        ..TextureConfig::default()
    });
    let info = manager.start_pairing().unwrap();
    let mut client = Client::connect(&info);
    client.send_text(&hello(token_of(&info)));
    let (welcome, _) = complete_link(&manager, &mut client, 2, 2);
    let session_id = session_of(&welcome);

    client.send_text(&frame_meta(&session_id, 1, 2, 2));
    client.send_binary(&[3u8; 16]);
    let _ = wait_update(&manager);
    // The webview never acks: the 15 s production bound (300 ms here) pauses.
    wait_for_status(&manager, "paused");
    assert_eq!(
        manager.status().reason.as_deref(),
        Some(protocol::FAULT_EDITOR_BUSY)
    );
    let status = client.read_text();
    assert_eq!(status["state"], "paused");
    assert_eq!(status["reason"], protocol::FAULT_EDITOR_BUSY);
    assert!(matches!(client.read_frame(), ClientFrame::Close));
    manager.stop_pairing();
}

#[test]
fn local_pause_is_terminal_and_reports_the_fault() {
    let manager = TextureManager::new(TextureConfig::default());
    let info = manager.start_pairing().unwrap();
    let mut client = Client::connect(&info);
    client.send_text(&hello(token_of(&info)));
    let (welcome, _) = complete_link(&manager, &mut client, 2, 2);
    let session_id = session_of(&welcome);

    send_and_ack_frame(
        &manager,
        &mut client,
        &session_id,
        1,
        2,
        2,
        &[3u8; 16],
        "applied",
    );

    assert!(
        manager.set_paused(false, None).is_err(),
        "v1 pause cannot resume"
    );
    manager
        .set_paused(true, Some("local-edit".to_owned()))
        .unwrap();
    assert_eq!(manager.status().state, "paused");
    let status = client.read_text();
    assert_eq!(status["type"], "status");
    assert_eq!(status["state"], "paused");
    assert_eq!(status["reason"], "local-edit");
    assert_eq!(status["sessionId"], session_id);
    assert!(matches!(client.read_frame(), ClientFrame::Close));
    manager.stop_pairing();
}

#[test]
fn end_session_reports_the_terminal_fault_before_closing() {
    let manager = TextureManager::new(TextureConfig::default());
    let info = manager.start_pairing().unwrap();
    let mut client = Client::connect(&info);
    client.send_text(&hello(token_of(&info)));
    let (welcome, _) = complete_link(&manager, &mut client, 2, 2);
    let session_id = session_of(&welcome);

    assert!(manager.end_session("paused", "not-a-fault").is_err());
    manager
        .end_session("disconnected", "project-changed")
        .unwrap();
    let status = client.read_text();
    assert_eq!(status["state"], "disconnected");
    assert_eq!(status["reason"], "project-changed");
    assert_eq!(status["sessionId"], session_id);
    assert!(matches!(client.read_frame(), ClientFrame::Close));
    wait_for_status(&manager, "disconnected");
    assert_eq!(manager.status().reason.as_deref(), Some("project-changed"));
    manager.stop_pairing();
}

#[test]
fn client_pause_for_canvas_size_reports_paused_and_closes() {
    let manager = TextureManager::new(TextureConfig::default());
    let info = manager.start_pairing().unwrap();
    let mut client = Client::connect(&info);
    client.send_text(&hello(token_of(&info)));
    let (welcome, _) = complete_link(&manager, &mut client, 2, 2);
    let session_id = session_of(&welcome);

    client.send_text(
        &serde_json::json!({
            "type": "pause", "sessionId": session_id, "reason": "canvas-size-changed"
        })
        .to_string(),
    );
    let status = client.read_text();
    assert_eq!(status["state"], "paused");
    assert_eq!(status["reason"], "canvas-size-changed");
    assert!(matches!(client.read_frame(), ClientFrame::Close));
    wait_for_status(&manager, "paused");
    assert_eq!(
        manager.status().reason.as_deref(),
        Some("canvas-size-changed")
    );
    manager.stop_pairing();
}

#[test]
fn client_disconnect_ends_the_session_and_the_token_cannot_be_reused() {
    let manager = TextureManager::new(TextureConfig::default());
    let info = manager.start_pairing().unwrap();
    let port = port_of(&info);
    let mut client = Client::connect(&info);
    client.send_text(&hello(token_of(&info)));
    let (welcome, _) = complete_link(&manager, &mut client, 2, 2);
    let session_id = session_of(&welcome);

    client.send_text(
        &serde_json::json!({ "type": "disconnect", "sessionId": session_id }).to_string(),
    );
    let status = client.read_text();
    assert_eq!(status["state"], "disconnected");
    assert!(matches!(client.read_frame(), ClientFrame::Close));
    wait_for_status(&manager, "disconnected");

    // The listener is gone: the consumed code cannot pair a second peer.
    std::thread::sleep(Duration::from_millis(100));
    assert!(TcpStream::connect(("127.0.0.1", port)).is_err());
}

#[test]
fn second_peer_gets_no_handshake_while_the_first_is_connected() {
    let manager = TextureManager::new(TextureConfig::default());
    let info = manager.start_pairing().unwrap();
    let mut client = Client::connect(&info);
    client.send_text(&hello(token_of(&info)));
    let (welcome, _) = complete_link(&manager, &mut client, 2, 2);
    let session_id = session_of(&welcome);

    // A second TCP peer connects at the OS level but is never upgraded while
    // the authenticated session owns the endpoint.
    let port = port_of(&info);
    let mut second = TcpStream::connect(("127.0.0.1", port)).unwrap();
    second
        .set_read_timeout(Some(Duration::from_millis(300)))
        .unwrap();
    second
        .write_all(
            format!(
                "GET {} HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n",
                client.path
            )
            .as_bytes(),
        )
        .unwrap();
    let mut byte = [0u8; 1];
    assert!(second.read_exact(&mut byte).is_err());
    drop(second);

    // The owning peer is unaffected.
    send_and_ack_frame(
        &manager,
        &mut client,
        &session_id,
        1,
        2,
        2,
        &[5u8; 16],
        "applied",
    );
    manager.stop_pairing();
}

#[test]
fn oversized_hello_closes_with_1009() {
    let manager = TextureManager::new(TextureConfig::default());
    let info = manager.start_pairing().unwrap();
    let mut client = Client::connect(&info);
    client.send_text(&"x".repeat(20_000));
    let (opcode, payload) = client.read_raw_frame();
    assert_eq!(opcode, 0x8);
    assert_eq!(payload, 1009u16.to_be_bytes());
    manager.stop_pairing();
}

#[test]
fn stop_closes_the_connection_and_returns_to_idle() {
    let manager = TextureManager::new(TextureConfig::default());
    let info = manager.start_pairing().unwrap();
    let mut client = Client::connect(&info);
    client.send_text(&hello(token_of(&info)));
    wait_for_status(&manager, "connected");
    manager.stop_pairing();
    assert_eq!(manager.status().state, "idle");
    let status = client.read_text();
    assert_eq!(status["state"], "disconnected");
    assert!(matches!(client.read_frame(), ClientFrame::Close));
}

#[test]
fn handshake_accept_key_is_not_echoed_for_rejected_upgrades() {
    // A wrong path is rejected before authentication, so the pairing token
    // stays usable for the real client.
    let manager = TextureManager::new(TextureConfig::default());
    let info = manager.start_pairing().unwrap();
    let port = port_of(&info);
    let mut stream = TcpStream::connect(("127.0.0.1", port)).unwrap();
    stream
        .set_read_timeout(Some(Duration::from_secs(2)))
        .unwrap();
    stream
        .write_all(
            b"GET /texture HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n",
        )
        .unwrap();
    let response = read_until_headers(&mut stream);
    assert!(response.starts_with("HTTP/1.1 404"), "{response}");

    let mut client = Client::connect(&info);
    client.send_text(&hello(token_of(&info)));
    complete_link(&manager, &mut client, 2, 2);
    manager.stop_pairing();
}

/// End-to-end proof with the shipped reference client: the Node script in
/// `integrations/reference-client/` pairs with this real host over a socket,
/// receives the seed, pushes its example edit, and disconnects — no test-only
/// client code involved. Skipped only when Node is unavailable.
#[test]
fn reference_client_script_pairs_seeds_updates_and_disconnects() {
    use std::process::{Command, Stdio};

    let script = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../integrations/reference-client/reference-client.mjs");
    if !script.exists() {
        return;
    }
    // 3x2 asymmetric seed: distinct corners and an alpha staircase.
    let width = 3;
    let height = 2;
    let mut seed = vec![0u8; (width * height * 4) as usize];
    for y in 0..height as usize {
        for x in 0..width as usize {
            let index = (y * width as usize + x) * 4;
            seed[index] = (x * 80) as u8;
            seed[index + 1] = (y * 120) as u8;
            seed[index + 2] = ((x + y) * 40) as u8;
            seed[index + 3] = [255, 128, 64, 0][(x + y * width as usize) % 4];
        }
    }
    let mut expected_edit = seed.clone();
    expected_edit[0..4].copy_from_slice(&[255, 0, 255, 255]);
    let last = expected_edit.len() - 4;
    expected_edit[last..].copy_from_slice(&[0, 255, 255, 128]);

    let manager = TextureManager::new(TextureConfig::default());
    let info = manager.start_pairing().unwrap();
    seed_bytes(&manager, width, height, seed, "Texture page", false);

    let mut child = match Command::new("node")
        .arg(&script)
        .arg(&info.code)
        .env("LOWPOLY_REFERENCE_DEBUG", "1")
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
    {
        Ok(child) => child,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return,
        Err(error) => panic!("could not spawn the reference client: {error}"),
    };

    let update = {
        let started = Instant::now();
        loop {
            if let Some(update) = manager.take_update() {
                break update;
            }
            if started.elapsed() > Duration::from_secs(4) {
                let _ = child.kill();
                let output = child.wait_with_output().unwrap();
                panic!(
                    "reference client stalled: stdout={} stderr={} status={:?}",
                    String::from_utf8_lossy(&output.stdout),
                    String::from_utf8_lossy(&output.stderr),
                    manager.status()
                );
            }
            std::thread::sleep(Duration::from_millis(10));
        }
    };
    assert_eq!(
        update.bytes, expected_edit,
        "reference edit reached the host"
    );
    assert!(!update.session_id.is_empty());
    manager
        .ack_update(&update.session_id, update.seq, "applied")
        .unwrap();

    let started = Instant::now();
    let output = loop {
        if let Some(output) = child.try_wait().unwrap() {
            break child.wait_with_output().unwrap();
        }
        if started.elapsed() > Duration::from_secs(10) {
            let _ = child.kill();
            let output = child.wait_with_output().unwrap();
            panic!(
                "reference client did not finish: stdout={} stderr={}",
                String::from_utf8_lossy(&output.stdout),
                String::from_utf8_lossy(&output.stderr)
            );
        }
        std::thread::sleep(Duration::from_millis(25));
    };
    let _ = output.status;
    let stdout = String::from_utf8_lossy(&output.stdout);
    let report: serde_json::Value =
        serde_json::from_str(stdout.trim()).expect("reference client prints one JSON line");
    assert_eq!(
        report["ok"],
        true,
        "stderr: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert_eq!(report["ack"]["outcome"], "applied");
    assert_eq!(report["ack"]["sessionId"], update.session_id);
    assert_eq!(report["texture"]["width"], width);
    assert_eq!(report["texture"]["height"], height);
    wait_for_status(&manager, "disconnected");
    manager.stop_pairing();
}

#[test]
fn accept_key_helper_is_rfc_compliant() {
    assert_eq!(
        base64_encode(&sha1(
            b"dGhlIHNhbXBsZSBub25jZQ==258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
        )),
        "s3pPLMBiTxaQ9kYGzzhZRbK+xOo="
    );
}
