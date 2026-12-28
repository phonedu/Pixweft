//! Pixweft note contract (`NoteDoc v0`).
//!
//! This crate is the single source of truth for note validation, normalization
//! and canonical JSON serialization. It deliberately does not share any types
//! with `pixel-core`'s project `Document`: notes are a separate library, never
//! written into `.pxproj`.
//!
//! Normalization rules (M1, see the design doc §3.1):
//! 1. `refs` follow `blocks`: orphan refs are dropped, refs are ordered by the
//!    first block that uses them, duplicate ref ids keep the first entry.
//! 2. Unknown `block.type` / `ref.kind` entries are preserved verbatim
//!    (including unknown fields); known entries also keep unknown fields.
//! 3. A snapshot block whose `ref` is missing or unknown degrades in place to
//!    a text block with `[快照引用缺失]`, keeping its block id.
//! 4. Structurally damaged blocks / refs are dropped instead of rejecting the
//!    whole note.
//! 5. Future `schemaVersion` documents are preserved read-only (canonical JSON
//!    only; no schema rewrite, no limit rejection).
//! 6. Limits: normalized compact JSON <= 256 KiB and <= 500 blocks; errors use
//!    stable codes (`invalid_json`, `invalid_schema`, `too_large`,
//!    `too_many_blocks`).
//! 7. Identity fields are UUIDs: top-level `id`, `blocks[].id` and `refs[].id`
//!    accept the canonical 8-4-4-4-12 hex form only. Blocks/refs with a bad id
//!    are treated as damaged and dropped (top-level bad id rejects the note).
//!    `createdAt` / `updatedAt` are required positive millisecond integers.

#![deny(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::collections::{HashMap, HashSet};

use serde_json::{Map, Value};

pub const NOTE_FORMAT: &str = "pixweft-note";
pub const NOTE_SCHEMA_VERSION: u32 = 1;
pub const MAX_NOTE_BYTES: usize = 256 * 1024;
pub const MAX_NOTE_BLOCKS: usize = 500;
pub const MISSING_SNAPSHOT_TEXT: &str = "[快照引用缺失]";

const BLOCK_TEXT: &str = "text";
const BLOCK_SNAPSHOT: &str = "snapshot";
const REF_SNAPSHOT: &str = "snapshot";

const DOC_KEYS: &[&str] = &[
    "format",
    "schemaVersion",
    "id",
    "title",
    "revision",
    "createdAt",
    "updatedAt",
    "blocks",
    "refs",
];
const TEXT_BLOCK_KEYS: &[&str] = &["id", "type", "text"];
const SNAPSHOT_BLOCK_KEYS: &[&str] = &["id", "type", "ref"];
const SNAPSHOT_REF_KEYS: &[&str] = &[
    "id",
    "kind",
    "projectId",
    "frameId",
    "layerId",
    "frameIndex",
    "canvasW",
    "canvasH",
    "labelSnapshot",
];

/// Stable error code + human-readable message returned across the WASM boundary.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NoteError {
    pub code: &'static str,
    pub message: String,
}

impl NoteError {
    fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }

    /// JSON payload used by `pixel-wasm` to build the JS error message.
    pub fn to_json(&self) -> String {
        let mut obj = Map::new();
        obj.insert("code".into(), Value::String(self.code.into()));
        obj.insert("message".into(), Value::String(self.message.clone()));
        serde_json::to_string(&Value::Object(obj)).unwrap_or_else(|_| {
            format!(
                "{{\"code\":\"{}\",\"message\":\"normalize failed\"}}",
                self.code
            )
        })
    }
}

/// Result of normalization. `read_only` is true for future schema versions.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NormalizedNote {
    pub json: String,
    pub read_only: bool,
}

/// Note document (`NoteDoc v0`). Unknown top-level fields are preserved.
#[derive(Debug, Clone, PartialEq)]
pub struct NoteDoc {
    pub format: String,
    pub schema_version: u32,
    pub id: String,
    pub title: String,
    pub revision: u64,
    pub created_at: i64,
    pub updated_at: i64,
    pub blocks: Vec<NoteBlock>,
    pub refs: Vec<NoteRef>,
    pub extra: Map<String, Value>,
}

