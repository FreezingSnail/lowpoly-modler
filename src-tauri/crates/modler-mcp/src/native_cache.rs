//! Bounded, per-server conditional inspection and reference memoization.
use serde_json::Value;
use std::collections::BTreeMap;
use std::sync::atomic::{AtomicU64, Ordering};

const MAX_ENTRIES: usize = 64;
const MAX_BYTES: usize = 512 * 1024;
static SERVER_ID: AtomicU64 = AtomicU64::new(1);

#[derive(Default)]
pub(crate) struct NativeCache {
    id: u64,
    next: u64,
    bytes: usize,
    reads: BTreeMap<String, ReadEntry>,
    references: BTreeMap<String, (Value, usize)>,
}
#[derive(Clone)]
pub(crate) struct ReadEntry {
    pub(crate) token: String,
    query: String,
    pub(crate) kind: String,
    pub(crate) revision: u64,
    size: usize,
}

impl NativeCache {
    pub fn new() -> Self {
        use std::time::{SystemTime, UNIX_EPOCH};
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        Self {
            id: (std::process::id() as u64)
                .wrapping_mul(1_000_003)
                .wrapping_add(stamp as u64)
                .wrapping_add(SERVER_ID.fetch_add(1, Ordering::Relaxed)),
            ..Self::default()
        }
    }
    pub fn token_valid(token: &str) -> bool {
        !token.is_empty()
            && token.len() <= 64
            && token
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    }
    pub fn matching(&self, token: &str, query: &str) -> Option<&ReadEntry> {
        self.reads.get(token).filter(|e| e.query == query)
    }
    pub fn reserve(&mut self) -> String {
        let token = format!("m{:x}-{:016x}", self.id, self.next);
        self.next += 1;
        token
    }
    pub fn store(&mut self, token: String, query: String, kind: String, revision: u64) {
        let size = token.len() + query.len() + kind.len() + 16;
        if size > MAX_BYTES {
            return;
        }
        if let Some(old) = self.reads.remove(&token) {
            self.bytes = self.bytes.saturating_sub(old.size);
        }
        self.reads.insert(
            token.clone(),
            ReadEntry {
                token,
                query,
                kind,
                revision,
                size,
            },
        );
        self.bytes += size;
        while self.reads.len() > MAX_ENTRIES || self.bytes > MAX_BYTES {
            if let Some(key) = self.reads.keys().next().cloned() {
                if let Some(v) = self.reads.remove(&key) {
                    self.bytes = self.bytes.saturating_sub(v.size);
                }
            } else {
                break;
            }
        }
    }
    pub fn clear_reads(&mut self) {
        for (_, v) in std::mem::take(&mut self.reads) {
            self.bytes = self.bytes.saturating_sub(v.size);
        }
    }
    pub fn reference(&mut self, key: String, value: Value) -> Value {
        if let Some((v, _)) = self.references.get(&key) {
            return v.clone();
        }
        let size = key.len() + value.to_string().len();
        if size > MAX_BYTES {
            return value;
        }
        while self.references.len() >= MAX_ENTRIES || self.bytes.saturating_add(size) > MAX_BYTES {
            let Some(oldest) = self.references.keys().next().cloned() else {
                return value;
            };
            if let Some((_, old_size)) = self.references.remove(&oldest) {
                self.bytes = self.bytes.saturating_sub(old_size);
            }
        }
        self.references.insert(key, (value.clone(), size));
        self.bytes += size;
        value
    }
    pub fn get_reference(&self, key: &str) -> Option<Value> {
        self.references.get(key).map(|(v, _)| v.clone())
    }
    pub fn clear_references(&mut self) {
        for (_, (_, s)) in std::mem::take(&mut self.references) {
            self.bytes = self.bytes.saturating_sub(s);
        }
    }
    pub fn clear_all(&mut self) {
        self.clear_reads();
        self.clear_references();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn tokens_are_scoped_and_queries_must_match() {
        let mut a = NativeCache::new();
        let b = NativeCache::new();
        let token = a.reserve();
        a.store(token.clone(), "q".into(), "parts".into(), 7);
        assert!(NativeCache::token_valid(&token));
        assert!(a.matching(&token, "q").is_some());
        assert!(a.matching(&token, "other").is_none());
        assert!(b.matching(&token, "q").is_none());
        assert!(!NativeCache::token_valid("bad token"));
        assert!(!NativeCache::token_valid(&"a".repeat(65)));
    }
    #[test]
    fn entries_are_bounded_and_reference_values_reused() {
        let mut c = NativeCache::new();
        for i in 0..MAX_ENTRIES + 3 {
            let t = c.reserve();
            c.store(t, format!("q{i}"), "parts".into(), i as u64);
        }
        assert_eq!(c.reads.len(), MAX_ENTRIES);
        let v = serde_json::json!({"topic":"query"});
        c.reference("key".into(), v.clone());
        assert_eq!(c.get_reference("key"), Some(v));
        c.clear_reads();
        assert_eq!(
            c.get_reference("key"),
            Some(serde_json::json!({"topic":"query"}))
        );
    }

    #[test]
    fn newest_read_token_survives_more_than_one_hundred_insertions() {
        let mut cache = NativeCache::new();
        let mut newest = String::new();
        for i in 0..110 {
            newest = cache.reserve();
            cache.store(newest.clone(), format!("q{i}"), "parts".into(), i);
        }

        assert_eq!(cache.reads.len(), MAX_ENTRIES);
        assert!(cache.matching(&newest, "q109").is_some());
    }

    #[test]
    fn newest_reference_survives_capacity_eviction() {
        let mut cache = NativeCache::new();
        for i in 0..MAX_ENTRIES {
            cache.reference(format!("key-{i:03}"), serde_json::json!({"i": i}));
        }
        let newest = serde_json::json!({"newest": true});
        cache.reference("!newest".into(), newest.clone());

        assert_eq!(cache.get_reference("!newest"), Some(newest));
        assert_eq!(cache.references.len(), MAX_ENTRIES);
    }
}
