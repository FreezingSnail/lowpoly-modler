//! Rust golden vectors for the portable normal bake kernel
//! (lowpoly-modler-a8h.11). Fixtures mirror the TypeScript parity fixtures:
//! ridge, gutter, overlaps, source usage, synthetic multi-page, malformed and
//! budget inputs, plus packed-frame bounds and cancellation.

use modler_normal_bake::{
    bake, bake_packed, bake_with_cancel, decode_request, decode_response, encode_request,
    encode_response, estimate_work, BakeLimits, BakeOutcome, BakeRequest, ErrorCode, PageRequest,
    RECEIVER_STRIDE,
};

fn ridge_source() -> (Vec<f32>, Vec<f32>) {
    let s = 0.5_f64.sqrt() as f32;
    let left = [-s, 0.0, s];
    let right = [s, 0.0, s];
    let a = [-1.0_f32, -1.0, 0.05];
    let b = [0.0_f32, -1.0, 0.55];
    let c = [0.0_f32, 1.0, 0.55];
    let d = [-1.0_f32, 1.0, 0.05];
    let e = [1.0_f32, -1.0, 0.05];
    let f = [1.0_f32, 1.0, 0.05];
    let tris = [
        ([a, b, c], left),
        ([a, c, d], left),
        ([b, e, f], right),
        ([b, f, c], right),
    ];
    let mut positions = Vec::new();
    let mut normals = Vec::new();
    for (points, normal) in tris {
        for point in points {
            positions.extend_from_slice(&point);
        }
        for _ in 0..3 {
            normals.extend_from_slice(&normal);
        }
    }
    (positions, normals)
}

fn stud_source() -> (Vec<f32>, Vec<f32>) {
    let b = 0.4_f32;
    let t = 0.25_f32;
    let zb = 0.0_f32;
    let zt = 0.18_f32;
    let mut faces: Vec<(Vec<[f32; 3]>, [f32; 3])> = Vec::new();
    faces.push((
        vec![[-b, -b, zb], [b, -b, zb], [b, b, zb]],
        [0.0, 0.0, -1.0],
    ));
    faces.push((
        vec![[-b, -b, zb], [b, b, zb], [-b, b, zb]],
        [0.0, 0.0, -1.0],
    ));
    for (axis_x, sign) in [(true, -1.0_f32), (true, 1.0), (false, -1.0), (false, 1.0)] {
        let n = if axis_x {
            [sign * 0.64, 0.0, 0.77]
        } else {
            [0.0, sign * 0.64, 0.77]
        };
        let c = |s: f32, u: f32, z: f32| -> [f32; 3] {
            if axis_x {
                [sign * s, u, z]
            } else {
                [u, sign * s, z]
            }
        };
        faces.push((
            vec![c(b, -b, zb), c(t, -t, zt), c(t, t, zt)],
            n,
        ));
        faces.push((
            vec![c(b, -b, zb), c(t, t, zt), c(b, b, zb)],
            n,
        ));
    }
    faces.push((
        vec![[-t, -t, zt], [t, -t, zt], [t, t, zt]],
        [0.0, 0.0, 1.0],
    ));
    faces.push((
        vec![[-t, -t, zt], [t, t, zt], [-t, t, zt]],
        [0.0, 0.0, 1.0],
    ));
    let mut positions = Vec::new();
    let mut normals = Vec::new();
    for (points, normal) in faces {
        for point in points {
            positions.extend_from_slice(&point);
        }
        for _ in 0..3 {
            normals.extend_from_slice(&normal);
        }
    }
    (positions, normals)
}

fn pack_triangle(
    positions: [[f32; 3]; 3],
    normals: [[f32; 3]; 3],
    uvs: [[f32; 2]; 3],
    face_ordinal: f32,
    out: &mut Vec<f32>,
) {
    for p in positions {
        out.extend_from_slice(&p);
    }
    for n in normals {
        out.extend_from_slice(&n);
    }
    for uv in uvs {
        out.extend_from_slice(&uv);
    }
    out.push(face_ordinal);
}

fn quad_receiver(
    uv_rect: [f32; 4],
    face_ordinal: f32,
    flip_u: bool,
) -> Vec<f32> {
    let [u0, v0, u1, v1] = uv_rect;
    let corners = [
        [-1.0_f32, -1.0, 0.0],
        [1.0_f32, -1.0, 0.0],
        [1.0_f32, 1.0, 0.0],
        [-1.0_f32, 1.0, 0.0],
    ];
    let uvs = if flip_u {
        [[u1, v0], [u0, v0], [u0, v1], [u1, v1]]
    } else {
        [[u0, v0], [u1, v0], [u1, v1], [u0, v1]]
    };
    let n = [[0.0_f32, 0.0, 1.0]; 3];
    let mut out = Vec::new();
    pack_triangle(
        [corners[0], corners[1], corners[2]],
        n,
        [uvs[0], uvs[1], uvs[2]],
        face_ordinal,
        &mut out,
    );
    pack_triangle(
        [corners[0], corners[2], corners[3]],
        n,
        [uvs[0], uvs[2], uvs[3]],
        face_ordinal,
        &mut out,
    );
    out
}

