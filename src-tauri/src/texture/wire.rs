//! Minimal RFC 6455 server framing for the loopback texture link.
//!
//! Aseprite is the only client. The endpoint deliberately does not negotiate
//! extensions, fragmentation or compression; frames must be complete, masked
//! client frames. Keeping this small avoids pulling a network stack beyond the
//! standard library into the desktop shell.

use std::io::{self, Read, Write};
use std::net::TcpStream;
use std::time::Duration;

pub const MAX_HANDSHAKE_BYTES: usize = 16 * 1024;
pub const MAX_CONTROL_PAYLOAD: usize = 125;

const WS_GUID: &str = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

/// One complete client frame.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ClientFrame {
    Text(String),
    Binary(Vec<u8>),
    Ping(Vec<u8>),
    Pong(Vec<u8>),
    Close,
}

#[derive(Debug)]
pub enum FrameError {
    Io(io::Error),
    Protocol(&'static str),
    TooLarge,
    Closed,
}

impl std::fmt::Display for FrameError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            FrameError::Io(error) => write!(f, "socket error: {error}"),
            FrameError::Protocol(message) => write!(f, "protocol error: {message}"),
            FrameError::TooLarge => write!(f, "frame exceeds the configured bound"),
            FrameError::Closed => write!(f, "connection closed"),
        }
    }
}

impl std::error::Error for FrameError {}

impl From<io::Error> for FrameError {
    fn from(error: io::Error) -> Self {
        FrameError::Io(error)
    }
}

/// Read the HTTP upgrade request and write the 101 response.
///
/// The caller owns authentication: this only proves the client speaks
/// WebSocket and asks for the texture path. Returns the requested path.
pub fn accept_handshake(stream: &mut TcpStream, expected_path: &str) -> Result<(), FrameError> {
    stream.set_read_timeout(Some(Duration::from_secs(5)))?;
    stream.set_write_timeout(Some(Duration::from_secs(5)))?;

    let mut request = Vec::with_capacity(1024);
    let mut byte = [0u8; 1];
    loop {
        let read = stream.read(&mut byte)?;
        if read == 0 {
            return Err(FrameError::Closed);
        }
        request.push(byte[0]);
        if request.len() > MAX_HANDSHAKE_BYTES {
            return Err(FrameError::TooLarge);
        }
        if request.ends_with(b"\r\n\r\n") {
            break;
        }
    }

    let request = std::str::from_utf8(&request)
        .map_err(|_| FrameError::Protocol("handshake is not utf-8"))?;
    let mut lines = request.split("\r\n");
    let request_line = lines
        .next()
        .ok_or(FrameError::Protocol("missing request line"))?;
    let mut request_parts = request_line.split_whitespace();
    let method = request_parts.next().unwrap_or("");
    let path = request_parts.next().unwrap_or("");
    let version = request_parts.next().unwrap_or("");
    if method != "GET" || version != "HTTP/1.1" {
        return Err(FrameError::Protocol("expected GET HTTP/1.1"));
    }
    if path != expected_path {
        reject_handshake(stream, "404 Not Found");
        return Err(FrameError::Protocol("unexpected endpoint path"));
    }

    let mut upgrade = false;
    let mut connection = false;
    let mut key = None;
    let mut protocol_version = None;
    for line in lines {
        if line.is_empty() {
            break;
        }
        let Some((name, value)) = line.split_once(':') else {
            return Err(FrameError::Protocol("malformed header"));
        };
        let name = name.trim();
        let value = value.trim();
        if name.eq_ignore_ascii_case("upgrade") {
            upgrade = value.eq_ignore_ascii_case("websocket");
        } else if name.eq_ignore_ascii_case("connection") {
            connection = value
                .split(',')
                .any(|token| token.trim().eq_ignore_ascii_case("upgrade"));
        } else if name.eq_ignore_ascii_case("sec-websocket-key") {
            key = Some(value.to_owned());
        } else if name.eq_ignore_ascii_case("sec-websocket-version") {
            protocol_version = Some(value.to_owned());
        }
        // Extensions are not negotiated; omit them from the response. A client
        // offer is harmless, so do not fail the upgrade over it.
    }

    if !upgrade || !connection {
        return Err(FrameError::Protocol("missing websocket upgrade"));
    }
    if protocol_version.as_deref() != Some("13") {
        return Err(FrameError::Protocol("unsupported websocket version"));
    }
    let key = key.ok_or(FrameError::Protocol("missing websocket key"))?;
    if key.len() < 16 || key.len() > 128 {
        return Err(FrameError::Protocol("invalid websocket key"));
    }

    let accept = accept_key(&key);
    let response = format!(
        "HTTP/1.1 101 Switching Protocols\r\n\
         Upgrade: websocket\r\n\
         Connection: Upgrade\r\n\
         Sec-WebSocket-Accept: {accept}\r\n\r\n"
    );
    stream.write_all(response.as_bytes())?;
    stream.flush()?;
    Ok(())
}

