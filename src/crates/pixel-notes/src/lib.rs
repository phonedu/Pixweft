//! Pixweft note contract (`NoteDoc v2`, `schemaVersion: 2`).
//!
//! Single source of truth for note validation, normalization, v1→v2 migration
//! and canonical JSON serialization. It never shares types with `pixel-core`'s
//! project `Document`: notes are a separate library, never written into
//! `.pxproj`.
//!
//! Rule coverage manifest (NoteDoc v2 contract): DM-01 DM-01a DM-01b DM-10 DM-11
//! DM-12 DM-13 DM-14 DM-20 DM-21 DM-22 DM-23 DM-30 DM-30a IV-01 IV-02 IV-03 IV-04
//! IV-05 IV-06 IV-07 IV-08 IV-09 IV-10 IV-11 IV-12 IV-13 IV-14 IV-15 IV-16 IV-17
//! IV-18 SER-01 SER-02 SER-03 SER-04 SER-05 SER-06 SER-07 SER-08 MIG-01 MIG-02
//! MIG-03 MIG-04 MIG-05 MIG-06.
//!
//! Normalization rules (NoteDoc v2 contract):
//! - `schemaVersion` 1 migrates to v2; 2 is validated; >2 is read-only.
//! - Known fields serialize in contract order, unknown fields in UTF-8 byte
//!   order; canonical compact UTF-8 JSON has no trailing newline.
//! - UUIDs are case-insensitive on input and lowercase on output.
//! - `updatedAt` is clamped to `>= createdAt`.
//! - Inline text is `runs` with closed mark set (`bold/italic/strike/code/link`),
//!   adjacent equal runs merge, `link` requires a safe `href`.
//! - Blocks: text/heading/list/todo/quote/code/divider/snapshot/image + unknown.
//! - Refs: snapshot/asset + unknown; orphan refs are dropped; refs follow the
//!   first block that uses them.
//! - Snapshot/image blocks with missing/invalid refs degrade in place to a
//!   text placeholder (keeping id, position and unknown extension fields).
//! - Unknown blocks/refs and unknown extension fields are preserved with their
//!   values; damaged blocks/refs are dropped without rejecting the note.
//! - Limits: 256 KiB compact JSON and 500 blocks; stable error codes.

#![deny(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::collections::{HashMap, HashSet};

use serde_json::{Map, Value};

pub const NOTE_FORMAT: &str = "pixweft-note";
pub const NOTE_SCHEMA_VERSION: u32 = 2;
pub const MAX_NOTE_BYTES: usize = 256 * 1024;
pub const MAX_NOTE_BLOCKS: usize = 500;
pub const MISSING_SNAPSHOT_TEXT: &str = "[快照引用缺失]";
pub const MISSING_IMAGE_TEXT: &str = "[图片引用缺失]";

