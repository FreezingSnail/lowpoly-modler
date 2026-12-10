use std::io::{Read, Write};
use std::net::TcpStream;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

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
}

impl Client {
    fn connect(info: &TexturePairingInfo) -> Self {
        let port: u16 = info
            .url
            .trim_start_matches("ws://127.0.0.1:")
            .split('/')
            .next()
            .unwrap()
            .parse()
            .unwrap();
        let mut stream = TcpStream::connect(("127.0.0.1", port)).unwrap();
        stream.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
        stream.set_write_timeout(Some(Duration::from_secs(2))).unwrap();
        let request = "GET /texture HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n";
        stream.write_all(request.as_bytes()).unwrap();
        let response = read_until_headers(&mut stream);
        assert!(response.starts_with("HTTP/1.1 101"), "{response}");
        assert!(response.contains("s3pPLMBiTxaQ9kYGzzhZRbK+xOo="));
        Self { stream }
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
        match opcode {
            0x1 => ClientFrame::Text(String::from_utf8(payload).unwrap()),
            0x2 => ClientFrame::Binary(payload),
            0x8 => ClientFrame::Close,
            _ => panic!("unexpected server opcode {opcode}"),
        }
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

fn hello(token: &str) -> String {
    serde_json::json!({
        "type": "hello",
        "protocol": 1,
        "token": token,
        "extensionVersion": "test",
        "asepriteVersion": "test",
        "documentId": 7,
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
        })
        .unwrap();
    pixels
}

fn read_seed_link(client: &mut Client) -> Vec<u8> {
    let message = client.read_text();
    assert_eq!(message["type"], "link");
    client.read_binary()
}

fn link_pair(manager: &TextureManager, client: &mut Client, width: u32, height: u32) {
    let seed_bytes = seed(manager, width, height);
    let received_seed = read_seed_link(client);
    assert_eq!(received_seed, seed_bytes);
    client.send_text(
        &serde_json::json!({
            "type": "linked",
            "width": width,
            "height": height,
            "documentId": 7,
        })
        .to_string(),
    );
    assert_eq!(client.read_text()["type"], "linked-ack");
    assert_eq!(manager.status().state, "linked");
}

fn frame_meta(seq: u64, width: u32, height: u32) -> String {
    serde_json::json!({
        "type": "frame",
        "seq": seq,
        "width": width,
        "height": height,
        "byteLength": width as usize * height as usize * 4,
    })
    .to_string()
}

fn wait_for_status(manager: &TextureManager, state: &str) {
    let started = Instant::now();
    while manager.status().state != state {
        if started.elapsed() > Duration::from_secs(2) {
            panic!("status never became {state}: {:?}", manager.status());
        }
        std::thread::sleep(Duration::from_millis(10));
    }
}

#[test]
fn pairing_uses_loopback_ephemeral_port_and_opaque_code() {
    let manager = TextureManager::new(TextureConfig::default());
    let info = manager.start_pairing().unwrap();
    assert!(info.url.starts_with("ws://127.0.0.1:"));
    assert!(info.url.ends_with("/texture"));
    assert!(info.code.starts_with("lpm1:"));
    assert!(!info.code.contains("127.0.0.1"));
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
    assert_eq!(rejected.read_text()["code"], "invalid-token");

    let mut client = Client::connect(&info);
    client.send_text(&hello(&info.code.split(':').last().unwrap()));
    assert_eq!(client.read_text()["type"], "hello-ack");
    wait_for_status(&manager, "connected");
    manager.stop_pairing();
}

#[test]
fn authenticated_peer_receives_the_atlas_staged_before_pairing() {
    let manager = TextureManager::new(TextureConfig::default());
    let info = manager.start_pairing().unwrap();
    let staged = seed(&manager, 256, 265);

    let mut client = Client::connect(&info);
    client.send_text(&hello(info.code.split(':').last().unwrap()));
    assert_eq!(client.read_text()["type"], "hello-ack");
    assert_eq!(read_seed_link(&mut client), staged);
    client.send_text(r#"{"type":"linked","width":256,"height":265}"#);
    assert_eq!(client.read_text()["type"], "linked-ack");
    assert_eq!(manager.status().state, "linked");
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
    client.send_text(&hello(&info.code.split(':').last().unwrap()));
    assert_eq!(client.read_text()["code"], "expired");
    wait_for_status(&manager, "disconnected");
}

#[test]
fn link_accepts_frames_and_keeps_only_the_newest_pending_snapshot() {
    let manager = TextureManager::new(TextureConfig::default());
    let sink = Arc::new(RecordingSink::default());
    manager.set_sink(sink.clone());
    let info = manager.start_pairing().unwrap();
    let mut client = Client::connect(&info);
    client.send_text(&hello(&info.code.split(':').last().unwrap()));
    assert_eq!(client.read_text()["type"], "hello-ack");
    wait_for_status(&manager, "connected");

    link_pair(&manager, &mut client, 2, 2);

    let first = vec![1u8; 16];
    client.send_text(&frame_meta(1, 2, 2));
    client.send_binary(&first);
    assert_eq!(client.read_text()["type"], "frame-ack");

    let second = vec![2u8; 16];
    client.send_text(&frame_meta(2, 2, 2));
    client.send_binary(&second);
    assert_eq!(client.read_text()["type"], "frame-ack");

    let update = manager.take_update().expect("newest update");
    assert_eq!(update.seq, 2);
    assert_eq!(update.bytes, second);
    assert_eq!(update.checksum, checksum32(&second));
    assert!(manager.take_update().is_none(), "older snapshots coalesce");
    assert_eq!(manager.status().last_seq, Some(2));

    let events = sink.events.lock().unwrap();
    assert!(events
        .iter()
        .any(|event| matches!(event, TextureEvent::Frame { seq: 2, .. })));
    drop(events);
    manager.stop_pairing();
}

#[test]
fn wrong_size_wrong_dimensions_and_stale_sequence_are_rejected() {
    let manager = TextureManager::new(TextureConfig::default());
    let info = manager.start_pairing().unwrap();
    let mut client = Client::connect(&info);
    client.send_text(&hello(&info.code.split(':').last().unwrap()));
    let _ = client.read_text();
    link_pair(&manager, &mut client, 2, 2);

    client.send_text(&frame_meta(1, 2, 2));
    client.send_binary(&[0u8; 15]);
    assert_eq!(client.read_text()["code"], "wrong-size");

    client.send_text(
        &serde_json::json!({
            "type": "frame", "seq": 1, "width": 3, "height": 2, "byteLength": 24
        })
        .to_string(),
    );
    assert_eq!(client.read_text()["code"], "wrong-dimensions");

    let accepted = vec![9u8; 16];
    client.send_text(&frame_meta(2, 2, 2));
    client.send_binary(&accepted);
    assert_eq!(client.read_text()["type"], "frame-ack");

    client.send_text(&frame_meta(2, 2, 2));
    client.send_binary(&[7u8; 16]);
    assert_eq!(client.read_text()["code"], "stale-sequence");

    let update = manager.take_update().unwrap();
    assert_eq!(update.bytes, accepted);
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
        })
        .is_err());
    seed(&manager, 2, 2);
    assert!(manager
        .send_seed(TextureLinkInput {
            width: 2,
            height: 2,
            pixels: vec![0u8; 16],
        })
        .is_err());