/// Compute the `Sec-WebSocket-Accept` value.
pub fn accept_key(key: &str) -> String {
    let mut input = String::with_capacity(key.len() + WS_GUID.len());
    input.push_str(key);
    input.push_str(WS_GUID);
    base64_encode(&sha1(input.as_bytes()))
}

/// Reject an upgrade without pretending it succeeded.
pub fn reject_handshake(stream: &mut TcpStream, status: &str) {
    let response = format!(
        "HTTP/1.1 {status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n"
    );
    let _ = stream.write_all(response.as_bytes());
    let _ = stream.flush();
}

/// Read one complete client message. Fragmented text/binary messages are
/// reassembled (Aseprite fragments large RGBA payloads); control frames must
/// still be single-frame.
pub fn read_frame(stream: &mut TcpStream, max_payload: usize) -> Result<ClientFrame, FrameError> {
    MessageReader::new().read_message(stream, max_payload)
}

/// Stateful message reader for the connection loop.
///
/// RFC 6455 allows ping/pong/close frames to interleave between the fragments
/// of a message. Keeping the partial fragment here lets the caller answer a
/// ping that arrives mid-message without losing the payload; control frames
/// are returned as their own items and the fragment resumes on the next call.
#[derive(Debug, Default)]
pub struct MessageReader {
    fragment: Option<(bool, Vec<u8>)>,
}

impl MessageReader {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn read_message(
        &mut self,
        stream: &mut TcpStream,
        max_payload: usize,
    ) -> Result<ClientFrame, FrameError> {
        loop {
            let remaining = match &self.fragment {
                Some((_, data)) => max_payload.saturating_sub(data.len()),
                None => max_payload,
            };
            let (frame, fin) = read_one_frame(stream, remaining)?;
            match frame {
                RawFrame::Ping(payload) => return Ok(ClientFrame::Ping(payload)),
                RawFrame::Pong(payload) => return Ok(ClientFrame::Pong(payload)),
                RawFrame::Close => {
                    self.fragment = None;
                    return Ok(ClientFrame::Close);
                }
                RawFrame::Continuation(payload) => {
                    let Some((was_text, mut data)) = self.fragment.take() else {
                        return Err(FrameError::Protocol(
                            "continuation frame without a first fragment",
                        ));
                    };
                    data.extend_from_slice(&payload);
                    if data.len() > max_payload {
                        return Err(FrameError::TooLarge);
                    }
                    if fin {
                        return finish_message(was_text, data);
                    }
                    self.fragment = Some((was_text, data));
                }
                RawFrame::Text(payload) => {
                    if self.fragment.is_some() {
                        return Err(FrameError::Protocol(
                            "new data frame inside a fragmented message",
                        ));
                    }
                    if fin {
                        return finish_message(true, payload);
                    }
                    self.fragment = Some((true, payload));
                }
                RawFrame::Binary(payload) => {
                    if self.fragment.is_some() {
                        return Err(FrameError::Protocol(
                            "new data frame inside a fragmented message",
                        ));
                    }
                    if fin {
                        return finish_message(false, payload);
                    }
                    self.fragment = Some((false, payload));
                }
            }
        }
    }
}