/// Tagged block enum: known v0 blocks are typed, everything else is kept raw.
#[derive(Debug, Clone, PartialEq)]
pub enum NoteBlock {
    Text {
        id: String,
        text: String,
        extra: Map<String, Value>,
    },
    Snapshot {
        id: String,
        ref_id: String,
        extra: Map<String, Value>,
    },
    Unknown {
        id: String,
        block_type: String,
        raw: Map<String, Value>,
    },
}

impl NoteBlock {
    pub fn id(&self) -> &str {
        match self {
            NoteBlock::Text { id, .. }
            | NoteBlock::Snapshot { id, .. }
            | NoteBlock::Unknown { id, .. } => id,
        }
    }

    pub fn block_type(&self) -> &str {
        match self {
            NoteBlock::Text { .. } => BLOCK_TEXT,
            NoteBlock::Snapshot { .. } => BLOCK_SNAPSHOT,
            NoteBlock::Unknown { block_type, .. } => block_type,
        }
    }

    /// The ref id a block points at, if any. Unknown future block types may
    /// also carry a `ref` field; keep the corresponding ref rather than
    /// dropping it as an orphan.
    pub fn referenced_ref(&self) -> Option<&str> {
        match self {
            NoteBlock::Snapshot { ref_id, .. } => Some(ref_id),
            NoteBlock::Unknown { raw, .. } => raw
                .get("ref")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty()),
            NoteBlock::Text { .. } => None,
        }
    }
}

/// Tagged ref enum. Snapshot refs are typed; future kinds stay raw.
#[derive(Debug, Clone, PartialEq)]
pub enum NoteRef {
    Snapshot(SnapshotRef),
    Unknown {
        id: String,
        kind: String,
        raw: Map<String, Value>,
    },
}

impl NoteRef {
    pub fn id(&self) -> &str {
        match self {
            NoteRef::Snapshot(ref snap) => &snap.id,
            NoteRef::Unknown { id, .. } => id,
        }
    }

