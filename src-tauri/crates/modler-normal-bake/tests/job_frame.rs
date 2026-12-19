//! Native desktop job-frame validation tests (lowpoly-modler-a8h.12).
//!
//! Every length, overflow, stride/count, version, operation and trailing-byte
//! check runs on the raw frame before any payload allocation.

use modler_normal_bake::{
    bake, decode_job_cancel, decode_job_request, decode_job_response, encode_job_cancel,
    encode_job_request, encode_job_response, encode_job_response_with_nanos, encode_request,
    peek_job_id, BakeOutcome, BakeRequest, ErrorCode, JobResponse, PageRequest,
    JOB_FRAME_VERSION, JOB_OPERATION_BAKE, MAX_JOB_FRAME_BYTES, RECEIVER_STRIDE,
};

const JOB_HEADER: usize = 32;
const RESPONSE_HEADER: usize = 40;
// LPBN offsets inside the job payload: magic/version/flags/projection/
// supersample/gutter/limits (5*u64) then source_triangles, position_floats,
// normal_floats, positions, normals, page_count, texture string, width,
// height, triangle_count, triangle_floats.
const INNER_SOURCE_TRIANGLES: usize = 68;
const INNER_POSITION_FLOATS: usize = 72;
const INNER_NORMAL_FLOATS: usize = 80;
const INNER_PAGE_FLOATS: usize = 400;

fn source_positions() -> Vec<f32> {
    let a = [-1.0_f32, -1.0, 0.05];
    let b = [0.0_f32, -1.0, 0.55];
    let c = [0.0_f32, 1.0, 0.55];
    let d = [-1.0_f32, 1.0, 0.05];
    let e = [1.0_f32, -1.0, 0.05];
    let f = [1.0_f32, 1.0, 0.05];
    let mut out = Vec::new();
    for tri in [[a, b, c], [a, c, d], [b, e, f], [b, f, c]] {
        for point in tri {
            out.extend_from_slice(&point);
        }
    }
    out
}

fn receiver() -> Vec<f32> {
    let corners = [
        [-1.0_f32, -1.0, 0.0],
        [1.0_f32, -1.0, 0.0],
        [1.0_f32, 1.0, 0.0],
        [-1.0_f32, 1.0, 0.0],
    ];
    let uvs = [[0.25_f32, 0.25], [0.75, 0.25], [0.75, 0.75], [0.25, 0.75]];
    let n = [0.0_f32, 0.0, 1.0];
    let mut out = Vec::new();
    for (index, points) in [([0, 1, 2]), ([0, 2, 3])].into_iter().enumerate() {
        let _ = index;
        let tri = [corners[points[0]], corners[points[1]], corners[points[2]]];
        let tri_uvs = [uvs[points[0]], uvs[points[1]], uvs[points[2]]];
        for p in tri {
            out.extend_from_slice(&p);
        }
        for _ in 0..3 {
            out.extend_from_slice(&n);
        }
        for uv in tri_uvs {
            out.extend_from_slice(&uv);
        }
        out.push(0.0);
    }
    out
}

fn request() -> BakeRequest {
    let positions = source_positions();
    let normals = vec![0.0_f32; positions.len()];
    BakeRequest::new(
        0.6,
        2,
        0,
        positions,
        normals,
        vec![PageRequest {
            texture_id: "page".to_string(),
            width: 16,
            height: 16,
            triangles: receiver(),
        }],
    )
}

fn rewrap(payload: &[u8]) -> Vec<u8> {
    let mut bytes = Vec::with_capacity(JOB_HEADER + payload.len());
    bytes.extend_from_slice(b"LPBJ");
    bytes.extend_from_slice(&JOB_FRAME_VERSION.to_le_bytes());
    bytes.extend_from_slice(&JOB_OPERATION_BAKE.to_le_bytes());
    bytes.extend_from_slice(&0u32.to_le_bytes());
    bytes.extend_from_slice(&7u64.to_le_bytes());
    bytes.extend_from_slice(&(payload.len() as u64).to_le_bytes());
    bytes.extend_from_slice(payload);
    bytes
}

fn valid_job() -> Vec<u8> {
    encode_job_request(7, &request())
}

