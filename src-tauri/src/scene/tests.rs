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
        call_timeout: Duration::from_millis(50),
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
fn standalone_attachment_requires_a_registered_project() {
    let manager = manager();
    let error = manager
        .attach("local".to_owned(), Arc::new(RecordingControl::default()))
        .unwrap_err();
    assert_eq!(error.code, codes::APP_UNAVAILABLE);
}

#[test]
fn standalone_attachment_binds_the_current_window_and_generation() {
    let manager = manager();
    let (snapshot, sink) = register(&manager, "main", 7);
    let attachment = attach(&manager, Arc::new(RecordingControl::default()));
    let snapshot = manager.snapshot("main", &snapshot.registration_id).unwrap();
    let grant = snapshot
        .active_grant
        .as_ref()
        .expect("local attachment creates a grant");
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
            &attachment,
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
fn render_dispatch_requires_a_render_payload_and_forwards_it() {
    let manager = manager();
    let (_snapshot, sink) = register(&manager, "main", 3);
    let attachment = attach(&manager, Arc::new(RecordingControl::default()));

    let missing = manager
        .dispatch_render(
            &attachment,
            "render-missing",
            RequestAction::Render,
            None,
            None,
            None,
            None,
            None,
            None,
            None,
            None,
            None,
            None,
            None,
            now_millis() + 1_000,
        )
        .unwrap_err();
    assert_eq!(missing.code, codes::INCOMPATIBLE);

    let render = Map::from_iter([
        ("baseRevision".to_owned(), Value::from(3)),
        ("width".to_owned(), Value::from(64)),
        ("height".to_owned(), Value::from(32)),
        ("yawDegrees".to_owned(), Value::from(45)),
        ("tiltDegrees".to_owned(), Value::from(-20)),
    ]);
    let _receiver = manager
        .dispatch_render(
            &attachment,
            "render-1",
            RequestAction::Render,
            None,
            None,
            Some(render.clone()),
            None,
            None,
            None,
            None,
            None,
            None,
            None,
            None,
            now_millis() + 1_000,
        )
        .unwrap();
    let request = sink.requests().pop().unwrap();
    assert_eq!(request.action, RequestAction::Render);
    assert_eq!(request.render, Some(render));

    let inspect_with_render = manager
        .dispatch_render(
            &attachment,
            "inspect-render",
            RequestAction::Inspect,
            None,
            None,
            Some(Map::new()),
            None,
            None,
            None,
            None,
            None,
            None,
            None,
            None,
            now_millis() + 1_000,
        )
        .unwrap_err();
    assert_eq!(inspect_with_render.code, codes::INCOMPATIBLE);
}

#[test]
fn export_dispatch_requires_an_export_payload_and_forwards_it() {
    let manager = manager();
    let (_snapshot, sink) = register(&manager, "main", 3);
    let attachment = attach(&manager, Arc::new(RecordingControl::default()));

    let export = Map::from_iter([("baseRevision".to_owned(), Value::from(3))]);
    let _receiver = manager
        .dispatch_render(
            &attachment,
            "export-1",
            RequestAction::Export,
            None,
            None,
            None,
            Some(export.clone()),
            None,
            None,
            None,
            None,
            None,
            None,
            None,
            now_millis() + 1_000,
        )
        .unwrap();
    let request = sink.requests().pop().unwrap();
    assert_eq!(request.action, RequestAction::Export);
    assert_eq!(request.export, Some(export));

    let missing = manager
        .dispatch_render(
            &attachment,
            "export-missing",
            RequestAction::Export,
            None,
            None,
            None,
            None,
            None,
            None,
            None,
            None,
            None,
            None,
            None,
            now_millis() + 1_000,
        )
        .unwrap_err();
    assert_eq!(missing.code, codes::INCOMPATIBLE);
}

#[test]
fn save_and_snapshot_dispatch_require_their_payloads_and_forward_them() {
    let manager = manager();
    let (snapshot_state, sink) = register(&manager, "main", 3);
    let attachment = attach(&manager, Arc::new(RecordingControl::default()));
    let payload = || Map::from_iter([("baseRevision".to_owned(), Value::from(3))]);

    let missing_save = manager
        .dispatch_render(
            &attachment,
            "save-missing",
            RequestAction::SaveProject,
            None,
            None,
            None,
            None,
            None,
            None,
            None,
            None,
            None,
            None,
            None,
            now_millis() + 1_000,
        )
        .unwrap_err();
    assert_eq!(missing_save.code, codes::INCOMPATIBLE);

    let _receiver = manager
        .dispatch_render(
            &attachment,
            "save-1",
            RequestAction::SaveProject,
            None,
            None,
            None,
            None,
            Some(payload()),
            None,
            None,
            None,
            None,
            None,
            None,
            now_millis() + 1_000,
        )
        .unwrap();
    let request = sink.requests().pop().unwrap();
    assert_eq!(request.action, RequestAction::SaveProject);
    assert_eq!(request.save, Some(payload()));
    assert!(request.snapshot.is_none());

    // Replying clears the attachment's in-flight slot, so the snapshot
    // forwards on its own payload field with the same attachment.
    manager
        .reply(
            "main",
            &snapshot_state.registration_id,
            3,
            &attachment,
            "save-1",
            SceneReplyPayload::Result {
                data: Map::new(),
            },
        )
        .unwrap();
    let _receiver = manager
        .dispatch_render(
            &attachment,
            "snapshot-1",
            RequestAction::SnapshotProject,
            None,
            None,
            None,
            None,
            None,
            Some(payload()),
            None,
            None,
            None,
            None,
            None,
            now_millis() + 1_000,
        )
        .unwrap();
    let request = sink.requests().pop().unwrap();
    assert_eq!(request.action, RequestAction::SnapshotProject);
    assert_eq!(request.snapshot, Some(payload()));
    assert!(request.save.is_none());
}

#[test]
fn revoke_closes_the_socket_and_clears_the_grant() {
    let manager = manager();
    let (snapshot, _) = register(&manager, "main", 1);
    let control = Arc::new(RecordingControl::default());
    attach(&manager, control.clone());
    let connected = manager.snapshot("main", &snapshot.registration_id).unwrap();
    let grant = connected.active_grant.unwrap();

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
    attach(&manager, control.clone());
    let connected = manager.snapshot("main", &snapshot.registration_id).unwrap();
    let old_grant = connected.active_grant.unwrap();

    let replaced = manager
        .project_changed("main", &snapshot.registration_id, 2, "Replaced".to_owned())
        .unwrap();
    assert!(replaced.active_grant.is_none());
    assert_eq!(control.closes.load(Ordering::SeqCst), 1);
    assert!(manager
        .revoke("main", &snapshot.registration_id, 2, &old_grant.grant_id)
        .is_err());

    let next = attach(&manager, Arc::new(RecordingControl::default()));
    let connected = manager.snapshot("main", &replaced.registration_id).unwrap();
    assert_eq!(connected.active_grant.unwrap().attachment_id, next);
}

#[test]
fn project_rename_keeps_the_grant() {
    let manager = manager();
    let (snapshot, _) = register(&manager, "main", 3);
    attach(&manager, Arc::new(RecordingControl::default()));
    let connected = manager.snapshot("main", &snapshot.registration_id).unwrap();
    let grant = connected.active_grant.unwrap();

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

    let receiver = dispatch_inspect(&manager, &attachment, "request-1");
    let duplicate = manager
        .dispatch(
            &attachment,
            "request-1",
            RequestAction::Inspect,
            None,
            None,
            now_millis() + 1_000,
        )
        .unwrap_err();
    assert_eq!(duplicate.code, codes::BUSY);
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
            &attachment,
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
            &attachment,
            "request-1",
            SceneReplyPayload::Result { data: Map::new() },
        )
        .is_err());
}