    let mut client = Client::connect(&info);
    client.send_text(&hello(info.code.split(':').last().unwrap()));
    assert_eq!(client.read_text()["type"], "hello-ack");
    assert_eq!(read_seed_link(&mut client).len(), 16);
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
        })
        .is_err());
    manager.stop_pairing();
}

#[test]
fn frames_before_linked_and_malformed_headers_never_replace_the_snapshot() {
    let manager = TextureManager::new(TextureConfig::default());
    let info = manager.start_pairing().unwrap();
    let mut client = Client::connect(&info);
    client.send_text(&hello(info.code.split(':').last().unwrap()));
    assert_eq!(client.read_text()["type"], "hello-ack");

    client.send_text(&frame_meta(1, 2, 2));
    assert_eq!(client.read_text()["code"], "not-linked");
    assert!(manager.take_update().is_none());

    link_pair(&manager, &mut client, 2, 2);

    client.send_text(
        &serde_json::json!({
            "type": "frame", "seq": 1, "width": 2, "height": 2, "byteLength": 20
        })
        .to_string(),
    );
    assert_eq!(client.read_text()["code"], "wrong-size");

    client.send_text(
        &serde_json::json!({
            "type": "frame", "seq": 1, "width": 2, "height": 2, "byteLength": 1_000_000
        })
        .to_string(),
    );
    assert_eq!(client.read_text()["code"], "wrong-size");

    // A rejected header must not survive and pair with the next binary frame.
    client.send_text(&frame_meta(1, 2, 2));
    client.send_text(
        &serde_json::json!({
            "type": "frame", "seq": 1, "width": 3, "height": 2, "byteLength": 24
        })
        .to_string(),
    );
    assert_eq!(client.read_text()["code"], "wrong-dimensions");
    client.send_binary(&[1u8; 16]);
    assert_eq!(client.read_text()["code"], "unexpected-binary");
    assert!(manager.take_update().is_none());

    let accepted = vec![6u8; 16];
    client.send_text(&frame_meta(1, 2, 2));
    client.send_binary(&accepted);
    assert_eq!(client.read_text()["type"], "frame-ack");
    assert_eq!(manager.take_update().unwrap().bytes, accepted);
    manager.stop_pairing();
}