    pub fn kind(&self) -> &str {
        match self {
            NoteRef::Snapshot(_) => REF_SNAPSHOT,
            NoteRef::Unknown { kind, .. } => kind,
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct SnapshotRef {
    pub id: String,
    pub project_id: String,
    pub frame_id: Option<String>,
    pub layer_id: Option<String>,
    pub frame_index: u64,
    pub canvas_w: u32,
    pub canvas_h: u32,
    pub label_snapshot: String,
    pub extra: Map<String, Value>,
}

/// Normalize a note JSON string into canonical compact JSON.
pub fn normalize_json(input: &str) -> Result<NormalizedNote, NoteError> {
    let value: Value =
        serde_json::from_str(input).map_err(|e| NoteError::new("invalid_json", e.to_string()))?;
    normalize_value(value)
}

/// Normalize an already parsed JSON value.
pub fn normalize_value(value: Value) -> Result<NormalizedNote, NoteError> {
    let obj = value
        .as_object()
        .ok_or_else(|| NoteError::new("invalid_schema", "note root must be an object"))?;

    let format = obj
        .get("format")
        .and_then(Value::as_str)
        .ok_or_else(|| NoteError::new("invalid_schema", "format must be a string"))?;
    if format != NOTE_FORMAT {
        return Err(NoteError::new(
            "invalid_schema",
            format!("format must be {NOTE_FORMAT}"),
        ));
    }

    let schema_version = obj
        .get("schemaVersion")
        .and_then(Value::as_u64)
        .ok_or_else(|| NoteError::new("invalid_schema", "schemaVersion must be an integer"))?;

    if schema_version > NOTE_SCHEMA_VERSION as u64 {
        // Future versions are read-only: keep every field as data, only
        // canonicalize key ordering. Never enforce v0 block/ref rules or
        // limits on a document we do not understand.
        let json = canonical_string(&value)?;
        return Ok(NormalizedNote {
            json,
            read_only: true,
        });
    }
    if schema_version < NOTE_SCHEMA_VERSION as u64 {
        return Err(NoteError::new(
            "invalid_schema",
            format!("unsupported schemaVersion {schema_version}"),
        ));
    }

    let id = required_uuid(obj, "id")?;
    let title = optional_string(obj, "title")?.unwrap_or_default();
    let revision = optional_positive_int(obj, "revision")?.unwrap_or(1);
    let created_at = required_positive_i64(obj, "createdAt")?;
    let updated_at = required_positive_i64(obj, "updatedAt")?;

    let raw_blocks = match obj.get("blocks") {
        None | Some(Value::Null) => &Vec::new(),
        Some(Value::Array(items)) => items,
        Some(_) => return Err(NoteError::new("invalid_schema", "blocks must be an array")),
    };
    let raw_refs = match obj.get("refs") {
        None | Some(Value::Null) => &Vec::new(),
        Some(Value::Array(items)) => items,
        Some(_) => return Err(NoteError::new("invalid_schema", "refs must be an array")),
    };

    let mut ref_map: HashMap<String, NoteRef> = HashMap::new();
    for raw_ref in raw_refs {
        if let Some(parsed) = parse_ref(raw_ref) {
            // UUIDs are case-insensitive: bind refs and block references on a
            // lowercase key while keeping each stored id string verbatim.
            let ref_id = parsed.id().to_ascii_lowercase();
            ref_map.entry(ref_id).or_insert(parsed);
        }
    }

    let mut blocks: Vec<NoteBlock> = Vec::with_capacity(raw_blocks.len());
    let mut refs: Vec<NoteRef> = Vec::new();
    let mut used_refs: HashSet<String> = HashSet::new();

    for raw_block in raw_blocks {
        if let Some(block) = parse_block(raw_block) {
            // Snapshot blocks pointing at a missing/damaged ref degrade in
            // place to a text block (keeping id and position).
            let block = match block {
                NoteBlock::Snapshot { id, ref_id, extra } => {
                    if ref_map.contains_key(&ref_id.to_ascii_lowercase()) {
                        NoteBlock::Snapshot { id, ref_id, extra }
                    } else {
                        NoteBlock::Text {
                            id,
                            text: MISSING_SNAPSHOT_TEXT.to_string(),
                            extra,
                        }
                    }
                }
                other => other,
            };
            if let Some(ref_id) = block.referenced_ref() {
                let key = ref_id.to_ascii_lowercase();
                if let Some(note_ref) = ref_map.get(&key) {
                    if used_refs.insert(key) {
                        refs.push(note_ref.clone());
                    }
                }
            }
            blocks.push(block);
        }
    }

    let doc = NoteDoc {
        format: NOTE_FORMAT.to_string(),
        schema_version: NOTE_SCHEMA_VERSION,
        id,
        title,
        revision,
        created_at,
        updated_at,
        blocks,
        refs,
        extra: extras(obj, DOC_KEYS),
    };

    let value = doc_to_value(&doc);
    let json = canonical_string(&value)?;

    if doc.blocks.len() > MAX_NOTE_BLOCKS {
        return Err(NoteError::new(
            "too_many_blocks",
            format!(
                "note has {} blocks (limit {MAX_NOTE_BLOCKS})",
                doc.blocks.len()
            ),
        ));
    }
    if json.len() > MAX_NOTE_BYTES {
        return Err(NoteError::new(
            "too_large",
            format!("note is {} bytes (limit {MAX_NOTE_BYTES})", json.len()),
        ));
    }

    Ok(NormalizedNote {
        json,
        read_only: false,
    })
}

fn canonical_string(value: &Value) -> Result<String, NoteError> {
    serde_json::to_string(value)
        .map_err(|e| NoteError::new("invalid_json", format!("cannot serialize note: {e}")))
}

fn is_uuid(value: &str) -> bool {
    let bytes = value.as_bytes();
    if bytes.len() != 36 {
        return false;
    }
    for (index, byte) in bytes.iter().enumerate() {
        let allowed_hyphen = matches!(index, 8 | 13 | 18 | 23);
        if allowed_hyphen {
            if *byte != b'-' {
                return false;
            }
        } else if !byte.is_ascii_hexdigit() {
            return false;
        }
    }
    true
}

fn required_uuid(obj: &Map<String, Value>, key: &str) -> Result<String, NoteError> {
    match obj.get(key) {
        Some(Value::String(s)) if is_uuid(s) => Ok(s.clone()),
        _ => Err(NoteError::new(
            "invalid_schema",
            format!("{key} must be a UUID string"),
        )),
    }
}

fn optional_string(obj: &Map<String, Value>, key: &str) -> Result<Option<String>, NoteError> {
    match obj.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) => Ok(Some(s.clone())),
        Some(_) => Err(NoteError::new(
            "invalid_schema",
            format!("{key} must be a string"),
        )),
    }
}

fn required_positive_i64(obj: &Map<String, Value>, key: &str) -> Result<i64, NoteError> {
    match obj.get(key) {
        Some(Value::Number(n)) => match n.as_i64() {
            Some(value) if value >= 1 => Ok(value),
            _ => Err(NoteError::new(
                "invalid_schema",
                format!("{key} must be a positive integer"),
            )),
        },
        _ => Err(NoteError::new(
            "invalid_schema",
            format!("{key} must be a positive integer"),
        )),
    }
}

fn optional_positive_int(obj: &Map<String, Value>, key: &str) -> Result<Option<u64>, NoteError> {
    match obj.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Number(n)) => match n.as_u64() {
            Some(v) if v >= 1 => Ok(Some(v)),
            _ => Err(NoteError::new(
                "invalid_schema",
                format!("{key} must be a positive integer"),
            )),
        },
        Some(_) => Err(NoteError::new(
            "invalid_schema",
            format!("{key} must be a positive integer"),
        )),
    }
}

