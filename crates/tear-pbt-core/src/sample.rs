//! Drawing values without a property: `sample` and `regenerate` (§5.5).

use std::fmt;

use crate::gen::Gen;
use crate::prng::{derive_subseed, SplitMix64, TAG_RUN_INDEX};
use crate::source::ChoiceSource;
use crate::tape::DrawAbort;
use crate::token::{decode_token, encode_token, TokenDecodeError};

/// One drawn value, the replay token that regenerates it, and the labels drawn with it (§5.5).
#[derive(Clone, Debug)]
pub struct Sample<T> {
    pub value: T,
    /// `tpbt2_` token: `regenerate(&g, &token)` returns this value again.
    pub token: String,
    /// Distinct `gen::label` names recorded while drawing the value, in first-seen order.
    pub labels: Vec<String>,
}

/// Why `sample` or `regenerate` failed.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum SampleError {
    /// The generator's filters rejected too many attempts (`count * 10` attempts allowed).
    FilterTooMuch {
        drawn: usize,
        count: usize,
        attempts: usize,
    },
    /// One draw exceeded `MAX_TAPE_ATOMS`.
    DataTooLarge,
    /// The token is malformed (§7.4).
    Token(TokenDecodeError),
    /// The generator reads different choices than the token holds.
    Mismatch(String),
}

impl fmt::Display for SampleError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::FilterTooMuch {
                drawn,
                count,
                attempts,
            } => write!(
                f,
                "sample drew only {drawn} of {count} values in {attempts} attempts (the generator's filters reject too much)"
            ),
            Self::DataTooLarge => write!(f, "a sampled value exceeded the tape atom or span limit"),
            Self::Token(err) => write!(f, "{err}"),
            Self::Mismatch(msg) => write!(f, "{msg}"),
        }
    }
}

impl std::error::Error for SampleError {}

/// Draws `count` values from `gen` without a property (§5.5). Value `i` is the argument the `i`-th
/// valid Phase 3 trial of `property(gen, ...)` sees with the same seed: edge bias on, filter
/// rejections skipped.
pub fn sample<T: 'static>(
    gen: &Gen<T>,
    seed: u64,
    count: usize,
) -> Result<Vec<Sample<T>>, SampleError> {
    let mut out = Vec::with_capacity(count);
    let max_attempts = count.saturating_mul(10);
    let mut attempt = 0usize;
    while out.len() < count {
        if attempt >= max_attempts {
            return Err(SampleError::FilterTooMuch {
                drawn: out.len(),
                count,
                attempts: max_attempts,
            });
        }
        let trial_seed = derive_subseed(seed, attempt as u64, TAG_RUN_INDEX);
        attempt += 1;
        let mut src = ChoiceSource::exploring(SplitMix64::new(trial_seed), true);
        match gen.draw_arg(&mut src) {
            Ok(value) => {
                if src.spans_overflowed() {
                    return Err(SampleError::DataTooLarge);
                }
                let mut labels: Vec<String> = Vec::new();
                for name in src.labels() {
                    if !labels.contains(name) {
                        labels.push(name.clone());
                    }
                }
                let token = encode_token(trial_seed, &src.finish());
                out.push(Sample {
                    value,
                    token,
                    labels,
                });
            }
            Err(DrawAbort::FilterRejected) => {}
            Err(DrawAbort::DataTooLarge) => return Err(SampleError::DataTooLarge),
        }
    }
    Ok(out)
}

/// Regenerates the value a `sample` (or one-argument property failure) token stands for (§5.5).
/// Fails if `gen` reads different choices than the token holds.
pub fn regenerate<T: 'static>(gen: &Gen<T>, token: &str) -> Result<T, SampleError> {
    let dec = decode_token(token).map_err(SampleError::Token)?;
    let tape = dec.tape;
    let mut src = ChoiceSource::replaying(tape.clone());
    let value = gen.draw_arg(&mut src).map_err(|abort| match abort {
        DrawAbort::FilterRejected => SampleError::Mismatch(
            "token does not match this generator (a filter rejected the replayed value)".to_owned(),
        ),
        DrawAbort::DataTooLarge => SampleError::DataTooLarge,
    })?;
    if src.finish().atoms != tape.atoms {
        return Err(SampleError::Mismatch(
            "token does not match this generator (it reads different choices)".to_owned(),
        ));
    }
    Ok(value)
}
