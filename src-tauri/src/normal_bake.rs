//! Native normal-bake executor (lowpoly-modler-a8h.12, promoted on desktop
//! by a8h.13).
//!
//! Compiled by the default `normal-bake-native` Cargo feature so packaged
//! desktop builds register the off-thread bake command. One bounded,
//! versioned `LPBJ`/`LPRJ` job frame travels as a raw Tauri request body (A9
//! convention). The pure `modler-normal-bake` crate validates the frame and
//! runs the bake off the async event loop with cancellation polled between
//! receiver rows.
//!
//! Ownership is per window label plus nonzero job id. A cancellation from a
//! different window cannot reach another window's job, duplicate active ids in
//! one window are rejected, window teardown cancels and removes that window's
//! jobs, and every terminal path removes the registry entry. A late result
//! whose lease was cancelled, torn down or replaced is rejected as stale.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use modler_normal_bake::{
    bake_with_cancel, decode_job_cancel, decode_job_request, encode_job_response,
    encode_job_response_with_nanos, peek_job_id, BakeFailure, BakeOutcome, ErrorCode,
    JobResponse,
};
use tauri::ipc::Response;
use tauri::ipc::Request;
use tauri::State;

use crate::files::request_bytes;

struct JobHandle {
    token: u64,
    cancel: Arc<AtomicBool>,
}

#[derive(Default)]
struct RegistryState {
    next_token: u64,
    jobs: HashMap<(String, u64), Arc<JobHandle>>,
}

/// Per-window native bake job registry. No ended job is retained: the map only
/// contains currently running jobs and every terminal path removes its entry.
#[derive(Default)]
pub struct NativeBakeJobs {
    state: Mutex<RegistryState>,
}

impl NativeBakeJobs {
    pub fn new() -> Self {
        Self::default()
    }

    fn state(&self) -> std::sync::MutexGuard<'_, RegistryState> {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Register one running job owned by `window`. Duplicate active ids in
    /// the same window are rejected; the same id in another window is an
    /// independent job owned by that window.
    pub fn begin(
        self: &Arc<Self>,
        window: &str,
        job_id: u64,
    ) -> Result<NativeBakeLease, String> {
        if window.is_empty() {
            return Err("Normal bake job is missing its window owner".to_string());
        }
        if job_id == 0 {
            return Err("Normal bake job requires a nonzero job id".to_string());
        }
        let mut state = self.state();
        let key = (window.to_string(), job_id);
        if state.jobs.contains_key(&key) {
            return Err(format!(
                "Normal bake job {job_id} is already active in this window"
            ));
        }
        state.next_token = state.next_token.wrapping_add(1);
        if state.next_token == 0 {
            state.next_token = 1;
        }
        let token = state.next_token;
        let cancel = Arc::new(AtomicBool::new(false));
        state.jobs.insert(
            key,
            Arc::new(JobHandle {
                token,
                cancel: Arc::clone(&cancel),
            }),
        );
        Ok(NativeBakeLease {
            jobs: Arc::clone(self),
            window: window.to_string(),
            job_id,
            token,
            cancel,
            finished: false,
        })
    }

    /// Cancel one job owned by `window`. Returns true when an active job was
    /// found and marked cancelled; the entry is removed immediately so a late
    /// completion is rejected as stale.
    pub fn cancel(&self, window: &str, job_id: u64) -> bool {
        let mut state = self.state();
        let key = (window.to_string(), job_id);
        match state.jobs.remove(&key) {
            Some(handle) => {
                handle.cancel.store(true, Ordering::SeqCst);
                true
            }
            None => false,
        }
    }

    /// Cancel and remove every active job owned by a destroyed window.
    pub fn window_destroyed(&self, window: &str) -> usize {
        let mut state = self.state();
        let keys: Vec<(String, u64)> = state
            .jobs
            .keys()
            .filter(|(owner, _)| owner == window)
            .cloned()
            .collect();
        let count = keys.len();
        for key in keys {
            if let Some(handle) = state.jobs.remove(&key) {
                handle.cancel.store(true, Ordering::SeqCst);
            }
        }
        count
    }

    /// Cancel every active job (application exit).
    pub fn shutdown(&self) -> usize {
        let mut state = self.state();
        let count = state.jobs.len();
        for (_, handle) in state.jobs.drain() {
            handle.cancel.store(true, Ordering::SeqCst);
        }
        count
    }

