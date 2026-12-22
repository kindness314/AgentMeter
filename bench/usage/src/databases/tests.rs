use super::*;
use serde_json::json;

#[test]
fn restricts_store_paths() {
    assert!(matches("omp", "profiles/demo/stats.db"));
    assert!(!matches("omp", "profiles/../stats.db"));
    assert!(!matches("opencode", "opencode-credentials.db"));
    assert!(matches("dsh", ".segments/sessions.sqlite"));
    assert!(!matches("dsh", "sessions.sqlite-wal"));
    assert!(matches(
        "antigravity",
        "implicit/01234567-abcd-abcd-abcd-0123456789ab.db"
    ));
}

#[test]
fn partial_usage_preserves_zero_and_rejects_overflow() {
    let partial = tokens(&json!({"input_tokens":0,"cache_read_tokens":2})).unwrap();
    assert_eq!(partial.input, Some(0));
    assert_eq!(partial.total, None);
    assert!(tokens(&json!({"output_tokens": (1_u64 << 53) - 1,"reasoning":1})).is_err());
    assert_eq!(tokens(&json!({"input_tokens":4,"output_tokens":3,"reasoning":6,"cache_read_tokens":8,"cache_write_tokens":1})).unwrap().total, Some(22));
}

#[test]
fn aliases_use_known_session_without_opening_paths() {
    let map = HashMap::from([("d:\\logs\\x.jsonl".into(), "canonical".into())]);
    assert_eq!(
        omp_session(&omp_path("D:/LOGS/a/../X.jsonl"), &map),
        "canonical"
    );
    assert_eq!(
        omp_session(
            &omp_path("a\\prefix-01234567-ABCD-abcd-abcd-0123456789ab.JSONL"),
            &map
        ),
        "01234567-abcd-abcd-abcd-0123456789ab"
    );
}