fn extras(obj: &Map<String, Value>, known: &[&str]) -> Map<String, Value> {
    let mut out = Map::new();
    for (key, value) in obj {
        if !known.contains(&key.as_str()) {
            out.insert(key.clone(), value.clone());
        }
    }
    out
}

fn parse_block(value: &Value) -> Option<NoteBlock> {
    let obj = value.as_object()?;
    let id = obj
        .get("id")
        .and_then(Value::as_str)
        .filter(|s| is_uuid(s))?
        .to_string();
    let block_type = obj
        .get("type")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())?;

    match block_type {
        BLOCK_TEXT => {
            let text = obj.get("text").and_then(Value::as_str)?.to_string();
            Some(NoteBlock::Text {
                id,
                text,
                extra: extras(obj, TEXT_BLOCK_KEYS),
            })
        }
        BLOCK_SNAPSHOT => {
            let extra = extras(obj, SNAPSHOT_BLOCK_KEYS);
            match obj
                .get("ref")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            {
                Some(ref_id) => Some(NoteBlock::Snapshot {
                    id,
                    ref_id: ref_id.to_string(),
                    extra,
                }),
                None => Some(NoteBlock::Text {
                    id,
                    text: MISSING_SNAPSHOT_TEXT.to_string(),
                    extra,
                }),
            }
        }
        _ => Some(NoteBlock::Unknown {
            id,
            block_type: block_type.to_string(),
            raw: obj.clone(),
        }),
    }
}

fn parse_ref(value: &Value) -> Option<NoteRef> {
    let obj = value.as_object()?;
    let id = obj
        .get("id")
        .and_then(Value::as_str)
        .filter(|s| is_uuid(s))?
        .to_string();
    let kind = obj
        .get("kind")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())?;

    match kind {
        REF_SNAPSHOT => {
            let project_id = obj
                .get("projectId")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())?
                .to_string();
            let frame_id = parse_optional_ref_string(obj, "frameId")?;
            let layer_id = parse_optional_ref_string(obj, "layerId")?;
            let frame_index = obj.get("frameIndex").and_then(Value::as_u64)?;
            let canvas_w = obj
                .get("canvasW")
                .and_then(Value::as_u64)
                .and_then(|v| u32::try_from(v).ok())
                .filter(|v| *v > 0)?;
            let canvas_h = obj
                .get("canvasH")
                .and_then(Value::as_u64)
                .and_then(|v| u32::try_from(v).ok())
                .filter(|v| *v > 0)?;
            let label_snapshot = obj.get("labelSnapshot")?.as_str()?.to_string();
            Some(NoteRef::Snapshot(SnapshotRef {
                id,
                project_id,
                frame_id,
                layer_id,
                frame_index,
                canvas_w,
                canvas_h,
                label_snapshot,
                extra: extras(obj, SNAPSHOT_REF_KEYS),
            }))
        }
        _ => Some(NoteRef::Unknown {
            id,
            kind: kind.to_string(),
            raw: obj.clone(),
        }),
    }
}

fn parse_optional_ref_string(obj: &Map<String, Value>, key: &str) -> Option<Option<String>> {
    match obj.get(key) {
        None | Some(Value::Null) => Some(None),
        Some(Value::String(s)) if !s.is_empty() => Some(Some(s.clone())),
        _ => None,
    }
}

