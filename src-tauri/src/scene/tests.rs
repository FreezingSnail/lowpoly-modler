use super::*;
use modler_scene_ipc::{DelegationFrame, DelegationRole};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

#[test]
fn generated_component_preflight_is_read_only_and_apply_uses_pinned_revision() {
    let preflight = Map::from_iter([("mode".to_owned(), Value::String("preflight".to_owned()))]);
    let apply = Map::from_iter([
        ("mode".to_owned(), Value::String("apply".to_owned())),
        ("baseRevision".to_owned(), Value::from(17)),
    ]);
    assert!(!action_requires_write_ownership(
        RequestAction::GeneratedComponent,
        Some(&preflight)
    ));
    assert!(action_requires_write_ownership(
        RequestAction::GeneratedComponent,
        Some(&apply)
    ));
    assert_eq!(
        payload_base_revision(
            RequestAction::GeneratedComponent,
            None,
            Some(&apply),
            None,
            None,
            None,
            None,
            None
        ),
        Some(17)
    );
}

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
            SceneReplyPayload::Result { data: Map::new() },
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

fn attach_delegated(
    manager: &SceneManager,
    role: DelegationRole,
    run: &str,
    specialist: &str,
) -> String {
    manager
        .attach_delegated(
            "modler-mcp-delegated".to_owned(),
            Arc::new(RecordingControl::default()),
            DelegationFrame {
                version: modler_scene_ipc::DELEGATION_VERSION,
                run_id: run.to_owned(),
                specialist_id: specialist.to_owned(),
                role,
            },
        )
        .unwrap()
}

fn apply_batch(base_revision: u64) -> Map<String, Value> {
    Map::from_iter([
        ("dslVersion".to_owned(), Value::from(1)),
        ("baseRevision".to_owned(), Value::from(base_revision)),
        (
            "commands".to_owned(),
            Value::Array(vec![serde_json::json!({ "type": "add-part" })]),
        ),
    ])
}

fn dispatch_apply(
    manager: &SceneManager,
    attachment_id: &str,
    request_id: &str,
    base_revision: u64,
) -> Result<Receiver<ReplyOutcome>, SceneFailure> {
    manager.dispatch(
        attachment_id,
        request_id,
        RequestAction::Apply,
        Some(apply_batch(base_revision)),
        None,
        now_millis() + 5_000,
    )
}

fn summary_query() -> Map<String, Value> {
    Map::from_iter([("kind".to_owned(), Value::String("summary".to_owned()))])
}

fn reply_result(
    manager: &SceneManager,
    label: &str,
    registration_id: &str,
    generation: u64,
    attachment_id: &str,
    request_id: &str,
    revision: u64,
) -> Result<(), String> {
    manager.reply(
        label,
        registration_id,
        generation,
        attachment_id,
        request_id,
        SceneReplyPayload::Result {
            data: Map::from_iter([("revision".to_owned(), Value::from(revision))]),
        },
    )
}

#[test]
fn delegated_writers_race_at_one_revision_and_only_owner_commits() {
    let manager = manager();
    let (snapshot, sink) = register(&manager, "main", 1);
    let owner = attach_delegated(&manager, DelegationRole::Blockout, "run-1", "blockout-a");
    let loser = attach_delegated(&manager, DelegationRole::Geometry, "run-1", "geometry-b");
    let before = sink.requests().len();

    let owner_receiver = dispatch_apply(&manager, &owner, "apply-owner", 7).unwrap();
    let error = dispatch_apply(&manager, &loser, "apply-loser", 7).unwrap_err();
    assert_eq!(error.code, codes::WRITE_OWNERSHIP_CONFLICT);
    assert_eq!(sink.requests().len(), before + 1);
    let forwarded = sink.requests().pop().unwrap();
    assert_eq!(forwarded.request_id, "apply-owner");
    assert_eq!(forwarded.attachment_id, owner);
    assert!(forwarded.ownership_lease_id.is_some());

    let state = manager.snapshot("main", &snapshot.registration_id).unwrap();
    assert_eq!(state.grants.len(), 2);
    let lease = state.delegated_write_owner.expect("owner lease");
    assert_eq!(lease.attachment_id, owner);
    assert_eq!(lease.run_id, "run-1");
    assert_eq!(lease.specialist_id, "blockout-a");
    assert_eq!(lease.role, "blockout");

    reply_result(
        &manager,
        "main",
        &snapshot.registration_id,
        1,
        &owner,
        "apply-owner",
        8,
    )
    .unwrap();
    match owner_receiver
        .recv_timeout(Duration::from_millis(50))
        .unwrap()
    {
        ReplyOutcome::Result(data) => assert_eq!(data["revision"], 8),
        other => panic!("expected owner result, got {other:?}"),
    }
    // The loser never reached the editor; only the owner committed.
    let names: Vec<_> = sink.requests().into_iter().map(|r| r.request_id).collect();
    assert_eq!(names, vec!["apply-owner".to_owned()]);
}