fn ridge_request() -> BakeRequest {
    let (positions, normals) = ridge_source();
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
            triangles: quad_receiver([0.25, 0.25, 0.75, 0.75], 0.0, false),
        }],
    )
}

fn stud_request() -> BakeRequest {
    let (positions, normals) = stud_source();
    let mut request = BakeRequest::new(
        0.6,
        2,
        0,
        positions,
        normals,
        vec![PageRequest {
            texture_id: "page".to_string(),
            width: 16,
            height: 16,
            triangles: quad_receiver([0.25, 0.25, 0.75, 0.75], 0.0, false),
        }],
    );
    request.report_source_usage = true;
    request
}

fn fnv1a(bytes: &[u8], hash: &mut u64) {
    for byte in bytes {
        *hash ^= *byte as u64;
        *hash = hash.wrapping_mul(0x100000001b3);
    }
}

fn result_digest(outcome: &BakeOutcome) -> String {
    let mut hash: u64 = 0xcbf29ce484222325;
    match outcome {
        BakeOutcome::Ok(success) => {
            fnv1a(&[1], &mut hash);
            fnv1a(&success.source_triangles.to_le_bytes(), &mut hash);
            fnv1a(&success.source_triangles_used.to_le_bytes(), &mut hash);
            fnv1a(&success.degenerate_source_triangles.to_le_bytes(), &mut hash);
            fnv1a(&success.ambiguous_samples.to_le_bytes(), &mut hash);
            for page in &success.pages {
                fnv1a(page.texture_id.as_bytes(), &mut hash);
                fnv1a(&page.stats.mapped_texels.to_le_bytes(), &mut hash);
                fnv1a(&page.stats.hit_texels.to_le_bytes(), &mut hash);
                fnv1a(&page.stats.miss_texels.to_le_bytes(), &mut hash);
                fnv1a(&page.stats.gutter_texels.to_le_bytes(), &mut hash);
                fnv1a(&page.stats.conflict_texels.to_le_bytes(), &mut hash);
                fnv1a(&page.stats.equivalent_overlap_texels.to_le_bytes(), &mut hash);
                fnv1a(&page.stats.samples.to_le_bytes(), &mut hash);
                fnv1a(&page.pixels, &mut hash);
            }
            if let Some(usage) = &success.source_usage {
                for value in &usage.used_indices {
                    fnv1a(&value.to_le_bytes(), &mut hash);
                }
                for value in &usage.ambiguous_indices {
                    fnv1a(&value.to_le_bytes(), &mut hash);
                }
                for value in &usage.first_hit_counts {
                    fnv1a(&value.to_le_bytes(), &mut hash);
                }
                for value in &usage.through_counts {
                    fnv1a(&value.to_le_bytes(), &mut hash);
                }
            }
        }
        BakeOutcome::Err(failure) => {
            fnv1a(&[0], &mut hash);
            fnv1a(failure.code.as_str().as_bytes(), &mut hash);
            fnv1a(failure.message.as_bytes(), &mut hash);
            if let Some(pages) = &failure.pages {
                for stats in pages {
                    fnv1a(stats.texture_id.as_bytes(), &mut hash);
                    fnv1a(&stats.conflict_texels.to_le_bytes(), &mut hash);
                }
            }
        }
    }
    format!("{hash:016x}")
}

fn overlap_request(kind: &str) -> BakeRequest {
    let mut request = ridge_request();
    let base = quad_receiver([0.25, 0.25, 0.75, 0.75], 0.0, false);
    let extra = match kind {
        "equivalent" => quad_receiver([0.25, 0.25, 0.75, 0.75], 1.0, false),
        "mirrored" => quad_receiver([0.25, 0.25, 0.75, 0.75], 1.0, true),
        _ => quad_receiver([0.5, 0.25, 0.75, 0.75], 1.0, false),
    };
    let mut merged = base;
    merged.extend_from_slice(&extra);
    request.pages = vec![PageRequest {
        texture_id: "overlap".to_string(),
        width: 16,
        height: 16,
        triangles: merged,
    }];
    request
}

