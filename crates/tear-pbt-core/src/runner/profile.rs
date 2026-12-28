//! Built-in profiles (pr, nightly, replay), custom profiles, and environment variables (§5.2, §12.1).

use std::cell::RefCell;
use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};

use super::cargo_target::CargoReplay;

/// Execution profile configuration (§5.2).
#[derive(Clone, Debug)]
pub struct Profile {
    pub name: String,
    pub max_runs: usize,
    pub target_steps: usize,
    pub max_shrink_trials: usize,
    pub max_shrink_stalls: usize,
    pub slow_case_ms: Option<u64>,
    /// How long Phase 3 may take in all before `TooSlow` (§8.2); `None`: no limit.
    pub total_generation_timeout_ms: Option<u64>,
}

impl Default for Profile {
    fn default() -> Self {
        Self::pr_plain()
    }
}

impl Profile {
    /// Default PR profile for plain properties (§5.2).
    pub fn pr_plain() -> Self {
        Self {
            name: "pr".to_owned(),
            max_runs: 100,
            target_steps: 50,
            max_shrink_trials: 1_000,
            max_shrink_stalls: 200,
            slow_case_ms: Some(2_000),
            total_generation_timeout_ms: Some(30_000),
        }
    }

    /// Nightly deep-search profile for plain properties (§5.2).
    pub fn nightly_plain() -> Self {
        Self {
            name: "nightly".to_owned(),
            max_runs: 1_000,
            target_steps: 250,
            max_shrink_trials: 5_000,
            max_shrink_stalls: 500,
            slow_case_ms: Some(10_000),
            total_generation_timeout_ms: None,
        }
    }

    /// Single-token deterministic replay profile (§5.2).
    pub fn replay() -> Self {
        Self {
            name: "replay".to_owned(),
            max_runs: 1,
            target_steps: 0,
            max_shrink_trials: 0,
            max_shrink_stalls: 0,
            slow_case_ms: None,
            total_generation_timeout_ms: None,
        }
    }

    pub fn from_name_plain(name: &str) -> Result<Self, String> {
        lookup_profile(name).ok_or_else(|| {
            format!(
                "unknown PBT_PROFILE '{}' (expected 'pr', 'nightly', 'replay', or a registered custom profile)",
                name.trim()
            )
        })
    }
}

/// Custom profiles by name, shared across tests and threads (§5.2, §12.1).
fn custom_profiles() -> &'static Mutex<HashMap<String, Profile>> {
    static CUSTOM_PROFILES: OnceLock<Mutex<HashMap<String, Profile>>> = OnceLock::new();
    CUSTOM_PROFILES.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Registers `profile` under its name for `PBT_PROFILE` and `.profile_name(..)` (§5.2, §12.1),
/// like TypeScript's `registerProfile` and Swift's `ProfileRegistry.register`.
///
/// Registering a name again replaces it. Built-in names (`pr`, `nightly`, `replay`) always
/// resolve to the built-in profile.
pub fn register_profile(profile: Profile) {
    custom_profiles()
        .lock()
        .expect("profile registry lock")
        .insert(profile.name.clone(), profile);
}

/// The profile for `name`: a built-in one, or a registered custom profile (§5.2, §12.1).
pub fn lookup_profile(name: &str) -> Option<Profile> {
    match name.trim() {
        "pr" => return Some(Profile::pr_plain()),
        "nightly" => return Some(Profile::nightly_plain()),
        "replay" => return Some(Profile::replay()),
        _ => {}
    }
    custom_profiles()
        .lock()
        .expect("profile registry lock")
        .get(name.trim())
        .cloned()
}

/// Attribute-level defaults installed by #[tear_pbt::test(...)] around tests.
#[derive(Clone, Debug, Default)]
pub struct AttrDefaults {
    pub test_id: Option<String>,
    pub test_filter: Option<String>,
    /// The package the test was compiled in, for the replay command.
    pub package: Option<String>,
    /// The macro's `file!()`, for the replay token's identity (§7.1.1).
    pub test_file: Option<String>,
    pub profile: Option<String>,
    pub runs: Option<usize>,
    pub seed: Option<u64>,
    pub failure_dir: Option<String>,
    pub show_stats: Option<bool>,
    pub target_steps: Option<usize>,
    pub max_shrink_trials: Option<usize>,
}