    /// Remove the entry only when it still belongs to `token`. Returns false
    /// for a stale completion whose job was cancelled, torn down or replaced.
    fn complete(&self, window: &str, job_id: u64, token: u64) -> bool {
        let mut state = self.state();
        let key = (window.to_string(), job_id);
        match state.jobs.get(&key) {
            Some(handle) if handle.token == token => {
                state.jobs.remove(&key);
                true
            }
            _ => false,
        }
    }

    pub fn active_count(&self) -> usize {
        self.state().jobs.len()
    }

    pub fn active_for_window(&self, window: &str) -> usize {
        self.state()
            .jobs
            .keys()
            .filter(|(owner, _)| owner == window)
            .count()
    }
}

/// Lease for one registered job. Dropping an unfinished lease cancels it and
/// removes its registry entry, covering an abandoned command future too.
pub struct NativeBakeLease {
    jobs: Arc<NativeBakeJobs>,
    window: String,
    job_id: u64,
    token: u64,
    cancel: Arc<AtomicBool>,
    finished: bool,
}

impl NativeBakeLease {
    pub fn job_id(&self) -> u64 {
        self.job_id
    }

    pub fn cancel_flag(&self) -> Arc<AtomicBool> {
        Arc::clone(&self.cancel)
    }

    /// Finish the job and remove its registry entry. Returns false when the
    /// job was already cancelled/torn down/replaced, which makes the result
    /// stale and suppresses publication.
    pub fn finish(mut self) -> bool {
        self.finished = true;
        self.jobs.complete(&self.window, self.job_id, self.token)
    }
}

impl Drop for NativeBakeLease {
    fn drop(&mut self) {
        if self.finished {
            return;
        }
        self.cancel.store(true, Ordering::SeqCst);
        let _ = self.jobs.complete(&self.window, self.job_id, self.token);
    }
}

/// Finalize one job result with its lease: stale completions become a
/// rejection, genuine cancellations keep the distinct cancelled status, and
/// every other outcome keeps the packed LPBR result (success or typed error).
pub fn finalize_native_job(
    lease: NativeBakeLease,
    outcome: BakeOutcome,
    _kernel_nanos: u64,
) -> JobResponse {
    let cancelled = outcome
        .failure()
        .is_some_and(|failure| failure.code == ErrorCode::Cancelled);
    if !lease.finish() {
        return JobResponse::Rejected(
            "Normal bake job result is stale; the job was cancelled, torn down or superseded"
                .to_string(),
        );
    }
    if cancelled {
        JobResponse::Cancelled
    } else {
        JobResponse::Completed(outcome)
    }
}

fn malformed_response(job_id: u64, code: ErrorCode, message: String) -> Response {
    let outcome = BakeOutcome::Err(BakeFailure {
        code,
        message,
        pages: None,
    });
    Response::new(encode_job_response(
        job_id,
        &JobResponse::Completed(outcome),
    ))
}

/// Run one bounded packed bake job off the Tauri event loop.
///
/// Raw request body: one `LPBJ` bake job frame (operation 1). Returns one
/// `LPRJ` response frame with a matching job id; raw body JSON is rejected.
#[tauri::command]
pub async fn normal_bake_job(
    window: tauri::Window,
    request: Request<'_>,
    jobs: State<'_, Arc<NativeBakeJobs>>,
) -> Result<Response, String> {
    let bytes = request_bytes(&request)?;
    let (job_id, bake_request) = match decode_job_request(bytes) {
        Ok(decoded) => decoded,
        Err((code, message)) => {
            let job_id = peek_job_id(bytes).unwrap_or(0);
            return Ok(malformed_response(job_id, code, message));
        }
    };
    let lease = match jobs.begin(window.label(), job_id) {
        Ok(lease) => lease,
        Err(message) => {
            return Ok(Response::new(encode_job_response(
                job_id,
                &JobResponse::Rejected(message),
            )))
        }
    };
    let cancel = lease.cancel_flag();
    let started = std::time::Instant::now();
    let outcome = match tauri::async_runtime::spawn_blocking(move || {
        bake_with_cancel(&bake_request, || cancel.load(Ordering::Relaxed))
    })
    .await
    {
        Ok(outcome) => outcome,
        Err(error) => BakeOutcome::Err(BakeFailure {
            code: ErrorCode::WorkerError,
            message: format!("Normal bake native executor failed: {error}"),
            pages: None,
        }),
    };
    let elapsed = started.elapsed().as_nanos().min(u128::from(u64::MAX)) as u64;
    let response = finalize_native_job(lease, outcome, elapsed);
    Ok(Response::new(encode_job_response_with_nanos(
        job_id, &response, elapsed,
    )))
}

