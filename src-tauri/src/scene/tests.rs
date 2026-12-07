use super::*;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

#[derive(Default)]
struct RecordingSink {
    events: Mutex<Vec<SceneEvent>>,
}

impl SceneEventSink for RecordingSink {
    fn send(&self, event: &SceneEvent) -> Result<(), String> {
        self.events.lock().unwrap().push(event.clone());
        Ok(())
    }
}

impl RecordingSink {
    fn requests(&self) -> Vec<SceneRequestEvent> {
        self.events
            .lock()
            .unwrap()
            .iter()
            .filter_map(|event| match event {
                SceneEvent::Request { request } => Some(request.clone()),
                _ => None,
            })
            .collect()
    }
}

#[derive(Default)]
struct RecordingControl {
    closes: AtomicUsize,
}

impl AttachmentControl for RecordingControl {
    fn close(&self) {
        self.closes.fetch_add(1, Ordering::SeqCst);
    }
}

fn manager() -> SceneManager {
    SceneManager::new(SceneConfig {
        endpoint: std::path::PathBuf::from("unused-in-router-tests"),
        hello_timeout: Duration::from_millis(20),
        pending_timeout: Duration::from_secs(1),
        call_timeout: Duration::from_millis(50),
        max_pending: 8,
        agent_ticket_timeout: Duration::from_secs(60),
    })
}

fn register(
    manager: &SceneManager,
    label: &str,
    generation: u64,
) -> (SceneStateSnapshot, Arc<RecordingSink>) {
    let sink = Arc::new(RecordingSink::default());
    let snapshot = manager.register(label, generation, "Test project".to_owned(), sink.clone());
    (snapshot, sink)
}

fn attach(manager: &SceneManager, control: Arc<RecordingControl>) -> String {
    manager
        .attach("modler-mcp-test".to_owned(), control)
        .unwrap()
        .0
}

fn approve(
    manager: &SceneManager,
    label: &str,
    snapshot: &SceneStateSnapshot,
    attachment_id: &str,
) -> SceneStateSnapshot {
    manager
        .approval(
            label,
            &snapshot.registration_id,
            snapshot.project_generation,
            attachment_id,
            true,
        )
        .unwrap()
}

fn dispatch_inspect(
    manager: &SceneManager,
    attachment_id: &str,
    request_id: &str,
) -> Receiver<ReplyOutcome> {
    manager
        .dispatch(
            attachment_id,
            request_id,
            RequestAction::Inspect,
            None,
            None,
            now_millis() + 5_000,
        )
        .unwrap()
}

#[test]
fn pending_attachment_rejects_calls_without_forwarding() {
    let manager = manager();
    let (_, sink) = register(&manager, "main", 1);
    let attachment = attach(&manager, Arc::new(RecordingControl::default()));

    let error = manager
        .dispatch(
            &attachment,
            "request-1",
            RequestAction::Inspect,
            None,
            None,
            now_millis() + 5_000,
        )
        .unwrap_err();
    assert_eq!(error.code, codes::APPROVAL_REQUIRED);
    assert!(sink.requests().is_empty());
}

#[test]
fn approval_binds_the_current_window_and_generation() {
    let manager = manager();
    let (snapshot, sink) = register(&manager, "main", 7);
    let attachment = attach(&manager, Arc::new(RecordingControl::default()));
    let snapshot = manager.snapshot("main", &snapshot.registration_id).unwrap();
    assert!(snapshot
        .pending
        .iter()
        .any(|pending| pending.attachment_id == attachment));

    let approved = approve(&manager, "main", &snapshot, &attachment);
    let grant = approved.active_grant.expect("approval creates a grant");
    assert_eq!(grant.attachment_id, attachment);
    assert_eq!(grant.project_generation, 7);

    let receiver = dispatch_inspect(&manager, &attachment, "request-1");
    let request = sink.requests().pop().unwrap();
    assert_eq!(request.request_id, "request-1");
    assert_eq!(request.grant_id, grant.grant_id);

    manager
        .reply(
            "main",
            &snapshot.registration_id,
            7,
            "request-1",
            SceneReplyPayload::Result {
                data: Map::from_iter([("revision".to_owned(), Value::from(7))]),
            },
        )
        .unwrap();
    match receiver.recv_timeout(Duration::from_millis(50)).unwrap() {
        ReplyOutcome::Result(data) => assert_eq!(data["revision"], 7),
        other => panic!("expected result, got {other:?}"),
    }
}

