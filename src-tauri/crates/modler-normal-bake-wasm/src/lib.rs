//! Narrow wasm-bindgen adapter over `modler-normal-bake`.
//!
//! The only exported entry point takes an A4 packed request frame and
//! returns a packed response frame. Frame decoding/encoding lives in the
//! portable crate so a future desktop adapter shares the exact same pure
//! bake function and wire validation.

use wasm_bindgen::prelude::*;
use wasm_bindgen::JsCast;

/// Run one packed normal-bake job. Malformed frames return a packed
/// `invalid-input` failure rather than panicking across the Wasm boundary.
#[wasm_bindgen]
pub fn bake_packed(request: &[u8]) -> Vec<u8> {
    modler_normal_bake::bake_packed(request)
}

/// Packed request/response frame version exported for startup checks.
#[wasm_bindgen]
pub fn frame_version() -> u32 {
    modler_normal_bake::FRAME_VERSION
}

/// Current Wasm linear-memory byte length (high-water observation for the
/// comparison evidence; Wasm memory does not shrink after a job).
#[wasm_bindgen]
pub fn wasm_memory_bytes() -> f64 {
    let memory: js_sys::WebAssembly::Memory = wasm_bindgen::memory().unchecked_into();
    let buffer: js_sys::ArrayBuffer = js_sys::WebAssembly::Memory::buffer(&memory)
        .unchecked_into();
    js_sys::ArrayBuffer::byte_length(&buffer) as f64
}