#[test]
fn cinematic_execute_is_sequence_director_lease_bound() {
    let manager = manager();
    let (snapshot, sink) = register(&manager, "main", 1);
    let director = attach_delegated(
        &manager,
        DelegationRole::SequenceDirector,
        "run-1",
        "sequence-director-a",
    );
    let reviewer = attach_delegated(&manager, DelegationRole::Reviewer, "run-1", "reviewer-a");
    let execute_query = || {
        Map::from_iter([
            ("kind".to_owned(), Value::String("cinematic-plan".to_owned())),
            ("action".to_owned(), Value::String("execute".to_owned())),
            (
                "handle".to_owned(),
                Value::String("cinematic-plan-0123456789abcdef".to_owned()),
            ),
            ("revision".to_owned(), Value::from(7)),
        ])
    };

    // Wrong principal: reviewer cinematic execute fails closed, unforwarded.
    let error = manager
        .dispatch(
            &reviewer,
            "cine-reviewer",
            RequestAction::Inspect,
            None,
            Some(execute_query()),
            now_millis() + 5_000,
        )
        .unwrap_err();
    assert_eq!(error.code, codes::WRITE_OWNERSHIP_CONFLICT);
    assert!(sink.requests().is_empty());

    // Sequence-director principal: lease issued with the principal role
    // and the request forwarded under ownership.
    let receiver = manager
        .dispatch(
            &director,
            "cine-execute",
            RequestAction::Inspect,
            None,
            Some(execute_query()),
            now_millis() + 5_000,
        )
        .unwrap();
    let forwarded = sink.requests().pop().unwrap();
    assert_eq!(forwarded.request_id, "cine-execute");
    assert!(forwarded.ownership_lease_id.is_some());
    let state = manager.snapshot("main", &snapshot.registration_id).unwrap();
    let lease = state.delegated_write_owner.expect("SD lease");
    assert_eq!(lease.role, "sequence-director");
    assert_eq!(lease.attachment_id, director);
    reply_result(
        &manager,
        "main",
        &snapshot.registration_id,
        1,
        &director,
        "cine-execute",
        8,
    )
    .unwrap();
    match receiver.recv_timeout(Duration::from_millis(50)).unwrap() {
        ReplyOutcome::Result(data) => assert_eq!(data["revision"], 8),
        other => panic!("expected SD execute result, got {other:?}"),
    }

    // SD still cannot raw-write through Apply.
    let error = dispatch_apply(&manager, &director, "apply-sd", 8).unwrap_err();
    assert_eq!(error.code, codes::WRITE_OWNERSHIP_CONFLICT);
}