#[test]
fn ridge_and_gutter_golden_vectors() {
    let outcome = bake(&ridge_request());
    let BakeOutcome::Ok(success) = &outcome else {
        panic!("ridge bake failed: {outcome:?}");
    };
    assert_eq!(success.source_triangles, 4);
    assert_eq!(success.source_triangles_used, 4);
    assert_eq!(success.pages.len(), 1);
    let page = &success.pages[0];
    assert_eq!(page.stats.mapped_texels, 64);
    assert_eq!(page.stats.hit_texels, 64);
    assert_eq!(page.stats.miss_texels, 0);
    let texel = |x: usize, y: usize| -> (u8, u8, u8) {
        let o = (y * 16 + x) * 4;
        (page.pixels[o], page.pixels[o + 1], page.pixels[o + 2])
    };
    assert_eq!(texel(0, 0), (128, 128, 255));
    let left = texel(5, 8);
    let right = texel(10, 8);
    assert!(left.0 < 60 && left.1 == 128 && left.2 > 200);
    assert!(right.0 > 195 && right.1 == 128 && right.2 > 200);
    assert_eq!(result_digest(&outcome), "7bfa9316f3e5581c");

    let mut gutter = ridge_request();
    gutter.gutter = 2;
    let gutter_outcome = bake(&gutter);
    let BakeOutcome::Ok(gutter_success) = &gutter_outcome else {
        panic!("gutter bake failed");
    };
    assert!(gutter_success.pages[0].stats.gutter_texels > 0);
    let g = &gutter_success.pages[0].pixels;
    let near = (g[(8 * 16 + 3) * 4], g[(8 * 16 + 3) * 4 + 1], g[(8 * 16 + 3) * 4 + 2]);
    let far = (g[(8 * 16 + 0) * 4], g[(8 * 16 + 0) * 4 + 1], g[(8 * 16 + 0) * 4 + 2]);
    assert_ne!(near, (128, 128, 255));
    assert_eq!(far, (128, 128, 255));
    assert_eq!(result_digest(&gutter_outcome), "0a4dc37eb7339428");
}

#[test]
fn overlap_golden_vectors() {
    let equivalent = bake(&overlap_request("equivalent"));
    let BakeOutcome::Ok(success) = &equivalent else {
        panic!("equivalent overlap failed: {equivalent:?}");
    };
    assert_eq!(success.pages[0].stats.conflict_texels, 0);
    assert!(success.pages[0].stats.equivalent_overlap_texels > 0);
    assert!(success.pages[0].stats.hit_texels > 0);
    assert_eq!(result_digest(&equivalent), "ef3a2b6a90c69d65");

    let incompatible = bake(&overlap_request("incompatible"));
    let failure = incompatible.failure().expect("incompatible overlap must fail");
    assert_eq!(failure.code, ErrorCode::Conflict);
    assert!(failure.pages.is_some());
    assert!(failure.message.contains("overlap incompatibly"));
    assert_eq!(result_digest(&incompatible), "4e10d078f68b0a1d");

    let mirrored = bake(&overlap_request("mirrored"));
    let failure = mirrored.failure().expect("mirrored overlap must fail");
    assert_eq!(failure.code, ErrorCode::Conflict);
    assert_eq!(result_digest(&mirrored), "2f82c60cf4e59dd2");
}

#[test]
fn source_usage_golden_vector() {
    let outcome = bake(&stud_request());
    let BakeOutcome::Ok(success) = &outcome else {
        panic!("stud bake failed");
    };
    let usage = success.source_usage.as_ref().expect("source usage");
    assert!(!usage.used_indices.contains(&0));
    assert!(!usage.used_indices.contains(&1));
    assert!(usage.used_indices.contains(&10));
    assert!(usage.used_indices.contains(&11));
    assert_eq!(usage.through_counts[0], 0);
    assert!(usage.through_counts[10] > 0);
    assert!(usage.first_hit_counts[10] > 0);
    assert!(success.ambiguous_samples <= 16);
    let page = &success.pages[0];
    assert!(page.stats.hit_texels > 0);
    let center = (
        page.pixels[(8 * 16 + 8) * 4],
        page.pixels[(8 * 16 + 8) * 4 + 1],
        page.pixels[(8 * 16 + 8) * 4 + 2],
    );
    assert_eq!(center, (128, 128, 255));
    assert_eq!(result_digest(&outcome), "1da5c9f6fecc63f9");
}

