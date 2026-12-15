//! Failure database entries and FailureOrigin identity (§6.4, §8.1), and how a run's entries
//! are merged and pruned. Where entries are kept is the [`FailureStore`](crate::FailureStore)'s
//! business (`tear-run` keeps them in `.tear-failures/<test-id>.jsonl`).

use serde::{Deserialize, Serialize};
use std::cmp::Ordering;
use std::collections::{BTreeSet, HashMap};

use crate::token::{crc32c, decode_token};

/// Canonical failure identity used by shrinking and .tear-failures/ (§6.4).
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
pub struct FailureOrigin {
    pub property: String,
    pub operator: String,
    pub verdict: String,
}

impl FailureOrigin {
    pub fn plain_assertion() -> Self {
        Self {
            property: "default".to_owned(),
            operator: "assertion".to_owned(),
            verdict: "assertionFailed".to_owned(),
        }
    }

    pub fn plain_defect() -> Self {
        Self {
            property: "default".to_owned(),
            operator: "defect".to_owned(),
            verdict: "defect".to_owned(),
        }
    }

    pub fn new(
        property: impl Into<String>,
        operator: impl Into<String>,
        verdict: impl Into<String>,
    ) -> Self {
        Self {
            property: property.into(),
            operator: operator.into(),
            verdict: verdict.into(),
        }
    }
}

/// Persisted JSONL failure database entry matching schemas/failure-db.schema.json (§8.1).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct FailureDbEntry {
    pub v: u32,
    #[serde(rename = "testId")]
    pub test_id: String,
    pub origin: FailureOrigin,
    pub token: String,
    pub flaky: bool,
    #[serde(rename = "recordedAt")]
    pub recorded_at: String,
}

fn is_new_token_simpler(new_tok: &str, old_tok: &str) -> bool {
    // Byte-identical tokens are never simpler; skip decoding both on common re-saves.
    if new_tok == old_tok {
        return false;
    }
    let Ok(new_dec) = decode_token(new_tok) else {
        return false;
    };
    let Ok(old_dec) = decode_token(old_tok) else {
        return true;
    };
    new_dec.tape.cmp_shortlex(&old_dec.tape) == Ordering::Less
}

/// Puts entries in the order a `.jsonl` file is written in: by origin (§8.1.3), then by test id
/// when distinct ids share the file because they sanitize to the same name.
pub fn sort_entries(entries: &mut [FailureDbEntry]) {
    entries.sort_by(|a, b| {
        a.origin
            .cmp(&b.origin)
            .then_with(|| a.test_id.cmp(&b.test_id))
    });
}

/// Merges `updates` into `existing` in place (§8.1.4): an update replaces the entry with the
/// same test id and origin when that origin is stale or the update's tape is simpler, and adds one
/// otherwise. Entries for other test ids sharing the file are kept. Sorted by origin, then test
/// id.
pub fn merge_into(
    existing: &mut Vec<FailureDbEntry>,
    updates: &[FailureDbEntry],
    stale_origins: &BTreeSet<FailureOrigin>,
) {
    let mut index: HashMap<(String, FailureOrigin), usize> = HashMap::with_capacity(existing.len());
    for (i, entry) in existing.iter().enumerate() {
        index
            .entry((entry.test_id.clone(), entry.origin.clone()))
            .or_insert(i);
    }
    for upd in updates {
        let key = (upd.test_id.clone(), upd.origin.clone());
        if let Some(&idx) = index.get(&key) {
            let slot = &mut existing[idx];
            if stale_origins.contains(&upd.origin) || is_new_token_simpler(&upd.token, &slot.token)
            {
                *slot = upd.clone();
            }
        } else {
            let idx = existing.len();
            existing.push(upd.clone());
            index.insert(key, idx);
        }
    }
    sort_entries(existing);
}

/// `existing` with `updates` merged in (§8.1.4): an update replaces the entry with the same test
/// id and origin when that origin is stale or the update's tape is simpler, and adds one
/// otherwise. Entries for other test ids sharing the file are kept. Sorted by origin, then test
/// id.
pub fn merge_entries(
    existing: Vec<FailureDbEntry>,
    updates: &[FailureDbEntry],
    stale_origins: &BTreeSet<FailureOrigin>,
) -> Vec<FailureDbEntry> {
    let mut v = existing;
    merge_into(&mut v, updates, stale_origins);
    v
}

/// Drops `test_id`'s entries whose tokens passed in Phase 2 in place (§8.1.4), sorts by origin
/// then test id, and reports whether any entry was dropped.
pub fn prune_into(
    existing: &mut Vec<FailureDbEntry>,
    test_id: &str,
    passed_tokens: &BTreeSet<String>,
) -> bool {
    let before = existing.len();
    existing.retain(|e| e.test_id != test_id || !passed_tokens.contains(&e.token));
    sort_entries(existing);
    existing.len() != before
}

/// `existing` without `test_id`'s entries whose tokens passed in Phase 2 (§8.1.4). Entries another
/// test id left in a shared file are kept. Sorted by origin, then test id.
pub fn prune_entries(
    existing: Vec<FailureDbEntry>,
    test_id: &str,
    passed_tokens: &BTreeSet<String>,
) -> Vec<FailureDbEntry> {
    let mut v = existing;
    prune_into(&mut v, test_id, passed_tokens);
    v
}

/// Sanitizes test_id into a deterministic safe filename stem (§8.1.2).
pub fn sanitize_test_id(test_id: &str) -> String {
    let mut raw = String::with_capacity(test_id.len());
    let mut prev_underscore = false;
    for ch in test_id.chars() {
        let valid = ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '-');
        let mapped = if valid { ch } else { '_' };
        if mapped == '_' {
            if !prev_underscore {
                raw.push('_');
                prev_underscore = true;
            }
        } else {
            raw.push(mapped);
            prev_underscore = false;
        }
    }
    let trimmed = raw.trim_matches(['_', '.']);
    let stem = if trimmed.is_empty() {
        format!("test-{:08x}", crc32c(test_id.as_bytes()))
    } else {
        trimmed.to_owned()
    };
    if stem.len() > 100 {
        format!("{}-{:08x}", &stem[..84], crc32c(test_id.as_bytes()))
    } else {
        stem
    }
}