#[test]
fn denial_closes_the_attachment_and_rejects_later_calls() {
    let manager = manager();
    let (snapshot, _) = register(&manager, "main", 1);
    let control = Arc::new(RecordingControl::default());
    let attachment = attach(&manager, control.clone());

    let denied = manager
        .approval("main", &snapshot.registration_id, 1, &attachment, false)
        .unwrap();
    assert!(denied.active_grant.is_none());
    assert_eq!(control.closes.load(Ordering::SeqCst), 1);
    let error = manager
        .dispatch(
            &attachment,
            "request-1",
            RequestAction::Inspect,
            None,
            None,
            now_millis() + 1_000,
        )
        .unwrap_err();
    assert_eq!(error.code, codes::SESSION_ENDED);
}

#[test]
fn expired_pending_attachment_cannot_be_approved() {
    let manager = SceneManager::new(SceneConfig {
        pending_timeout: Duration::from_millis(1),
        ..manager().config().clone()
    });
    let (snapshot, _) = register(&manager, "main", 1);
    let control = Arc::new(RecordingControl::default());
    let attachment = attach(&manager, control.clone());
    std::thread::sleep(Duration::from_millis(10));

    let error = manager
        .approval("main", &snapshot.registration_id, 1, &attachment, true)
        .unwrap_err();
    assert!(error.contains("expired"));
    manager.expire_attachment(&attachment);
    assert_eq!(control.closes.load(Ordering::SeqCst), 1);
}

#[test]
fn revoke_closes_the_socket_and_clears_the_grant() {
    let manager = manager();
    let (snapshot, _) = register(&manager, "main", 1);
    let control = Arc::new(RecordingControl::default());
    let attachment = attach(&manager, control.clone());
    let approved = approve(&manager, "main", &snapshot, &attachment);
    let grant = approved.active_grant.unwrap();

    let revoked = manager
        .revoke("main", &snapshot.registration_id, 1, &grant.grant_id)
        .unwrap();
    assert!(revoked.active_grant.is_none());
    assert_eq!(control.closes.load(Ordering::SeqCst), 1);
    assert!(manager
        .revoke("main", &snapshot.registration_id, 1, &grant.grant_id)
        .is_err());
}

#[test]
fn project_replacement_invalidates_the_old_grant() {
    let manager = manager();
    let (snapshot, _) = register(&manager, "main", 1);
    let control = Arc::new(RecordingControl::default());
    let attachment = attach(&manager, control.clone());
    let approved = approve(&manager, "main", &snapshot, &attachment);
    let old_grant = approved.active_grant.unwrap();

    let replaced = manager
        .project_changed("main", &snapshot.registration_id, 2, "Replaced".to_owned())
        .unwrap();
    assert!(replaced.active_grant.is_none());
    assert_eq!(control.closes.load(Ordering::SeqCst), 1);
    assert!(manager
        .revoke("main", &snapshot.registration_id, 2, &old_grant.grant_id)
        .is_err());

    let next = attach(&manager, Arc::new(RecordingControl::default()));
    let approved_next = approve(&manager, "main", &replaced, &next);
    assert!(approved_next.active_grant.is_some());
}

#[test]
fn project_rename_keeps_the_grant() {
    let manager = manager();
    let (snapshot, _) = register(&manager, "main", 3);
    let attachment = attach(&manager, Arc::new(RecordingControl::default()));
    let approved = approve(&manager, "main", &snapshot, &attachment);
    let grant = approved.active_grant.unwrap();

    let renamed = manager
        .project_changed("main", &snapshot.registration_id, 3, "Renamed".to_owned())
        .unwrap();
    assert_eq!(renamed.active_grant.unwrap().grant_id, grant.grant_id);
}

#[test]
fn one_outstanding_request_and_exactly_once_reply() {
    let manager = manager();
    let (snapshot, sink) = register(&manager, "main", 1);
    let attachment = attach(&manager, Arc::new(RecordingControl::default()));
    approve(&manager, "main", &snapshot, &attachment);

    let receiver = dispatch_inspect(&manager, &attachment, "request-1");
    let second = manager
        .dispatch(
            &attachment,
            "request-2",
            RequestAction::Inspect,
            None,
            None,
            now_millis() + 1_000,
        )
        .unwrap_err();
    assert_eq!(second.code, codes::BUSY);
    assert_eq!(sink.requests().len(), 1);

    manager
        .reply(
            "main",
            &snapshot.registration_id,
            1,
            "request-1",
            SceneReplyPayload::Result { data: Map::new() },
        )
        .unwrap();
    assert!(receiver.recv_timeout(Duration::from_millis(50)).is_ok());
    assert!(manager
        .reply(
            "main",
            &snapshot.registration_id,
            1,
            "request-1",
            SceneReplyPayload::Result { data: Map::new() },
        )
        .is_err());
}