#[test]
fn multipage_and_spatial_cache_golden_vector() {
    let mut request = ridge_request();
    request.pages = vec![
        PageRequest {
            texture_id: "page-a".to_string(),
            width: 16,
            height: 16,
            triangles: quad_receiver([0.25, 0.25, 0.75, 0.75], 0.0, false),
        },
        PageRequest {
            texture_id: "page-b".to_string(),
            width: 16,
            height: 16,
            triangles: quad_receiver([0.1, 0.1, 0.9, 0.9], 1.0, false),
        },
    ];
    request.report_source_usage = true;
    let outcome = bake(&request);
    let BakeOutcome::Ok(success) = &outcome else {
        panic!("multipage failed");
    };
    assert_eq!(success.pages.len(), 2);
    assert!(success.pages[0].stats.hit_texels > 0);
    assert!(success.pages[1].stats.hit_texels > 0);
    let counters = success.counters;
    assert!(counters.queries > 0);
    assert!(counters.bucket_cache_hits > 0);
    assert!(counters.bucket_cache_misses > 1);
    assert_eq!(counters.bucket_lookup_passes, counters.bucket_cache_misses);
    assert!(counters.grid_bucket_lookups < counters.queries * 27);
    assert_eq!(result_digest(&outcome), "6fbcb1418d9d534a");
}

#[test]
fn malformed_and_budget_golden_vectors() {
    let mut projection = ridge_request();
    projection.projection_distance = 0.0;
    let failed = bake(&projection);
    let failure = failed.failure().unwrap();
    assert_eq!(failure.code, ErrorCode::InvalidInput);
    assert_eq!(
        failure.message,
        "Normal bake projection distance must be finite and positive, received 0"
    );
    assert_eq!(failure.pages, None);

    let mut supersample = ridge_request();
    supersample.supersample = 9;
    let failed = bake(&supersample);
    assert_eq!(
        failed.failure().unwrap().message,
        "Normal bake supersample must be an integer in [1, 4], received 9"
    );

    let mut gutter = ridge_request();
    gutter.gutter = 99;
    let failed = bake(&gutter);
    assert_eq!(
        failed.failure().unwrap().message,
        "Normal bake gutter must be an integer in [0, 16], received 99"
    );

    let mut bad_positions = ridge_request();
    bad_positions.source_positions = vec![0.0; 8];
    let failed = bake(&bad_positions);
    assert_eq!(
        failed.failure().unwrap().message,
        "Normal bake source positions length must be a multiple of 9"
    );

    let mut bad_normals = ridge_request();
    bad_normals.source_normals = vec![0.0; 9];
    let failed = bake(&bad_normals);
    assert_eq!(
        failed.failure().unwrap().message,
        "Normal bake source normals must match source positions length"
    );

    let mut empty_pages = ridge_request();
    empty_pages.pages = Vec::new();
    let failed = bake(&empty_pages);
    assert_eq!(
        failed.failure().unwrap().message,
        "Normal bake needs at least one receiver page"
    );

    let mut empty_texture = ridge_request();
    empty_texture.pages[0].texture_id.clear();
    let failed = bake(&empty_texture);
    assert_eq!(
        failed.failure().unwrap().message,
        "Normal bake page is missing its texture id"
    );

    let mut non_finite = ridge_request();
    non_finite.source_positions[0] = f32::NAN;
    let failed = bake(&non_finite);
    let failure = failed.failure().unwrap();
    assert_eq!(failure.code, ErrorCode::InvalidInput);
    assert_eq!(
        failure.message,
        "Normal bake source geometry contains non-finite values"
    );

    let mut bad_uv = ridge_request();
    bad_uv.pages[0].triangles[18] = f32::INFINITY;
    let failed = bake(&bad_uv);
    assert_eq!(
        failed.failure().unwrap().message,
        "Normal bake page \"page\" receiver triangle 0 has non-finite UVs"
    );

    let mut tight = ridge_request();
    tight.limits = BakeLimits {
        max_source_triangles: 300_000,
        max_receiver_triangles: 200_000,
        max_output_texels: 4_194_304,
        max_samples: 10,
        max_pages: 16,
    };
    assert!(estimate_work(&tight).is_err());
    let failed = bake(&tight);
    let failure = failed.failure().unwrap();
    assert_eq!(failure.code, ErrorCode::BudgetExceeded);
    assert!(failure.message.contains("raster samples"));

    let mut page_limit = ridge_request();
    page_limit.limits = BakeLimits {
        max_pages: 0,
        ..BakeLimits::default()
    };
    assert!(bake(&page_limit).failure().is_some());
}