fn insert_extra(map: &mut Map<String, Value>, extra: &Map<String, Value>, known: &[&str]) {
    for (key, value) in extra {
        if !known.contains(&key.as_str()) {
            map.insert(key.clone(), value.clone());
        }
    }
}

fn doc_to_value(doc: &NoteDoc) -> Value {
    let mut obj = Map::new();
    obj.insert("format".into(), Value::String(doc.format.clone()));
    obj.insert("schemaVersion".into(), Value::from(doc.schema_version));
    obj.insert("id".into(), Value::String(doc.id.clone()));
    obj.insert("title".into(), Value::String(doc.title.clone()));
    obj.insert("revision".into(), Value::from(doc.revision));
    obj.insert("createdAt".into(), Value::from(doc.created_at));
    obj.insert("updatedAt".into(), Value::from(doc.updated_at));
    obj.insert(
        "blocks".into(),
        Value::Array(doc.blocks.iter().map(block_to_value).collect()),
    );
    obj.insert(
        "refs".into(),
        Value::Array(doc.refs.iter().map(ref_to_value).collect()),
    );
    insert_extra(&mut obj, &doc.extra, DOC_KEYS);
    Value::Object(obj)
}

fn block_to_value(block: &NoteBlock) -> Value {
    match block {
        NoteBlock::Text { id, text, extra } => {
            let mut obj = Map::new();
            obj.insert("id".into(), Value::String(id.clone()));
            obj.insert("type".into(), Value::String(BLOCK_TEXT.into()));
            obj.insert("text".into(), Value::String(text.clone()));
            insert_extra(&mut obj, extra, TEXT_BLOCK_KEYS);
            Value::Object(obj)
        }
        NoteBlock::Snapshot { id, ref_id, extra } => {
            let mut obj = Map::new();
            obj.insert("id".into(), Value::String(id.clone()));
            obj.insert("type".into(), Value::String(BLOCK_SNAPSHOT.into()));
            obj.insert("ref".into(), Value::String(ref_id.clone()));
            insert_extra(&mut obj, extra, SNAPSHOT_BLOCK_KEYS);
            Value::Object(obj)
        }
        NoteBlock::Unknown { raw, .. } => Value::Object(raw.clone()),
    }
}