#[test]
fn pinned_parallel_delegated_readers_are_allowed() {
    let manager = manager();
    let (snapshot, sink) = register(&manager, "main", 1);
    let owner = attach_delegated(&manager, DelegationRole::Blockout, "run-1", "blockout-a");
    let reviewer = attach_delegated(&manager, DelegationRole::Reviewer, "run-1", "reviewer-a");
    let director = attach_delegated(&manager, DelegationRole::Director, "run-1", "director-a");
    let state = manager.snapshot("main", &snapshot.registration_id).unwrap();
    assert_eq!(state.grants.len(), 3);

    let _owner_receiver = dispatch_apply(&manager, &owner, "apply-owner", 7).unwrap();
    let _review = manager
        .dispatch(
            &reviewer,
            "review-read",
            RequestAction::Inspect,
            None,
            Some(summary_query()),
            now_millis() + 5_000,
        )
        .unwrap();
    let _director_read = manager
        .dispatch(
            &director,
            "director-read",
            RequestAction::Inspect,
            None,
            Some(summary_query()),
            now_millis() + 5_000,
        )
        .unwrap();
    let requests = sink.requests();
    let ids: Vec<_> = requests
        .iter()
        .map(|request| request.request_id.as_str())
        .collect();
    assert_eq!(ids, vec!["apply-owner", "review-read", "director-read"]);
    // Complete the reviewer read so its attachment is idle before probing a
    // denied write attempt.
    reply_result(
        &manager,
        "main",
        &snapshot.registration_id,
        1,
        &reviewer,
        "review-read",
        7,
    )
    .unwrap();
    // The reviewer's write attempt is rejected before forwarding even though
    // it is an attached pinned reader.
    let denied = dispatch_apply(&manager, &reviewer, "review-write", 7).unwrap_err();
    assert_eq!(denied.code, codes::WRITE_OWNERSHIP_CONFLICT);
    assert_eq!(sink.requests().len(), 3);
    assert_eq!(
        requests
            .iter()
            .find(|request| request.request_id == "apply-owner")
            .unwrap()
            .ownership_lease_id
            .as_deref()
            .is_some(),
        true
    );
}

#[test]
fn delegated_ownership_releases_on_cancel_timeout_failure_and_replacement() {
    // Cancellation / explicit revoke releases ownership.
    {
        let manager = manager();
        let (snapshot, sink) = register(&manager, "main", 1);
        let owner = attach_delegated(&manager, DelegationRole::Blockout, "run-1", "owner");
        let grant = manager
            .snapshot("main", &snapshot.registration_id)
            .unwrap()
            .active_grant
            .unwrap()
            .grant_id;
        let _receiver = dispatch_apply(&manager, &owner, "apply-cancel", 7).unwrap();
        manager
            .revoke("main", &snapshot.registration_id, 1, &grant)
            .unwrap();
        assert!(manager
            .snapshot("main", &snapshot.registration_id)
            .unwrap()
            .delegated_write_owner
            .is_none());
        let next = attach_delegated(&manager, DelegationRole::Geometry, "run-1", "next");
        let before = sink.requests().len();
        let _next_receiver = dispatch_apply(&manager, &next, "apply-next", 7).unwrap();
        assert_eq!(sink.requests().len(), before + 1);
        assert_eq!(
            manager
                .dispatch(
                    &owner,
                    "owner-late",
                    RequestAction::Inspect,
                    None,
                    None,
                    now_millis() + 1000
                )
                .unwrap_err()
                .code,
            codes::SESSION_ENDED
        );
    }

    // Timeout releases ownership and keeps the unknown-outcome barrier.
    {
        let manager = manager();
        let (snapshot, sink) = register(&manager, "main", 1);
        let owner = attach_delegated(&manager, DelegationRole::Blockout, "run-1", "owner");
        let next = attach_delegated(&manager, DelegationRole::Geometry, "run-1", "next");
        let _receiver = dispatch_apply(&manager, &owner, "apply-timeout", 7).unwrap();
        manager.dispatch_timed_out(&owner, "apply-timeout");
        assert!(manager
            .snapshot("main", &snapshot.registration_id)
            .unwrap()
            .delegated_write_owner
            .is_none());
        let before = sink.requests().len();
        let _next_receiver = dispatch_apply(&manager, &next, "apply-next", 7).unwrap();
        assert_eq!(sink.requests().len(), before + 1);
        assert_eq!(
            dispatch_apply(&manager, &owner, "apply-old", 7)
                .unwrap_err()
                .code,
            codes::EDIT_OUTCOME_UNKNOWN
        );
        assert!(reply_result(
            &manager,
            "main",
            &snapshot.registration_id,
            1,
            &owner,
            "apply-timeout",
            8
        )
        .is_err());
    }

    // Failure reply releases ownership; the old worker's late write fails.
    {
        let manager = manager();
        let (snapshot, _) = register(&manager, "main", 1);
        let owner = attach_delegated(&manager, DelegationRole::Blockout, "run-1", "owner");
        let next = attach_delegated(&manager, DelegationRole::Geometry, "run-1", "next");
        let _receiver = dispatch_apply(&manager, &owner, "apply-fail", 7).unwrap();
        manager
            .reply(
                "main",
                &snapshot.registration_id,
                1,
                &owner,
                "apply-fail",
                SceneReplyPayload::Error {
                    code: codes::STALE_REVISION.to_owned(),
                    message: "stale".to_owned(),
                    details: None,
                },
            )
            .unwrap();
        let _next_receiver = dispatch_apply(&manager, &next, "apply-next", 7).unwrap();
        let lost = dispatch_apply(&manager, &owner, "apply-late", 7).unwrap_err();
        assert_eq!(lost.code, codes::WRITE_OWNERSHIP_LOST);
    }

    // Project replacement releases ownership and closes old delegated grants.
    {
        let manager = manager();
        let (snapshot, sink) = register(&manager, "main", 1);
        let owner = attach_delegated(&manager, DelegationRole::Blockout, "run-1", "owner");
        let _receiver = dispatch_apply(&manager, &owner, "apply-before-replace", 7).unwrap();
        let replaced = manager
            .project_changed("main", &snapshot.registration_id, 2, "Replaced".to_owned())
            .unwrap();
        assert!(replaced.grants.is_empty());
        assert!(replaced.delegated_write_owner.is_none());
        let next = attach_delegated(&manager, DelegationRole::Geometry, "run-1", "next");
        let before = sink.requests().len();
        let _next_receiver = dispatch_apply(&manager, &next, "apply-replaced", 7).unwrap();
        assert_eq!(sink.requests().len(), before + 1);
        assert_eq!(
            dispatch_apply(&manager, &owner, "apply-old", 7)
                .unwrap_err()
                .code,
            codes::SESSION_ENDED
        );
    }
}

