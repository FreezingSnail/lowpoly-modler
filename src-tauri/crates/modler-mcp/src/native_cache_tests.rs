use super::*;
use std::sync::atomic::{AtomicUsize, Ordering};

struct TestTransport {
    response: Mutex<Result<Value, SceneTransportError>>,
    calls: AtomicUsize,
    last_query: Mutex<Option<Map<String, Value>>>,
}

impl Default for TestTransport {
    fn default() -> Self {
        Self {
            response: Mutex::new(Err(SceneTransportError::new(
                codes::INCOMPATIBLE,
                "no response configured",
            ))),
            calls: AtomicUsize::new(0),
            last_query: Mutex::new(None),
        }
    }
}

impl TestTransport {
    fn responding(value: Value) -> Self {
        Self {
            response: Mutex::new(Ok(value)),
            ..Self::default()
        }
    }

    fn inspect_response(
        &self,
        query: Option<Map<String, Value>>,
    ) -> Result<Value, SceneTransportError> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        *self.last_query.lock().unwrap() = query;
        self.response.lock().unwrap().clone()
    }
}

macro_rules! unused_transport_methods {
    ($($name:ident($arg:ident: $ty:ty)),* $(,)?) => { $(
        fn $name(&self, $arg: $ty) -> TransportFuture<'_, Result<Value, SceneTransportError>> {
            let _ = $arg;
            Box::pin(async { Err(SceneTransportError::new(codes::INCOMPATIBLE, "unused test transport method")) })
        }
    )* };
}

impl SceneTransport for TestTransport {
    fn inspect(
        &self,
        query: Option<Map<String, Value>>,
    ) -> TransportFuture<'_, Result<Value, SceneTransportError>> {
        Box::pin(async move { self.inspect_response(query) })
    }
    unused_transport_methods!(
        apply(batch: Value), render(request: Value), export(request: Value),
        save_project(request: Value), snapshot_project(request: Value),
        new_project(request: Value), open_project(request: Value),
        import_model(request: Value), insert_component(request: Value),
        assign_normal_map(request: Value),
    );
}

fn args(query: Value) -> JsonObject {
    query.as_object().cloned().unwrap_or_default()
}

fn text(result: &CallToolResult) -> &str {
    result
        .content
        .first()
        .and_then(|item| match item {
            ContentBlock::Text(t) => Some(t.text.as_str()),
            _ => None,
        })
        .expect("inspection result has text")
}

fn stored_fixture(revision: u64) -> Value {
    json!({"kind":"parts", "revision":revision, "items":(0..20).map(|n| json!({"id":format!("part-{n}"),"name":format!("Part {n}")})).collect::<Vec<_>>(), "nextCursor":null})
}

fn extract_token(result: &CallToolResult) -> String {
    let encoded = text(result);
    assert!(
        encoded.contains("cacheToken"),
        "expected full TOON with cache token: {encoded}"
    );
    encoded
        .lines()
        .find_map(|line| line.strip_prefix("cacheToken: "))
        .expect("cache token row")
        .to_owned()
}

#[tokio::test]
async fn both_profiles_store_then_accept_verified_match_with_small_toon_receipt() {
    for profile in [CatalogProfile::Full, CatalogProfile::Compact] {
        let transport = Arc::new(TestTransport::responding(stored_fixture(7)));
        let server = SceneServer::with_profile(transport.clone(), profile);
        let first = server
            .inspect_value(args(json!({"query":{"kind":"parts"},"remember":true})))
            .await;
        let token = extract_token(&first);
        let first_bytes = text(&first).len();
        assert!(first_bytes > 40);

        *transport.response.lock().unwrap() =
            Ok(json!({"_modlerUnchanged":true,"kind":"parts","revision":7}));
        let second = server
            .inspect_value(args(json!({"query":{"kind":"parts"},"ifUnchanged":token})))
            .await;
        let receipt = text(&second);
        let receipt_bytes = receipt.len();
        eprintln!(
            "native cache {profile:?}: full={first_bytes} bytes receipt={receipt_bytes} bytes"
        );
        assert!(receipt.contains("unchanged: true"), "{receipt}");
        assert!(
            receipt.len() < text(&first).len(),
            "receipt={} full={}",
            receipt.len(),
            text(&first).len()
        );
        let sent = transport.last_query.lock().unwrap().clone().unwrap();
        assert_eq!(sent["_modlerCache"]["match"], json!(token));
        assert!(sent["_modlerCache"]["store"].as_str().is_some());
    }
}