#[test]
fn stale_generation_and_foreign_window_replies_are_rejected() {
    let manager = manager();
    let (main_snapshot, _) = register(&manager, "main", 4);
    let (secondary_snapshot, secondary_sink) = register(&manager, "secondary", 4);
    let attachment = attach(&manager, Arc::new(RecordingControl::default()));
    approve(&manager, "main", &main_snapshot, &attachment);
    let receiver = dispatch_inspect(&manager, &attachment, "request-1");

    assert!(manager
        .reply(
            "secondary",
            &main_snapshot.registration_id,
            4,
            "request-1",
            SceneReplyPayload::Result { data: Map::new() },
        )
        .is_err());
    assert!(manager
        .reply(
            "main",
            &main_snapshot.registration_id,
            5,
            "request-1",
            SceneReplyPayload::Result { data: Map::new() },
        )
        .is_err());
    assert!(manager
        .reply(
            "main",
            &secondary_snapshot.registration_id,
            4,
            "request-1",
            SceneReplyPayload::Result { data: Map::new() },
        )
        .is_err());
    assert!(receiver.try_recv().is_err());
    assert!(secondary_sink.requests().is_empty());
}

#[test]
fn two_windows_and_concurrent_approval_are_serialized() {
    let manager = manager();
    let (main_snapshot, _) = register(&manager, "main", 1);
    let (secondary_snapshot, _) = register(&manager, "secondary", 1);
    let attachment = attach(&manager, Arc::new(RecordingControl::default()));

    let main_approval =
        manager.approval("main", &main_snapshot.registration_id, 1, &attachment, true);
    let secondary_approval = manager.approval(
        "secondary",
        &secondary_snapshot.registration_id,
        1,
        &attachment,
        true,
    );
    assert!(main_approval.is_ok() ^ secondary_approval.is_ok());

    let second_attachment = attach(&manager, Arc::new(RecordingControl::default()));
    let second = manager
        .approval(
            "secondary",
            &secondary_snapshot.registration_id,
            1,
            &second_attachment,
            true,
        )
        .unwrap();
    assert!(second.active_grant.is_some());
}

#[test]
fn reloading_the_same_window_label_replaces_the_registration() {
    let manager = manager();
    let (first, _) = register(&manager, "main", 1);
    let control = Arc::new(RecordingControl::default());
    let attachment = attach(&manager, control.clone());
    approve(&manager, "main", &first, &attachment);

    let (second, _) = register(&manager, "main", 1);
    assert_ne!(first.registration_id, second.registration_id);
    assert_eq!(control.closes.load(Ordering::SeqCst), 1);
    assert!(manager.snapshot("main", &first.registration_id).is_err());
    assert!(manager.snapshot("main", &second.registration_id).is_ok());
}

#[test]
fn window_cleanup_and_shutdown_close_attachments() {
    let manager = manager();
    let (snapshot, _) = register(&manager, "main", 1);
    let control = Arc::new(RecordingControl::default());
    let attachment = attach(&manager, control.clone());
    approve(&manager, "main", &snapshot, &attachment);

    manager.invalidate_window("main");
    assert_eq!(control.closes.load(Ordering::SeqCst), 1);
    assert!(manager.snapshot("main", &snapshot.registration_id).is_err());

    let (snapshot, _) = register(&manager, "main", 1);
    let control = Arc::new(RecordingControl::default());
    let attachment = attach(&manager, control.clone());
    approve(&manager, "main", &snapshot, &attachment);
    manager.shutdown();
    assert_eq!(control.closes.load(Ordering::SeqCst), 1);
}