const BLOCK_TEXT: &str = "text";
const BLOCK_HEADING: &str = "heading";
const BLOCK_LIST: &str = "list";
const BLOCK_TODO: &str = "todo";
const BLOCK_QUOTE: &str = "quote";
const BLOCK_CODE: &str = "code";
const BLOCK_DIVIDER: &str = "divider";
const BLOCK_SNAPSHOT: &str = "snapshot";
const BLOCK_IMAGE: &str = "image";
const REF_SNAPSHOT: &str = "snapshot";
const REF_ASSET: &str = "asset";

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
const V1_TEXT_BLOCK_KEYS: &[&str] = &["id", "type", "text"];
const TEXT_BLOCK_KEYS: &[&str] = &["id", "type", "runs"];
const HEADING_BLOCK_KEYS: &[&str] = &["id", "type", "level", "runs"];
const LIST_BLOCK_KEYS: &[&str] = &["id", "type", "ordered", "indent", "runs"];
const TODO_BLOCK_KEYS: &[&str] = &["id", "type", "checked", "indent", "runs"];
const QUOTE_BLOCK_KEYS: &[&str] = &["id", "type", "runs"];
const CODE_BLOCK_KEYS: &[&str] = &["id", "type", "language", "text"];
const DIVIDER_BLOCK_KEYS: &[&str] = &["id", "type"];
const SNAPSHOT_BLOCK_KEYS: &[&str] = &["id", "type", "ref"];
const IMAGE_BLOCK_KEYS: &[&str] = &["id", "type", "ref", "alt"];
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
const ASSET_REF_KEYS: &[&str] = &[
    "id", "kind", "sha256", "mime", "bytes", "width", "height", "name",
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

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NormalizedNote {
    pub json: String,
    pub read_only: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Mark {
    Bold,
    Italic,
    Strike,
    Code,
    Link,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Run {
    pub text: String,
    pub marks: Vec<Mark>,
    pub href: Option<String>,
}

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

#[derive(Debug, Clone, PartialEq)]
pub enum NoteBlock {
    Text {
        id: String,
        runs: Vec<Run>,
        extra: Map<String, Value>,
    },
    Heading {
        id: String,
        level: u8,
        runs: Vec<Run>,
        extra: Map<String, Value>,
    },
    List {
        id: String,
        ordered: bool,
        indent: u8,
        runs: Vec<Run>,
        extra: Map<String, Value>,
    },
    Todo {
        id: String,
        checked: bool,
        indent: u8,
        runs: Vec<Run>,
        extra: Map<String, Value>,
    },
    Quote {
        id: String,
        runs: Vec<Run>,
        extra: Map<String, Value>,
    },
    Code {
        id: String,
        language: String,
        text: String,
        extra: Map<String, Value>,
    },
    Divider {
        id: String,
        extra: Map<String, Value>,
    },
    Snapshot {
        id: String,
        ref_id: String,
        extra: Map<String, Value>,
    },
    Image {
        id: String,
        ref_id: String,
        alt: String,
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
            | NoteBlock::Heading { id, .. }
            | NoteBlock::List { id, .. }
            | NoteBlock::Todo { id, .. }
            | NoteBlock::Quote { id, .. }
            | NoteBlock::Code { id, .. }
            | NoteBlock::Divider { id, .. }
            | NoteBlock::Snapshot { id, .. }
            | NoteBlock::Image { id, .. }
            | NoteBlock::Unknown { id, .. } => id,
        }
    }

    pub fn block_type(&self) -> &str {
        match self {
            NoteBlock::Text { .. } => BLOCK_TEXT,
            NoteBlock::Heading { .. } => BLOCK_HEADING,
            NoteBlock::List { .. } => BLOCK_LIST,
            NoteBlock::Todo { .. } => BLOCK_TODO,
            NoteBlock::Quote { .. } => BLOCK_QUOTE,
            NoteBlock::Code { .. } => BLOCK_CODE,
            NoteBlock::Divider { .. } => BLOCK_DIVIDER,
            NoteBlock::Snapshot { .. } => BLOCK_SNAPSHOT,
            NoteBlock::Image { .. } => BLOCK_IMAGE,
            NoteBlock::Unknown { block_type, .. } => block_type,
        }
    }

    /// The ref id a block points at, if any. Unknown future block types may
    /// carry a `ref` field; keep the corresponding ref rather than dropping it.
    pub fn referenced_ref(&self) -> Option<&str> {
        match self {
            NoteBlock::Snapshot { ref_id, .. } | NoteBlock::Image { ref_id, .. } => Some(ref_id),
            NoteBlock::Unknown { raw, .. } => raw
                .get("ref")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty()),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub enum NoteRef {
    Snapshot(SnapshotRef),
    Asset(AssetRef),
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
            NoteRef::Asset(ref asset) => &asset.id,
            NoteRef::Unknown { id, .. } => id,
        }
    }

    pub fn kind(&self) -> &str {
        match self {
            NoteRef::Snapshot(_) => REF_SNAPSHOT,
            NoteRef::Asset(_) => REF_ASSET,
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

#[derive(Debug, Clone, PartialEq)]
pub struct AssetRef {
    pub id: String,
    pub sha256: String,
    pub mime: String,
    pub bytes: u64,
    pub width: u32,
    pub height: u32,
    pub name: String,
    pub extra: Map<String, Value>,
}

/// Normalize a note JSON string into canonical compact JSON (no trailing newline).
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
        // canonicalize key ordering. Never enforce rules on a newer schema.
        let json = canonical_string(&value)?;
        return Ok(NormalizedNote {
            json,
            read_only: true,
        });
    }
    if schema_version != 1 && schema_version != NOTE_SCHEMA_VERSION as u64 {
        return Err(NoteError::new(
            "invalid_schema",
            format!("unsupported schemaVersion {schema_version}"),
        ));
    }
    let input_version = schema_version as u32;

    let id = required_uuid(obj, "id")?.to_ascii_lowercase();
    let title = optional_string(obj, "title")?.unwrap_or_default();
    let revision = optional_positive_int(obj, "revision")?.unwrap_or(1);
    let created_at = required_positive_i64(obj, "createdAt")?;
    let mut updated_at = required_positive_i64(obj, "updatedAt")?;
    if updated_at < created_at {
        updated_at = created_at;
    }

    let empty_blocks: Vec<Value> = Vec::new();
    let raw_blocks = match obj.get("blocks") {
        None | Some(Value::Null) => &empty_blocks,
        Some(Value::Array(items)) => items,
        Some(_) => return Err(NoteError::new("invalid_schema", "blocks must be an array")),
    };
    let empty_refs: Vec<Value> = Vec::new();
    let raw_refs = match obj.get("refs") {
        None | Some(Value::Null) => &empty_refs,
        Some(Value::Array(items)) => items,
        Some(_) => return Err(NoteError::new("invalid_schema", "refs must be an array")),
    };

    let mut ref_map: HashMap<String, NoteRef> = HashMap::new();
    for raw_ref in raw_refs {
        if let Some(parsed) = parse_ref(raw_ref) {
            let ref_id = parsed.id().to_ascii_lowercase();
            ref_map.entry(ref_id).or_insert(parsed);
        }
    }

    let mut blocks: Vec<NoteBlock> = Vec::with_capacity(raw_blocks.len());
    let mut refs: Vec<NoteRef> = Vec::new();
    let mut used_refs: HashSet<String> = HashSet::new();

    for raw_block in raw_blocks {
        if let Some(block) = parse_block(raw_block, input_version) {
            // Snapshot/image blocks require a matching ref; otherwise degrade
            // in place to a text placeholder (keep id, position, extensions).
            let block = match block {
                NoteBlock::Snapshot { id, ref_id, extra } => {
                    let key = ref_id.to_ascii_lowercase();
                    if matches!(ref_map.get(&key), Some(NoteRef::Snapshot(_))) {
                        NoteBlock::Snapshot {
                            id,
                            ref_id: key,
                            extra,
                        }
                    } else {
                        degrade_text(id, MISSING_SNAPSHOT_TEXT, extra)
                    }
                }
                NoteBlock::Image {
                    id,
                    ref_id,
                    alt,
                    extra,
                } => {
                    let key = ref_id.to_ascii_lowercase();
                    if matches!(ref_map.get(&key), Some(NoteRef::Asset(_))) {
                        NoteBlock::Image {
                            id,
                            ref_id: key,
                            alt,
                            extra,
                        }
                    } else {
                        degrade_text(id, MISSING_IMAGE_TEXT, extra)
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

    let json = serialize_doc(&doc);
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

fn normalize_newlines(input: &str) -> String {
    input.replace("\r\n", "\n").replace('\r', "\n")
}

fn truncate_chars(input: &str, max: usize) -> String {
    input.chars().take(max).collect()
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

fn degrade_text(id: String, placeholder: &str, extra: Map<String, Value>) -> NoteBlock {
    NoteBlock::Text {
        id,
        runs: vec![Run {
            text: placeholder.to_string(),
            marks: Vec::new(),
            href: None,
        }],
        extra,
    }
}

fn validate_href(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 2048 {
        return None;
    }
    if trimmed
        .chars()
        .any(|ch| ch.is_whitespace() || ch.is_control())
    {
        return None;
    }
    let lower = trimmed.to_ascii_lowercase();
    if !(lower.starts_with("http://")
        || lower.starts_with("https://")
        || lower.starts_with("mailto:"))
    {
        return None;
    }
    Some(trimmed.to_string())
}

fn parse_runs(value: Option<&Value>) -> Option<Vec<Run>> {
    let items = match value {
        Some(Value::Array(items)) => items,
        _ => return None,
    };
    let mut out: Vec<Run> = Vec::new();
    for item in items {
        let Some(obj) = item.as_object() else {
            continue;
        };
        let Some(raw_text) = obj.get("text").and_then(Value::as_str) else {
            continue;
        };
        let text = normalize_newlines(raw_text);
        if text.is_empty() {
            continue;
        }
        let mut bold = false;
        let mut italic = false;
        let mut strike = false;
        let mut code = false;
        let mut link = false;
        if let Some(Value::Array(marks)) = obj.get("marks") {
            for mark in marks {
                match mark.as_str() {
                    Some("bold") => bold = true,
                    Some("italic") => italic = true,
                    Some("strike") => strike = true,
                    Some("code") => code = true,
                    Some("link") => link = true,
                    _ => {}
                }
            }
        }
        let href = if link {
            obj.get("href")
                .and_then(Value::as_str)
                .and_then(validate_href)
        } else {
            None
        };
        if link && href.is_none() {
            link = false;
        }
        let mut marks = Vec::new();
        if bold {
            marks.push(Mark::Bold);
        }
        if italic {
            marks.push(Mark::Italic);
        }
        if strike {
            marks.push(Mark::Strike);
        }
        if code {
            marks.push(Mark::Code);
        }
        if link {
            marks.push(Mark::Link);
        }
        let run = Run {
            text,
            marks,
            href: if link { href } else { None },
        };
        if let Some(last) = out.last_mut() {
            if last.marks == run.marks && last.href == run.href {
                last.text.push_str(&run.text);
                continue;
            }
        }
        out.push(run);
    }
    Some(out)
}

fn migrate_v1_text_runs(obj: &Map<String, Value>) -> Option<Vec<Run>> {
    let raw_text = obj.get("text").and_then(Value::as_str)?;
    let text = normalize_newlines(raw_text);
    if text.is_empty() {
        Some(Vec::new())
    } else {
        Some(vec![Run {
            text,
            marks: Vec::new(),
            href: None,
        }])
    }
}

fn parse_indent(obj: &Map<String, Value>) -> Option<u8> {
    match obj.get("indent") {
        None | Some(Value::Null) => Some(0),
        Some(Value::Number(n)) => n.as_u64().map(|v| v.min(5) as u8),
        Some(_) => None,
    }
}

fn parse_optional_bool(obj: &Map<String, Value>, key: &str) -> Option<bool> {
    match obj.get(key) {
        None | Some(Value::Null) => Some(false),
        Some(Value::Bool(value)) => Some(*value),
        Some(_) => None,
    }
}

fn parse_block(value: &Value, input_version: u32) -> Option<NoteBlock> {
    let obj = value.as_object()?;
    let id = obj
        .get("id")
        .and_then(Value::as_str)
        .filter(|s| is_uuid(s))?
        .to_ascii_lowercase();
    let block_type = obj
        .get("type")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())?;

    if input_version == 1 && block_type != BLOCK_TEXT && block_type != BLOCK_SNAPSHOT {
        return Some(NoteBlock::Unknown {
            id,
            block_type: block_type.to_string(),
            raw: obj.clone(),
        });
    }

    match block_type {
        BLOCK_TEXT => {
            let (runs, known) = if input_version == 1 {
                (migrate_v1_text_runs(obj)?, V1_TEXT_BLOCK_KEYS)
            } else {
                (parse_runs(obj.get("runs"))?, TEXT_BLOCK_KEYS)
            };
            Some(NoteBlock::Text {
                id,
                runs,
                extra: extras(obj, known),
            })
        }
        BLOCK_HEADING => {
            let level = obj
                .get("level")
                .and_then(Value::as_u64)
                .filter(|v| (1..=6).contains(v))? as u8;
            let runs = parse_runs(obj.get("runs"))?;
            Some(NoteBlock::Heading {
                id,
                level,
                runs,
                extra: extras(obj, HEADING_BLOCK_KEYS),
            })
        }
        BLOCK_LIST => {
            let ordered = parse_optional_bool(obj, "ordered")?;
            let indent = parse_indent(obj)?;
            let runs = parse_runs(obj.get("runs"))?;
            Some(NoteBlock::List {
                id,
                ordered,
                indent,
                runs,
                extra: extras(obj, LIST_BLOCK_KEYS),
            })
        }
        BLOCK_TODO => {
            let checked = parse_optional_bool(obj, "checked")?;
            let indent = parse_indent(obj)?;
            let runs = parse_runs(obj.get("runs"))?;
            Some(NoteBlock::Todo {
                id,
                checked,
                indent,
                runs,
                extra: extras(obj, TODO_BLOCK_KEYS),
            })
        }
        BLOCK_QUOTE => {
            let runs = parse_runs(obj.get("runs"))?;
            Some(NoteBlock::Quote {
                id,
                runs,
                extra: extras(obj, QUOTE_BLOCK_KEYS),
            })
        }
        BLOCK_CODE => {
            let language = match obj.get("language") {
                None | Some(Value::Null) => String::new(),
                Some(Value::String(s)) => truncate_chars(s.trim(), 32),
                Some(_) => return None,
            };
            let raw_text = obj.get("text").and_then(Value::as_str)?;
            let text = normalize_newlines(raw_text);
            Some(NoteBlock::Code {
                id,
                language,
                text,
                extra: extras(obj, CODE_BLOCK_KEYS),
            })
        }
        BLOCK_DIVIDER => Some(NoteBlock::Divider {
            id,
            extra: extras(obj, DIVIDER_BLOCK_KEYS),
        }),
        BLOCK_SNAPSHOT => {
            let extra = extras(obj, SNAPSHOT_BLOCK_KEYS);
            match obj
                .get("ref")
                .and_then(Value::as_str)
                .filter(|s| is_uuid(s))
            {
                Some(ref_id) => Some(NoteBlock::Snapshot {
                    id,
                    ref_id: ref_id.to_ascii_lowercase(),
                    extra,
                }),
                None => Some(degrade_text(id, MISSING_SNAPSHOT_TEXT, extra)),
            }
        }
        BLOCK_IMAGE => {
            let extra = extras(obj, IMAGE_BLOCK_KEYS);
            let alt = match obj.get("alt") {
                None | Some(Value::Null) => String::new(),
                Some(Value::String(s)) => truncate_chars(s, 255),
                Some(_) => return None,
            };
            match obj
                .get("ref")
                .and_then(Value::as_str)
                .filter(|s| is_uuid(s))
            {
                Some(ref_id) => Some(NoteBlock::Image {
                    id,
                    ref_id: ref_id.to_ascii_lowercase(),
                    alt,
                    extra,
                }),
                None => Some(degrade_text(id, MISSING_IMAGE_TEXT, extra)),
            }
        }
        _ => {
            let mut raw = obj.clone();
            raw.insert("id".into(), Value::String(id.clone()));
            Some(NoteBlock::Unknown {
                id,
                block_type: block_type.to_string(),
                raw,
            })
        }
    }
}

fn parse_ref(value: &Value) -> Option<NoteRef> {
    let obj = value.as_object()?;
    let id = obj
        .get("id")
        .and_then(Value::as_str)
        .filter(|s| is_uuid(s))?
        .to_ascii_lowercase();
    let kind = obj
        .get("kind")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())?;

    match kind {
        REF_SNAPSHOT => {
            let project_id = obj
                .get("projectId")
                .and_then(Value::as_str)
                .filter(|s| is_uuid(s))?
                .to_ascii_lowercase();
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
        REF_ASSET => {
            let sha256 = obj
                .get("sha256")
                .and_then(Value::as_str)
                .filter(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()))?
                .to_ascii_lowercase();
            let mime = obj
                .get("mime")
                .and_then(Value::as_str)
                .filter(|s| matches!(*s, "image/png" | "image/jpeg" | "image/webp" | "image/gif"))?
                .to_string();
            let bytes = obj
                .get("bytes")
                .and_then(Value::as_u64)
                .filter(|v| (1..=1_048_576).contains(v))?;
            let width = obj
                .get("width")
                .and_then(Value::as_u64)
                .and_then(|v| u32::try_from(v).ok())
                .filter(|v| *v > 0)?;
            let height = obj
                .get("height")
                .and_then(Value::as_u64)
                .and_then(|v| u32::try_from(v).ok())
                .filter(|v| *v > 0)?;
            let name = match obj.get("name") {
                None | Some(Value::Null) => String::new(),
                Some(Value::String(s)) => sanitize_asset_name(s),
                Some(_) => return None,
            };
            Some(NoteRef::Asset(AssetRef {
                id,
                sha256,
                mime,
                bytes,
                width,
                height,
                name,
                extra: extras(obj, ASSET_REF_KEYS),
            }))
        }
        _ => {
            let mut raw = obj.clone();
            raw.insert("id".into(), Value::String(id.clone()));
            Some(NoteRef::Unknown {
                id,
                kind: kind.to_string(),
                raw,
            })
        }
    }
}

fn sanitize_asset_name(raw: &str) -> String {
    let base = raw.rsplit(['/', '\\']).next().unwrap_or(raw);
    let cleaned: String = base
        .chars()
        .filter(|ch| !ch.is_control() && *ch != '/' && *ch != '\\')
        .collect();
    truncate_chars(&cleaned, 255)
}

fn parse_optional_ref_string(obj: &Map<String, Value>, key: &str) -> Option<Option<String>> {
    match obj.get(key) {
        None | Some(Value::Null) => Some(None),
        Some(Value::String(s)) if !s.is_empty() => Some(Some(s.clone())),
        _ => None,
    }
}

// ---------- ordered canonical JSON serialization ----------

fn push_json_string(out: &mut String, value: &str) {
    match serde_json::to_string(value) {
        Ok(json) => out.push_str(&json),
        Err(_) => out.push_str("\"\""),
    }
}

fn push_json_value(out: &mut String, value: &Value) {
    match serde_json::to_string(value) {
        Ok(json) => out.push_str(&json),
        Err(_) => out.push_str("null"),
    }
}

fn write_key(out: &mut String, first: &mut bool, key: &str) {
    if !*first {
        out.push(',');
    }
    *first = false;
    push_json_string(out, key);
    out.push(':');
}

fn write_sorted_extras(
    out: &mut String,
    first: &mut bool,
    extra: &Map<String, Value>,
    known: &[&str],
) {
    let mut keys: Vec<&String> = extra
        .keys()
        .filter(|k| !known.contains(&k.as_str()))
        .collect();
    keys.sort_by(|a, b| a.as_bytes().cmp(b.as_bytes()));
    for key in keys {
        write_key(out, first, key);
        push_json_value(out, &extra[key]);
    }
}

fn write_sorted_map(out: &mut String, map: &Map<String, Value>) {
    out.push('{');
    let mut first = true;
    let mut keys: Vec<&String> = map.keys().collect();
    keys.sort_by(|a, b| a.as_bytes().cmp(b.as_bytes()));
    for key in keys {
        write_key(out, &mut first, key);
        push_json_value(out, &map[key]);
    }
    out.push('}');
}

fn write_runs(out: &mut String, runs: &[Run]) {
    out.push('[');
    for (index, run) in runs.iter().enumerate() {
        if index > 0 {
            out.push(',');
        }
        out.push('{');
        let mut first = true;
        write_key(out, &mut first, "text");
        push_json_string(out, &run.text);
        if !run.marks.is_empty() {
            write_key(out, &mut first, "marks");
            out.push('[');
            for (mark_index, mark) in run.marks.iter().enumerate() {
                if mark_index > 0 {
                    out.push(',');
                }
                let name = match mark {
                    Mark::Bold => "bold",
                    Mark::Italic => "italic",
                    Mark::Strike => "strike",
                    Mark::Code => "code",
                    Mark::Link => "link",
                };
                push_json_string(out, name);
            }
            out.push(']');
        }
        if let Some(href) = &run.href {
            write_key(out, &mut first, "href");
            push_json_string(out, href);
        }
        out.push('}');
    }
    out.push(']');
}

fn write_block(out: &mut String, block: &NoteBlock) {
    match block {
        NoteBlock::Text { id, runs, extra } => {
            out.push('{');
            let mut first = true;
            write_key(out, &mut first, "id");
            push_json_string(out, id);
            write_key(out, &mut first, "type");
            push_json_string(out, BLOCK_TEXT);
            write_key(out, &mut first, "runs");
            write_runs(out, runs);
            write_sorted_extras(out, &mut first, extra, TEXT_BLOCK_KEYS);
            out.push('}');
        }
        NoteBlock::Heading {
            id,
            level,
            runs,
            extra,
        } => {
            out.push('{');
            let mut first = true;
            write_key(out, &mut first, "id");
            push_json_string(out, id);
            write_key(out, &mut first, "type");
            push_json_string(out, BLOCK_HEADING);
            write_key(out, &mut first, "level");
            push_json_value(out, &Value::from(*level));
            write_key(out, &mut first, "runs");
            write_runs(out, runs);
            write_sorted_extras(out, &mut first, extra, HEADING_BLOCK_KEYS);
            out.push('}');
        }
        NoteBlock::List {
            id,
            ordered,
            indent,
            runs,
            extra,
        } => {
            out.push('{');
            let mut first = true;
            write_key(out, &mut first, "id");
            push_json_string(out, id);
            write_key(out, &mut first, "type");
            push_json_string(out, BLOCK_LIST);
            write_key(out, &mut first, "ordered");
            push_json_value(out, &Value::Bool(*ordered));
            write_key(out, &mut first, "indent");
            push_json_value(out, &Value::from(*indent));
            write_key(out, &mut first, "runs");
            write_runs(out, runs);
            write_sorted_extras(out, &mut first, extra, LIST_BLOCK_KEYS);
            out.push('}');
        }
        NoteBlock::Todo {
            id,
            checked,
            indent,
            runs,
            extra,
        } => {
            out.push('{');
            let mut first = true;
            write_key(out, &mut first, "id");
            push_json_string(out, id);
            write_key(out, &mut first, "type");
            push_json_string(out, BLOCK_TODO);
            write_key(out, &mut first, "checked");
            push_json_value(out, &Value::Bool(*checked));
            write_key(out, &mut first, "indent");
            push_json_value(out, &Value::from(*indent));
            write_key(out, &mut first, "runs");
            write_runs(out, runs);
            write_sorted_extras(out, &mut first, extra, TODO_BLOCK_KEYS);
            out.push('}');
        }
        NoteBlock::Quote { id, runs, extra } => {
            out.push('{');
            let mut first = true;
            write_key(out, &mut first, "id");
            push_json_string(out, id);
            write_key(out, &mut first, "type");
            push_json_string(out, BLOCK_QUOTE);
            write_key(out, &mut first, "runs");
            write_runs(out, runs);
            write_sorted_extras(out, &mut first, extra, QUOTE_BLOCK_KEYS);
            out.push('}');
        }
        NoteBlock::Code {
            id,
            language,
            text,
            extra,
        } => {
            out.push('{');
            let mut first = true;
            write_key(out, &mut first, "id");
            push_json_string(out, id);
            write_key(out, &mut first, "type");
            push_json_string(out, BLOCK_CODE);
            write_key(out, &mut first, "language");
            push_json_string(out, language);
            write_key(out, &mut first, "text");
            push_json_string(out, text);
            write_sorted_extras(out, &mut first, extra, CODE_BLOCK_KEYS);
            out.push('}');
        }
        NoteBlock::Divider { id, extra } => {
            out.push('{');
            let mut first = true;
            write_key(out, &mut first, "id");
            push_json_string(out, id);
            write_key(out, &mut first, "type");
            push_json_string(out, BLOCK_DIVIDER);
            write_sorted_extras(out, &mut first, extra, DIVIDER_BLOCK_KEYS);
            out.push('}');
        }
        NoteBlock::Snapshot { id, ref_id, extra } => {
            out.push('{');
            let mut first = true;
            write_key(out, &mut first, "id");
            push_json_string(out, id);
            write_key(out, &mut first, "type");
            push_json_string(out, BLOCK_SNAPSHOT);
            write_key(out, &mut first, "ref");
            push_json_string(out, ref_id);
            write_sorted_extras(out, &mut first, extra, SNAPSHOT_BLOCK_KEYS);
            out.push('}');
        }
        NoteBlock::Image {
            id,
            ref_id,
            alt,
            extra,
        } => {
            out.push('{');
            let mut first = true;
            write_key(out, &mut first, "id");
            push_json_string(out, id);
            write_key(out, &mut first, "type");
            push_json_string(out, BLOCK_IMAGE);
            write_key(out, &mut first, "ref");
            push_json_string(out, ref_id);
            write_key(out, &mut first, "alt");
            push_json_string(out, alt);
            write_sorted_extras(out, &mut first, extra, IMAGE_BLOCK_KEYS);
            out.push('}');
        }
        NoteBlock::Unknown { raw, .. } => write_sorted_map(out, raw),
    }
}

fn write_ref(out: &mut String, note_ref: &NoteRef) {
    match note_ref {
        NoteRef::Unknown { raw, .. } => write_sorted_map(out, raw),
        NoteRef::Snapshot(snap) => {
            out.push('{');
            let mut first = true;
            write_key(out, &mut first, "id");
            push_json_string(out, &snap.id);
            write_key(out, &mut first, "kind");
            push_json_string(out, REF_SNAPSHOT);
            write_key(out, &mut first, "projectId");
            push_json_string(out, &snap.project_id);
            if let Some(frame_id) = &snap.frame_id {
                write_key(out, &mut first, "frameId");
                push_json_string(out, frame_id);
            }
            write_key(out, &mut first, "layerId");
            match &snap.layer_id {
                Some(layer_id) => push_json_string(out, layer_id),
                None => out.push_str("null"),
            }
            write_key(out, &mut first, "frameIndex");
            push_json_value(out, &Value::from(snap.frame_index));
            write_key(out, &mut first, "canvasW");
            push_json_value(out, &Value::from(snap.canvas_w));
            write_key(out, &mut first, "canvasH");
            push_json_value(out, &Value::from(snap.canvas_h));
            write_key(out, &mut first, "labelSnapshot");
            push_json_string(out, &snap.label_snapshot);
            write_sorted_extras(out, &mut first, &snap.extra, SNAPSHOT_REF_KEYS);
            out.push('}');
        }
        NoteRef::Asset(asset) => {
            out.push('{');
            let mut first = true;
            write_key(out, &mut first, "id");
            push_json_string(out, &asset.id);
            write_key(out, &mut first, "kind");
            push_json_string(out, REF_ASSET);
            write_key(out, &mut first, "sha256");
            push_json_string(out, &asset.sha256);
            write_key(out, &mut first, "mime");
            push_json_string(out, &asset.mime);
            write_key(out, &mut first, "bytes");
            push_json_value(out, &Value::from(asset.bytes));
            write_key(out, &mut first, "width");
            push_json_value(out, &Value::from(asset.width));
            write_key(out, &mut first, "height");
            push_json_value(out, &Value::from(asset.height));
            write_key(out, &mut first, "name");
            push_json_string(out, &asset.name);
            write_sorted_extras(out, &mut first, &asset.extra, ASSET_REF_KEYS);
            out.push('}');
        }
    }
}

fn serialize_doc(doc: &NoteDoc) -> String {
    let mut out = String::new();
    out.push('{');
    let mut first = true;
    write_key(&mut out, &mut first, "format");
    push_json_string(&mut out, &doc.format);
    write_key(&mut out, &mut first, "schemaVersion");
    push_json_value(&mut out, &Value::from(doc.schema_version));
    write_key(&mut out, &mut first, "id");
    push_json_string(&mut out, &doc.id);
    write_key(&mut out, &mut first, "title");
    push_json_string(&mut out, &doc.title);
    write_key(&mut out, &mut first, "revision");
    push_json_value(&mut out, &Value::from(doc.revision));
    write_key(&mut out, &mut first, "createdAt");
    push_json_value(&mut out, &Value::from(doc.created_at));
    write_key(&mut out, &mut first, "updatedAt");
    push_json_value(&mut out, &Value::from(doc.updated_at));
    write_key(&mut out, &mut first, "blocks");
    out.push('[');
    for (index, block) in doc.blocks.iter().enumerate() {
        if index > 0 {
            out.push(',');
        }
        write_block(&mut out, block);
    }
    out.push(']');
    write_key(&mut out, &mut first, "refs");
    out.push('[');
    for (index, note_ref) in doc.refs.iter().enumerate() {
        if index > 0 {
            out.push(',');
        }
        write_ref(&mut out, note_ref);
    }
    out.push(']');
    write_sorted_extras(&mut out, &mut first, &doc.extra, DOC_KEYS);
    out.push('}');
    out
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

    use super::*;
    use serde_json::json;

    fn uid(n: u64) -> String {
        format!("00000000-0000-4000-8000-{n:012x}")
    }
    const PROJECT: &str = "11111111-1111-4111-8111-111111111111";

    fn valid_v2() -> Value {
        json!({
            "format": "pixweft-note",
            "schemaVersion": 2,
            "id": uid(1),
            "title": "星点小鸟 · 设定",
            "revision": 7,
            "createdAt": 1798360000000i64,
            "updatedAt": 1798363600000i64,
            "blocks": [
                { "id": uid(101), "type": "text", "runs": [
                    { "text": "第一段\n第二行" },
                    { "text": "加粗", "marks": ["bold"] }
                ] },
                { "id": uid(102), "type": "snapshot", "ref": uid(201) },
                { "id": uid(103), "type": "text", "runs": [] }
            ],
            "refs": [
                {
                    "id": uid(201),
                    "kind": "snapshot",
                    "projectId": PROJECT,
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

    fn normalize_ok(value: Value) -> String {
        normalize_value(value).expect("normalize ok").json
    }

    fn normalize_json_value(value: Value) -> Value {
        serde_json::from_str(&normalize_ok(value)).expect("json parses")
    }

    #[test]
    fn valid_v2_normalizes_idempotently_in_contract_key_order() {
        let first = normalize_json(&valid_v2().to_string()).expect("ok");
        assert!(!first.read_only);
        let second = normalize_json(&first.json).expect("ok");
        assert_eq!(first.json, second.json);
        assert!(first
            .json
            .starts_with("{\"format\":\"pixweft-note\",\"schemaVersion\":2,\"id\":"));
        assert!(!first.json.ends_with('\n'));
        let value: Value = serde_json::from_str(&first.json).expect("json");
        assert_eq!(value["schemaVersion"], 2);
        assert_eq!(value["blocks"][0]["runs"][1]["marks"][0], "bold");
        assert_eq!(value["refs"][0]["layerId"], Value::Null);
    }

    #[test]
    fn v1_text_blocks_migrate_to_runs_and_clamp_timestamps() {
        let v1 = json!({
            "format": "pixweft-note",
            "schemaVersion": 1,
            "id": uid(1).to_uppercase(),
            "title": "old",
            "revision": 3,
            "createdAt": 200,
            "updatedAt": 100,
            "topExtra": { "keep": true },
            "blocks": [
                { "id": uid(101).to_uppercase(), "type": "text", "text": "A\r\nB", "extra": 1 },
                { "id": uid(102), "type": "text", "text": "" },
                { "id": uid(201), "type": "snapshot", "ref": uid(203).to_uppercase() }
            ],
            "refs": [{
                "id": uid(203), "kind": "snapshot", "projectId": PROJECT,
                "frameIndex": 0, "canvasW": 1, "canvasH": 1, "labelSnapshot": "s"
            }]
        });
        let out = normalize_json_value(v1);
        assert_eq!(out["schemaVersion"], 2);
        assert_eq!(out["id"], uid(1));
        assert_eq!(out["updatedAt"], 200);
        assert_eq!(out["topExtra"]["keep"], true);
        assert_eq!(out["blocks"][0]["runs"], json!([{ "text": "A\nB" }]));
        assert_eq!(out["blocks"][0]["id"], uid(101));
        assert_eq!(out["blocks"][0]["extra"], 1);
        assert_eq!(out["blocks"][1]["runs"], json!([]));
        assert_eq!(out["blocks"][2]["ref"], uid(203));
        assert_eq!(out["refs"][0]["id"], uid(203));
    }

    #[test]
    fn runs_normalize_marks_links_merge_and_newlines() {
        let mut doc = valid_v2();
        doc["blocks"] = json!([{
            "id": uid(101), "type": "text", "runs": [
                { "text": "a", "marks": ["link", "bold", "bold", "unknown"], "href": " https://example.com/x " },
                { "text": "b", "marks": ["bold", "link"], "href": "https://example.com/x" },
                { "text": "bad", "marks": ["link"], "href": "javascript:alert(1)" },
                { "text": "weird", "marks": "bold", "href": 7, "extraRun": 1 },
                { "text": "" }, 42, { "text": "c\r\nd" }
            ]
        }]);
        doc["refs"] = json!([]);
        let out = normalize_json_value(doc);
        let runs = &out["blocks"][0]["runs"];
        assert_eq!(
            runs[0],
            json!({ "text": "ab", "marks": ["bold", "link"], "href": "https://example.com/x" })
        );
        // The remaining unmarked runs are adjacent and equal, so they merge.
        assert_eq!(runs[1], json!({ "text": "badweirdc\nd" }));
        assert_eq!(runs.as_array().map(Vec::len), Some(2));
        assert_eq!(runs[0].as_object().unwrap().len(), 3);
    }

    #[test]
    fn all_v2_block_types_normalize_with_defaults_and_clamps() {
        let mut doc = valid_v2();
        doc["blocks"] = json!([
            { "id": uid(101), "type": "heading", "level": 3, "runs": [{ "text": "H" }] },
            { "id": uid(102), "type": "heading", "level": 9, "runs": [{ "text": "bad" }] },
            { "id": uid(103), "type": "list", "indent": 9, "runs": [{ "text": "L" }] },
            { "id": uid(104), "type": "todo", "checked": true, "runs": [{ "text": "T" }] },
            { "id": uid(105), "type": "quote", "runs": [{ "text": "Q" }] },
            { "id": uid(106), "type": "code", "language": "  rust  ", "text": "x\r\ny" },
            { "id": uid(107), "type": "divider" },
            { "id": uid(108), "type": "code", "text": "no-language", "language": 5 },
            { "id": uid(109), "type": "list", "ordered": "yes", "runs": [{ "text": "drop" }] }
        ]);
        doc["refs"] = json!([]);
        let out = normalize_json_value(doc);
        let blocks = out["blocks"].as_array().expect("blocks");
        assert_eq!(blocks.len(), 6);
        assert_eq!(blocks[0]["type"], "heading");
        assert_eq!(blocks[1]["type"], "list");
        assert_eq!(blocks[1]["indent"], 5);
        assert_eq!(blocks[1]["ordered"], false);
        assert_eq!(blocks[2]["type"], "todo");
        assert_eq!(blocks[2]["checked"], true);
        assert_eq!(blocks[2]["indent"], 0);
        assert_eq!(blocks[3]["type"], "quote");
        assert_eq!(blocks[4]["type"], "code");
        assert_eq!(blocks[4]["language"], "rust");
        assert_eq!(blocks[4]["text"], "x\ny");
        assert_eq!(blocks[5], json!({ "id": uid(107), "type": "divider" }));
    }

    #[test]
    fn asset_refs_and_image_blocks_normalize_and_degrade() {
        let sha = "ABCDEF0123456789abcdef0123456789abcdef0123456789abcdef0123456789";
        let mut doc = valid_v2();
        doc["blocks"] = json!([
            { "id": uid(101), "type": "image", "ref": uid(301), "alt": "草图", "extraX": 1 },
            { "id": uid(102), "type": "image", "ref": uid(302) },
            { "id": uid(103), "type": "image", "ref": uid(303) }
        ]);
        doc["refs"] = json!([
            { "id": uid(301), "kind": "asset", "sha256": sha, "mime": "image/png", "bytes": 10, "width": 5, "height": 4,
              "name": "..\\\\dir/草图.png", "refExtra": true },
            { "id": uid(302), "kind": "asset", "sha256": "bad", "mime": "image/png", "bytes": 10, "width": 5, "height": 4 },
            { "id": uid(303), "kind": "asset", "sha256": sha, "mime": "text/plain", "bytes": 10, "width": 5, "height": 4 },
            { "id": uid(304), "kind": "snapshot", "projectId": PROJECT, "frameIndex": 0, "canvasW": 1, "canvasH": 1, "labelSnapshot": "s" }
        ]);
        let out = normalize_json_value(doc);
        let blocks = out["blocks"].as_array().expect("blocks");
        assert_eq!(blocks[0]["type"], "image");
        assert_eq!(blocks[0]["alt"], "草图");
        assert_eq!(blocks[0]["extraX"], 1);
        assert_eq!(out["refs"].as_array().expect("refs").len(), 1);
        assert_eq!(out["refs"][0]["id"], uid(301));
        assert_eq!(out["refs"][0]["sha256"], sha.to_ascii_lowercase());
        assert_eq!(out["refs"][0]["name"], "草图.png");
        assert_eq!(out["refs"][0]["refExtra"], true);
        assert_eq!(blocks[1]["type"], "text");
        assert_eq!(blocks[1]["runs"][0]["text"], MISSING_IMAGE_TEXT);
        assert_eq!(blocks[2]["runs"][0]["text"], MISSING_IMAGE_TEXT);
    }

    #[test]
    fn snapshot_degrade_unknown_ref_and_unknown_block_refs() {
        let mut doc = valid_v2();
        doc["blocks"] = json!([
            { "id": uid(101), "type": "snapshot", "ref": uid(299) },
            { "id": uid(102), "type": "snapshot", "ref": "not-a-uuid", "keepExtra": 1 },
            { "id": uid(103), "type": "snapshot", "ref": uid(302) },
            { "id": uid(104), "type": "future-widget", "ref": uid(301), "payload": { "a": 1 } }
        ]);
        doc["refs"] = json!([
            { "id": uid(301), "kind": "snapshot", "projectId": PROJECT, "frameIndex": 0, "canvasW": 8, "canvasH": 8, "labelSnapshot": "s" },
            { "id": uid(302), "kind": "asset", "sha256": "0".repeat(64), "mime": "image/png", "bytes": 1, "width": 1, "height": 1 }
        ]);
        let out = normalize_json_value(doc);
        let blocks = out["blocks"].as_array().expect("blocks");
        assert_eq!(blocks[0]["type"], "text");
        assert_eq!(blocks[0]["runs"][0]["text"], MISSING_SNAPSHOT_TEXT);
        assert_eq!(blocks[1]["type"], "text");
        assert_eq!(blocks[1]["keepExtra"], 1);
        assert_eq!(blocks[2]["type"], "text");
        assert_eq!(blocks[2]["runs"][0]["text"], MISSING_SNAPSHOT_TEXT);
        assert_eq!(blocks[3]["type"], "future-widget");
        assert_eq!(blocks[3]["ref"], uid(301));
        assert_eq!(out["refs"].as_array().expect("refs").len(), 1);
        assert_eq!(out["refs"][0]["id"], uid(301));
    }

    #[test]
    fn refs_follow_blocks_drop_orphans_duplicates_and_keep_extras() {
        let mut doc = valid_v2();
        doc["refs"] = json!([
            { "id": uid(204), "kind": "snapshot", "projectId": PROJECT, "frameIndex": 1, "canvasW": 8, "canvasH": 8, "labelSnapshot": "two" },
            { "id": uid(203), "kind": "snapshot", "projectId": PROJECT, "frameIndex": 2, "canvasW": 32, "canvasH": 32, "labelSnapshot": "first", "extraRef": "keep" },
            { "id": uid(203), "kind": "snapshot", "projectId": PROJECT, "frameIndex": 9, "canvasW": 99, "canvasH": 99, "labelSnapshot": "dup" }
        ]);
        doc["blocks"] = json!([
            { "id": uid(101), "type": "snapshot", "ref": uid(203) },
            { "id": uid(102), "type": "text", "runs": [{ "text": "mid" }] },
            { "id": uid(103), "type": "snapshot", "ref": uid(203) },
            { "id": uid(104), "type": "snapshot", "ref": uid(204) }
        ]);
        let out = normalize_json_value(doc);
        let refs = out["refs"].as_array().expect("refs");
        assert_eq!(refs.len(), 2);
        assert_eq!(refs[0]["id"], uid(203));
        assert_eq!(refs[0]["frameIndex"], 2);
        assert_eq!(refs[0]["extraRef"], "keep");
        assert_eq!(refs[1]["id"], uid(204));
    }

    #[test]
    fn damaged_blocks_and_refs_drop_without_rejecting_note() {
        let mut doc = valid_v2();
        doc["blocks"] = json!([
            42,
            { "type": "text", "runs": [] },
            { "id": "bad", "type": "text", "runs": [] },
            { "id": uid(101), "type": "text" },
            { "id": uid(102), "type": "text", "runs": "not-array" },
            { "id": uid(103), "type": "text", "runs": [{ "text": "still here" }] }
        ]);
        doc["refs"] = json!(["oops", { "id": "bad", "kind": "snapshot" }]);
        let out = normalize_json_value(doc);
        let blocks = out["blocks"].as_array().expect("blocks");
        assert_eq!(blocks.len(), 1);
        assert_eq!(blocks[0]["id"], uid(103));
        assert_eq!(out["refs"].as_array().map(Vec::len), Some(0));
    }

    #[test]
    fn future_schema_is_read_only_and_errors_are_stable() {
        let raw = json!({
            "format": "pixweft-note", "schemaVersion": 3, "id": uid(1),
            "newTop": [1, 2], "blocks": [{ "id": uid(2), "type": "future", "x": 1 }], "refs": []
        });
        let out = normalize_json(&raw.to_string()).expect("future readable");
        assert!(out.read_only);
        let normalized: Value = serde_json::from_str(&out.json).expect("json");
        assert_eq!(normalized, raw);

        assert_eq!(normalize_json("{").unwrap_err().code, "invalid_json");
        assert_eq!(normalize_json("[]").unwrap_err().code, "invalid_schema");
        assert_eq!(
            normalize_json(&json!({ "format": "x", "schemaVersion": 2 }).to_string())
                .unwrap_err()
                .code,
            "invalid_schema"
        );
        assert_eq!(
            normalize_json(&json!({ "format": "pixweft-note", "schemaVersion": 0 }).to_string())
                .unwrap_err()
                .code,
            "invalid_schema"
        );
    }

    #[test]
    fn limits_use_error_codes_without_truncation() {
        let mut many = valid_v2();
        many["blocks"] = Value::Array(
            (0..501)
                .map(|i| json!({ "id": uid(i + 1), "type": "text", "runs": [] }))
                .collect(),
        );
        many["refs"] = json!([]);
        assert_eq!(normalize_value(many).unwrap_err().code, "too_many_blocks");

        let mut large = valid_v2();
        large["blocks"] =
            json!([{ "id": uid(1), "type": "text", "runs": [{ "text": "x".repeat(256 * 1024) }] }]);
        large["refs"] = json!([]);
        assert_eq!(normalize_value(large).unwrap_err().code, "too_large");

        let mut ok = valid_v2();
        ok["blocks"] = Value::Array(
            (0..500)
                .map(|i| json!({ "id": uid(i + 1), "type": "text", "runs": [{ "text": "x" }] }))
                .collect(),
        );
        ok["refs"] = json!([]);
        assert_eq!(
            normalize_json_value(ok)["blocks"].as_array().map(Vec::len),
            Some(500)
        );
    }

    #[test]
    fn unknown_extras_sort_utf8_and_uuid_lowercase() {
        let doc = json!({
            "format": "pixweft-note", "schemaVersion": 2,
            "id": uid(1).to_uppercase(), "title": "", "revision": 1, "createdAt": 1, "updatedAt": 1,
            "topZ": 1, "topA": 2,
            "blocks": [],
            "refs": [],
            "refsExtra": 3
        });
        let out = normalize_ok(doc);
        assert!(out.contains("\"topA\":2,\"topZ\":1"));
        assert!(out.contains(&format!("\"id\":\"{}\"", uid(1))));
        let value: Value = serde_json::from_str(&out).expect("json");
        assert_eq!(value["topA"], 2);
        assert_eq!(value["refsExtra"], 3);
    }

    #[test]
    fn mixed_case_ref_ids_bind_and_normalize_lowercase() {
        let ref_id = "AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA";
        let lower = ref_id.to_ascii_lowercase();
        let input = format!(
            r#"{{"format":"pixweft-note","schemaVersion":2,"id":"{}","title":"","revision":1,"createdAt":1,"updatedAt":1,"blocks":[{{"id":"BBBBBBBB-BBBB-4BBB-8BBB-BBBBBBBBBBBB","type":"snapshot","ref":"{}"}}],"refs":[{{"id":"{ref_id}","kind":"snapshot","projectId":"{PROJECT}","frameIndex":0,"canvasW":1,"canvasH":1,"labelSnapshot":"x"}}]}}"#,
            uid(1),
            lower
        );
        let out = normalize_json(&input).unwrap();
        let value: Value = serde_json::from_str(&out.json).unwrap();
        assert_eq!(value["blocks"][0]["type"], "snapshot");
        assert_eq!(
            value["blocks"][0]["id"],
            "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
        );
        assert_eq!(value["blocks"][0]["ref"], lower);
        assert_eq!(value["refs"][0]["id"], lower);
    }
}