#[test]
fn cancellation_checks_between_rows() {
    let request = ridge_request();
    let before = bake_with_cancel(&request, || true);
    let failure = before.failure().unwrap();
    assert_eq!(failure.code, ErrorCode::Cancelled);
    assert_eq!(failure.message, "Normal bake was cancelled");

    let mut checks = 0u64;
    let mut request_large = ridge_request();
    request_large.pages[0].triangles = quad_receiver([0.0, 0.0, 1.0, 1.0], 0.0, false);
    let mid = bake_with_cancel(&request_large, || {
        checks += 1;
        checks > 2
    });
    let failure = mid.failure().unwrap();
    assert_eq!(failure.code, ErrorCode::Cancelled);
    assert!(checks >= 3);
}

#[test]
fn packed_frame_validation_and_roundtrip() {
    let request = ridge_request();
    let encoded = encode_request(&request);
    let decoded = decode_request(&encoded).expect("valid packed request");
    assert_eq!(decoded.projection_distance, request.projection_distance);
    assert_eq!(decoded.supersample, request.supersample);
    assert_eq!(decoded.gutter, request.gutter);
    assert_eq!(decoded.source_positions, request.source_positions);
    assert_eq!(decoded.source_normals, request.source_normals);
    assert_eq!(decoded.pages.len(), 1);
    assert_eq!(decoded.pages[0].width, 16);
    assert_eq!(decoded.pages[0].triangles.len(), 50);

    let outcome = bake(&request);
    let response = encode_response(&outcome);
    let decoded_response = decode_response(&response).unwrap();
    let BakeOutcome::Ok(decoded_success) = &decoded_response else {
        panic!("decoded response failed");
    };
    let BakeOutcome::Ok(original_success) = &outcome else {
        panic!("original bake failed");
    };
    assert_eq!(decoded_success.pages, original_success.pages);
    assert_eq!(decoded_success.source_triangles, original_success.source_triangles);
    assert_eq!(
        decoded_success.source_triangles_used,
        original_success.source_triangles_used
    );
    assert_eq!(decoded_success.ambiguous_samples, original_success.ambiguous_samples);
    assert_eq!(decode_response(&encode_response(&decoded_response)).unwrap(), decoded_response);
    assert_eq!(bake_packed(&encoded), response);

    let mut bad_magic = encoded.clone();
    bad_magic[0] = 0;
    assert!(decode_request(&bad_magic).is_err());

    let mut bad_version = encoded.clone();
    bad_version[4..8].copy_from_slice(&2u32.to_le_bytes());
    assert!(decode_request(&bad_version)
        .err()
        .unwrap()
        .1
        .contains("unsupported"));

    let truncated = &encoded[..encoded.len() - 1];
    assert!(decode_request(truncated).is_err());

    let mut trailing = encoded.clone();
    trailing.push(0);
    assert!(decode_request(&trailing).err().unwrap().1.contains("trailing"));

    let mut bad_stride = encoded.clone();
    // triangle float count starts at byte offset 400 for this fixture.
    bad_stride[400..408].copy_from_slice(&(RECEIVER_STRIDE as u64).to_le_bytes());
    assert!(decode_request(&bad_stride).is_err());

    let malformed_response = bake_packed(b"not a frame");
    let failure = decode_response(&malformed_response).unwrap().failure().cloned().unwrap();
    assert_eq!(failure.code, ErrorCode::InvalidInput);
    assert!(failure.message.contains("magic"));

    // Over-budget packed frame classifies the decode error as budget-exceeded.
    let mut tight = ridge_request();
    tight.limits = BakeLimits {
        max_samples: 10,
        ..BakeLimits::default()
    };
    let tight_packed = encode_request(&tight);
    let tight_result = decode_response(&bake_packed(&tight_packed)).unwrap();
    assert_eq!(tight_result.failure().unwrap().code, ErrorCode::BudgetExceeded);
}

#[test]
fn large_triangle_and_degenerate_source_vector() {
    let mut request = ridge_request();
    request.source_positions = vec![
        -6.0, -6.0, 0.2, 6.0, -6.0, 0.2, 6.0, 6.0, 0.2, 0.0, 0.0, 0.2, 0.0, 0.0, 0.2, 1.0,
        0.0, 0.2,
    ];
    request.source_normals = vec![0.0; 18];
    for i in 2..request.source_normals.len() {
        if i % 3 == 2 {
            request.source_normals[i] = 1.0;
        }
    }
    request.report_source_usage = true;
    let outcome = bake(&request);
    let BakeOutcome::Ok(success) = &outcome else {
        panic!("large triangle fixture failed");
    };
    assert_eq!(success.degenerate_source_triangles, 1);
    assert!(success.pages[0].stats.hit_texels > 0);
    assert_eq!(
        success.counters.large_triangle_candidates,
        success.counters.queries
    );
}