#[test]
fn unknown_edit_outcome_requires_a_successful_inspection_first() {
    let manager = manager();
    let (snapshot, _) = register(&manager, "main", 1);
    let attachment = attach(&manager, Arc::new(RecordingControl::default()));
    approve(&manager, "main", &snapshot, &attachment);

    let _ = manager
        .dispatch(
            &attachment,
            "apply-1",
            RequestAction::Apply,
            Some(Map::new()),
            None,
            now_millis() + 1_000,
        )
        .unwrap();
    manager.dispatch_timed_out(&attachment, "apply-1");

    let error = manager
        .dispatch(
            &attachment,
            "apply-2",
            RequestAction::Apply,
            Some(Map::new()),
            None,
            now_millis() + 1_000,
        )
        .unwrap_err();
    assert_eq!(error.code, codes::EDIT_OUTCOME_UNKNOWN);

    // A failed inspection does not clear the unknown outcome.
    let _inspect = dispatch_inspect(&manager, &attachment, "inspect-1");
    manager
        .reply(
            "main",
            &snapshot.registration_id,
            1,
            "inspect-1",
            SceneReplyPayload::Error {
                code: codes::BUSY.to_owned(),
                message: "busy".to_owned(),
            },
        )
        .unwrap();
    assert_eq!(
        manager
            .dispatch(
                &attachment,
                "apply-3",
                RequestAction::Apply,
                Some(Map::new()),
                None,
                now_millis() + 1_000,
            )
            .unwrap_err()
            .code,
        codes::EDIT_OUTCOME_UNKNOWN
    );

    // A successful detail read is read-only and does not clear the barrier.
    let _detail = manager
        .dispatch(
            &attachment,
            "inspect-detail",
            RequestAction::Inspect,
            None,
            Some(Map::from_iter([(
                "kind".to_owned(),
                Value::String("clips".to_owned()),
            )])),
            now_millis() + 1_000,
        )
        .unwrap();
    manager
        .reply(
            "main",
            &snapshot.registration_id,
            1,
            "inspect-detail",
            SceneReplyPayload::Result { data: Map::new() },
        )
        .unwrap();
    assert_eq!(
        manager
            .dispatch(
                &attachment,
                "apply-detail",
                RequestAction::Apply,
                Some(Map::new()),
                None,
                now_millis() + 1_000,
            )
            .unwrap_err()
            .code,
        codes::EDIT_OUTCOME_UNKNOWN
    );

    let _inspect = dispatch_inspect(&manager, &attachment, "inspect-2");
    manager
        .reply(
            "main",
            &snapshot.registration_id,
            1,
            "inspect-2",
            SceneReplyPayload::Result { data: Map::new() },
        )
        .unwrap();
    // The router does not clear on the reply alone; the socket thread confirms
    // only after the full result frame was written.
    assert_eq!(
        manager
            .dispatch(
                &attachment,
                "apply-unconfirmed",
                RequestAction::Apply,
                Some(Map::new()),
                None,
                now_millis() + 1_000,
            )
            .unwrap_err()
            .code,
        codes::EDIT_OUTCOME_UNKNOWN
    );
    manager.confirm_full_inspect(&attachment);
    assert!(manager
        .dispatch(
            &attachment,
            "apply-4",
            RequestAction::Apply,
            Some(Map::new()),
            None,
            now_millis() + 1_000,
        )
        .is_ok());
}

#[test]
fn pending_attachments_are_bounded_app_wide() {
    let manager = SceneManager::new(SceneConfig {
        max_pending: 2,
        ..manager().config().clone()
    });
    register(&manager, "main", 1);
    attach(&manager, Arc::new(RecordingControl::default()));
    attach(&manager, Arc::new(RecordingControl::default()));
    let error = manager
        .attach("third".to_owned(), Arc::new(RecordingControl::default()))
        .unwrap_err();
    assert_eq!(error.code, codes::BUSY);
}