#[test]
fn user_edit_or_other_writer_advances_revision_and_invalidates_stale_delegated_plan() {
    let manager = manager();
    let (snapshot, sink) = register(&manager, "main", 1);
    let owner = attach_delegated(&manager, DelegationRole::Blockout, "run-1", "owner");
    let reader = attach_delegated(&manager, DelegationRole::Reviewer, "run-1", "reviewer");

    let _apply = dispatch_apply(&manager, &owner, "apply-1", 7).unwrap();
    reply_result(
        &manager,
        "main",
        &snapshot.registration_id,
        1,
        &owner,
        "apply-1",
        8,
    )
    .unwrap();

    // A user edit (observed through a pinned reader) advances revision to 9.
    let _read = manager
        .dispatch(
            &reader,
            "read-9",
            RequestAction::Inspect,
            None,
            Some(summary_query()),
            now_millis() + 5_000,
        )
        .unwrap();
    reply_result(
        &manager,
        "main",
        &snapshot.registration_id,
        1,
        &reader,
        "read-9",
        9,
    )
    .unwrap();
    let state = manager.snapshot("main", &snapshot.registration_id).unwrap();
    assert_eq!(
        state
            .delegated_write_owner
            .as_ref()
            .unwrap()
            .plan_invalidated,
        true
    );

    let before = sink.requests().len();
    let stale = dispatch_apply(&manager, &owner, "apply-stale", 9).unwrap_err();
    assert_eq!(stale.code, codes::STALE_REVISION);
    assert_eq!(
        sink.requests().len(),
        before,
        "stale plan never reached the editor"
    );

    // Reinspect a fresh summary, then recompute at the current revision.
    let _inspect = manager
        .dispatch(
            &owner,
            "inspect-fresh",
            RequestAction::Inspect,
            None,
            Some(summary_query()),
            now_millis() + 5_000,
        )
        .unwrap();
    reply_result(
        &manager,
        "main",
        &snapshot.registration_id,
        1,
        &owner,
        "inspect-fresh",
        9,
    )
    .unwrap();
    assert_eq!(
        manager
            .snapshot("main", &snapshot.registration_id)
            .unwrap()
            .delegated_write_owner
            .as_ref()
            .unwrap()
            .plan_invalidated,
        false
    );
    let _apply_2 = dispatch_apply(&manager, &owner, "apply-2", 9).unwrap();
    assert_eq!(sink.requests().len(), before + 2);
}

