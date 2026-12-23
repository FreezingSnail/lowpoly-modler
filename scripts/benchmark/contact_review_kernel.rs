// Bounded benchmark-only triangle contact kernel.
// Compile native: rustc -O scripts/benchmark/contact_review_kernel.rs -o /tmp/contact-review-rust
// Compile Wasm: rustc -O --target wasm32-unknown-unknown --crate-type cdylib scripts/benchmark/contact_review_kernel.rs -o /tmp/contact-review.wasm

const EPS: f64 = 1e-7;

#[derive(Clone, Copy)]
struct V {
    x: f64,
    y: f64,
    z: f64,
}
impl V {
    fn sub(self, b: V) -> V {
        V {
            x: self.x - b.x,
            y: self.y - b.y,
            z: self.z - b.z,
        }
    }
    fn add(self, b: V) -> V {
        V {
            x: self.x + b.x,
            y: self.y + b.y,
            z: self.z + b.z,
        }
    }
    fn mul(self, s: f64) -> V {
        V {
            x: self.x * s,
            y: self.y * s,
            z: self.z * s,
        }
    }
    fn dot(self, b: V) -> f64 {
        self.x * b.x + self.y * b.y + self.z * b.z
    }
    fn cross(self, b: V) -> V {
        V {
            x: self.y * b.z - self.z * b.y,
            y: self.z * b.x - self.x * b.z,
            z: self.x * b.y - self.y * b.x,
        }
    }
    fn len2(self) -> f64 {
        self.dot(self)
    }
}

#[derive(Clone, Copy)]
struct Tri {
    a: V,
    b: V,
    c: V,
}
fn read_v(data: &[f64], at: usize) -> V {
    V {
        x: data[at],
        y: data[at + 1],
        z: data[at + 2],
    }
}
fn tri(data: &[f64], at: usize) -> Tri {
    Tri {
        a: read_v(data, at),
        b: read_v(data, at + 3),
        c: read_v(data, at + 6),
    }
}
fn edges(t: Tri) -> [V; 3] {
    [t.b.sub(t.a), t.c.sub(t.b), t.a.sub(t.c)]
}

fn separated(axis: V, a: Tri, b: Tri) -> bool {
    if axis.len2() <= EPS * EPS {
        return false;
    }
    let ap = [a.a.dot(axis), a.b.dot(axis), a.c.dot(axis)];
    let bp = [b.a.dot(axis), b.b.dot(axis), b.c.dot(axis)];
    let amin = ap[0].min(ap[1]).min(ap[2]);
    let amax = ap[0].max(ap[1]).max(ap[2]);
    let bmin = bp[0].min(bp[1]).min(bp[2]);
    let bmax = bp[0].max(bp[1]).max(bp[2]);
    amax < bmin - EPS || bmax < amin - EPS
}

fn intersects(a: Tri, b: Tri) -> bool {
    let ae = edges(a);
    let be = edges(b);
    let an = ae[0].cross(ae[1]);
    let bn = be[0].cross(be[1]);
    if an.len2() <= EPS * EPS || bn.len2() <= EPS * EPS {
        return false;
    }
    if separated(an, a, b) || separated(bn, a, b) {
        return false;
    }
    for x in ae {
        for y in be {
            if separated(x.cross(y), a, b) {
                return false;
            }
        }
    }
    true
}

fn triangle_bounds_distance_sq(a: Tri, b: Tri) -> f64 {
    let av = [a.a, a.b, a.c];
    let bv = [b.a, b.b, b.c];
    let amin = [
        av[0].x.min(av[1].x).min(av[2].x),
        av[0].y.min(av[1].y).min(av[2].y),
        av[0].z.min(av[1].z).min(av[2].z),
    ];
    let amax = [
        av[0].x.max(av[1].x).max(av[2].x),
        av[0].y.max(av[1].y).max(av[2].y),
        av[0].z.max(av[1].z).max(av[2].z),
    ];
    let bmin = [
        bv[0].x.min(bv[1].x).min(bv[2].x),
        bv[0].y.min(bv[1].y).min(bv[2].y),
        bv[0].z.min(bv[1].z).min(bv[2].z),
    ];
    let bmax = [
        bv[0].x.max(bv[1].x).max(bv[2].x),
        bv[0].y.max(bv[1].y).max(bv[2].y),
        bv[0].z.max(bv[1].z).max(bv[2].z),
    ];
    let mut sum = 0.0;
    for i in 0..3 {
        let d = 0.0_f64.max(amin[i] - bmax[i]).max(bmin[i] - amax[i]);
        sum += d * d;
    }
    sum
}