#[tokio::test]
async fn fresh_server_same_query_does_not_accept_an_unmatched_marker() {
    let t1 = Arc::new(TestTransport::responding(stored_fixture(7)));
    let s1 = SceneServer::with_profile(t1, CatalogProfile::Full);
    let token = extract_token(
        &s1.inspect_value(args(json!({"query":{"kind":"parts"},"remember":true})))
            .await,
    );
    let t2 = Arc::new(TestTransport::responding(
        json!({"_modlerUnchanged":true,"kind":"parts","revision":7,"parts":[]}),
    ));
    let s2 = SceneServer::with_profile(t2.clone(), CatalogProfile::Full);
    let result = s2
        .inspect_value(args(json!({"query":{"kind":"parts"},"ifUnchanged":token})))
        .await;
    assert_eq!(
        result.is_error,
        Some(true),
        "unmatched marker must be rejected"
    );
    assert!(
        !t2.last_query.lock().unwrap().as_ref().unwrap()["_modlerCache"]
            .get("match")
            .is_some()
    );
}

#[tokio::test]
async fn query_mismatch_and_malformed_markers_fall_back_to_full_value() {
    let t = Arc::new(TestTransport::responding(stored_fixture(7)));
    let server = SceneServer::with_profile(t.clone(), CatalogProfile::Compact);
    let token = extract_token(
        &server
            .inspect_value(args(
                json!({"query":{"kind":"parts","cursor":{"revision":7,"offset":0}},"remember":true}),
            ))
            .await,
    );
    *t.response.lock().unwrap() =
        Ok(json!({"kind":"parts","revision":7,"items":[{"id":"fresh"}],"nextCursor":null}));
    let mismatch = server.inspect_value(args(json!({"query":{"kind":"parts","cursor":{"revision":7,"offset":1}},"ifUnchanged":token}))).await;
    assert!(text(&mismatch).contains("fresh"));
    assert!(!text(&mismatch).contains("unchanged: true"));
    assert!(text(&mismatch).contains("cacheToken:"));
    let sent = t.last_query.lock().unwrap().clone().unwrap();
    assert!(
        sent["_modlerCache"].get("match").is_none(),
        "cursor mismatch must not send prior token"
    );
    for marker in [json!(true), json!("yes"), json!(false)] {
        *t.response.lock().unwrap() = Ok(
            json!({"_modlerUnchanged":marker,"kind":"parts","revision":7,"parts":[{"id":"fallback"}]}),
        );
        let result = server
            .inspect_value(args(
                json!({"query":{"kind":"parts","cursor":{"revision":7,"offset":0}},"ifUnchanged":token}),
            ))
            .await;
        assert_eq!(
            result.is_error,
            Some(true),
            "malformed/unmatched marker must be rejected"
        );
    }
    *t.response.lock().unwrap() = Ok(json!({
        "_modlerUnchanged":true,
        "kind":"parts",
        "revision":7,
        "cacheToken":"old-token",
        "store":"new-token"
    }));
    let mixed = server
        .inspect_value(args(json!({
            "query":{"kind":"parts","cursor":{"revision":7,"offset":0}},
            "ifUnchanged":token
        })))
        .await;
    assert_eq!(
        mixed.is_error,
        Some(true),
        "mixed old/new editor marker must be rejected"
    );
}

#[tokio::test]
async fn revision_mismatch_and_transport_error_do_not_emit_receipt() {
    let t = Arc::new(TestTransport::responding(stored_fixture(7)));
    let server = SceneServer::with_profile(t.clone(), CatalogProfile::Full);
    let token = extract_token(
        &server
            .inspect_value(args(json!({"query":{"kind":"parts"},"remember":true})))
            .await,
    );
    *t.response.lock().unwrap() =
        Ok(json!({"_modlerUnchanged":true,"kind":"parts","revision":8,"parts":[{"id":"changed"}]}));
    let result = server
        .inspect_value(args(json!({"query":{"kind":"parts"},"ifUnchanged":token})))
        .await;
    assert_eq!(
        result.is_error,
        Some(true),
        "revision mismatch marker must be rejected"
    );
    *t.response.lock().unwrap() = Err(SceneTransportError::new(
        codes::APP_UNAVAILABLE,
        "fixture failure",
    ));
    let error = server
        .inspect_value(args(json!({"query":{"kind":"parts"},"remember":true})))
        .await;
    assert_eq!(error.is_error, Some(true));
}
