//! Portable geometry-to-normal bake kernel.
//!
//! Pure, deterministic, and free of Tauri dependencies so the same function
//! backs the opt-in Wasm worker comparison and a future native desktop
//! adapter. The raster, spatial bucket cache, receiver-facing ray cast,
//! tangent-frame projection, overlap rules, gutter BFS and source-usage
//! counters mirror `src/paint/normalBakeKernel.ts` (lowpoly-modler-a8h.4/11).

pub const FRAME_VERSION: u32 = 1;
pub const REQUEST_MAGIC: &[u8; 4] = b"LPBN";
pub const RESPONSE_MAGIC: &[u8; 4] = b"LPBR";
pub const RECEIVER_STRIDE: usize = 25;
pub const NEUTRAL_R: u8 = 128;
pub const NEUTRAL_G: u8 = 128;
pub const NEUTRAL_B: u8 = 255;
const RAY_T_MIN: f64 = -1e-6;
const RAY_TIE_EPSILON: f64 = 1e-12;
const AMBIGUITY_T_EPSILON: f64 = 1e-6;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ErrorCode {
    InvalidInput,
    BudgetExceeded,
    Conflict,
    Cancelled,
    WorkerError,
    Timeout,
}

impl ErrorCode {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::InvalidInput => "invalid-input",
            Self::BudgetExceeded => "budget-exceeded",
            Self::Conflict => "conflict",
            Self::Cancelled => "cancelled",
            Self::WorkerError => "worker-error",
            Self::Timeout => "timeout",
        }
    }

    pub fn from_str(value: &str) -> Option<Self> {
        match value {
            "invalid-input" => Some(Self::InvalidInput),
            "budget-exceeded" => Some(Self::BudgetExceeded),
            "conflict" => Some(Self::Conflict),
            "cancelled" => Some(Self::Cancelled),
            "worker-error" => Some(Self::WorkerError),
            "timeout" => Some(Self::Timeout),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct BakeLimits {
    pub max_source_triangles: u64,
    pub max_receiver_triangles: u64,
    pub max_output_texels: u64,
    pub max_samples: u64,
    pub max_pages: u64,
}

impl Default for BakeLimits {
    fn default() -> Self {
        Self {
            max_source_triangles: 300_000,
            max_receiver_triangles: 200_000,
            max_output_texels: 4_194_304,
            max_samples: 32_000_000,
            max_pages: 24,
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct PageRequest {
    pub texture_id: String,
    pub width: i32,
    pub height: i32,
    pub triangles: Vec<f32>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct BakeRequest {
    pub projection_distance: f64,
    pub supersample: i32,
    pub gutter: i32,
    pub source_positions: Vec<f32>,
    pub source_normals: Vec<f32>,
    pub pages: Vec<PageRequest>,
    pub report_source_usage: bool,
    pub limits: BakeLimits,
}

impl BakeRequest {
    pub fn new(
        projection_distance: f64,
        supersample: i32,
        gutter: i32,
        source_positions: Vec<f32>,
        source_normals: Vec<f32>,
        pages: Vec<PageRequest>,
    ) -> Self {
        Self {
            projection_distance,
            supersample,
            gutter,
            source_positions,
            source_normals,
            pages,
            report_source_usage: false,
            limits: BakeLimits::default(),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct QueryCounters {
    pub queries: u64,
    pub bucket_cache_hits: u64,
    pub bucket_cache_misses: u64,
    pub bucket_lookup_passes: u64,
    pub grid_bucket_lookups: u64,
    pub bucket_references_iterated: u64,
    pub bucket_entries_iterated: u64,
    pub candidate_visits: u64,
    pub visited_stamps_skipped: u64,
    pub narrow_ray_tests: u64,
    pub large_triangle_candidates: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PageStats {
    pub texture_id: String,
    pub width: i32,
    pub height: i32,
    pub receiver_triangles: u64,
    pub degenerate_receiver_triangles: u64,
    pub mapped_texels: u64,
    pub hit_texels: u64,
    pub miss_texels: u64,
    pub gutter_texels: u64,
    pub conflict_texels: u64,
    pub equivalent_overlap_texels: u64,
    pub ambiguous_samples: u64,
    pub samples: u64,
}

#[derive(Debug, Clone, PartialEq)]
pub struct PageResult {
    pub texture_id: String,
    pub width: i32,
    pub height: i32,
    pub pixels: Vec<u8>,
    pub stats: PageStats,
}

#[derive(Debug, Clone, PartialEq)]
pub struct SourceUsage {
    pub used_indices: Vec<u32>,
    pub ambiguous_indices: Vec<u32>,
    pub first_hit_counts: Vec<u32>,
    pub through_counts: Vec<u32>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct BakeSuccess {
    pub pages: Vec<PageResult>,
    pub source_triangles: u64,
    pub source_triangles_used: u64,
    pub degenerate_source_triangles: u64,
    pub ambiguous_samples: u64,
    pub source_usage: Option<SourceUsage>,
    pub counters: QueryCounters,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BakeFailure {
    pub code: ErrorCode,
    pub message: String,
    pub pages: Option<Vec<PageStats>>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum BakeOutcome {
    Ok(BakeSuccess),
    Err(BakeFailure),
}

impl BakeOutcome {
    pub fn failure(&self) -> Option<&BakeFailure> {
        match self {
            Self::Ok(_) => None,
            Self::Err(failure) => Some(failure),
        }
    }
}

/// JS-style Math.min/max: NaN propagates (Rust f64::min ignores NaN).
fn js_min(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() {
        f64::NAN
    } else if a < b {
        a
    } else {
        b
    }
}

fn js_max(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() {
        f64::NAN
    } else if a > b {
        a
    } else {
        b
    }
}

/// Validate a request and estimate raster work without allocating output.
/// Mirrors `estimateNormalBakeWork` in `normalBakeKernel.ts`, including
/// message wording and budget classification.
pub fn estimate_work(request: &BakeRequest) -> Result<(), (ErrorCode, String)> {
    if !request.projection_distance.is_finite() || request.projection_distance <= 0.0 {
        let message = format!(
            "Normal bake projection distance must be finite and positive, received {}",
            request.projection_distance
        );
        return Err((ErrorCode::InvalidInput, message));
    }
    if !(1..=4).contains(&request.supersample) {
        let message = format!(
            "Normal bake supersample must be an integer in [1, 4], received {}",
            request.supersample
        );
        return Err((ErrorCode::InvalidInput, message));
    }
    if !(0..=16).contains(&request.gutter) {
        let message = format!(
            "Normal bake gutter must be an integer in [0, 16], received {}",
            request.gutter
        );
        return Err((ErrorCode::InvalidInput, message));
    }
    if request.source_positions.len() % 9 != 0 {
        return Err((
            ErrorCode::InvalidInput,
            "Normal bake source positions length must be a multiple of 9".to_string(),
        ));
    }
    if request.source_normals.len() != request.source_positions.len() {
        return Err((
            ErrorCode::InvalidInput,
            "Normal bake source normals must match source positions length".to_string(),
        ));
    }
    let source_triangles = (request.source_positions.len() / 9) as u64;
    if source_triangles > request.limits.max_source_triangles {
        return Err((
            ErrorCode::BudgetExceeded,
            format!(
                "Normal bake source has {} triangles; the limit is {}. Split the bake into smaller runs",
                source_triangles, request.limits.max_source_triangles
            ),
        ));
    }
    if request.pages.is_empty() {
        return Err((
            ErrorCode::InvalidInput,
            "Normal bake needs at least one receiver page".to_string(),
        ));
    }
    if request.pages.len() as u64 > request.limits.max_pages {
        return Err((
            ErrorCode::BudgetExceeded,
            format!(
                "Normal bake spans {} pages; the limit is {}",
                request.pages.len(),
                request.limits.max_pages
            ),
        ));
    }
    let mut output_texels: u64 = 0;
    let mut receiver_triangles: u64 = 0;
    let mut samples: f64 = 0.0;
    let super2 = (request.supersample as f64) * (request.supersample as f64);
    for page in &request.pages {
        if page.texture_id.is_empty() {
            return Err((
                ErrorCode::InvalidInput,
                "Normal bake page is missing its texture id".to_string(),
            ));
        }
        if page.width < 1 || page.height < 1 {
            return Err((
                ErrorCode::InvalidInput,
                format!(
                    "Normal bake page \"{}\" has invalid dimensions {}x{}",
                    page.texture_id, page.width, page.height
                ),
            ));
        }
        if page.triangles.len() % RECEIVER_STRIDE != 0 {
            return Err((
                ErrorCode::InvalidInput,
                format!(
                    "Normal bake page \"{}\" receiver triangles are malformed",
                    page.texture_id
                ),
            ));
        }
        output_texels = output_texels
            .saturating_add((page.width as u64).saturating_mul(page.height as u64));
        if output_texels > request.limits.max_output_texels {
            return Err((
                ErrorCode::BudgetExceeded,
                format!(
                    "Normal bake output is {} texels; the limit is {}. Split the bake into smaller runs",
                    output_texels, request.limits.max_output_texels
                ),
            ));
        }
        let count = (page.triangles.len() / RECEIVER_STRIDE) as u64;
        receiver_triangles = receiver_triangles.saturating_add(count);
        if receiver_triangles > request.limits.max_receiver_triangles {
            return Err((
                ErrorCode::BudgetExceeded,
                format!(
                    "Normal bake has {} receiver triangles; the limit is {}",
                    receiver_triangles, request.limits.max_receiver_triangles
                ),
            ));
        }
        let width = page.width as f64;
        let height = page.height as f64;
        let tri_count = page.triangles.len() / RECEIVER_STRIDE;
        for t in 0..tri_count {
            let base = t * RECEIVER_STRIDE + 18;
            let u0 = page.triangles[base] as f64;
            let v0 = page.triangles[base + 1] as f64;
            let u1 = page.triangles[base + 2] as f64;
            let v1 = page.triangles[base + 3] as f64;
            let u2 = page.triangles[base + 4] as f64;
            let v2 = page.triangles[base + 5] as f64;
            let min_u = js_min(js_min(u0, u1), u2);
            let max_u = js_max(js_max(u0, u1), u2);
            let min_v = js_min(js_min(v0, v1), v2);
            let max_v = js_max(js_max(v0, v1), v2);
            if !(min_u.is_finite()
                && max_u.is_finite()
                && min_v.is_finite()
                && max_v.is_finite())
            {
                return Err((
                    ErrorCode::InvalidInput,
                    format!(
                        "Normal bake page \"{}\" receiver triangle {} has non-finite UVs",
                        page.texture_id, t
                    ),
                ));
            }
            let box_left = js_max(0.0, (min_u * width).floor());
            let box_right = js_min(width, (max_u * width).floor() + 1.0);
            let box_w = js_max(0.0, box_right - box_left);
            let box_top = js_max(0.0, (min_v * height).floor());
            let box_bottom = js_min(height, (max_v * height).floor() + 1.0);
            let box_h = js_max(0.0, box_bottom - box_top);
            samples += box_w * box_h * super2;
            if samples > request.limits.max_samples as f64 {
                return Err((
                    ErrorCode::BudgetExceeded,
                    format!(
                        "Normal bake needs at least {} raster samples; the limit is {}. Split the bake into smaller runs",
                        samples, request.limits.max_samples
                    ),
                ));
            }
        }
    }
    Ok(())
}

fn all_finite(values: &[f32]) -> bool {
    values.iter().all(|value| value.is_finite())
}

fn encode_component(component: f64) -> u8 {
    let clamped = if component < -1.0 {
        -1.0
    } else if component > 1.0 {
        1.0
    } else {
        component
    };
    let scaled = ((clamped * 0.5 + 0.5) * 255.0).round();
    if scaled < 0.0 {
        0
    } else if scaled > 255.0 {
        255
    } else {
        scaled as u8
    }
}

/// Mimic V8's Math.hypot scaling algorithm (used throughout the TS kernel).
fn js_hypot3(x: f64, y: f64, z: f64) -> f64 {
    let ax = x.abs();
    let ay = y.abs();
    let az = z.abs();
    let max = js_max(js_max(ax, ay), az);
    if !max.is_finite() {
        return if ax.is_infinite() || ay.is_infinite() || az.is_infinite() {
            f64::INFINITY
        } else {
            f64::NAN
        };
    }
    if max == 0.0 {
        return 0.0;
    }
    let sx = x / max;
    let sy = y / max;
    let sz = z / max;
    max * (sx * sx + sy * sy + sz * sz).sqrt()
}

fn js_hypot2(x: f64, y: f64) -> f64 {
    let ax = x.abs();
    let ay = y.abs();
    let max = js_max(ax, ay);
    if !max.is_finite() {
        return if ax.is_infinite() || ay.is_infinite() {
            f64::INFINITY
        } else {
            f64::NAN
        };
    }
    if max == 0.0 {
        return 0.0;
    }
    let sx = x / max;
    let sy = y / max;
    max * (sx * sx + sy * sy).sqrt()
}

#[derive(Debug, Clone, Copy)]
struct RayHit {
    t: f64,
    w0: f64,
    w1: f64,
    w2: f64,
}

fn ray_triangle(
    px: f64,
    py: f64,
    pz: f64,
    dx: f64,
    dy: f64,
    dz: f64,
    ax: f64,
    ay: f64,
    az: f64,
    bx: f64,
    by: f64,
    bz: f64,
    cx: f64,
    cy: f64,
    cz: f64,
    out: &mut RayHit,
) -> bool {
    let e1x = bx - ax;
    let e1y = by - ay;
    let e1z = bz - az;
    let e2x = cx - ax;
    let e2y = cy - ay;
    let e2z = cz - az;
    let pvx = dy * e2z - dz * e2y;
    let pvy = dz * e2x - dx * e2z;
    let pvz = dx * e2y - dy * e2x;
    let det = e1x * pvx + e1y * pvy + e1z * pvz;
    if det.abs() <= 1e-12 {
        return false;
    }
    let inv_det = 1.0 / det;
    let tvx = px - ax;
    let tvy = py - ay;
    let tvz = pz - az;
    let u = (tvx * pvx + tvy * pvy + tvz * pvz) * inv_det;
    if u < -1e-9 || u > 1.0 + 1e-9 {
        return false;
    }
    let qvx = tvy * e1z - tvz * e1y;
    let qvy = tvz * e1x - tvx * e1z;
    let qvz = tvx * e1y - tvy * e1x;
    let v = (dx * qvx + dy * qvy + dz * qvz) * inv_det;
    if v < -1e-9 || u + v > 1.0 + 1e-9 {
        return false;
    }
    out.t = (e2x * qvx + e2y * qvy + e2z * qvz) * inv_det;
    out.w0 = 1.0 - u - v;
    out.w1 = u;
    out.w2 = v;
    out.t.is_finite()
}

struct SourceIndex {
    grid: std::collections::HashMap<(i64, i64, i64), usize>,
    buckets: Vec<Vec<u32>>,
    large: Vec<u32>,
    cell_size: f64,
    degenerate: u64,
    count: u64,
}

struct SourceBucketQueryCache {
    active: bool,
    min_gx: i64,
    max_gx: i64,
    min_gy: i64,
    max_gy: i64,
    min_gz: i64,
    max_gz: i64,
    buckets: Vec<usize>,
}

#[derive(Debug, Clone, Copy)]
struct SourceHit {
    index: usize,
    distance: f64,
    w0: f64,
    w1: f64,
    w2: f64,
    ambiguous: bool,
}

fn floor_i64(value: f64) -> i64 {
    let floored = value.floor();
    if floored >= i64::MAX as f64 {
        i64::MAX
    } else if floored <= i64::MIN as f64 {
        i64::MIN
    } else {
        floored as i64
    }
}

fn build_source_index(positions: &[f32], distance: f64) -> SourceIndex {
    let cell_size = distance;
    let mut grid: std::collections::HashMap<(i64, i64, i64), usize> =
        std::collections::HashMap::new();
    let mut buckets: Vec<Vec<u32>> = Vec::new();
    let mut large: Vec<u32> = Vec::new();
    let mut degenerate: u64 = 0;
    let count = (positions.len() / 9) as u64;
    for i in 0..count as usize {
        let b = i * 9;
        let ax = positions[b] as f64;
        let ay = positions[b + 1] as f64;
        let az = positions[b + 2] as f64;
        let bx = positions[b + 3] as f64;
        let by = positions[b + 4] as f64;
        let bz = positions[b + 5] as f64;
        let cx = positions[b + 6] as f64;
        let cy = positions[b + 7] as f64;
        let cz = positions[b + 8] as f64;
        let e1x = bx - ax;
        let e1y = by - ay;
        let e1z = bz - az;
        let e2x = cx - ax;
        let e2y = cy - ay;
        let e2z = cz - az;
        let nx = e1y * e2z - e1z * e2y;
        let ny = e1z * e2x - e1x * e2z;
        let nz = e1x * e2y - e1y * e2x;
        if !(js_hypot3(nx, ny, nz) > 1e-12) {
            degenerate += 1;
            continue;
        }
        let min_cx = floor_i64((js_min(js_min(ax, bx), cx) - distance) / cell_size);
        let max_cx = floor_i64((js_max(js_max(ax, bx), cx) + distance) / cell_size);
        let min_cy = floor_i64((js_min(js_min(ay, by), cy) - distance) / cell_size);
        let max_cy = floor_i64((js_max(js_max(ay, by), cy) + distance) / cell_size);
        let min_cz = floor_i64((js_min(js_min(az, bz), cz) - distance) / cell_size);
        let max_cz = floor_i64((js_max(js_max(az, bz), cz) + distance) / cell_size);
        let cells = (max_cx as f64 - min_cx as f64 + 1.0)
            * (max_cy as f64 - min_cy as f64 + 1.0)
            * (max_cz as f64 - min_cz as f64 + 1.0);
        if !cells.is_finite() || cells > 512.0 {
            large.push(i as u32);
            continue;
        }
        for gx in min_cx..=max_cx {
            for gy in min_cy..=max_cy {
                for gz in min_cz..=max_cz {
                    let key = (gx, gy, gz);
                    let bucket_id = match grid.get(&key) {
                        Some(id) => *id,
                        None => {
                            let id = buckets.len();
                            buckets.push(Vec::new());
                            grid.insert(key, id);
                            id
                        }
                    };
                    buckets[bucket_id].push(i as u32);
                }
            }
        }
    }
    SourceIndex {
        grid,
        buckets,
        large,
        cell_size,
        degenerate,
        count,
    }
}

fn fallback_tangent(nx: f64, ny: f64, nz: f64) -> (f64, f64, f64) {
    let ax = nx.abs();
    let ay = ny.abs();
    let az = nz.abs();
    let (mut ux, mut uy, mut uz) = (0.0, 0.0, 0.0);
    if ax <= ay && ax <= az {
        ux = 1.0;
    } else if ay <= az {
        uy = 1.0;
    } else {
        uz = 1.0;
    }
    let mut tx = ny * uz - nz * uy;
    let mut ty = nz * ux - nx * uz;
    let mut tz = nx * uy - ny * ux;
    let length = js_hypot3(tx, ty, tz);
    if !(length > 1e-12) {
        tx = 1.0;
        ty = 0.0;
        tz = 0.0;
    } else {
        tx /= length;
        ty /= length;
        tz /= length;
    }
    (tx, ty, tz)
}

struct PageAccum {
    sum_x: Vec<f32>,
    sum_y: Vec<f32>,
    sum_z: Vec<f32>,
    inside: Vec<u8>,
    hit: Vec<u8>,
    owner: Vec<i32>,
    conflict: Vec<u8>,
    pos_sum_x: Vec<f32>,
    pos_sum_y: Vec<f32>,
    pos_sum_z: Vec<f32>,
    pos_count: Vec<u32>,
    equivalent: Vec<u8>,
}

impl PageAccum {
    fn new(texel_count: usize) -> Self {
        Self {
            sum_x: vec![0.0; texel_count],
            sum_y: vec![0.0; texel_count],
            sum_z: vec![0.0; texel_count],
            inside: vec![0; texel_count],
            hit: vec![0; texel_count],
            owner: vec![0; texel_count],
            conflict: vec![0; texel_count],
            pos_sum_x: vec![0.0; texel_count],
            pos_sum_y: vec![0.0; texel_count],
            pos_sum_z: vec![0.0; texel_count],
            pos_count: vec![0; texel_count],
            equivalent: vec![0; texel_count],
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn better(t: f64, i: usize, other_t: f64, other_index: i64) -> bool {
    t < other_t - RAY_TIE_EPSILON
        || ((t - other_t).abs() <= RAY_TIE_EPSILON
            && (other_index < 0 || (i as i64) < other_index))
}

#[allow(clippy::too_many_arguments)]
fn ray_source_hit(
    index: &SourceIndex,
    positions: &[f32],
    normals: &[f32],
    px: f64,
    py: f64,
    pz: f64,
    dirx: f64,
    diry: f64,
    dirz: f64,
    max_distance: f64,
    scratch: &mut RayHit,
    visited: &mut [u32],
    stamp: u32,
    out: &mut SourceHit,
    mut through_counts: Option<&mut [u32]>,
    bucket_cache: &mut Option<SourceBucketQueryCache>,
    counters: &mut QueryCounters,
) -> bool {
    let mut best_index: i64 = -1;
    let mut best_t = f64::INFINITY;
    let mut best_w0 = 0.0;
    let mut best_w1 = 0.0;
    let mut best_w2 = 0.0;
    let mut second_index: i64 = -1;
    let mut second_t = f64::INFINITY;
    let mut second_w0 = 0.0;
    let mut second_w1 = 0.0;
    let mut second_w2 = 0.0;

    let mut consider = |i: usize,
                        counters: &mut QueryCounters,
                        visited: &mut [u32],
                        through_counts: &mut Option<&mut [u32]>| {
        counters.candidate_visits += 1;
        if visited[i] == stamp {
            counters.visited_stamps_skipped += 1;
            return;
        }
        visited[i] = stamp;
        counters.narrow_ray_tests += 1;
        let b = i * 9;
        let hit = ray_triangle(
            px,
            py,
            pz,
            dirx,
            diry,
            dirz,
            positions[b] as f64,
            positions[b + 1] as f64,
            positions[b + 2] as f64,
            positions[b + 3] as f64,
            positions[b + 4] as f64,
            positions[b + 5] as f64,
            positions[b + 6] as f64,
            positions[b + 7] as f64,
            positions[b + 8] as f64,
            scratch,
        );
        if !hit || scratch.t < RAY_T_MIN || scratch.t > max_distance + 1e-9 {
            return;
        }
        let snx = scratch.w0 * normals[b] as f64
            + scratch.w1 * normals[b + 3] as f64
            + scratch.w2 * normals[b + 6] as f64;
        let sny = scratch.w0 * normals[b + 1] as f64
            + scratch.w1 * normals[b + 4] as f64
            + scratch.w2 * normals[b + 7] as f64;
        let snz = scratch.w0 * normals[b + 2] as f64
            + scratch.w1 * normals[b + 5] as f64
            + scratch.w2 * normals[b + 8] as f64;
        let sl = js_hypot3(snx, sny, snz);
        if !(sl > 1e-12) {
            return;
        }
        if (snx * dirx + sny * diry + snz * dirz) / sl <= 0.0 {
            return;
        }
        if let Some(counts) = through_counts.as_deref_mut() {
            counts[i] += 1;
        }
        let t = scratch.t;
        if better(t, i, best_t, best_index) {
            second_index = best_index;
            second_t = best_t;
            second_w0 = best_w0;
            second_w1 = best_w1;
            second_w2 = best_w2;
            best_index = i as i64;
            best_t = t;
            best_w0 = scratch.w0;
            best_w1 = scratch.w1;
            best_w2 = scratch.w2;
        } else if better(t, i, second_t, second_index) {
            second_index = i as i64;
            second_t = t;
            second_w0 = scratch.w0;
            second_w1 = scratch.w1;
            second_w2 = scratch.w2;
        }
    };

    let cell_size = index.cell_size;
    let min_gx = floor_i64((px - max_distance) / cell_size);
    let max_gx = floor_i64((px + max_distance) / cell_size);
    let min_gy = floor_i64((py - max_distance) / cell_size);
    let max_gy = floor_i64((py + max_distance) / cell_size);
    let min_gz = floor_i64((pz - max_distance) / cell_size);
    let max_gz = floor_i64((pz + max_distance) / cell_size);
    counters.queries += 1;
    let cache_hit = match bucket_cache.as_ref() {
        Some(cache) => {
            cache.active
                && cache.min_gx == min_gx
                && cache.max_gx == max_gx
                && cache.min_gy == min_gy
                && cache.max_gy == max_gy
                && cache.min_gz == min_gz
                && cache.max_gz == max_gz
        }
        None => false,
    };
    if cache_hit {
        counters.bucket_cache_hits += 1;
        let bucket_ids = bucket_cache.as_ref().unwrap().buckets.clone();
        for bucket_id in bucket_ids {
            let bucket = &index.buckets[bucket_id];
            counters.bucket_references_iterated += 1;
            counters.bucket_entries_iterated += bucket.len() as u64;
            for &candidate in bucket {
                consider(candidate as usize, counters, visited, &mut through_counts);
            }
        }
    } else {
        counters.bucket_cache_misses += 1;
        counters.bucket_lookup_passes += 1;
        if let Some(cache) = bucket_cache.as_mut() {
            cache.buckets.clear();
            cache.active = true;
            cache.min_gx = min_gx;
            cache.max_gx = max_gx;
            cache.min_gy = min_gy;
            cache.max_gy = max_gy;
            cache.min_gz = min_gz;
            cache.max_gz = max_gz;
        }
        let mut found_buckets: Vec<usize> = Vec::new();
        for gx in min_gx..=max_gx {
            for gy in min_gy..=max_gy {
                for gz in min_gz..=max_gz {
                    counters.grid_bucket_lookups += 1;
                    if let Some(&bucket_id) = index.grid.get(&(gx, gy, gz)) {
                        if bucket_cache.is_some() {
                            found_buckets.push(bucket_id);
                        }
                        let bucket = &index.buckets[bucket_id];
                        counters.bucket_references_iterated += 1;
                        counters.bucket_entries_iterated += bucket.len() as u64;
                        for &candidate in bucket {
                            consider(candidate as usize, counters, visited, &mut through_counts);
                        }
                    }
                }
            }
        }
        if let Some(cache) = bucket_cache.as_mut() {
            cache.buckets = found_buckets;
        }
    }
    counters.large_triangle_candidates += index.large.len() as u64;
    for &candidate in &index.large {
        consider(candidate as usize, counters, visited, &mut through_counts);
    }

    if best_index < 0 {
        return false;
    }
    let best_usize = best_index as usize;
    out.index = best_usize;
    out.distance = if best_t > 0.0 { best_t } else { 0.0 };
    out.w0 = best_w0;
    out.w1 = best_w1;
    out.w2 = best_w2;
    out.ambiguous = false;
    if second_index >= 0 && second_t <= best_t + AMBIGUITY_T_EPSILON {
        let bb = best_usize * 9;
        let sb = (second_index as usize) * 9;
        let bnx = best_w0 * normals[bb] as f64
            + best_w1 * normals[bb + 3] as f64
            + best_w2 * normals[bb + 6] as f64;
        let bny = best_w0 * normals[bb + 1] as f64
            + best_w1 * normals[bb + 4] as f64
            + best_w2 * normals[bb + 7] as f64;
        let bnz = best_w0 * normals[bb + 2] as f64
            + best_w1 * normals[bb + 5] as f64
            + best_w2 * normals[bb + 8] as f64;
        let snx = second_w0 * normals[sb] as f64
            + second_w1 * normals[sb + 3] as f64
            + second_w2 * normals[sb + 6] as f64;
        let sny = second_w0 * normals[sb + 1] as f64
            + second_w1 * normals[sb + 4] as f64
            + second_w2 * normals[sb + 7] as f64;
        let snz = second_w0 * normals[sb + 2] as f64
            + second_w1 * normals[sb + 5] as f64
            + second_w2 * normals[sb + 8] as f64;
        let bl = js_hypot3(bnx, bny, bnz);
        let sl = js_hypot3(snx, sny, snz);
        if bl > 1e-12 && sl > 1e-12 {
            let dot = (bnx * snx + bny * sny + bnz * snz) / (bl * sl);
            out.ambiguous = dot < 0.996;
        }
    }
    true
}

/// Run the bake kernel. `should_cancel` is polled before the first query and
/// between receiver triangles (same cancellation points as `AbortSignal` in
/// the TypeScript kernel).
pub fn bake_with_cancel(
    request: &BakeRequest,
    mut should_cancel: impl FnMut() -> bool,
) -> BakeOutcome {
    let mut counters = QueryCounters::default();
    let finish = |outcome: BakeOutcome, counters: QueryCounters| -> BakeOutcome {
        match outcome {
            BakeOutcome::Ok(mut success) => {
                success.counters = counters;
                BakeOutcome::Ok(success)
            }
            other => other,
        }
    };
    if let Err((code, message)) = estimate_work(request) {
        return finish(
            BakeOutcome::Err(BakeFailure {
                code,
                message,
                pages: None,
            }),
            counters,
        );
    }
    if !all_finite(&request.source_positions) || !all_finite(&request.source_normals) {
        let code = ErrorCode::InvalidInput;
        let message = "Normal bake source geometry contains non-finite values".to_string();
        return finish(
            BakeOutcome::Err(BakeFailure {
                code,
                message,
                pages: None,
            }),
            counters,
        );
    }
    for page in &request.pages {
        if !all_finite(&page.triangles) {
            return finish(
                BakeOutcome::Err(BakeFailure {
                    code: ErrorCode::InvalidInput,
                    message: format!(
                        "Normal bake page \"{}\" receiver geometry contains non-finite values",
                        page.texture_id
                    ),
                    pages: None,
                }),
                counters,
            );
        }
    }
    if should_cancel() {
        return finish(
            BakeOutcome::Err(BakeFailure {
                code: ErrorCode::Cancelled,
                message: "Normal bake was cancelled".to_string(),
                pages: None,
            }),
            counters,
        );
    }

    let distance = request.projection_distance;
    let supersample = request.supersample as usize;
    let index = build_source_index(&request.source_positions, distance);
    let mut bucket_cache = Some(SourceBucketQueryCache {
        active: false,
        min_gx: 0,
        max_gx: 0,
        min_gy: 0,
        max_gy: 0,
        min_gz: 0,
        max_gz: 0,
        buckets: Vec::new(),
    });
    let mut visited = vec![0u32; index.count.max(1) as usize];
    let mut stamp: u32 = 0;
    let mut scratch = RayHit {
        t: 0.0,
        w0: 0.0,
        w1: 0.0,
        w2: 0.0,
    };
    let mut hit = SourceHit {
        index: 0,
        distance: 0.0,
        w0: 0.0,
        w1: 0.0,
        w2: 0.0,
        ambiguous: false,
    };
    let source_array_len = index.count.max(1) as usize;
    let mut used_source = vec![0u8; source_array_len];
    let mut ambiguous_source = vec![0u8; source_array_len];
    let report_usage = request.report_source_usage;
    let mut first_hit_counts = if report_usage {
        vec![0u32; source_array_len]
    } else {
        Vec::new()
    };
    let mut through_counts = if report_usage {
        vec![0u32; source_array_len]
    } else {
        Vec::new()
    };
    let mut ambiguous_total: u64 = 0;

    let mut out_pages: Vec<PageResult> = Vec::with_capacity(request.pages.len());

    for page in &request.pages {
        let width = page.width;
        let height = page.height;
        let texel_count = (width as usize) * (height as usize);
        let mut pixels = vec![0u8; texel_count * 4];
        for i in 0..texel_count {
            pixels[i * 4] = NEUTRAL_R;
            pixels[i * 4 + 1] = NEUTRAL_G;
            pixels[i * 4 + 2] = NEUTRAL_B;
            pixels[i * 4 + 3] = 255;
        }
        let mut accum = PageAccum::new(texel_count);
        let tri_count = page.triangles.len() / RECEIVER_STRIDE;
        let mut stats = PageStats {
            texture_id: page.texture_id.clone(),
            width,
            height,
            receiver_triangles: tri_count as u64,
            degenerate_receiver_triangles: 0,
            mapped_texels: 0,
            hit_texels: 0,
            miss_texels: 0,
            gutter_texels: 0,
            conflict_texels: 0,
            equivalent_overlap_texels: 0,
            ambiguous_samples: 0,
            samples: 0,
        };

        let tr = &page.triangles;
        for t in 0..tri_count {
            if should_cancel() {
                return finish(
                    BakeOutcome::Err(BakeFailure {
                        code: ErrorCode::Cancelled,
                        message: "Normal bake was cancelled".to_string(),
                        pages: None,
                    }),
                    counters,
                );
            }
            let b = t * RECEIVER_STRIDE;
            let p0x = tr[b] as f64;
            let p0y = tr[b + 1] as f64;
            let p0z = tr[b + 2] as f64;
            let p1x = tr[b + 3] as f64;
            let p1y = tr[b + 4] as f64;
            let p1z = tr[b + 5] as f64;
            let p2x = tr[b + 6] as f64;
            let p2y = tr[b + 7] as f64;
            let p2z = tr[b + 8] as f64;
            let n0x = tr[b + 9] as f64;
            let n0y = tr[b + 10] as f64;
            let n0z = tr[b + 11] as f64;
            let n1x = tr[b + 12] as f64;
            let n1y = tr[b + 13] as f64;
            let n1z = tr[b + 14] as f64;
            let n2x = tr[b + 15] as f64;
            let n2y = tr[b + 16] as f64;
            let n2z = tr[b + 17] as f64;
            let u0 = tr[b + 18] as f64;
            let v0 = tr[b + 19] as f64;
            let u1 = tr[b + 20] as f64;
            let v1 = tr[b + 21] as f64;
            let u2 = tr[b + 22] as f64;
            let v2 = tr[b + 23] as f64;
            let face_ordinal = tr[b + 24] as f64;

            let e1x = p1x - p0x;
            let e1y = p1y - p0y;
            let e1z = p1z - p0z;
            let e2x = p2x - p0x;
            let e2y = p2y - p0y;
            let e2z = p2z - p0z;
            let du1 = u1 - u0;
            let dv1 = v1 - v0;
            let du2 = u2 - u0;
            let dv2 = v2 - v0;
            let det = du1 * dv2 - du2 * dv1;
            if !det.is_finite() || det.abs() <= 1e-12 {
                stats.degenerate_receiver_triangles += 1;
                continue;
            }
            let inv_det = 1.0 / det;
            let raw_tx = (e1x * dv2 - e2x * dv1) * inv_det;
            let raw_ty = (e1y * dv2 - e2y * dv1) * inv_det;
            let raw_tz = (e1z * dv2 - e2z * dv1) * inv_det;
            let raw_bx = (e2x * du1 - e1x * du2) * inv_det;
            let raw_by = (e2y * du1 - e1y * du2) * inv_det;
            let raw_bz = (e2z * du1 - e1z * du2) * inv_det;
            let mut gnx = e1y * e2z - e1z * e2y;
            let mut gny = e1z * e2x - e1x * e2z;
            let mut gnz = e1x * e2y - e1y * e2x;
            let gl = js_hypot3(gnx, gny, gnz);
            if gl > 1e-12 {
                gnx /= gl;
                gny /= gl;
                gnz /= gl;
            } else {
                gnx = 0.0;
                gny = 0.0;
                gnz = 1.0;
            }
            let texel_diag = js_max(
                1e-3,
                js_hypot2(
                    js_hypot3(raw_tx, raw_ty, raw_tz) / width as f64,
                    js_hypot3(raw_bx, raw_by, raw_bz) / height as f64,
                ),
            );

            let x_min = js_max(
                0.0,
                (js_min(js_min(u0, u1), u2) * width as f64).floor(),
            ) as i64;
            let x_max = js_min(
                (width - 1) as f64,
                (js_max(js_max(u0, u1), u2) * width as f64).floor(),
            ) as i64;
            let y_min = js_max(
                0.0,
                (js_min(js_min(v0, v1), v2) * height as f64).floor(),
            ) as i64;
            let y_max = js_min(
                (height - 1) as f64,
                (js_max(js_max(v0, v1), v2) * height as f64).floor(),
            ) as i64;

            for y in y_min..=y_max {
                for x in x_min..=x_max {
                    let texel = (y as usize) * (width as usize) + (x as usize);
                    for sy in 0..supersample {
                        for sx in 0..supersample {
                            let su = (x as f64 + (sx as f64 + 0.5) / supersample as f64)
                                / width as f64;
                            let sv = (y as f64 + (sy as f64 + 0.5) / supersample as f64)
                                / height as f64;
                            let bw0 = ((v1 - v2) * (su - u2) + (u2 - u1) * (sv - v2)) / det;
                            let bw1 = ((v2 - v0) * (su - u2) + (u0 - u2) * (sv - v2)) / det;
                            let bw2 = 1.0 - bw0 - bw1;
                            if bw0 < -1e-9 || bw1 < -1e-9 || bw2 < -1e-9 {
                                continue;
                            }
                            stats.samples += 1;
                            let owner_mark = (face_ordinal + 1.0) as i32;
                            let is_different_owner =
                                accum.owner[texel] != 0 && accum.owner[texel] != owner_mark;
                            if accum.owner[texel] == 0 {
                                accum.owner[texel] = owner_mark;
                            }
                            accum.inside[texel] = 1;
                            let wx = bw0 * p0x + bw1 * p1x + bw2 * p2x;
                            let wy = bw0 * p0y + bw1 * p1y + bw2 * p2y;
                            let wz = bw0 * p0z + bw1 * p1z + bw2 * p2z;
                            if !is_different_owner {
                                accum.pos_sum_x[texel] =
                                    (accum.pos_sum_x[texel] as f64 + wx) as f32;
                                accum.pos_sum_y[texel] =
                                    (accum.pos_sum_y[texel] as f64 + wy) as f32;
                                accum.pos_sum_z[texel] =
                                    (accum.pos_sum_z[texel] as f64 + wz) as f32;
                                accum.pos_count[texel] += 1;
                            } else {
                                let count = accum.pos_count[texel].max(1) as f64;
                                let dx = wx - accum.pos_sum_x[texel] as f64 / count;
                                let dy = wy - accum.pos_sum_y[texel] as f64 / count;
                                let dz = wz - accum.pos_sum_z[texel] as f64 / count;
                                if dx * dx + dy * dy + dz * dz > texel_diag * texel_diag {
                                    accum.conflict[texel] = 1;
                                    continue;
                                }
                            }
                            let mut rnx = bw0 * n0x + bw1 * n1x + bw2 * n2x;
                            let mut rny = bw0 * n0y + bw1 * n1y + bw2 * n2y;
                            let mut rnz = bw0 * n0z + bw1 * n1z + bw2 * n2z;
                            let rl = js_hypot3(rnx, rny, rnz);
                            if rl > 1e-12 {
                                rnx /= rl;
                                rny /= rl;
                                rnz /= rl;
                            } else {
                                rnx = gnx;
                                rny = gny;
                                rnz = gnz;
                            }

                            stamp += 1;
                            if stamp >= 2_000_000_000 {
                                for item in visited.iter_mut() {
                                    *item = 0;
                                }
                                stamp = 1;
                            }
                            let found = ray_source_hit(
                                &index,
                                &request.source_positions,
                                &request.source_normals,
                                wx,
                                wy,
                                wz,
                                rnx,
                                rny,
                                rnz,
                                distance,
                                &mut scratch,
                                &mut visited,
                                stamp,
                                &mut hit,
                                if report_usage {
                                    Some(through_counts.as_mut_slice())
                                } else {
                                    None
                                },
                                &mut bucket_cache,
                                &mut counters,
                            );
                            if !found {
                                if is_different_owner && accum.hit[texel] == 1 {
                                    accum.conflict[texel] = 1;
                                }
                                continue;
                            }
                            used_source[hit.index] = 1;
                            if report_usage {
                                first_hit_counts[hit.index] += 1;
                            }
                            if hit.ambiguous {
                                ambiguous_source[hit.index] = 1;
                                stats.ambiguous_samples += 1;
                                ambiguous_total += 1;
                            }
                            let sb = hit.index * 9;
                            let mut snx = hit.w0 * request.source_normals[sb] as f64
                                + hit.w1 * request.source_normals[sb + 3] as f64
                                + hit.w2 * request.source_normals[sb + 6] as f64;
                            let mut sny = hit.w0 * request.source_normals[sb + 1] as f64
                                + hit.w1 * request.source_normals[sb + 4] as f64
                                + hit.w2 * request.source_normals[sb + 7] as f64;
                            let mut snz = hit.w0 * request.source_normals[sb + 2] as f64
                                + hit.w1 * request.source_normals[sb + 5] as f64
                                + hit.w2 * request.source_normals[sb + 8] as f64;
                            let sl = js_hypot3(snx, sny, snz);
                            if !(sl > 1e-12) {
                                continue;
                            }
                            snx /= sl;
                            sny /= sl;
                            snz /= sl;

                            let dot_nt = rnx * raw_tx + rny * raw_ty + rnz * raw_tz;
                            let mut tx = raw_tx - rnx * dot_nt;
                            let mut ty = raw_ty - rny * dot_nt;
                            let mut tz = raw_tz - rnz * dot_nt;
                            let tl = js_hypot3(tx, ty, tz);
                            if !(tl > 1e-12) {
                                let (fbx, fby, fbz) = fallback_tangent(rnx, rny, rnz);
                                tx = fbx;
                                ty = fby;
                                tz = fbz;
                            } else {
                                tx /= tl;
                                ty /= tl;
                                tz /= tl;
                            }
                            let cx = rny * tz - rnz * ty;
                            let cy = rnz * tx - rnx * tz;
                            let cz = rnx * ty - rny * tx;
                            let handedness = cx * raw_bx + cy * raw_by + cz * raw_bz;
                            let w = if handedness < 0.0 { -1.0 } else { 1.0 };
                            let bxv = cx * w;
                            let byv = cy * w;
                            let bzv = cz * w;
                            let kx = snx * tx + sny * ty + snz * tz;
                            let ky = snx * bxv + sny * byv + snz * bzv;
                            let kz = snx * rnx + sny * rny + snz * rnz;
                            if is_different_owner && accum.hit[texel] == 1 {
                                let ax = accum.sum_x[texel] as f64;
                                let ay = accum.sum_y[texel] as f64;
                                let az = accum.sum_z[texel] as f64;
                                let al = js_hypot3(ax, ay, az);
                                let kl = js_hypot3(kx, ky, kz);
                                if al > 1e-12 && kl > 1e-12 {
                                    let dot = (ax * kx + ay * ky + az * kz) / (al * kl);
                                    if dot < 0.996 {
                                        accum.conflict[texel] = 1;
                                        continue;
                                    }
                                }
                                accum.equivalent[texel] = 1;
                            }
                            accum.sum_x[texel] = (accum.sum_x[texel] as f64 + kx) as f32;
                            accum.sum_y[texel] = (accum.sum_y[texel] as f64 + ky) as f32;
                            accum.sum_z[texel] = (accum.sum_z[texel] as f64 + kz) as f32;
                            accum.hit[texel] = 1;
                        }
                    }
                }
            }
        }

        for i in 0..texel_count {
            if accum.inside[i] == 1 {
                stats.mapped_texels += 1;
            }
            if accum.conflict[i] == 1 {
                stats.conflict_texels += 1;
            }
            if accum.equivalent[i] == 1 && accum.conflict[i] != 1 {
                stats.equivalent_overlap_texels += 1;
            }
            if accum.hit[i] == 1 {
                stats.hit_texels += 1;
                let sx = accum.sum_x[i] as f64;
                let sy = accum.sum_y[i] as f64;
                let sz = accum.sum_z[i] as f64;
                let len = js_hypot3(sx, sy, sz);
                let o = i * 4;
                if len > 1e-12 {
                    pixels[o] = encode_component(sx / len);
                    pixels[o + 1] = encode_component(sy / len);
                    pixels[o + 2] = encode_component(sz / len);
                }
                pixels[o + 3] = 255;
            }
        }
        stats.miss_texels = stats.mapped_texels - stats.hit_texels;

        if request.gutter > 0 && stats.hit_texels > 0 {
            let mut dist = vec![-1i32; texel_count];
            let mut queue = vec![0usize; texel_count];
            let mut q_head = 0usize;
            let mut q_tail = 0usize;
            for i in 0..texel_count {
                if accum.hit[i] == 1 {
                    dist[i] = 0;
                    queue[q_tail] = i;
                    q_tail += 1;
                }
            }
            let neighbours: [i32; 8] = [-1, 0, 0, -1, 1, 0, 0, 1];
            while q_head < q_tail {
                let current = queue[q_head];
                q_head += 1;
                let d = dist[current];
                if d >= request.gutter {
                    continue;
                }
                let cx = (current % width as usize) as i32;
                let cy = (current / width as usize) as i32;
                let mut n = 0;
                while n < neighbours.len() {
                    let nx = cx + neighbours[n];
                    let ny = cy + neighbours[n + 1];
                    n += 2;
                    if nx < 0 || ny < 0 || nx >= width || ny >= height {
                        continue;
                    }
                    let ni = ny as usize * width as usize + nx as usize;
                    if dist[ni] != -1 || accum.inside[ni] == 1 {
                        continue;
                    }
                    dist[ni] = d + 1;
                    let so = current * 4;
                    let to = ni * 4;
                    pixels[to] = pixels[so];
                    pixels[to + 1] = pixels[so + 1];
                    pixels[to + 2] = pixels[so + 2];
                    pixels[to + 3] = 255;
                    stats.gutter_texels += 1;
                    queue[q_tail] = ni;
                    q_tail += 1;
                }
            }
        }

        out_pages.push(PageResult {
            texture_id: page.texture_id.clone(),
            width,
            height,
            pixels,
            stats,
        });
    }

    let page_stats: Vec<PageStats> = out_pages.iter().map(|page| page.stats.clone()).collect();
    if let Some(conflicted) = page_stats.iter().find(|stats| stats.conflict_texels > 0) {
        let message = format!(
            "Normal bake receiver UVs overlap incompatibly on page \"{}\" ({} conflicting texels from different faces with disagreeing surface samples or resulting normals). Isolate the receivers or resolve the overlap",
            conflicted.texture_id, conflicted.conflict_texels
        );
        return finish(
            BakeOutcome::Err(BakeFailure {
                code: ErrorCode::Conflict,
                message,
                pages: Some(page_stats),
            }),
            counters,
        );
    }

    let mut used: u64 = 0;
    let mut used_indices: Vec<u32> = Vec::new();
    let mut ambiguous_indices: Vec<u32> = Vec::new();
    for i in 0..index.count as usize {
        if used_source[i] == 1 {
            used += 1;
            if report_usage {
                used_indices.push(i as u32);
            }
        }
        if report_usage && ambiguous_source[i] == 1 {
            ambiguous_indices.push(i as u32);
        }
    }
    let source_usage = if report_usage {
        Some(SourceUsage {
            used_indices,
            ambiguous_indices,
            first_hit_counts,
            through_counts,
        })
    } else {
        None
    };
    finish(
        BakeOutcome::Ok(BakeSuccess {
            pages: out_pages,
            source_triangles: index.count,
            source_triangles_used: used,
            degenerate_source_triangles: index.degenerate,
            ambiguous_samples: ambiguous_total,
            source_usage,
            counters: QueryCounters::default(),
        }),
        counters,
    )
}

/// Run the bake kernel with no cancellation.
pub fn bake(request: &BakeRequest) -> BakeOutcome {
    bake_with_cancel(request, || false)
}

// ---------------------------------------------------------------------------
// Packed binary frames (little-endian, versioned, bounded, no trailing bytes)
// ---------------------------------------------------------------------------

struct Reader<'a> {
    bytes: &'a [u8],
    offset: usize,
}

impl<'a> Reader<'a> {
    fn new(bytes: &'a [u8]) -> Self {
        Self { bytes, offset: 0 }
    }

    fn remaining(&self) -> usize {
        self.bytes.len().saturating_sub(self.offset)
    }

    fn take(&mut self, len: usize) -> Result<&'a [u8], String> {
        if len > self.remaining() {
            return Err(format!(
                "Normal bake packed frame is truncated (need {} bytes, {} remain)",
                len,
                self.remaining()
            ));
        }
        let slice = &self.bytes[self.offset..self.offset + len];
        self.offset += len;
        Ok(slice)
    }

    fn u8(&mut self) -> Result<u8, String> {
        Ok(self.take(1)?[0])
    }

    fn u32(&mut self) -> Result<u32, String> {
        let bytes = self.take(4)?;
        Ok(u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]))
    }

    fn i32(&mut self) -> Result<i32, String> {
        let bytes = self.take(4)?;
        Ok(i32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]))
    }

    fn u64(&mut self) -> Result<u64, String> {
        let bytes = self.take(8)?;
        Ok(u64::from_le_bytes([
            bytes[0], bytes[1], bytes[2], bytes[3], bytes[4], bytes[5], bytes[6], bytes[7],
        ]))
    }

    fn f64(&mut self) -> Result<f64, String> {
        Ok(f64::from_bits(self.u64()?))
    }

    fn string(&mut self) -> Result<String, String> {
        let len = self.u32()? as usize;
        let bytes = self.take(len)?;
        String::from_utf8(bytes.to_vec())
            .map_err(|_| "Normal bake packed frame contains invalid UTF-8".to_string())
    }

    fn f32_vec(&mut self, count: usize) -> Result<Vec<f32>, String> {
        let byte_len = count
            .checked_mul(4)
            .ok_or_else(|| "Normal bake packed frame length overflow".to_string())?;
        let bytes = self.take(byte_len)?;
        let mut out = Vec::with_capacity(count);
        for chunk in bytes.chunks_exact(4) {
            out.push(f32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]));
        }
        Ok(out)
    }

    fn finish(&self) -> Result<(), String> {
        if self.remaining() != 0 {
            return Err(format!(
                "Normal bake packed frame has {} trailing bytes",
                self.remaining()
            ));
        }
        Ok(())
    }
}

struct Writer {
    bytes: Vec<u8>,
}

impl Writer {
    fn new() -> Self {
        Self { bytes: Vec::new() }
    }

    fn u8(&mut self, value: u8) {
        self.bytes.push(value);
    }

    fn u32(&mut self, value: u32) {
        self.bytes.extend_from_slice(&value.to_le_bytes());
    }

    fn i32(&mut self, value: i32) {
        self.bytes.extend_from_slice(&value.to_le_bytes());
    }

    fn u64(&mut self, value: u64) {
        self.bytes.extend_from_slice(&value.to_le_bytes());
    }

    fn f64(&mut self, value: f64) {
        self.bytes.extend_from_slice(&value.to_bits().to_le_bytes());
    }

    fn string(&mut self, value: &str) {
        self.u32(value.len() as u32);
        self.bytes.extend_from_slice(value.as_bytes());
    }
}

/// Decode one A4 packed request frame. Validates version, bounded lengths,
/// checked arithmetic, strides/counts and rejects trailing bytes before any
/// large allocation.
fn classify_packed_error(message: String) -> (ErrorCode, String) {
    let code = if message.contains("the limit is") {
        ErrorCode::BudgetExceeded
    } else {
        ErrorCode::InvalidInput
    };
    (code, message)
}

pub fn decode_request(frame: &[u8]) -> Result<BakeRequest, (ErrorCode, String)> {
    decode_request_raw(frame).map_err(classify_packed_error)
}

fn decode_request_raw(frame: &[u8]) -> Result<BakeRequest, String> {
    let mut reader = Reader::new(frame);
    let magic = reader.take(4)?;
    if magic != REQUEST_MAGIC {
        return Err("Normal bake packed request has an unknown magic".to_string());
    }
    let version = reader.u32()?;
    if version != FRAME_VERSION {
        return Err(format!(
            "Normal bake packed request version {} is unsupported (expected {})",
            version, FRAME_VERSION
        ));
    }
    let flags = reader.u32()?;
    if flags & !1 != 0 {
        return Err("Normal bake packed request has unknown flags".to_string());
    }
    let projection_distance = reader.f64()?;
    let supersample = reader.i32()?;
    let gutter = reader.i32()?;
    let limits = BakeLimits {
        max_source_triangles: reader.u64()?,
        max_receiver_triangles: reader.u64()?,
        max_output_texels: reader.u64()?,
        max_samples: reader.u64()?,
        max_pages: reader.u64()?,
    };
    if limits.max_source_triangles == 0
        || limits.max_receiver_triangles == 0
        || limits.max_output_texels == 0
        || limits.max_samples == 0
        || limits.max_pages == 0
    {
        return Err("Normal bake packed limits must be positive".to_string());
    }
    let source_triangles = reader.u32()? as u64;
    let position_floats = reader.u64()?;
    let normal_floats = reader.u64()?;
    if position_floats != source_triangles.saturating_mul(9) {
        return Err("Normal bake source positions length must be a multiple of 9".to_string());
    }
    if normal_floats != source_triangles.saturating_mul(9) {
        return Err("Normal bake source normals must match source positions length".to_string());
    }
    if source_triangles > limits.max_source_triangles {
        return Err(format!(
            "Normal bake source has {} triangles; the limit is {}. Split the bake into smaller runs",
            source_triangles, limits.max_source_triangles
        ));
    }
    let position_floats_usize = usize::try_from(position_floats)
        .map_err(|_| "Normal bake packed source length overflow".to_string())?;
    let normal_floats_usize = usize::try_from(normal_floats)
        .map_err(|_| "Normal bake packed source length overflow".to_string())?;
    // Validate both arrays fit before allocating either.
    let source_bytes = position_floats_usize
        .checked_mul(4)
        .and_then(|v| normal_floats_usize.checked_mul(4).and_then(|w| v.checked_add(w)))
        .ok_or_else(|| "Normal bake packed source length overflow".to_string())?;
    if source_bytes > reader.remaining() {
        return Err(format!(
            "Normal bake packed frame is truncated (need {} source bytes, {} remain)",
            source_bytes,
            reader.remaining()
        ));
    }
    let source_positions = reader.f32_vec(position_floats_usize)?;
    let source_normals = reader.f32_vec(normal_floats_usize)?;
    let page_count = reader.u32()? as u64;
    if page_count == 0 {
        return Err("Normal bake needs at least one receiver page".to_string());
    }
    if page_count > limits.max_pages {
        return Err(format!(
            "Normal bake spans {} pages; the limit is {}",
            page_count, limits.max_pages
        ));
    }
    let mut pages = Vec::with_capacity(page_count as usize);
    let mut total_texels: u64 = 0;
    let mut total_receivers: u64 = 0;
    for _ in 0..page_count {
        let texture_id = reader.string()?;
        if texture_id.is_empty() {
            return Err("Normal bake page is missing its texture id".to_string());
        }
        let width = reader.i32()?;
        let height = reader.i32()?;
        if width < 1 || height < 1 {
            return Err(format!(
                "Normal bake page \"{}\" has invalid dimensions {}x{}",
                texture_id, width, height
            ));
        }
        let triangle_count = reader.u32()? as u64;
        let triangle_floats = reader.u64()?;
        if triangle_floats != triangle_count.saturating_mul(RECEIVER_STRIDE as u64) {
            return Err(format!(
                "Normal bake page \"{}\" receiver triangles are malformed",
                texture_id
            ));
        }
        total_texels = total_texels
            .checked_add((width as u64).checked_mul(height as u64).ok_or_else(|| {
                "Normal bake packed page texel count overflow".to_string()
            })?)
            .ok_or_else(|| "Normal bake packed page texel count overflow".to_string())?;
        if total_texels > limits.max_output_texels {
            return Err(format!(
                "Normal bake output is {} texels; the limit is {}. Split the bake into smaller runs",
                total_texels, limits.max_output_texels
            ));
        }
        total_receivers = total_receivers
            .checked_add(triangle_count)
            .ok_or_else(|| "Normal bake packed receiver count overflow".to_string())?;
        if total_receivers > limits.max_receiver_triangles {
            return Err(format!(
                "Normal bake has {} receiver triangles; the limit is {}",
                total_receivers, limits.max_receiver_triangles
            ));
        }
        let float_count = usize::try_from(triangle_floats)
            .map_err(|_| "Normal bake packed receiver length overflow".to_string())?;
        let byte_len = float_count
            .checked_mul(4)
            .ok_or_else(|| "Normal bake packed receiver length overflow".to_string())?;
        if byte_len > reader.remaining() {
            return Err(format!(
                "Normal bake packed page \"{}\" is truncated (need {} bytes, {} remain)",
                texture_id,
                byte_len,
                reader.remaining()
            ));
        }
        let triangles = reader.f32_vec(float_count)?;
        pages.push(PageRequest {
            texture_id,
            width,
            height,
            triangles,
        });
    }
    reader.finish()?;
    Ok(BakeRequest {
        projection_distance,
        supersample,
        gutter,
        source_positions,
        source_normals,
        pages,
        report_source_usage: flags & 1 != 0,
        limits,
    })
}

/// Encode one A4 packed request frame (matching `packNormalBakeRequest` in TS).
pub fn encode_request(request: &BakeRequest) -> Vec<u8> {
    let mut writer = Writer::new();
    writer.bytes.extend_from_slice(REQUEST_MAGIC);
    writer.u32(FRAME_VERSION);
    writer.u32(if request.report_source_usage { 1 } else { 0 });
    writer.f64(request.projection_distance);
    writer.i32(request.supersample);
    writer.i32(request.gutter);
    writer.u64(request.limits.max_source_triangles);
    writer.u64(request.limits.max_receiver_triangles);
    writer.u64(request.limits.max_output_texels);
    writer.u64(request.limits.max_samples);
    writer.u64(request.limits.max_pages);
    let source_triangles = (request.source_positions.len() / 9) as u32;
    writer.u32(source_triangles);
    writer.u64(request.source_positions.len() as u64);
    writer.u64(request.source_normals.len() as u64);
    for value in &request.source_positions {
        writer.bytes.extend_from_slice(&value.to_le_bytes());
    }
    for value in &request.source_normals {
        writer.bytes.extend_from_slice(&value.to_le_bytes());
    }
    writer.u32(request.pages.len() as u32);
    for page in &request.pages {
        writer.string(&page.texture_id);
        writer.i32(page.width);
        writer.i32(page.height);
        writer.u32((page.triangles.len() / RECEIVER_STRIDE) as u32);
        writer.u64(page.triangles.len() as u64);
        for value in &page.triangles {
            writer.bytes.extend_from_slice(&value.to_le_bytes());
        }
    }
    writer.bytes
}

fn write_page_stats(writer: &mut Writer, stats: &PageStats) {
    writer.string(&stats.texture_id);
    writer.i32(stats.width);
    writer.i32(stats.height);
    writer.u64(stats.receiver_triangles);
    writer.u64(stats.degenerate_receiver_triangles);
    writer.u64(stats.mapped_texels);
    writer.u64(stats.hit_texels);
    writer.u64(stats.miss_texels);
    writer.u64(stats.gutter_texels);
    writer.u64(stats.conflict_texels);
    writer.u64(stats.equivalent_overlap_texels);
    writer.u64(stats.ambiguous_samples);
    writer.u64(stats.samples);
}

fn read_page_stats(reader: &mut Reader<'_>) -> Result<PageStats, String> {
    Ok(PageStats {
        texture_id: reader.string()?,
        width: reader.i32()?,
        height: reader.i32()?,
        receiver_triangles: reader.u64()?,
        degenerate_receiver_triangles: reader.u64()?,
        mapped_texels: reader.u64()?,
        hit_texels: reader.u64()?,
        miss_texels: reader.u64()?,
        gutter_texels: reader.u64()?,
        conflict_texels: reader.u64()?,
        equivalent_overlap_texels: reader.u64()?,
        ambiguous_samples: reader.u64()?,
        samples: reader.u64()?,
    })
}

pub fn encode_response(outcome: &BakeOutcome) -> Vec<u8> {
    let mut writer = Writer::new();
    writer.bytes.extend_from_slice(RESPONSE_MAGIC);
    writer.u32(FRAME_VERSION);
    match outcome {
        BakeOutcome::Ok(success) => {
            writer.u8(1);
            writer.u64(success.source_triangles);
            writer.u64(success.source_triangles_used);
            writer.u64(success.degenerate_source_triangles);
            writer.u64(success.ambiguous_samples);
            writer.u32(success.pages.len() as u32);
            for page in &success.pages {
                writer.string(&page.texture_id);
                writer.i32(page.width);
                writer.i32(page.height);
                writer.u64(page.pixels.len() as u64);
                writer.bytes.extend_from_slice(&page.pixels);
                write_page_stats(&mut writer, &page.stats);
            }
            match &success.source_usage {
                Some(usage) => {
                    writer.u8(1);
                    writer.u32(usage.used_indices.len() as u32);
                    for value in &usage.used_indices {
                        writer.u32(*value);
                    }
                    writer.u32(usage.ambiguous_indices.len() as u32);
                    for value in &usage.ambiguous_indices {
                        writer.u32(*value);
                    }
                    writer.u32(usage.first_hit_counts.len() as u32);
                    for value in &usage.first_hit_counts {
                        writer.u32(*value);
                    }
                    writer.u32(usage.through_counts.len() as u32);
                    for value in &usage.through_counts {
                        writer.u32(*value);
                    }
                }
                None => writer.u8(0),
            }
        }
        BakeOutcome::Err(failure) => {
            writer.u8(0);
            writer.string(failure.code.as_str());
            writer.string(&failure.message);
            match &failure.pages {
                Some(pages) => {
                    writer.u8(1);
                    writer.u32(pages.len() as u32);
                    for stats in pages {
                        write_page_stats(&mut writer, stats);
                    }
                }
                None => writer.u8(0),
            }
        }
    }
    writer.bytes
}

pub fn decode_response(frame: &[u8]) -> Result<BakeOutcome, String> {
    let mut reader = Reader::new(frame);
    let magic = reader.take(4)?;
    if magic != RESPONSE_MAGIC {
        return Err("Normal bake packed response has an unknown magic".to_string());
    }
    let version = reader.u32()?;
    if version != FRAME_VERSION {
        return Err(format!(
            "Normal bake packed response version {} is unsupported (expected {})",
            version, FRAME_VERSION
        ));
    }
    let ok = reader.u8()?;
    let outcome = match ok {
        1 => {
            let source_triangles = reader.u64()?;
            let source_triangles_used = reader.u64()?;
            let degenerate_source_triangles = reader.u64()?;
            let ambiguous_samples = reader.u64()?;
            let page_count = reader.u32()? as usize;
            let mut pages = Vec::with_capacity(page_count);
            for _ in 0..page_count {
                let texture_id = reader.string()?;
                let width = reader.i32()?;
                let height = reader.i32()?;
                let pixel_bytes = reader.u64()?;
                let expected = (width as u64)
                    .checked_mul(height as u64)
                    .and_then(|v| v.checked_mul(4))
                    .ok_or_else(|| "Normal bake packed response pixel size overflow".to_string())?;
                if pixel_bytes != expected {
                    return Err(
                        "Normal bake packed response pixel length does not match dimensions"
                            .to_string(),
                    );
                }
                let pixels = reader.take(pixel_bytes as usize)?.to_vec();
                let stats = read_page_stats(&mut reader)?;
                if stats.texture_id != texture_id
                    || stats.width != width
                    || stats.height != height
                {
                    return Err("Normal bake packed response page metadata mismatch".to_string());
                }
                pages.push(PageResult {
                    texture_id,
                    width,
                    height,
                    pixels,
                    stats,
                });
            }
            let has_usage = reader.u8()?;
            let source_usage = if has_usage == 1 {
                let used_len = reader.u32()? as usize;
                let mut used_indices = Vec::with_capacity(used_len);
                for _ in 0..used_len {
                    used_indices.push(reader.u32()?);
                }
                let ambiguous_len = reader.u32()? as usize;
                let mut ambiguous_indices = Vec::with_capacity(ambiguous_len);
                for _ in 0..ambiguous_len {
                    ambiguous_indices.push(reader.u32()?);
                }
                let first_len = reader.u32()? as usize;
                let mut first_hit_counts = Vec::with_capacity(first_len);
                for _ in 0..first_len {
                    first_hit_counts.push(reader.u32()?);
                }
                let through_len = reader.u32()? as usize;
                let mut through_counts = Vec::with_capacity(through_len);
                for _ in 0..through_len {
                    through_counts.push(reader.u32()?);
                }
                Some(SourceUsage {
                    used_indices,
                    ambiguous_indices,
                    first_hit_counts,
                    through_counts,
                })
            } else if has_usage == 0 {
                None
            } else {
                return Err("Normal bake packed response has invalid usage flag".to_string());
            };
            BakeOutcome::Ok(BakeSuccess {
                pages,
                source_triangles,
                source_triangles_used,
                degenerate_source_triangles,
                ambiguous_samples,
                source_usage,
                counters: QueryCounters::default(),
            })
        }
        0 => {
            let code_text = reader.string()?;
            let code = ErrorCode::from_str(&code_text).ok_or_else(|| {
                format!("Normal bake packed response has unknown error code \"{code_text}\"")
            })?;
            let message = reader.string()?;
            let has_pages = reader.u8()?;
            let pages = if has_pages == 1 {
                let count = reader.u32()? as usize;
                let mut pages = Vec::with_capacity(count);
                for _ in 0..count {
                    pages.push(read_page_stats(&mut reader)?);
                }
                Some(pages)
            } else if has_pages == 0 {
                None
            } else {
                return Err("Normal bake packed response has invalid pages flag".to_string());
            };
            BakeOutcome::Err(BakeFailure {
                code,
                message,
                pages,
            })
        }
        _ => return Err("Normal bake packed response has invalid status byte".to_string()),
    };
    reader.finish()?;
    Ok(outcome)
}

/// Decode a packed request, run the pure bake function, and encode the
/// packed response. Malformed frames become a typed `invalid-input` failure.
pub fn bake_packed(frame: &[u8]) -> Vec<u8> {
    let outcome = match decode_request(frame) {
        Ok(request) => bake(&request),
        Err((code, message)) => BakeOutcome::Err(BakeFailure {
            code,
            message,
            pages: None,
        }),
    };
    encode_response(&outcome)
}

// ---------------------------------------------------------------------------
// Native desktop job frames (little-endian, versioned, bounded, no trailing)
// ---------------------------------------------------------------------------
//
// The A11 `LPBN`/`LPBR` request/response frames carry the pure A4 job. The
// desktop executor wraps them in one bounded job frame so cancellation,
// per-window request ownership and stale-result rejection travel with the
// raw binary request:
//
//   request:  magic "LPBJ" | version u32 | operation u32 | flags u32 |
//             job_id u64 | payload_len u64 | payload
//   response: magic "LPRJ" | version u32 | operation u32 | status u32 |
//             job_id u64 | kernel_nanos u64 | payload_len u64 | payload
//
// operation 1 = bake (payload = LPBN), operation 2 = cancel (payload empty).
// response status 0 = completed (payload = LPBR), 1 = cancelled (empty),
// 2 = rejected protocol message (UTF-8). Every length is checked against the
// remaining frame and the bounded maximum before any payload allocation;
// unknown versions, operations, flags, zero job ids, overflow, truncated
// frames and trailing bytes are rejected.

pub const JOB_FRAME_VERSION: u32 = 1;
pub const JOB_REQUEST_MAGIC: &[u8; 4] = b"LPBJ";
pub const JOB_RESPONSE_MAGIC: &[u8; 4] = b"LPRJ";
pub const JOB_OPERATION_BAKE: u32 = 1;
pub const JOB_OPERATION_CANCEL: u32 = 2;
/// Upper bound for one native job frame (request or response, including the
/// 40-byte header and inner packed payload). The largest planned ridge 1024
/// response is ~4.2 MB of pixels plus metadata; 64 MiB leaves substantial
/// headroom for multi-page jobs while bounding a hostile length field.
pub const MAX_JOB_FRAME_BYTES: usize = 64 * 1024 * 1024;
const JOB_REQUEST_HEADER_BYTES: usize = 32;
const JOB_RESPONSE_HEADER_BYTES: usize = 40;
const MAX_REJECT_MESSAGE_BYTES: usize = 4096;

#[derive(Debug, Clone, PartialEq)]
pub enum JobResponse {
    Completed(BakeOutcome),
    Cancelled,
    Rejected(String),
}

fn job_error(message: impl Into<String>) -> (ErrorCode, String) {
    (ErrorCode::InvalidInput, message.into())
}

fn decode_job_header<'a>(
    frame: &'a [u8],
    magic: &[u8; 4],
    expected_operation: Option<u32>,
) -> Result<(u32, u64, u64, &'a [u8]), (ErrorCode, String)> {
    if frame.len() > MAX_JOB_FRAME_BYTES {
        return Err(job_error(format!(
            "Normal bake job frame is {} bytes; the limit is {}",
            frame.len(),
            MAX_JOB_FRAME_BYTES
        )));
    }
    let mut reader = Reader::new(frame);
    let got_magic = reader
        .take(4)
        .map_err(|_| job_error("Normal bake job frame is truncated (missing magic)"))?;
    if got_magic != magic {
        return Err(job_error("Normal bake job frame has an unknown magic"));
    }
    let version = reader.u32().map_err(job_error)?;
    if version != JOB_FRAME_VERSION {
        return Err(job_error(format!(
            "Normal bake job frame version {} is unsupported (expected {})",
            version, JOB_FRAME_VERSION
        )));
    }
    let operation = reader.u32().map_err(job_error)?;
    if operation != JOB_OPERATION_BAKE && operation != JOB_OPERATION_CANCEL {
        return Err(job_error(format!(
            "Normal bake job frame operation {} is unsupported",
            operation
        )));
    }
    if let Some(expected) = expected_operation {
        if operation != expected {
            return Err(job_error(format!(
                "Normal bake job frame operation {} is unsupported for this command",
                operation
            )));
        }
    }
    let flags = reader.u32().map_err(job_error)?;
    if flags != 0 {
        return Err(job_error("Normal bake job frame has unknown flags"));
    }
    let job_id = reader.u64().map_err(job_error)?;
    if job_id == 0 {
        return Err(job_error("Normal bake job frame requires a nonzero job id"));
    }
    let payload_len_u64 = reader.u64().map_err(job_error)?;
    let payload_len = usize::try_from(payload_len_u64)
        .map_err(|_| job_error("Normal bake job frame length overflow"))?;
    if payload_len > MAX_JOB_FRAME_BYTES {
        return Err(job_error(format!(
            "Normal bake job frame payload is {} bytes; the limit is {}",
            payload_len, MAX_JOB_FRAME_BYTES
        )));
    }
    let remaining = reader.remaining();
    if payload_len > remaining {
        return Err(job_error(format!(
            "Normal bake job frame payload is truncated (need {} bytes, {} remain)",
            payload_len, remaining
        )));
    }
    if payload_len < remaining {
        return Err(job_error(format!(
            "Normal bake job frame has {} trailing bytes",
            remaining - payload_len
        )));
    }
    let payload = reader.take(payload_len).map_err(job_error)?;
    reader.finish().map_err(job_error)?;
    Ok((operation, job_id, payload_len_u64, payload))
}

/// Best-effort job id for a malformed request frame so a rejected response
/// still carries the caller's correlation token when the fixed header was
/// readable.
pub fn peek_job_id(frame: &[u8]) -> Option<u64> {
    if frame.len() < JOB_REQUEST_HEADER_BYTES || frame.len() > MAX_JOB_FRAME_BYTES {
        return None;
    }
    if &frame[0..4] != JOB_REQUEST_MAGIC {
        return None;
    }
    let version = u32::from_le_bytes([frame[4], frame[5], frame[6], frame[7]]);
    if version != JOB_FRAME_VERSION {
        return None;
    }
    let operation = u32::from_le_bytes([frame[8], frame[9], frame[10], frame[11]]);
    if operation != JOB_OPERATION_BAKE && operation != JOB_OPERATION_CANCEL {
        return None;
    }
    let job_id = u64::from_le_bytes([
        frame[16], frame[17], frame[18], frame[19], frame[20], frame[21], frame[22], frame[23],
    ]);
    (job_id != 0).then_some(job_id)
}

/// Decode one bounded native bake job request. Outer frame checks run before
/// the inner `LPBN` decode; both reject lengths, overflow, stride/count
/// mismatches, unknown versions and trailing bytes before allocating payload
/// buffers.
pub fn decode_job_request(frame: &[u8]) -> Result<(u64, BakeRequest), (ErrorCode, String)> {
    let (_, job_id, _, payload) = decode_job_header(frame, JOB_REQUEST_MAGIC, Some(JOB_OPERATION_BAKE))?;
    let request = decode_request(payload)?;
    Ok((job_id, request))
}

/// Decode one bounded native cancel frame (operation 2, empty payload).
pub fn decode_job_cancel(frame: &[u8]) -> Result<u64, (ErrorCode, String)> {
    let (_, job_id, payload_len, _) =
        decode_job_header(frame, JOB_REQUEST_MAGIC, Some(JOB_OPERATION_CANCEL))?;
    if payload_len != 0 {
        return Err(job_error("Normal bake cancel job frame must not carry a payload"));
    }
    Ok(job_id)
}

pub fn encode_job_request(job_id: u64, request: &BakeRequest) -> Vec<u8> {
    let payload = encode_request(request);
    let mut bytes = Vec::with_capacity(JOB_REQUEST_HEADER_BYTES + payload.len());
    bytes.extend_from_slice(JOB_REQUEST_MAGIC);
    bytes.extend_from_slice(&JOB_FRAME_VERSION.to_le_bytes());
    bytes.extend_from_slice(&JOB_OPERATION_BAKE.to_le_bytes());
    bytes.extend_from_slice(&0u32.to_le_bytes());
    bytes.extend_from_slice(&job_id.to_le_bytes());
    bytes.extend_from_slice(&(payload.len() as u64).to_le_bytes());
    bytes.extend_from_slice(&payload);
    bytes
}

pub fn encode_job_cancel(job_id: u64) -> Vec<u8> {
    let mut bytes = Vec::with_capacity(JOB_REQUEST_HEADER_BYTES);
    bytes.extend_from_slice(JOB_REQUEST_MAGIC);
    bytes.extend_from_slice(&JOB_FRAME_VERSION.to_le_bytes());
    bytes.extend_from_slice(&JOB_OPERATION_CANCEL.to_le_bytes());
    bytes.extend_from_slice(&0u32.to_le_bytes());
    bytes.extend_from_slice(&job_id.to_le_bytes());
    bytes.extend_from_slice(&0u64.to_le_bytes());
    bytes
}

/// Encode one job response with a zero kernel duration (golden/deterministic
/// use). The Tauri executor uses `encode_job_response_with_nanos`.
pub fn encode_job_response(job_id: u64, response: &JobResponse) -> Vec<u8> {
    encode_job_response_with_nanos(job_id, response, 0)
}

pub fn encode_job_response_with_nanos(
    job_id: u64,
    response: &JobResponse,
    kernel_nanos: u64,
) -> Vec<u8> {
    let (status, payload): (u32, Vec<u8>) = match response {
        JobResponse::Completed(outcome) => (0, encode_response(outcome)),
        JobResponse::Cancelled => (1, Vec::new()),
        JobResponse::Rejected(message) => {
            let truncated = if message.len() > MAX_REJECT_MESSAGE_BYTES {
                let mut end = MAX_REJECT_MESSAGE_BYTES;
                while !message.is_char_boundary(end) {
                    end -= 1;
                }
                &message[..end]
            } else {
                message.as_str()
            };
            (2, truncated.as_bytes().to_vec())
        }
    };
    let mut bytes = Vec::with_capacity(JOB_RESPONSE_HEADER_BYTES + payload.len());
    bytes.extend_from_slice(JOB_RESPONSE_MAGIC);
    bytes.extend_from_slice(&JOB_FRAME_VERSION.to_le_bytes());
    bytes.extend_from_slice(&JOB_OPERATION_BAKE.to_le_bytes());
    bytes.extend_from_slice(&status.to_le_bytes());
    bytes.extend_from_slice(&job_id.to_le_bytes());
    bytes.extend_from_slice(&kernel_nanos.to_le_bytes());
    bytes.extend_from_slice(&(payload.len() as u64).to_le_bytes());
    bytes.extend_from_slice(&payload);
    bytes
}

/// Decode and strictly validate one native job response frame.
pub fn decode_job_response(frame: &[u8]) -> Result<(u64, u64, JobResponse), String> {
    if frame.len() > MAX_JOB_FRAME_BYTES {
        return Err(format!(
            "Normal bake job response is {} bytes; the limit is {}",
            frame.len(),
            MAX_JOB_FRAME_BYTES
        ));
    }
    let mut reader = Reader::new(frame);
    let magic = reader.take(4)?;
    if magic != JOB_RESPONSE_MAGIC {
        return Err("Normal bake job response has an unknown magic".to_string());
    }
    let version = reader.u32()?;
    if version != JOB_FRAME_VERSION {
        return Err(format!(
            "Normal bake job response version {} is unsupported (expected {})",
            version, JOB_FRAME_VERSION
        ));
    }
    let operation = reader.u32()?;
    if operation != JOB_OPERATION_BAKE {
        return Err(format!(
            "Normal bake job response operation {} is unsupported",
            operation
        ));
    }
    let status = reader.u32()?;
    let job_id = reader.u64()?;
    let kernel_nanos = reader.u64()?;
    let payload_len_u64 = reader.u64()?;
    let payload_len = usize::try_from(payload_len_u64)
        .map_err(|_| "Normal bake job response length overflow".to_string())?;
    if payload_len > MAX_JOB_FRAME_BYTES {
        return Err(format!(
            "Normal bake job response payload is {} bytes; the limit is {}",
            payload_len, MAX_JOB_FRAME_BYTES
        ));
    }
    let remaining = reader.remaining();
    if payload_len > remaining {
        return Err(format!(
            "Normal bake job response payload is truncated (need {} bytes, {} remain)",
            payload_len, remaining
        ));
    }
    if payload_len < remaining {
        return Err(format!(
            "Normal bake job response has {} trailing bytes",
            remaining - payload_len
        ));
    }
    let payload = reader.take(payload_len)?;
    reader.finish()?;
    let response = match status {
        0 => JobResponse::Completed(decode_response(payload)?),
        1 => {
            if payload_len != 0 {
                return Err("Normal bake cancelled job response must not carry a payload".to_string());
            }
            JobResponse::Cancelled
        }
        2 => {
            if payload_len == 0 || payload_len > MAX_REJECT_MESSAGE_BYTES {
                return Err("Normal bake rejected job response message length is invalid".to_string());
            }
            let message = String::from_utf8(payload.to_vec())
                .map_err(|_| "Normal bake job response contains invalid UTF-8".to_string())?;
            JobResponse::Rejected(message)
        }
        other => {
            return Err(format!(
                "Normal bake job response has invalid status {}",
                other
            ))
        }
    };
    Ok((job_id, kernel_nanos, response))
}