fn point_triangle_sq(p: V, t: Tri) -> f64 {
    let ab = t.b.sub(t.a);
    let ac = t.c.sub(t.a);
    let ap = p.sub(t.a);
    let d1 = ab.dot(ap);
    let d2 = ac.dot(ap);
    if d1 <= 0.0 && d2 <= 0.0 {
        return ap.len2();
    }
    let bp = p.sub(t.b);
    let d3 = ab.dot(bp);
    let d4 = ac.dot(bp);
    if d3 >= 0.0 && d4 <= d3 {
        return bp.len2();
    }
    let vc = d1 * d4 - d3 * d2;
    if vc <= 0.0 && d1 >= 0.0 && d3 <= 0.0 {
        let v = d1 / (d1 - d3);
        return p.sub(t.a.add(ab.mul(v))).len2();
    }
    let cp = p.sub(t.c);
    let d5 = ab.dot(cp);
    let d6 = ac.dot(cp);
    if d6 >= 0.0 && d5 <= d6 {
        return cp.len2();
    }
    let vb = d5 * d2 - d1 * d6;
    if vb <= 0.0 && d2 >= 0.0 && d6 <= 0.0 {
        let w = d2 / (d2 - d6);
        return p.sub(t.a.add(ac.mul(w))).len2();
    }
    let va = d3 * d6 - d5 * d4;
    if va <= 0.0 && d4 - d3 >= 0.0 && d5 - d6 >= 0.0 {
        let w = (d4 - d3) / (d4 - d3 + d5 - d6);
        return p.sub(t.b.add(t.c.sub(t.b).mul(w))).len2();
    }
    let denom = 1.0 / (va + vb + vc);
    let v = vb * denom;
    let w = vc * denom;
    p.sub(t.a.add(ab.mul(v)).add(ac.mul(w))).len2()
}

fn segment_segment_sq(p1: V, q1: V, p2: V, q2: V) -> f64 {
    let d1 = q1.sub(p1);
    let d2 = q2.sub(p2);
    let r = p1.sub(p2);
    let a = d1.dot(d1);
    let e = d2.dot(d2);
    let f = d2.dot(r);
    let (mut s, mut t);
    if a <= EPS && e <= EPS {
        s = 0.0;
        t = 0.0;
    } else if a <= EPS {
        s = 0.0;
        t = (f / e).clamp(0.0, 1.0);
    } else {
        let c = d1.dot(r);
        if e <= EPS {
            t = 0.0;
            s = (-c / a).clamp(0.0, 1.0);
        } else {
            let b = d1.dot(d2);
            let den = a * e - b * b;
            s = if den != 0.0 {
                ((b * f - c * e) / den).clamp(0.0, 1.0)
            } else {
                0.0
            };
            t = (b * s + f) / e;
            if t < 0.0 {
                t = 0.0;
                s = (-c / a).clamp(0.0, 1.0);
            } else if t > 1.0 {
                t = 1.0;
                s = ((b - c) / a).clamp(0.0, 1.0);
            }
        }
    }
    p1.add(d1.mul(s)).sub(p2.add(d2.mul(t))).len2()
}

fn distance_sq(a: Tri, b: Tri) -> f64 {
    if intersects(a, b) {
        return 0.0;
    }
    let mut best = f64::INFINITY;
    for p in [a.a, a.b, a.c] {
        best = best.min(point_triangle_sq(p, b));
    }
    for p in [b.a, b.b, b.c] {
        best = best.min(point_triangle_sq(p, a));
    }
    for (i, j) in [(a.a, a.b), (a.b, a.c), (a.c, a.a)] {
        for (k, l) in [(b.a, b.b), (b.b, b.c), (b.c, b.a)] {
            best = best.min(segment_segment_sq(i, j, k, l));
        }
    }
    best
}

