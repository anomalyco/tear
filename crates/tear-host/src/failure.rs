//! Test failures: named assertions the host reports as `ok: false` with `error.kind: "assert"`
//! and a structured `FailureWire`.

use crate::json;
use serde::Serialize;
use serde_json::Value;
use std::fmt;
use tear_protocol::{ErrorKind, FailureWire, ReplyError};

/// A failed assertion or a known bug, as the engine records it.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Failure {
    /// The assertion's name: the engine's failure identity is `assert:{name}`.
    pub name: Option<String>,
    pub message: String,
    /// The value the test expected, when it compared one.
    pub expected: Option<Box<Value>>,
    /// The value it observed, when it compared one.
    pub observed: Option<Box<Value>>,
    /// The pattern it matched against, when it did.
    pub pattern: Option<Box<Value>>,
    /// Marks a known bug: the trial is skipped or stopped, or fails when masks run.
    pub known_bug: bool,
    /// The issue tracking a known bug, when it has one.
    pub issue: Option<String>,
}

impl Failure {
    /// An assertion with a message.
    pub fn assert(name: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            name: Some(name.into()),
            message: message.into(),
            ..Self::default()
        }
    }

    /// A comparison that failed: `observed` isn't `expected`. The message reads
    /// `observed != expected`.
    pub fn mismatch(
        name: impl Into<String>,
        expected: impl Serialize,
        observed: impl Serialize,
    ) -> Self {
        let name = name.into();
        match (
            serde_json::to_value(expected),
            serde_json::to_value(observed),
        ) {
            (Ok(expected), Ok(observed)) => {
                let message = format!("{observed} != {expected}");
                Self {
                    name: Some(name),
                    message,
                    expected: Some(Box::new(expected)),
                    observed: Some(Box::new(observed)),
                    pattern: None,
                    known_bug: false,
                    issue: None,
                }
            }
            _ => Self::assert(name, "the compared values aren't JSON"),
        }
    }

    /// A known bug: the trial is masked unless `--masks run`.
    pub fn known_bug(name: impl Into<String>) -> Self {
        let name = name.into();
        Self {
            message: format!("known bug: {name}"),
            name: Some(name),
            known_bug: true,
            ..Self::default()
        }
    }

    /// A known bug with the issue that tracks it: `known_bug(name).with_issue("TICKET-1")`.
    /// An empty issue is no issue: the wire rejects `""`.
    pub fn with_issue(mut self, issue: impl Into<String>) -> Self {
        let issue = issue.into();
        if !issue.is_empty() {
            self.issue = Some(issue);
        }
        self
    }

    /// The wire form the engine reads.
    pub fn wire(&self) -> FailureWire {
        let raw = |v: &Option<Box<Value>>| {
            v.as_ref()
                .and_then(|v| json::raw_value(v.as_ref().clone()).ok())
        };
        FailureWire {
            name: self.name.clone(),
            message: self.message.clone(),
            expected: raw(&self.expected),
            observed: raw(&self.observed),
            pattern: raw(&self.pattern),
            known_bug: self.known_bug,
            issue: self.issue.clone(),
        }
    }

    /// The `assert` error a failed reply carries.
    pub fn error(&self) -> ReplyError {
        ReplyError {
            kind: ErrorKind::Assert,
            message: self.to_string(),
            stack: None,
            phase: None,
            failure: Some(self.wire()),
        }
    }
}

impl fmt::Display for Failure {
    /// `name: message`, or whichever of the two the failure has.
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match (&self.name, self.message.is_empty()) {
            (Some(name), false) => write!(f, "{name}: {}", self.message),
            (Some(name), true) => f.write_str(name),
            (None, _) => f.write_str(&self.message),
        }
    }
}

impl std::error::Error for Failure {}

/// The comparison behind [`expect_eq!`]: `Some(Failure::mismatch(..))` when the values differ.
#[doc(hidden)]
pub fn expect_eq_check<E: Serialize, O: Serialize>(
    name: &str,
    expected: &E,
    observed: &O,
) -> Option<Failure> {
    match (
        serde_json::to_value(expected),
        serde_json::to_value(observed),
    ) {
        (Ok(expected), Ok(observed)) if expected == observed => None,
        _ => Some(Failure::mismatch(name, expected, observed)),
    }
}

/// Fails with a [`Failure::mismatch`] unless `observed == expected` (compared as JSON).
///
/// ```ignore
/// expect_eq!("total-agrees", app.total(), ctx.state.total);
/// ```
#[macro_export]
macro_rules! expect_eq {
    ($name:expr, $observed:expr, $expected:expr $(,)?) => {
        if let ::core::option::Option::Some(failure) =
            $crate::expect_eq_check($name, &$expected, &$observed)
        {
            return ::core::result::Result::Err(failure);
        }
    };
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_known_bug_can_carry_its_issue() {
        let failure = Failure::known_bug("abort").with_issue("TICKET-1");
        assert_eq!(failure.wire().issue.as_deref(), Some("TICKET-1"));
        assert!(Failure::known_bug("abort").wire().issue.is_none());
        assert!(Failure::known_bug("abort")
            .with_issue("")
            .wire()
            .issue
            .is_none());
    }
}