#[test]
fn job_request_roundtrip_and_parity_with_packed_bake() {
    let job = valid_job();
    let (job_id, decoded) = decode_job_request(&job).expect("valid job frame");
    assert_eq!(job_id, 7);
    assert_eq!(decoded.source_positions, source_positions());
    assert_eq!(decoded.pages.len(), 1);
    assert_eq!(
        decoded.pages[0].triangles.len(),
        2 * RECEIVER_STRIDE
    );
    assert_eq!(peek_job_id(&job), Some(7));

    let outcome = bake(&decoded);
    let response = encode_job_response(7, &JobResponse::Completed(outcome.clone()));
    let (response_job_id, kernel_nanos, decoded_response) =
        decode_job_response(&response).expect("valid job response");
    assert_eq!(response_job_id, 7);
    assert_eq!(kernel_nanos, 0);
    let JobResponse::Completed(BakeOutcome::Ok(decoded_success)) = decoded_response else {
        panic!("expected completed ok response");
    };
    let BakeOutcome::Ok(original_success) = &outcome else {
        panic!("expected original ok bake");
    };
    assert_eq!(decoded_success.pages, original_success.pages);
    assert_eq!(decoded_success.source_triangles, original_success.source_triangles);
    assert_eq!(decoded_success.source_triangles_used, original_success.source_triangles_used);

    let timed = encode_job_response_with_nanos(
        9,
        &JobResponse::Cancelled,
        123_456,
    );
    assert_eq!(
        decode_job_response(&timed).unwrap(),
        (9, 123_456, JobResponse::Cancelled)
    );
    let rejected = encode_job_response(9, &JobResponse::Rejected("stale result".to_string()));
    assert_eq!(
        decode_job_response(&rejected).unwrap(),
        (9, 0, JobResponse::Rejected("stale result".to_string()))
    );
}

#[test]
fn job_request_rejects_header_version_operation_flags_and_job_id_before_payload() {
    let job = valid_job();
    let mut bad_magic = job.clone();
    bad_magic[0] = b'X';
    assert!(decode_job_request(&bad_magic).is_err());

    let mut bad_version = job.clone();
    bad_version[4..8].copy_from_slice(&2u32.to_le_bytes());
    let err = decode_job_request(&bad_version).unwrap_err().1;
    assert!(err.contains("version 2 is unsupported"), "{err}");

    let mut bad_operation = job.clone();
    bad_operation[8..12].copy_from_slice(&99u32.to_le_bytes());
    assert!(decode_job_request(&bad_operation).is_err());

    let mut bad_flags = job.clone();
    bad_flags[12..16].copy_from_slice(&1u32.to_le_bytes());
    assert!(decode_job_request(&bad_flags).unwrap_err().1.contains("flags"));

    let mut zero_id = job.clone();
    zero_id[16..24].copy_from_slice(&0u64.to_le_bytes());
    assert!(decode_job_request(&zero_id).unwrap_err().1.contains("job id"));
    assert_eq!(peek_job_id(&zero_id), None);

    let cancel = encode_job_cancel(11);
    assert_eq!(decode_job_cancel(&cancel).unwrap(), 11);
    // A bake command rejects a cancel operation and vice versa.
    assert!(decode_job_request(&cancel).is_err());
    let mut cancel_payload = cancel.clone();
    cancel_payload.extend_from_slice(b"x");
    assert!(decode_job_cancel(&cancel_payload).is_err());
    // Header length field claiming a payload that is not present.
    let mut truncated_cancel = cancel.clone();
    truncated_cancel[24..32].copy_from_slice(&1u64.to_le_bytes());
    assert!(decode_job_cancel(&truncated_cancel).is_err());
}

#[test]
fn job_request_rejects_lengths_overflow_and_trailing_bytes_before_allocation() {
    let job = valid_job();
    // Outer frame length field: u64::MAX and over-bound lengths reject before
    // any conversion/allocation.
    let mut huge_len = job.clone();
    huge_len[24..32].copy_from_slice(&u64::MAX.to_le_bytes());
    let err = decode_job_request(&huge_len).unwrap_err().1;
    assert!(err.contains("overflow") || err.contains("limit") || err.contains("truncated"), "{err}");

    let mut over_bound = job.clone();
    over_bound[24..32].copy_from_slice(&((MAX_JOB_FRAME_BYTES as u64) + 1).to_le_bytes());
    let err = decode_job_request(&over_bound).unwrap_err().1;
    assert!(err.contains("limit") || err.contains("truncated"), "{err}");

    // Payload length shorter than the trailing bytes.
    let mut trailing = job.clone();
    let shorter = (job.len() - JOB_HEADER - 1) as u64;
    trailing[24..32].copy_from_slice(&shorter.to_le_bytes());
    let err = decode_job_request(&trailing).unwrap_err().1;
    assert!(err.contains("trailing bytes"), "{err}");

    // Extra bytes after the complete payload.
    let mut appended = job.clone();
    appended.push(0);
    let err = decode_job_request(&appended).unwrap_err().1;
    assert!(err.contains("trailing bytes"), "{err}");

    // Truncated frame.
    let truncated = &job[..job.len() - 4];
    assert!(decode_job_request(truncated).is_err());

    // Inner source length overflow / mismatch / count rejection.
    let payload = &job[JOB_HEADER..];
    let mut inner_huge_floats = payload.to_vec();
    inner_huge_floats[INNER_POSITION_FLOATS..INNER_POSITION_FLOATS + 8]
        .copy_from_slice(&u64::MAX.to_le_bytes());
    assert!(decode_job_request(&rewrap(&inner_huge_floats)).is_err());

    // Source triangle count says 4 but position count says 9 (count/stride).
    let mut mismatch = payload.to_vec();
    mismatch[INNER_SOURCE_TRIANGLES..INNER_SOURCE_TRIANGLES + 4]
        .copy_from_slice(&1u32.to_le_bytes());
    let err = decode_job_request(&rewrap(&mismatch)).unwrap_err().1;
    assert!(err.contains("multiple of 9"), "{err}");

    // Huge declared source count over the limits rejects before allocation.
    let mut limit_request = request();
    limit_request.limits.max_source_triangles = 1;
    let payload = encode_request(&limit_request);
    let err = decode_job_request(&rewrap(&payload)).unwrap_err();
    assert_eq!(err.0, ErrorCode::BudgetExceeded);
    assert!(err.1.contains("limit is 1"), "{}", err.1);

    // Normal length mismatch (source normals length differs from positions).
    let mut bad_normals = payload.to_vec();
    let source_len = 36usize;
    let normals_len_offset = INNER_NORMAL_FLOATS;
    bad_normals[normals_len_offset..normals_len_offset + 8]
        .copy_from_slice(&((source_len as u64) - 1).to_le_bytes());
    let err = decode_job_request(&rewrap(&bad_normals)).unwrap_err().1;
    assert!(err.contains("source normals"), "{err}");
}