/// Cancel one active job owned by the calling window.
///
/// Raw request body: one `LPBJ` cancel frame (operation 2, empty payload).
/// Returns `LPRJ`: cancelled when the window owns an active job, otherwise a
/// rejected protocol message (unknown job or another window's job).
#[tauri::command]
pub fn normal_bake_cancel(
    window: tauri::Window,
    request: Request<'_>,
    jobs: State<'_, Arc<NativeBakeJobs>>,
) -> Result<Response, String> {
    let bytes = request_bytes(&request)?;
    let job_id = match decode_job_cancel(bytes) {
        Ok(job_id) => job_id,
        Err((code, message)) => {
            let job_id = peek_job_id(bytes).unwrap_or(0);
            return Ok(malformed_response(job_id, code, message));
        }
    };
    let response = if jobs.cancel(window.label(), job_id) {
        JobResponse::Cancelled
    } else {
        JobResponse::Rejected(
            "Normal bake job is not active for this window; it already finished or belongs to another window"
                .to_string(),
        )
    };
    Ok(Response::new(encode_job_response(job_id, &response)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use modler_normal_bake::{
        decode_job_response, encode_job_cancel, encode_job_request, BakeRequest, PageRequest,
        RECEIVER_STRIDE,
    };

    fn ridge_request() -> BakeRequest {
        let s = 0.5_f64.sqrt() as f32;
        let left = [-s, 0.0, s];
        let right = [s, 0.0, s];
        let a = [-1.0_f32, -1.0, 0.05];
        let b = [0.0_f32, -1.0, 0.55];
        let c = [0.0_f32, 1.0, 0.55];
        let d = [-1.0_f32, 1.0, 0.05];
        let e = [1.0_f32, -1.0, 0.05];
        let f = [1.0_f32, 1.0, 0.05];
        let mut positions = Vec::new();
        let mut normals = Vec::new();
        for (points, normal) in [
            ([a, b, c], left),
            ([a, c, d], left),
            ([b, e, f], right),
            ([b, f, c], right),
        ] {
            for p in points {
                positions.extend_from_slice(&p);
            }
            for _ in 0..3 {
                normals.extend_from_slice(&normal);
            }
        }
        let corners = [
            [-1.0_f32, -1.0, 0.0],
            [1.0_f32, -1.0, 0.0],
            [1.0_f32, 1.0, 0.0],
            [-1.0_f32, 1.0, 0.0],
        ];
        let uvs = [[0.25_f32, 0.25], [0.75, 0.25], [0.75, 0.75], [0.25, 0.75]];
        let n = [0.0_f32, 0.0, 1.0];
        let mut triangles = Vec::new();
        for indices in [[0usize, 1, 2], [0, 2, 3]] {
            for p in indices.map(|i| corners[i]) {
                triangles.extend_from_slice(&p);
            }
            for _ in 0..3 {
                triangles.extend_from_slice(&n);
            }
            for uv in indices.map(|i| uvs[i]) {
                triangles.extend_from_slice(&uv);
            }
            triangles.push(0.0);
        }
        assert_eq!(triangles.len(), 2 * RECEIVER_STRIDE);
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
                triangles,
            }],
        )
    }

    #[test]
    fn per_window_ownership_cancel_and_cleanup() {
        let jobs = Arc::new(NativeBakeJobs::new());
        let main = jobs.begin("main", 1).unwrap();
        let other = jobs.begin("other", 1).unwrap();
        assert_eq!(jobs.active_count(), 2);
        // Same window duplicate is rejected.
        assert!(jobs.begin("main", 1).is_err());
        // Cross-window cancel cannot touch main's job.
        assert!(!jobs.cancel("other", 2));
        assert_eq!(jobs.active_for_window("main"), 1);
        // The owning window cancels and removes main's entry.
        assert!(jobs.cancel("main", 1));
        assert_eq!(jobs.active_for_window("main"), 0);
        assert_eq!(jobs.active_for_window("other"), 1);
        assert!(main.cancel_flag().load(Ordering::SeqCst));
        // Late completion of the cancelled job is stale and leaves other intact.
        let outcome = BakeOutcome::Err(BakeFailure {
            code: ErrorCode::Cancelled,
            message: "cancelled".to_string(),
            pages: None,
        });
        assert!(matches!(
            finalize_native_job(main, outcome, 0),
            JobResponse::Rejected(_)
        ));
        assert_eq!(jobs.active_for_window("other"), 1);
        assert!(other.finish());
        assert_eq!(jobs.active_count(), 0);
        // A second finish-like stale completion cannot remove a new job.
        let replacement = jobs.begin("other", 1).unwrap();
        let old = jobs.begin("main", 2).unwrap();
        assert!(jobs.cancel("main", 2));
        assert!(matches!(
            finalize_native_job(
                old,
                BakeOutcome::Err(BakeFailure {
                    code: ErrorCode::Cancelled,
                    message: "cancelled".to_string(),
                    pages: None,
                }),
                0
            ),
            JobResponse::Rejected(_)
        ));
        assert_eq!(jobs.active_for_window("other"), 1);
        assert!(replacement.finish());
    }

    #[test]
    fn teardown_cancels_only_that_window_and_rejects_late_results() {
        let jobs = Arc::new(NativeBakeJobs::new());
        let main = jobs.begin("main", 5).unwrap();
        let second = jobs.begin("second", 5).unwrap();
        main.cancel_flag().store(false, Ordering::SeqCst);
        let main_cancel = main.cancel_flag();
        assert_eq!(jobs.window_destroyed("main"), 1);
        assert!(main_cancel.load(Ordering::SeqCst));
        assert_eq!(jobs.active_for_window("main"), 0);
        assert_eq!(jobs.active_for_window("second"), 1);
        assert!(matches!(
            finalize_native_job(
                main,
                BakeOutcome::Err(BakeFailure {
                    code: ErrorCode::Cancelled,
                    message: "cancelled".to_string(),
                    pages: None,
                }),
                0
            ),
            JobResponse::Rejected(_)
        ));
        assert_eq!(jobs.active_for_window("second"), 1);
        assert!(second.finish());
        assert_eq!(jobs.shutdown(), 0);
    }

    #[test]
    fn cancellation_between_rows_returns_cancelled_status_and_stale_replacement() {
        let jobs = Arc::new(NativeBakeJobs::new());

        // Flag set while the lease is still owned (the command finalizes
        // after the kernel returns Cancelled) yields the distinct cancelled
        // status.
        let request = ridge_request();
        let frame = encode_job_request(43, &request);
        let (_, decoded) = decode_job_request(&frame).unwrap();
        let lease = jobs.begin("main", 43).unwrap();
        let flag = lease.cancel_flag();
        flag.store(true, Ordering::SeqCst);
        let outcome = bake_with_cancel(&decoded, || flag.load(Ordering::Relaxed));
        assert_eq!(outcome.failure().unwrap().code, ErrorCode::Cancelled);
        let response = finalize_native_job(lease, outcome, 9);
        assert_eq!(response, JobResponse::Cancelled);
        let encoded = encode_job_response_with_nanos(43, &response, 9);
        assert_eq!(
            decode_job_response(&encoded).unwrap(),
            (43, 9, JobResponse::Cancelled)
        );

        // The cancel command removes the entry and sets the flag: the kernel
        // polls it between rows, and the late completion is rejected stale.
        let frame = encode_job_request(42, &request);
        let (job_id, decoded) = decode_job_request(&frame).unwrap();
        assert_eq!(job_id, 42);
        let lease = jobs.begin("main", job_id).unwrap();
        let cancel = lease.cancel_flag();
        assert!(jobs.cancel("main", 42));
        assert!(cancel.load(Ordering::SeqCst));
        let outcome = bake_with_cancel(&decoded, || cancel.load(Ordering::Relaxed));
        assert_eq!(outcome.failure().unwrap().code, ErrorCode::Cancelled);
        assert!(matches!(
            finalize_native_job(lease, outcome, 11),
            JobResponse::Rejected(_)
        ));
        assert_eq!(jobs.active_count(), 0);

        // A result that finishes normally removes its own entry exactly once.
        let lease = jobs.begin("main", 44).unwrap();
        let outcome = bake_with_cancel(&decoded, || false);
        let response = finalize_native_job(lease, outcome, 5);
        assert!(matches!(response, JobResponse::Completed(_)));
        assert_eq!(jobs.active_count(), 0);

        // Cancellation command on unknown/wrong window is rejected.
        let cancel_frame = encode_job_cancel(43);
        assert_eq!(decode_job_cancel(&cancel_frame).unwrap(), 43);
        assert!(!jobs.cancel("main", 43));
    }
}