fn finish_message(was_text: bool, data: Vec<u8>) -> Result<ClientFrame, FrameError> {
    if was_text {
        Ok(ClientFrame::Text(String::from_utf8(data).map_err(|_| {
            FrameError::Protocol("text frame is not utf-8")
        })?))
    } else {
        Ok(ClientFrame::Binary(data))
    }
}

enum RawFrame {
    Text(Vec<u8>),
    Binary(Vec<u8>),
    Continuation(Vec<u8>),
    Ping(Vec<u8>),
    Pong(Vec<u8>),
    Close,
}

fn read_one_frame(
    stream: &mut TcpStream,
    max_payload: usize,
) -> Result<(RawFrame, bool), FrameError> {
    let mut header = [0u8; 2];
    read_exact_or_closed(stream, &mut header)?;
    let fin = header[0] & 0x80 != 0;
    let opcode = header[0] & 0x0f;
    let masked = header[1] & 0x80 != 0;
    if !masked {
        return Err(FrameError::Protocol("client frames must be masked"));
    }
    if opcode >= 0x8 && !fin {
        return Err(FrameError::Protocol("control frames cannot be fragmented"));
    }

    let length_code = header[1] & 0x7f;
    if opcode >= 0x8 && length_code > MAX_CONTROL_PAYLOAD as u8 {
        return Err(FrameError::Protocol("control frame is too large"));
    }
    let length = match length_code {
        126 => {
            let mut bytes = [0u8; 2];
            read_exact_or_closed(stream, &mut bytes)?;
            u16::from_be_bytes(bytes) as usize
        }
        127 => {
            let mut bytes = [0u8; 8];
            read_exact_or_closed(stream, &mut bytes)?;
            let value = u64::from_be_bytes(bytes);
            if value > usize::MAX as u64 {
                return Err(FrameError::TooLarge);
            }
            value as usize
        }
        value => value as usize,
    };

    let data_limit = if opcode >= 0x8 {
        MAX_CONTROL_PAYLOAD
    } else {
        max_payload
    };
    if length > data_limit {
        return Err(FrameError::TooLarge);
    }

    let mut mask = [0u8; 4];
    read_exact_or_closed(stream, &mut mask)?;
    let mut payload = vec![0u8; length];
    read_exact_or_closed(stream, &mut payload)?;
    for (index, byte) in payload.iter_mut().enumerate() {
        *byte ^= mask[index % 4];
    }

    let frame = match opcode {
        0x0 => RawFrame::Continuation(payload),
        0x1 => RawFrame::Text(payload),
        0x2 => RawFrame::Binary(payload),
        0x8 => RawFrame::Close,
        0x9 => RawFrame::Ping(payload),
        0xA => RawFrame::Pong(payload),
        _ => return Err(FrameError::Protocol("unsupported opcode")),
    };
    Ok((frame, fin))
}

/// Write one unmasked server frame.
pub fn write_frame(stream: &mut TcpStream, opcode: u8, payload: &[u8]) -> io::Result<()> {
    let mut frame = Vec::with_capacity(payload.len() + 10);
    frame.push(0x80 | opcode);
    let length = payload.len();
    if length < 126 {
        frame.push(length as u8);
    } else if length <= u16::MAX as usize {
        frame.push(126);
        frame.extend_from_slice(&(length as u16).to_be_bytes());
    } else {
        frame.push(127);
        frame.extend_from_slice(&(length as u64).to_be_bytes());
    }
    frame.extend_from_slice(payload);
    stream.write_all(&frame)?;
    stream.flush()
}

pub fn write_text(stream: &mut TcpStream, text: &str) -> io::Result<()> {
    write_frame(stream, 0x1, text.as_bytes())
}

pub fn write_binary(stream: &mut TcpStream, payload: &[u8]) -> io::Result<()> {
    write_frame(stream, 0x2, payload)
}

pub fn write_close(stream: &mut TcpStream) {
    let _ = write_frame(stream, 0x8, &[]);
}

/// Close with a status code. Oversized messages use 1009 per the v1 contract.
pub fn write_close_code(stream: &mut TcpStream, code: u16) {
    let _ = write_frame(stream, 0x8, &code.to_be_bytes());
}