#[test]
fn job_request_rejects_bad_inner_stride_and_page_count() {
    let job = valid_job();
    let payload = &job[JOB_HEADER..];

    // Receiver float count must equal triangle_count * stride 25.
    let mut bad_stride = payload.to_vec();
    bad_stride[INNER_PAGE_FLOATS..INNER_PAGE_FLOATS + 8]
        .copy_from_slice(&(RECEIVER_STRIDE as u64).to_le_bytes());
    let err = decode_job_request(&rewrap(&bad_stride)).unwrap_err().1;
    assert!(err.contains("receiver triangles are malformed") || err.contains("stride"), "{err}");

    // Page count 25 over default max_pages 24 rejects before allocation.
    let mut over_pages = request();
    over_pages.pages = (0..25)
        .map(|i| PageRequest {
            texture_id: format!("p{i}"),
            width: 1,
            height: 1,
            triangles: receiver(),
        })
        .collect();
    let payload = encode_request(&over_pages);
    let err = decode_job_request(&rewrap(&payload)).unwrap_err();
    assert_eq!(err.0, ErrorCode::BudgetExceeded);
    assert!(err.1.contains("spans 25 pages"), "{}", err.1);

    // Inner unsupported version is rejected as invalid-input through job decode.
    let mut bad_inner_version = payload.to_vec();
    bad_inner_version[4..8].copy_from_slice(&3u32.to_le_bytes());
    let err = decode_job_request(&rewrap(&bad_inner_version)).unwrap_err();
    assert_eq!(err.0, ErrorCode::InvalidInput);
    assert!(err.1.contains("version 3 is unsupported"), "{}", err.1);
}

#[test]
fn job_response_rejects_version_trailing_length_and_status() {
    let outcome = bake(&request());
    let response = encode_job_response(5, &JobResponse::Completed(outcome));

    let mut bad_version = response.clone();
    bad_version[4..8].copy_from_slice(&9u32.to_le_bytes());
    assert!(decode_job_response(&bad_version).is_err());

    let mut trailing = response.clone();
    trailing.push(1);
    let err = decode_job_response(&trailing).unwrap_err();
    assert!(err.contains("trailing bytes"), "{err}");

    let mut bad_status = response.clone();
    bad_status[12..16].copy_from_slice(&7u32.to_le_bytes());
    assert!(decode_job_response(&bad_status)
        .unwrap_err()
        .contains("invalid status"));

    let mut bad_len = response.clone();
    bad_len[32..40].copy_from_slice(&u64::MAX.to_le_bytes());
    let err = decode_job_response(&bad_len).unwrap_err();
    assert!(err.contains("overflow") || err.contains("limit") || err.contains("truncated"), "{err}");

    let mut cancelled_with_payload = encode_job_response(5, &JobResponse::Cancelled);
    // header + one payload byte, length updated
    cancelled_with_payload.extend_from_slice(&[1]);
    cancelled_with_payload[32..40].copy_from_slice(&1u64.to_le_bytes());
    assert!(decode_job_response(&cancelled_with_payload).is_err());

    let truncated = &response[..RESPONSE_HEADER + 2];
    assert!(decode_job_response(truncated).is_err());
    let empty = encode_job_response(5, &JobResponse::Completed(BakeOutcome::Err(
        modler_normal_bake::BakeFailure {
            code: ErrorCode::InvalidInput,
            message: "bad".to_string(),
            pages: None,
        },
    )));
    assert!(decode_job_response(&empty).is_ok());
}