fn ref_to_value(note_ref: &NoteRef) -> Value {
    match note_ref {
        NoteRef::Unknown { raw, .. } => Value::Object(raw.clone()),
        NoteRef::Snapshot(snap) => {
            let mut obj = Map::new();
            obj.insert("id".into(), Value::String(snap.id.clone()));
            obj.insert("kind".into(), Value::String(REF_SNAPSHOT.into()));
            obj.insert("projectId".into(), Value::String(snap.project_id.clone()));
            if let Some(frame_id) = &snap.frame_id {
                obj.insert("frameId".into(), Value::String(frame_id.clone()));
            }
            obj.insert(
                "layerId".into(),
                match &snap.layer_id {
                    Some(layer_id) => Value::String(layer_id.clone()),
                    None => Value::Null,
                },
            );
            obj.insert("frameIndex".into(), Value::from(snap.frame_index));
            obj.insert("canvasW".into(), Value::from(snap.canvas_w));
            obj.insert("canvasH".into(), Value::from(snap.canvas_h));
            obj.insert(
                "labelSnapshot".into(),
                Value::String(snap.label_snapshot.clone()),
            );
            insert_extra(&mut obj, &snap.extra, SNAPSHOT_REF_KEYS);
            Value::Object(obj)
        }
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

    use super::*;
    use serde_json::json;

    fn uid(n: u64) -> String {
        format!("00000000-0000-4000-8000-{n:012x}")
    }

    fn valid_doc() -> Value {
        json!({
            "format": "pixweft-note",
            "schemaVersion": 1,
            "id": uid(1),
            "title": "星点小鸟 · 设定",
            "revision": 7,
            "createdAt": 1798360000000i64,
            "updatedAt": 1798363600000i64,
            "blocks": [
                { "id": uid(101), "type": "text", "text": "第一段\n第二行" },
                { "id": uid(102), "type": "snapshot", "ref": uid(201) },
                { "id": uid(103), "type": "text", "text": "" }
            ],
            "refs": [
                {
                    "id": uid(201),
                    "kind": "snapshot",
                    "projectId": "p1",
                    "frameId": "F3",
                    "layerId": null,
                    "frameIndex": 2,
                    "canvasW": 32,
                    "canvasH": 32,
                    "labelSnapshot": "星点小鸟"
                }
            ]
        })
    }

    fn normalize_value_ok(value: Value) -> Value {
        let out = normalize_value(value).expect("normalize ok");
        serde_json::from_str(&out.json).expect("json parses")
    }

    #[test]
    fn normalizes_valid_document_and_is_stable() {
        let first = normalize_json(&valid_doc().to_string()).expect("ok");
        assert!(!first.read_only);
        let second = normalize_json(&first.json).expect("ok");
        assert_eq!(first.json, second.json);
        let value: Value = serde_json::from_str(&first.json).expect("json");
        assert_eq!(value["format"], NOTE_FORMAT);
        assert_eq!(value["schemaVersion"], 1);
        assert_eq!(value["blocks"].as_array().map(Vec::len), Some(3));
        assert_eq!(value["refs"][0]["layerId"], Value::Null);
    }

    #[test]
    fn refs_follow_blocks_and_drop_orphans_and_duplicates() {
        let mut doc = valid_doc();
        doc["refs"] = json!([
            { "id": uid(202), "kind": "snapshot", "projectId": "p1", "frameIndex": 0, "canvasW": 1, "canvasH": 1, "labelSnapshot": "orphan" },
            { "id": uid(204), "kind": "snapshot", "projectId": "p1", "frameIndex": 1, "canvasW": 8, "canvasH": 8, "labelSnapshot": "two" },
            { "id": uid(203), "kind": "snapshot", "projectId": "p1", "frameIndex": 2, "canvasW": 32, "canvasH": 32, "labelSnapshot": "first" },
            { "id": uid(203), "kind": "snapshot", "projectId": "p1", "frameIndex": 9, "canvasW": 99, "canvasH": 99, "labelSnapshot": "duplicate" }
        ]);
        doc["blocks"] = json!([
            { "id": uid(101), "type": "snapshot", "ref": uid(203) },
            { "id": uid(102), "type": "text", "text": "middle" },
            { "id": uid(103), "type": "snapshot", "ref": uid(203) },
            { "id": uid(104), "type": "snapshot", "ref": uid(204) }
        ]);
        let out = normalize_value_ok(doc);
        let refs = out["refs"].as_array().expect("refs");
        assert_eq!(refs.len(), 2);
        assert_eq!(refs[0]["id"], uid(203));
        assert_eq!(refs[0]["frameIndex"], 2);
        assert_eq!(refs[1]["id"], uid(204));
    }

    #[test]
    fn missing_or_damaged_ref_degrades_snapshot_in_place() {
        let mut doc = valid_doc();
        doc["blocks"] = json!([
            { "id": uid(101), "type": "text", "text": "before" },
            { "id": uid(102), "type": "snapshot", "ref": uid(299) },
            { "id": uid(103), "type": "snapshot" },
            { "id": uid(104), "type": "text", "text": "after" }
        ]);
        doc["refs"] = json!([
            { "id": uid(201), "kind": "snapshot", "projectId": "p1", "frameIndex": 0, "canvasW": 0, "canvasH": 1, "labelSnapshot": "bad" }
        ]);
        let out = normalize_value_ok(doc);
        let blocks = out["blocks"].as_array().expect("blocks");
        assert_eq!(blocks.len(), 4);
        assert_eq!(
            blocks[1],
            json!({ "id": uid(102), "type": "text", "text": MISSING_SNAPSHOT_TEXT })
        );
        assert_eq!(
            blocks[2],
            json!({ "id": uid(103), "type": "text", "text": MISSING_SNAPSHOT_TEXT })
        );
        assert_eq!(blocks[3]["text"], "after");
        assert_eq!(out["refs"].as_array().map(Vec::len), Some(0));
    }

    #[test]
    fn unknown_block_and_ref_kinds_are_preserved_with_unknown_fields() {
        let mut doc = valid_doc();
        doc["futureTop"] = json!({ "x": 1 });
        doc["blocks"] = json!([
            { "id": uid(301), "type": "image", "ref": uid(401), "width": 12, "nested": { "a": [1, 2] } },
            { "id": uid(302), "type": "text", "text": "hi", "extraText": true }
        ]);
        doc["refs"] = json!([
            {
                "id": uid(401), "kind": "asset", "assetId": "sha", "future": { "k": "v" }
            },
            {
                "id": uid(201), "kind": "snapshot", "projectId": "p1", "frameIndex": 2,
                "canvasW": 32, "canvasH": 32, "labelSnapshot": "s", "extraRef": 7
            }
        ]);
        let out = normalize_value_ok(doc);
        assert_eq!(out["futureTop"]["x"], 1);
        assert_eq!(
            out["blocks"][0],
            json!({ "id": uid(301), "type": "image", "ref": uid(401), "width": 12, "nested": { "a": [1, 2] } })
        );
        assert_eq!(out["blocks"][1]["extraText"], true);
        let refs = out["refs"].as_array().expect("refs");
        assert_eq!(refs.len(), 1);
        assert_eq!(
            refs[0],
            json!({ "id": uid(401), "kind": "asset", "assetId": "sha", "future": { "k": "v" } })
        );
    }

    #[test]
    fn known_ref_keeps_extra_fields() {
        let mut doc = valid_doc();
        doc["refs"][0]["futureRefField"] = json!("keep");
        let out = normalize_value_ok(doc);
        assert_eq!(out["refs"][0]["futureRefField"], "keep");
    }

    #[test]
    fn damaged_blocks_and_refs_are_dropped_not_fatal() {
        let mut doc = valid_doc();
        doc["blocks"] = json!([
            42,
            { "type": "text", "text": "missing id" },
            { "id": "bad-text", "type": "text", "text": "bad id" },
            { "id": uid(501), "type": "text" },
            { "id": uid(502), "type": "snapshot", "ref": 7 },
            { "id": uid(503), "type": "text", "text": "still here" }
        ]);
        doc["refs"] = json!([
            "oops",
            { "id": "bad-ref", "kind": "snapshot", "projectId": "p1", "frameIndex": 0, "canvasW": 2, "canvasH": 2, "labelSnapshot": "x" },
            { "id": uid(601), "kind": "snapshot", "projectId": "p1", "frameIndex": "two", "canvasW": 2, "canvasH": 2, "labelSnapshot": "x" }
        ]);
        let out = normalize_value_ok(doc);
        let blocks = out["blocks"].as_array().expect("blocks");
        assert_eq!(blocks.len(), 2);
        assert_eq!(blocks[0]["id"], uid(502));
        assert_eq!(blocks[0]["text"], MISSING_SNAPSHOT_TEXT);
        assert_eq!(blocks[1]["text"], "still here");
        assert_eq!(out["refs"].as_array().map(Vec::len), Some(0));
    }

    #[test]
    fn future_schema_version_is_read_only_and_preserved() {
        let raw = json!({
            "format": "pixweft-note",
            "schemaVersion": 2,
            "id": "future-1",
            "title": "future",
            "newTopField": { "anything": [1, 2, 3] },
            "blocks": [
                { "id": "b1", "type": "text", "runs": [{ "text": "bold", "marks": ["b"] }] }
            ],
            "refs": []
        });
        let out = normalize_json(&raw.to_string()).expect("future readable");
        assert!(out.read_only);
        let normalized: Value = serde_json::from_str(&out.json).expect("json");
        assert_eq!(normalized, raw);
    }

    #[test]
    fn errors_have_stable_codes() {
        assert_eq!(normalize_json("{").unwrap_err().code, "invalid_json");
        assert_eq!(normalize_json("[]").unwrap_err().code, "invalid_schema");
        assert_eq!(
            normalize_json(
                &json!({ "format": "other", "schemaVersion": 1, "id": "x" }).to_string()
            )
            .unwrap_err()
            .code,
            "invalid_schema"
        );
        assert_eq!(
            normalize_json(
                &json!({ "format": "pixweft-note", "schemaVersion": 0, "id": "x" }).to_string()
            )
            .unwrap_err()
            .code,
            "invalid_schema"
        );
        assert_eq!(
            normalize_json(&json!({ "format": "pixweft-note", "schemaVersion": 1 }).to_string())
                .unwrap_err()
                .code,
            "invalid_schema"
        );
    }

    #[test]
    fn uuid_and_timestamp_contract_is_enforced() {
        let mut bad_note_id = valid_doc();
        bad_note_id["id"] = json!("note-1");
        assert_eq!(
            normalize_value(bad_note_id).unwrap_err().code,
            "invalid_schema"
        );

        let mut bad_block_id = valid_doc();
        bad_block_id["blocks"][0]["id"] = json!("b1");
        let out = normalize_value_ok(bad_block_id);
        assert_eq!(out["blocks"].as_array().map(Vec::len), Some(2));
        assert_eq!(out["blocks"][0]["id"], uid(102));
        assert_eq!(out["blocks"][1]["id"], uid(103));

        for (key, value) in [
            ("createdAt", json!(0)),
            ("createdAt", json!(-1)),
            ("updatedAt", json!("1798363600000")),
        ] {
            let mut doc = valid_doc();
            doc[key] = value;
            assert_eq!(
                normalize_value(doc).unwrap_err().code,
                "invalid_schema",
                "{key} should be validated"
            );
        }
        let mut missing_time = valid_doc();
        missing_time.as_object_mut().unwrap().remove("updatedAt");
        assert_eq!(
            normalize_value(missing_time).unwrap_err().code,
            "invalid_schema"
        );
    }

    #[test]
    fn limits_return_codes_without_truncation() {
        let mut too_many = valid_doc();
        let blocks = (0..501)
            .map(|i| json!({ "id": uid(i + 1), "type": "text", "text": "" }))
            .collect::<Vec<_>>();
        too_many["blocks"] = Value::Array(blocks);
        too_many["refs"] = json!([]);
        assert_eq!(
            normalize_value(too_many).unwrap_err().code,
            "too_many_blocks"
        );

        let mut too_large = valid_doc();
        too_large["blocks"] = json!([
            { "id": uid(1), "type": "text", "text": "x".repeat(256 * 1024) }
        ]);
        too_large["refs"] = json!([]);
        assert_eq!(normalize_value(too_large).unwrap_err().code, "too_large");
    }

    #[test]
    fn snippet_accepts_500_blocks() {
        let mut doc = valid_doc();
        doc["blocks"] = Value::Array(
            (0..500)
                .map(|i| json!({ "id": uid(i + 1), "type": "text", "text": "x" }))
                .collect(),
        );
        doc["refs"] = json!([]);
        let out = normalize_value(doc).expect("500 blocks allowed");
        assert_eq!(
            serde_json::from_str::<Value>(&out.json).expect("json")["blocks"]
                .as_array()
                .map(Vec::len),
            Some(500)
        );
    }
}

#[cfg(test)]
mod t315_tests {
    #![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
    use super::*;

    #[test]
    fn mixed_case_ref_ids_bind_to_their_snapshot_block() {
        let id = "11111111-1111-4111-8111-111111111111";
        let ref_id = "AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA";
        let input = format!(
            r#"{{"format":"pixweft-note","schemaVersion":1,"id":"{id}","title":"","revision":1,"createdAt":1,"updatedAt":1,"blocks":[{{"id":"bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb","type":"snapshot","ref":"{lower}"}}],"refs":[{{"id":"{ref_id}","kind":"snapshot","projectId":"p","frameIndex":0,"canvasW":1,"canvasH":1,"labelSnapshot":"x"}}]}}"#,
            lower = ref_id.to_ascii_lowercase()
        );
        let out = normalize_json(&input).unwrap();
        let value: serde_json::Value = serde_json::from_str(&out.json).unwrap();
        assert_eq!(value["blocks"][0]["type"], "snapshot");
        assert_eq!(value["refs"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn canonical_json_keys_are_lexicographic() {
        let id = "22222222-2222-4222-8222-222222222222";
        let input = format!(
            r#"{{"updatedAt":1,"title":"t","schemaVersion":1,"revision":1,"refs":[],"id":"{id}","format":"pixweft-note","createdAt":1,"blocks":[]}}"#
        );
        let out = normalize_json(&input).unwrap();
        let value: serde_json::Value = serde_json::from_str(&out.json).unwrap();
        let keys: Vec<&str> = value
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        let mut sorted = keys.clone();
        sorted.sort_unstable();
        assert_eq!(keys, sorted, "canonical key order must be lexicographic");
    }
}
