#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::fs;
use std::path::{Path, PathBuf};

fn fixtures() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/v2")
}

fn json_files(dir: &Path) -> Vec<PathBuf> {
    let mut files: Vec<PathBuf> = fs::read_dir(dir)
        .expect("fixture dir")
        .filter_map(Result::ok)
        .map(|entry| entry.path())
        .filter(|path| {
            path.extension().is_some_and(|ext| ext == "json")
                && !path
                    .file_name()
                    .and_then(|name| name.to_str())
                    .is_some_and(|name| name.ends_with(".expected.json"))
        })
        .collect();
    files.sort();
    files
}

fn expected_path(input: &Path) -> PathBuf {
    let name = input
        .file_name()
        .and_then(|name| name.to_str())
        .expect("fixture filename");
    input.with_file_name(name.replace(".json", ".expected.json"))
}

#[test]
fn golden_valid_migrate_and_degrade_match_expected_canonical_json() {
    for kind in ["valid", "migrate", "degrade"] {
        let files = json_files(&fixtures().join(kind));
        assert!(!files.is_empty(), "no {kind} fixtures");
        for input in files {
            let raw = fs::read_to_string(&input).expect("read input");
            let expected = fs::read_to_string(expected_path(&input)).expect("read expected");
            let out = pixel_notes::normalize_json(&raw).expect("normalize ok");
            assert!(!out.read_only, "{} should be writable", input.display());
            assert_eq!(
                out.json,
                expected.trim_end(),
                "golden mismatch: {}",
                input.display()
            );
            assert!(
                !out.json.ends_with('\n'),
                "canonical JSON must not end with newline"
            );
            let second = pixel_notes::normalize_json(&out.json).expect("idempotent");
            assert_eq!(out.json, second.json, "normalize must be idempotent");
        }
    }
}

#[test]
fn golden_future_versions_stay_read_only_and_value_preserving() {
    let files = json_files(&fixtures().join("readonly"));
    assert!(!files.is_empty(), "no readonly fixtures");
    for input in files {
        let raw = fs::read_to_string(&input).expect("read input");
        let input_value: serde_json::Value = serde_json::from_str(&raw).expect("input json");
        let out = pixel_notes::normalize_json(&raw).expect("future readable");
        assert!(out.read_only, "{} must be read-only", input.display());
        assert!(!out.json.ends_with('\n'));
        let out_value: serde_json::Value = serde_json::from_str(&out.json).expect("output json");
        assert_eq!(
            out_value,
            input_value,
            "future values must be preserved: {}",
            input.display()
        );
    }
}