fn read_exact_or_closed(stream: &mut TcpStream, buffer: &mut [u8]) -> Result<(), FrameError> {
    let mut offset = 0;
    while offset < buffer.len() {
        match stream.read(&mut buffer[offset..]) {
            Ok(0) => return Err(FrameError::Closed),
            Ok(read) => offset += read,
            Err(error)
                if matches!(
                    error.kind(),
                    io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut
                ) =>
            {
                return Err(FrameError::Io(error))
            }
            Err(error) => return Err(FrameError::Io(error)),
        }
    }
    Ok(())
}

/// Small SHA-1 implementation for the WebSocket accept key only.
pub fn sha1(data: &[u8]) -> [u8; 20] {
    let mut h0: u32 = 0x6745_2301;
    let mut h1: u32 = 0xEFCD_AB89;
    let mut h2: u32 = 0x98BA_DCFE;
    let mut h3: u32 = 0x1032_5476;
    let mut h4: u32 = 0xC3D2_E1F0;

    let bit_len = (data.len() as u64) * 8;
    let mut message = data.to_vec();
    message.push(0x80);
    while message.len() % 64 != 56 {
        message.push(0);
    }
    message.extend_from_slice(&bit_len.to_be_bytes());

    for chunk in message.chunks_exact(64) {
        let mut w = [0u32; 80];
        for index in 0..16 {
            w[index] = u32::from_be_bytes([
                chunk[index * 4],
                chunk[index * 4 + 1],
                chunk[index * 4 + 2],
                chunk[index * 4 + 3],
            ]);
        }
        for index in 16..80 {
            w[index] = (w[index - 3] ^ w[index - 8] ^ w[index - 14] ^ w[index - 16]).rotate_left(1);
        }

        let (mut a, mut b, mut c, mut d, mut e) = (h0, h1, h2, h3, h4);
        for (index, word) in w.iter().enumerate() {
            let (f, k) = match index {
                0..=19 => ((b & c) | ((!b) & d), 0x5A82_7999),
                20..=39 => (b ^ c ^ d, 0x6ED9_EBA1),
                40..=59 => ((b & c) | (b & d) | (c & d), 0x8F1B_BCDC),
                _ => (b ^ c ^ d, 0xCA62_C1D6),
            };
            let temp = a
                .rotate_left(5)
                .wrapping_add(f)
                .wrapping_add(e)
                .wrapping_add(k)
                .wrapping_add(*word);
            e = d;
            d = c;
            c = b.rotate_left(30);
            b = a;
            a = temp;
        }

        h0 = h0.wrapping_add(a);
        h1 = h1.wrapping_add(b);
        h2 = h2.wrapping_add(c);
        h3 = h3.wrapping_add(d);
        h4 = h4.wrapping_add(e);
    }

    let mut out = [0u8; 20];
    for (index, value) in [h0, h1, h2, h3, h4].iter().enumerate() {
        out[index * 4..index * 4 + 4].copy_from_slice(&value.to_be_bytes());
    }
    out
}

const BASE64: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