#[test]
fn unknown_edit_outcome_requires_reinspection_before_delegated_retry() {
    let manager = manager();
    let (snapshot, sink) = register(&manager, "main", 1);
    let owner = attach_delegated(&manager, DelegationRole::Blockout, "run-1", "owner");
    let _receiver = dispatch_apply(&manager, &owner, "apply-lost", 7).unwrap();
    manager.dispatch_timed_out(&owner, "apply-lost");
    assert_eq!(
        dispatch_apply(&manager, &owner, "apply-blind", 7)
            .unwrap_err()
            .code,
        codes::EDIT_OUTCOME_UNKNOWN
    );

    let before = sink.requests().len();
    let _inspect = manager
        .dispatch(
            &owner,
            "inspect-recover",
            RequestAction::Inspect,
            None,
            Some(summary_query()),
            now_millis() + 5_000,
        )
        .unwrap();
    // The reply alone does not clear the barrier; the socket thread confirms
    // only after the written recovery result and observed revision update.
    reply_result(
        &manager,
        "main",
        &snapshot.registration_id,
        1,
        &owner,
        "inspect-recover",
        8,
    )
    .unwrap();
    assert_eq!(
        dispatch_apply(&manager, &owner, "apply-unconfirmed", 8)
            .unwrap_err()
            .code,
        codes::EDIT_OUTCOME_UNKNOWN
    );
    manager.confirm_recovery_inspection(&owner);
    let _retry = dispatch_apply(&manager, &owner, "apply-recomputed", 8).unwrap();
    assert_eq!(sink.requests().len(), before + 2);
}

#[test]
fn late_delegated_completion_after_release_is_rejected() {
    let manager = manager();
    let (snapshot, sink) = register(&manager, "main", 1);
    let old_owner = attach_delegated(&manager, DelegationRole::Blockout, "run-1", "old");
    let replacement = attach_delegated(&manager, DelegationRole::Geometry, "run-2", "new");
    let _old_receiver = dispatch_apply(&manager, &old_owner, "apply-old", 7).unwrap();
    manager.dispatch_timed_out(&old_owner, "apply-old");

    let before = sink.requests().len();
    let new_receiver = dispatch_apply(&manager, &replacement, "apply-new", 7).unwrap();
    assert_eq!(sink.requests().len(), before + 1);
    // Late renderer completion from the timed-out worker cannot settle the
    // replacement worker's request or mutate the project.
    assert!(reply_result(
        &manager,
        "main",
        &snapshot.registration_id,
        1,
        &old_owner,
        "apply-old",
        8
    )
    .is_err());
    reply_result(
        &manager,
        "main",
        &snapshot.registration_id,
        1,
        &replacement,
        "apply-new",
        8,
    )
    .unwrap();
    match new_receiver
        .recv_timeout(Duration::from_millis(50))
        .unwrap()
    {
        ReplyOutcome::Result(data) => assert_eq!(data["revision"], 8),
        other => panic!("expected replacement result, got {other:?}"),
    }
    // After recovery the old worker may read, but its write cannot displace
    // the new owner.
    let _recover = manager
        .dispatch(
            &old_owner,
            "old-recover",
            RequestAction::Inspect,
            None,
            Some(summary_query()),
            now_millis() + 5_000,
        )
        .unwrap();
    reply_result(
        &manager,
        "main",
        &snapshot.registration_id,
        1,
        &old_owner,
        "old-recover",
        8,
    )
    .unwrap();
    manager.confirm_recovery_inspection(&old_owner);
    let rejected = dispatch_apply(&manager, &old_owner, "apply-late", 8).unwrap_err();
    assert_eq!(rejected.code, codes::WRITE_OWNERSHIP_LOST);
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