fn process(data: &[f64], out: &mut [f64]) -> usize {
    let frame_count = data[0] as usize;
    let mut cursor = 2usize;
    let mut out_at = 1usize;
    let mut budget = data[1] as usize;
    let mut partial = false;
    for _ in 0..frame_count {
        let object_count = data[cursor] as usize;
        cursor += 1;
        let mut objects: Vec<Vec<Tri>> = Vec::with_capacity(object_count);
        for _ in 0..object_count {
            let count = data[cursor] as usize;
            cursor += 1;
            let mut tris = Vec::with_capacity(count);
            for _ in 0..count {
                tris.push(tri(data, cursor));
                cursor += 9;
            }
            objects.push(tris);
        }
        let pair_count = data[cursor] as usize;
        cursor += 1;
        for _ in 0..pair_count {
            let ai = data[cursor] as usize;
            let bi = data[cursor + 1] as usize;
            let tolerance = data[cursor + 2];
            cursor += 3;
            let mut hit = false;
            let mut min_sq = f64::INFINITY;
            'pairs: for a in &objects[ai] {
                for b in &objects[bi] {
                    if budget == 0 {
                        partial = true;
                        break 'pairs;
                    }
                    budget -= 1;
                    let lower = triangle_bounds_distance_sq(*a, *b);
                    if lower > min_sq && (min_sq > 0.0 || lower > 0.0) {
                        continue;
                    }
                    let sq = distance_sq(*a, *b);
                    if sq <= EPS * EPS {
                        hit = true;
                        min_sq = 0.0;
                        break 'pairs;
                    }
                    min_sq = min_sq.min(sq);
                }
            }
            out[out_at] = if hit { 1.0 } else { 0.0 };
            out[out_at + 1] = if tolerance > 0.0 && min_sq <= tolerance * tolerance {
                1.0
            } else {
                0.0
            };
            out_at += 2;
            if partial || budget == 0 {
                partial = true;
                break;
            }
        }
        if partial {
            break;
        }
    }
    out[0] = if partial { 1.0 } else { 0.0 };
    out_at
}

#[cfg(target_arch = "wasm32")]
#[no_mangle]
pub extern "C" fn alloc_f64(len: usize) -> *mut f64 {
    let mut data = vec![0.0_f64; len];
    let ptr = data.as_mut_ptr();
    std::mem::forget(data);
    ptr
}
#[cfg(target_arch = "wasm32")]
#[no_mangle]
pub unsafe extern "C" fn free_f64(ptr: *mut f64, len: usize) {
    drop(Vec::from_raw_parts(ptr, len, len));
}
#[cfg(target_arch = "wasm32")]
#[no_mangle]
pub unsafe extern "C" fn run_job(input: *const f64, len: usize, output: *mut f64) -> usize {
    process(
        std::slice::from_raw_parts(input, len),
        std::slice::from_raw_parts_mut(output, len),
    )
}

#[cfg(not(target_arch = "wasm32"))]
fn main() {
    use std::convert::TryInto;
    use std::io::{Read, Write};
    let stdin = std::io::stdin();
    let stdout = std::io::stdout();
    let mut input = stdin.lock();
    let mut output = stdout.lock();
    output.write_all(&0x4d_52_44_31_u32.to_le_bytes()).unwrap();
    output.flush().unwrap();
    loop {
        let mut size = [0u8; 4];
        match input.read_exact(&mut size) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::UnexpectedEof => break,
            Err(error) => panic!("input size read: {error}"),
        }
        let byte_count = u32::from_le_bytes(size) as usize;
        let mut bytes = vec![0u8; byte_count];
        input.read_exact(&mut bytes).unwrap();
        let data: Vec<f64> = bytes
            .chunks_exact(8)
            .map(|chunk| f64::from_le_bytes(chunk.try_into().unwrap()))
            .collect();
        let mut result = vec![0.0; data.len()];
        let written = process(&data, &mut result);
        output.write_all(&(written as u32).to_le_bytes()).unwrap();
        for value in &result[..written] {
            output.write_all(&value.to_le_bytes()).unwrap();
        }
        output.flush().unwrap();
    }
}