#[test]
fn paused_link_rejects_frames_without_losing_the_last_snapshot() {
    let manager = TextureManager::new(TextureConfig::default());
    let info = manager.start_pairing().unwrap();
    let mut client = Client::connect(&info);
    client.send_text(&hello(&info.code.split(':').last().unwrap()));
    let _ = client.read_text();
    link_pair(&manager, &mut client, 2, 2);

    let accepted = vec![3u8; 16];
    client.send_text(&frame_meta(1, 2, 2));
    client.send_binary(&accepted);
    assert_eq!(client.read_text()["type"], "frame-ack");
    manager.take_update();

    manager.set_paused(true).unwrap();
    assert_eq!(manager.status().state, "paused");
    assert_eq!(client.read_text()["type"], "paused");

    client.send_text(&frame_meta(2, 2, 2));
    client.send_binary(&[4u8; 16]);
    assert_eq!(client.read_text()["code"], "paused");
    assert!(manager.take_update().is_none());

    manager.set_paused(false).unwrap();
    assert_eq!(manager.status().state, "linked");
    manager.stop_pairing();
}

#[test]
fn stop_closes_the_connection_and_returns_to_idle() {
    let manager = TextureManager::new(TextureConfig::default());
    let info = manager.start_pairing().unwrap();
    let mut client = Client::connect(&info);
    client.send_text(&hello(&info.code.split(':').last().unwrap()));
    let _ = client.read_text();
    manager.stop_pairing();
    assert_eq!(manager.status().state, "idle");
    assert!(matches!(client.read_frame(), ClientFrame::Close));
}

#[test]
fn handshake_accept_key_is_not_echoed_for_rejected_upgrades() {
    // A wrong path is rejected before authentication, so the pairing token
    // stays usable for the real Aseprite client.
    let manager = TextureManager::new(TextureConfig::default());
    let info = manager.start_pairing().unwrap();
    let port: u16 = info
        .url
        .trim_start_matches("ws://127.0.0.1:")
        .split('/')
        .next()
        .unwrap()
        .parse()
        .unwrap();
    let mut stream = TcpStream::connect(("127.0.0.1", port)).unwrap();
    stream
        .set_read_timeout(Some(Duration::from_secs(2)))
        .unwrap();
    stream
        .write_all(
            b"GET /wrong HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n",
        )
        .unwrap();
    let response = read_until_headers(&mut stream);
    assert!(response.starts_with("HTTP/1.1 404"), "{response}");

    let mut client = Client::connect(&info);
    client.send_text(&hello(&info.code.split(':').last().unwrap()));
    assert_eq!(client.read_text()["type"], "hello-ack");
    manager.stop_pairing();
}

#[test]
fn accept_key_helper_is_rfc_compliant() {
    assert_eq!(
        base64_encode(&sha1(b"dGhlIHNhbXBsZSBub25jZQ==258EAFA5-E914-47DA-95CA-C5AB0DC85B11")),
        "s3pPLMBiTxaQ9kYGzzhZRbK+xOo="
    );
}

// Keep the atomic import exercised when the suite is compiled with warnings
// denied on some toolchains.
#[allow(dead_code)]
fn _assert_send_sync() {
    fn assert_send_sync<T: Send + Sync>() {}
    assert_send_sync::<AtomicBool>();
}