#[test]
fn agent_ticket_stays_pending_until_live_then_claims_once() {
    let manager = manager();
    let (snapshot, _) = register(&manager, "main", 1);
    let ticket = manager
        .reserve_agent_ticket("main", &snapshot.registration_id, 1, "acp-session-1")
        .unwrap();

    let early = manager
        .attach_with_ticket(
            "modler-mcp".to_owned(),
            Arc::new(RecordingControl::default()),
            &ticket,
        )
        .unwrap_err();
    assert_eq!(early.code, codes::AGENT_STARTING);
    assert_eq!(manager.agent_ticket_count(), 1);

    manager.activate_agent_ticket("acp-session-1").unwrap();
    let control = Arc::new(RecordingControl::default());
    let (attachment, state) = manager
        .attach_with_ticket("modler-mcp".to_owned(), control.clone(), &ticket)
        .unwrap();
    assert_eq!(state, AttachmentState::Approved);
    assert_eq!(manager.agent_ticket_count(), 0);
    assert!(manager
        .snapshot("main", &snapshot.registration_id)
        .unwrap()
        .active_grant
        .is_some());

    let replay = manager
        .attach_with_ticket(
            "modler-mcp".to_owned(),
            Arc::new(RecordingControl::default()),
            &ticket,
        )
        .unwrap_err();
    assert_eq!(replay.code, codes::ACCESS_DENIED);

    manager.release_agent_session("acp-session-1");
    assert_eq!(control.closes.load(Ordering::SeqCst), 1);
    assert!(manager
        .snapshot("main", &snapshot.registration_id)
        .unwrap()
        .active_grant
        .is_none());
    assert!(manager
        .dispatch(
            &attachment,
            "request-1",
            RequestAction::Inspect,
            None,
            None,
            now_millis() + 1_000,
        )
        .is_err());
}

#[test]
fn agent_ticket_rejects_stale_project_expiry_and_active_grant_conflicts() {
    let base = manager();
    let (snapshot, _) = register(&base, "main", 1);
    assert!(base
        .assert_agent_start_allowed("main", &snapshot.registration_id, 1)
        .is_ok());
    let ticket = base
        .reserve_agent_ticket("main", &snapshot.registration_id, 1, "acp-session-2")
        .unwrap();
    base.activate_agent_ticket("acp-session-2").unwrap();

    base.project_changed("main", &snapshot.registration_id, 2, "Next".to_owned())
        .unwrap();
    assert_eq!(base.agent_ticket_count(), 0);
    let stale = base
        .attach_with_ticket(
            "modler-mcp".to_owned(),
            Arc::new(RecordingControl::default()),
            &ticket,
        )
        .unwrap_err();
    assert_eq!(stale.code, codes::ACCESS_DENIED);

    let short = SceneManager::new(SceneConfig {
        agent_ticket_timeout: Duration::from_millis(5),
        ..base.config().clone()
    });
    let (snapshot, _) = register(&short, "main", 1);
    let expired = short
        .reserve_agent_ticket("main", &snapshot.registration_id, 1, "acp-session-3")
        .unwrap();
    short.activate_agent_ticket("acp-session-3").unwrap();
    std::thread::sleep(Duration::from_millis(12));
    let error = short
        .attach_with_ticket(
            "modler-mcp".to_owned(),
            Arc::new(RecordingControl::default()),
            &expired,
        )
        .unwrap_err();
    assert_eq!(error.code, codes::ACCESS_DENIED);
    assert_eq!(short.agent_ticket_count(), 0);

    let (snapshot, _) = register(&base, "main", 3);
    let attachment = attach(&base, Arc::new(RecordingControl::default()));
    approve(&base, "main", &snapshot, &attachment);
    assert!(base
        .reserve_agent_ticket("main", &snapshot.registration_id, 3, "acp-session-4")
        .is_err());
}

#[test]
fn agent_start_conflict_is_reported_before_replacing_a_child() {
    let manager = manager();
    let (snapshot, _) = register(&manager, "main", 1);
    let attachment = attach(&manager, Arc::new(RecordingControl::default()));
    approve(&manager, "main", &snapshot, &attachment);
    let error = manager
        .assert_agent_start_allowed("main", &snapshot.registration_id, 1)
        .unwrap_err();
    assert!(error.contains("Disconnect"));
}

#[test]
fn late_request_after_revoke_cannot_reach_the_editor() {
    let manager = manager();
    let (snapshot, sink) = register(&manager, "main", 1);
    let attachment = attach(&manager, Arc::new(RecordingControl::default()));
    let approved = approve(&manager, "main", &snapshot, &attachment);
    let grant = approved.active_grant.unwrap();
    manager
        .revoke("main", &snapshot.registration_id, 1, &grant.grant_id)
        .unwrap();
    let before = sink.requests().len();
    let error = manager
        .dispatch(
            &attachment,
            "late",
            RequestAction::Inspect,
            None,
            None,
            now_millis() + 1_000,
        )
        .unwrap_err();
    assert_eq!(error.code, codes::SESSION_ENDED);
    assert_eq!(sink.requests().len(), before);
}