#[test]
fn stale_generation_and_foreign_window_replies_are_rejected() {
    let manager = manager();
    let (main_snapshot, _) = register(&manager, "main", 4);
    let attachment = attach(&manager, Arc::new(RecordingControl::default()));
    let (secondary_snapshot, secondary_sink) = register(&manager, "secondary", 4);
    let receiver = dispatch_inspect(&manager, &attachment, "request-1");

    assert!(manager
        .reply(
            "secondary",
            &main_snapshot.registration_id,
            4,
            &attachment,
            "request-1",
            SceneReplyPayload::Result { data: Map::new() },
        )
        .is_err());
    assert!(manager
        .reply(
            "main",
            &main_snapshot.registration_id,
            5,
            &attachment,
            "request-1",
            SceneReplyPayload::Result { data: Map::new() },
        )
        .is_err());
    assert!(manager
        .reply(
            "main",
            &secondary_snapshot.registration_id,
            4,
            &attachment,
            "request-1",
            SceneReplyPayload::Result { data: Map::new() },
        )
        .is_err());
    assert!(receiver.try_recv().is_err());
    assert!(secondary_sink.requests().is_empty());
}

#[test]
fn standalone_attachment_refuses_to_guess_between_open_projects() {
    let manager = manager();
    let (main, _) = register(&manager, "main", 1);
    let (secondary, _) = register(&manager, "secondary", 1);
    let error = manager
        .attach("local".to_owned(), Arc::new(RecordingControl::default()))
        .unwrap_err();
    assert_eq!(error.code, codes::BUSY);
    assert!(manager
        .snapshot("secondary", &secondary.registration_id)
        .unwrap()
        .active_grant
        .is_none());

    manager.invalidate_window("secondary");
    let id = attach(&manager, Arc::new(RecordingControl::default()));
    let grant = manager
        .snapshot("main", &main.registration_id)
        .unwrap()
        .active_grant
        .unwrap();
    assert_eq!(grant.attachment_id, id);
}