pub fn base64_encode(data: &[u8]) -> String {
    let mut out = String::with_capacity((data.len() + 2) / 3 * 4);
    for chunk in data.chunks(3) {
        let a = chunk[0];
        let b = chunk.get(1).copied().unwrap_or(0);
        let c = chunk.get(2).copied().unwrap_or(0);
        out.push(BASE64[(a >> 2) as usize] as char);
        out.push(BASE64[(((a & 0x03) << 4) | (b >> 4)) as usize] as char);
        if chunk.len() > 1 {
            out.push(BASE64[(((b & 0x0f) << 2) | (c >> 6)) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(BASE64[(c & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

/// Hex token from the operating system CSPRNG.
pub fn random_token(bytes: usize) -> Result<String, io::Error> {
    let mut buffer = vec![0u8; bytes];
    let mut source = std::fs::File::open("/dev/urandom")?;
    source.read_exact(&mut buffer)?;
    let mut out = String::with_capacity(bytes * 2);
    for byte in buffer {
        out.push_str(&format!("{byte:02x}"));
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sha1_known_vectors() {
        assert_eq!(
            sha1(b"abc"),
            [
                0xa9, 0x99, 0x3e, 0x36, 0x47, 0x06, 0x81, 0x6a, 0xba, 0x3e, 0x25, 0x71, 0x78,
                0x50, 0xc2, 0x6c, 0x9c, 0xd0, 0xd8, 0x9d
            ]
        );
        assert_eq!(
            sha1(b""),
            [
                0xda, 0x39, 0xa3, 0xee, 0x5e, 0x6b, 0x4b, 0x0d, 0x32, 0x55, 0xbf, 0xef, 0x95,
                0x60, 0x18, 0x90, 0xaf, 0xd8, 0x07, 0x09
            ]
        );
    }

    #[test]
    fn websocket_accept_key_matches_rfc_example() {
        assert_eq!(
            accept_key("dGhlIHNhbXBsZSBub25jZQ=="),
            "s3pPLMBiTxaQ9kYGzzhZRbK+xOo="
        );
    }

    #[test]
    fn token_is_lowercase_hex_and_unique() {
        let first = random_token(16).unwrap();
        let second = random_token(16).unwrap();
        assert_eq!(first.len(), 32);
        assert!(first.bytes().all(|byte| byte.is_ascii_hexdigit()));
        assert_ne!(first, second);
    }

    #[test]
    fn ping_interleaved_inside_a_fragmented_message_is_returned_first() {
        let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let address = listener.local_addr().unwrap();
        let payload: Vec<u8> = (0..300).map(|index| (index % 251) as u8).collect();
        let writer_payload = payload.clone();
        let writer = std::thread::spawn(move || {
            let mut stream = std::net::TcpStream::connect(address).unwrap();
            write_masked(&mut stream, 0x2, false, &writer_payload[..100]);
            write_masked(&mut stream, 0x9, true, b"hi");
            write_masked(&mut stream, 0x0, true, &writer_payload[100..]);
        });
        let (mut stream, _) = listener.accept().unwrap();
        let mut reader = MessageReader::new();
        match reader.read_message(&mut stream, 1_000_000).unwrap() {
            ClientFrame::Ping(payload) => assert_eq!(payload, b"hi"),
            other => panic!("expected interleaved ping, received {other:?}"),
        }
        match reader.read_message(&mut stream, 1_000_000).unwrap() {
            ClientFrame::Binary(bytes) => assert_eq!(bytes, payload),
            other => panic!("expected reassembled binary, received {other:?}"),
        }
        writer.join().unwrap();
    }

    #[test]
    fn fragmented_binary_messages_are_reassembled() {
        let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let address = listener.local_addr().unwrap();
        let payload: Vec<u8> = (0..300_000).map(|index| (index % 251) as u8).collect();
        let writer_payload = payload.clone();
        let writer = std::thread::spawn(move || {
            let mut stream = std::net::TcpStream::connect(address).unwrap();
            write_masked(&mut stream, 0x2, false, &writer_payload[..100_000]);
            write_masked(&mut stream, 0x0, false, &writer_payload[100_000..200_000]);
            write_masked(&mut stream, 0x0, true, &writer_payload[200_000..]);
        });
        let (mut stream, _) = listener.accept().unwrap();
        match read_frame(&mut stream, 1_000_000).unwrap() {
            ClientFrame::Binary(bytes) => assert_eq!(bytes, payload),
            other => panic!("expected binary, received {other:?}"),
        }
        writer.join().unwrap();
    }

    fn write_masked(stream: &mut std::net::TcpStream, opcode: u8, fin: bool, payload: &[u8]) {
        use std::io::Write;
        let mut frame = Vec::with_capacity(payload.len() + 14);
        frame.push((if fin { 0x80 } else { 0 }) | opcode);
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
        let mask = [1u8, 2, 3, 4];
        frame.extend_from_slice(&mask);
        for (index, byte) in payload.iter().enumerate() {
            frame.push(byte ^ mask[index % 4]);
        }
        stream.write_all(&frame).unwrap();
    }
}