/// Derives the `libtest`-runnable test filter path from `module_path!()` and the function name.
///
/// Strips the leading crate-root module segment (`my_crate::sub` -> `sub::fn_name`,
/// `my_crate` -> `fn_name`) so `cargo test <id>` matches the test inside its binary. A raw
/// identifier keeps its `r#`, as in `module_path!()`: libtest names `fn r#match` `r#match`.
pub fn derive_test_id(module_path: &str, fn_name: &str) -> String {
    match module_path.split_once("::") {
        Some((_, rel_mod)) if !rel_mod.is_empty() => format!("{rel_mod}::{fn_name}"),
        _ => fn_name.to_owned(),
    }
}

/// The test id `#[tear_pbt::test]` declared for the running test, and how to replay it, if any.
pub(crate) fn attr_identity() -> Option<(String, CargoReplay)> {
    let defs = current_attr_defaults()?;
    let name = defs.test_filter.or_else(|| defs.test_id.clone())?;
    let replay = CargoReplay {
        package: defs.package,
        name: name.clone(),
        file: defs.test_file,
    };
    Some((defs.test_id.unwrap_or(name), replay))
}

thread_local! {
    static ATTR_DEFAULTS: RefCell<Option<AttrDefaults>> = const { RefCell::new(None) };
}

pub fn with_attr_defaults<R>(defs: AttrDefaults, f: impl FnOnce() -> R) -> R {
    struct ResetGuard(Option<AttrDefaults>);
    impl Drop for ResetGuard {
        fn drop(&mut self) {
            let prev = self.0.take();
            ATTR_DEFAULTS.with(|slot| *slot.borrow_mut() = prev);
        }
    }
    let prev = ATTR_DEFAULTS.with(|slot| slot.borrow_mut().replace(defs));
    let _guard = ResetGuard(prev);
    f()
}

pub fn current_attr_defaults() -> Option<AttrDefaults> {
    ATTR_DEFAULTS.with(|slot| slot.borrow().clone())
}

/// Settings from outside the code (§12.1): the `PBT_*` variables. A [`RunEnv`](crate::RunEnv)
/// supplies them.
#[derive(Clone, Debug, Default)]
pub struct EnvOverrides {
    pub profile_name: Option<String>,
    pub replay_token: Option<String>,
    pub seed: Option<u64>,
    pub failure_dir: Option<String>,
    pub show_stats: bool,
    /// `PBT_MAX_VALUE_CHARS` (§12.1, §12.2); `Some(0)` means no limit.
    pub max_value_chars: Option<usize>,
    /// `PBT_MAX_RUNS` (§5.2, §12.1): replaces `max_runs` from the profile and from code.
    pub max_runs: Option<usize>,
    /// Makes the built-in `pr` profile's Phase 3 budget grow with the run count (§8.2): this
    /// many milliseconds per run, never below the profile's own budget. `None` (the default)
    /// keeps the profile's budget as it is. The Rust `cargo test` environment sets it, so
    /// `PBT_MAX_RUNS` or `.runs(n)` sizes the budget with the search instead of leaving the
    /// 30s budget `pr` was given for 100 runs in place.
    pub phase3_budget_per_run_ms: Option<u64>,
}

/// Parses `PBT_MAX_RUNS` (§12.1): a positive decimal integer; blank means unset.
pub fn parse_max_runs(raw: &str) -> Result<Option<usize>, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    match trimmed.parse::<usize>() {
        Ok(n) if n >= 1 && trimmed.bytes().all(|b| b.is_ascii_digit()) => Ok(Some(n)),
        _ => Err(format!(
            "invalid PBT_MAX_RUNS '{raw}': expected a positive decimal integer"
        )),
    }
}

/// Parses a decimal ("42") or 0x-prefixed hex ("0x2a") 64-bit unsigned seed (§12.1, D14).
pub fn parse_seed_str(s: &str) -> Result<u64, String> {
    let trimmed = s.trim();
    if let Some(hex) = trimmed
        .strip_prefix("0x")
        .or_else(|| trimmed.strip_prefix("0X"))
    {
        if hex.is_empty() || !hex.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err(format!("invalid hex PBT_SEED '{s}'"));
        }
        u64::from_str_radix(hex, 16).map_err(|e| format!("invalid hex PBT_SEED '{s}': {e}"))
    } else {
        if trimmed.is_empty() || !trimmed.bytes().all(|b| b.is_ascii_digit()) {
            return Err(format!("invalid decimal PBT_SEED '{s}'"));
        }
        trimmed
            .parse::<u64>()
            .map_err(|e| format!("invalid decimal PBT_SEED '{s}': {e}"))
    }
}