#[test]
fn reloading_the_same_window_label_replaces_the_registration() {
    let manager = manager();
    let (first, _) = register(&manager, "main", 1);
    let control = Arc::new(RecordingControl::default());
    attach(&manager, control.clone());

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
    attach(&manager, control.clone());

    manager.invalidate_window("main");
    assert_eq!(control.closes.load(Ordering::SeqCst), 1);
    assert!(manager.snapshot("main", &snapshot.registration_id).is_err());

    register(&manager, "main", 1);
    let control = Arc::new(RecordingControl::default());
    attach(&manager, control.clone());
    manager.shutdown();
    assert_eq!(control.closes.load(Ordering::SeqCst), 1);
}

#[test]
fn unknown_edit_outcome_requires_a_successful_inspection_first() {
    let manager = manager();
    let (snapshot, _) = register(&manager, "main", 1);
    let attachment = attach(&manager, Arc::new(RecordingControl::default()));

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
            &attachment,
            "inspect-1",
            SceneReplyPayload::Error {
                code: codes::BUSY.to_owned(),
                message: "busy".to_owned(),
                details: None,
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
            &attachment,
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
            &attachment,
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
    manager.confirm_recovery_inspection(&attachment);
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
fn second_client_gets_busy_without_displacing_the_first() {
    let manager = manager();
    let (project, _) = register(&manager, "main", 1);
    let first = attach(&manager, Arc::new(RecordingControl::default()));
    let error = manager
        .attach("second".to_owned(), Arc::new(RecordingControl::default()))
        .unwrap_err();
    assert_eq!(error.code, codes::BUSY);
    let grant = manager
        .snapshot("main", &project.registration_id)
        .unwrap()
        .active_grant
        .unwrap();
    assert_eq!(grant.attachment_id, first);
}

#[test]
fn agent_ticket_stays_pending_until_live_then_claims_once() {
    let manager = manager();
    let (snapshot, _) = register(&manager, "main", 1);
    let ticket = manager
        .reserve_agent_ticket("main", &snapshot.registration_id, 1, "acp-session-1")
        .unwrap();

    let standalone = manager
        .attach(
            "standalone".to_owned(),
            Arc::new(RecordingControl::default()),
        )
        .unwrap_err();
    assert_eq!(standalone.code, codes::BUSY);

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
    let attachment = manager
        .attach_with_ticket("modler-mcp".to_owned(), control.clone(), &ticket)
        .unwrap();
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
    attach(&base, Arc::new(RecordingControl::default()));
    assert!(base
        .reserve_agent_ticket("main", &snapshot.registration_id, 3, "acp-session-4")
        .is_err());
}

#[test]
fn agent_start_conflict_is_reported_before_replacing_a_child() {
    let manager = manager();
    let (snapshot, _) = register(&manager, "main", 1);
    attach(&manager, Arc::new(RecordingControl::default()));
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
    let connected = manager.snapshot("main", &snapshot.registration_id).unwrap();
    let grant = connected.active_grant.unwrap();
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

fn reply_revision(
    manager: &SceneManager,
    label: &str,
    registration_id: &str,
    attachment_id: &str,
    revision: u64,
) -> Result<(), String> {
    manager.reply(
        label,
        registration_id,
        1,
        attachment_id,
        "modler-mcp-1",
        SceneReplyPayload::Result {
            data: Map::from_iter([("revision".to_owned(), Value::from(revision))]),
        },
    )
}

#[test]
fn late_reply_from_revoked_attachment_cannot_resolve_reused_wire_id() {
    let manager = manager();
    let (snapshot, _) = register(&manager, "main", 1);
    let revoked = attach(&manager, Arc::new(RecordingControl::default()));
    let connected = manager.snapshot("main", &snapshot.registration_id).unwrap();
    let grant = connected.active_grant.unwrap();
    let _old_receiver = dispatch_inspect(&manager, &revoked, "modler-mcp-1");
    manager
        .revoke("main", &snapshot.registration_id, 1, &grant.grant_id)
        .unwrap();

    let successor = attach(&manager, Arc::new(RecordingControl::default()));
    assert_ne!(successor, revoked);
    let receiver = dispatch_inspect(&manager, &successor, "modler-mcp-1");

    // A renderer reply from the revoked attachment must not settle the
    // successor dispatch that reused the same helper wire request id.
    assert!(reply_revision(&manager, "main", &snapshot.registration_id, &revoked, 11).is_err());
    assert!(receiver.try_recv().is_err());

    reply_revision(&manager, "main", &snapshot.registration_id, &successor, 12).unwrap();
    match receiver.recv_timeout(Duration::from_millis(50)).unwrap() {
        ReplyOutcome::Result(data) => assert_eq!(data["revision"], 12),
        other => panic!("expected successor result, got {other:?}"),
    }
}

#[test]
fn late_reply_from_replaced_project_cannot_resolve_reused_wire_id() {
    let manager = manager();
    let (snapshot, _) = register(&manager, "main", 1);
    let revoked = attach(&manager, Arc::new(RecordingControl::default()));
    let _old_receiver = dispatch_inspect(&manager, &revoked, "modler-mcp-1");
    let replaced = manager
        .project_changed(
            "main",
            &snapshot.registration_id,
            2,
            "Replacement".to_owned(),
        )
        .unwrap();

    let successor = attach(&manager, Arc::new(RecordingControl::default()));
    let receiver = dispatch_inspect(&manager, &successor, "modler-mcp-1");

    assert!(manager
        .reply(
            "main",
            &snapshot.registration_id,
            2,
            &revoked,
            "modler-mcp-1",
            SceneReplyPayload::Result { data: Map::new() },
        )
        .is_err());
    assert!(receiver.try_recv().is_err());

    manager
        .reply(
            "main",
            &replaced.registration_id,
            2,
            &successor,
            "modler-mcp-1",
            SceneReplyPayload::Result {
                data: Map::from_iter([("revision".to_owned(), Value::from(21))]),
            },
        )
        .unwrap();
    match receiver.recv_timeout(Duration::from_millis(50)).unwrap() {
        ReplyOutcome::Result(data) => assert_eq!(data["revision"], 21),
        other => panic!("expected replacement result, got {other:?}"),
    }
}

#[test]
fn independent_first_calls_with_distinct_grants_keep_their_own_replies() {
    let manager = manager();
    let (main, main_sink) = register(&manager, "main", 1);
    let (secondary, secondary_sink) = register(&manager, "secondary", 1);

    let ticket = manager
        .reserve_agent_ticket("main", &main.registration_id, 1, "acp-main")
        .unwrap();
    manager.activate_agent_ticket("acp-main").unwrap();
    let first = manager
        .attach_with_ticket(
            "modler-mcp".to_owned(),
            Arc::new(RecordingControl::default()),
            &ticket,
        )
        .unwrap();
    let ticket = manager
        .reserve_agent_ticket("secondary", &secondary.registration_id, 1, "acp-secondary")
        .unwrap();
    manager.activate_agent_ticket("acp-secondary").unwrap();
    let second = manager
        .attach_with_ticket(
            "modler-mcp".to_owned(),
            Arc::new(RecordingControl::default()),
            &ticket,
        )
        .unwrap();

    let first_receiver = dispatch_inspect(&manager, &first, "modler-mcp-1");
    let second_receiver = dispatch_inspect(&manager, &second, "modler-mcp-1");
    assert_eq!(main_sink.requests().len(), 1);
    assert_eq!(secondary_sink.requests().len(), 1);

    reply_revision(&manager, "main", &main.registration_id, &first, 31).unwrap();
    reply_revision(
        &manager,
        "secondary",
        &secondary.registration_id,
        &second,
        32,
    )
    .unwrap();
    match first_receiver
        .recv_timeout(Duration::from_millis(50))
        .unwrap()
    {
        ReplyOutcome::Result(data) => assert_eq!(data["revision"], 31),
        other => panic!("expected first grant result, got {other:?}"),
    }
    match second_receiver
        .recv_timeout(Duration::from_millis(50))
        .unwrap()
    {
        ReplyOutcome::Result(data) => assert_eq!(data["revision"], 32),
        other => panic!("expected second grant result, got {other:?}"),
    }
}
