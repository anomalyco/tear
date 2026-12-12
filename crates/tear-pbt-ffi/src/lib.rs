//! `tear-pbt-core` behind a small C ABI, for language bindings: `@tear/pbt` loads it as a
//! WebAssembly module, and Swift's `TearPBT` will link it natively.
//!
//! Inputs go into a reusable scratch area (`tear_pbt_scratch`), outputs come back in one output
//! area (`tear_pbt_out_ptr`); both hold `u64` words (atoms as value, width, shrink-toward triples)
//! followed by a message in the codec of [`codec`]. Both areas belong to the calling thread: a
//! call and the reads of its output happen together on one thread. Long-lived objects (property
//! runs, shrink sessions, target archives) are numbered handles in process-wide tables, so a
//! handle may be used from any thread (one call at a time per handle).
//!
//! No call panics on bad input: inputs are checked, and a call that fails returns [`ERROR`] (or a
//! 0 handle) with the reason as the output's message. Native builds also catch panics at every
//! entry point. Nothing shared is locked or borrowed while the core runs, so a failed call, even
//! a WebAssembly trap, leaves the module usable. See `docs/architecture/pbt-bindings.md`.

pub mod codec;
mod objects;
mod property;

use std::cell::RefCell;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::{Mutex, MutexGuard};

use codec::{Reader, Res, Writer};
use tear_pbt_core::prng::SplitMix64;
use tear_pbt_core::tape::rank_to_value;
use tear_pbt_core::{
    decode_token, encode_token, encode_token_with_identity, failure_db, mix64, reencode_token,
    ChoiceAtom, PropertyIdentity,
};

pub use objects::{
    tear_pbt_archive_best, tear_pbt_archive_free, tear_pbt_archive_merge, tear_pbt_archive_new,
    tear_pbt_archive_propose, tear_pbt_shrink_free, tear_pbt_shrink_new, tear_pbt_shrink_next,
    tear_pbt_shrink_report,
};
pub use property::{tear_pbt_run_free, tear_pbt_run_new, tear_pbt_run_next, tear_pbt_run_report};

#[cfg(not(target_endian = "little"))]
compile_error!("the scratch and output areas are little-endian u64 words");

/// The ABI's version; it changes whenever a call or message changes.
pub const ABI_VERSION: u32 = 2;

/// The status a call returns when it fails; the output's message says why.
pub const ERROR: u32 = u32::MAX;

/// Largest input or output, in bytes.
const MAX_BYTES: u64 = 1 << 30;

thread_local! {
    static SCRATCH: RefCell<Vec<u64>> = const { RefCell::new(Vec::new()) };
    static OUT: RefCell<Vec<u64>> = const { RefCell::new(Vec::new()) };
}

/// Runs an entry point: its error, or a panic it raised (native builds), becomes the output's
/// message and `fallback` is returned.
pub(crate) fn entry<T>(fallback: T, f: impl FnOnce() -> Res<T>) -> T {
    match catch_unwind(AssertUnwindSafe(f)) {
        Ok(Ok(v)) => v,
        Ok(Err(msg)) => {
            fail(&msg);
            fallback
        }
        Err(payload) => {
            let what = payload
                .downcast_ref::<&str>()
                .map(|s| (*s).to_owned())
                .or_else(|| payload.downcast_ref::<String>().cloned())
                .unwrap_or_else(|| "a panic".to_owned());
            fail(&format!("internal error in tear-pbt-core: {what}"));
            fallback
        }
    }
}

fn fail(msg: &str) {
    let mut w = Writer::default();
    w.str(msg);
    output(&[], &w.bytes);
}

/// The ABI version this module speaks ([`ABI_VERSION`]).
#[no_mangle]
pub extern "C" fn tear_pbt_abi_version() -> u32 {
    ABI_VERSION
}

/// A scratch area of at least `bytes` bytes, 8-byte aligned, for the next call's input (null if
/// that's too large).
#[no_mangle]
pub extern "C" fn tear_pbt_scratch(bytes: u32) -> *mut u8 {
    entry(std::ptr::null_mut(), || {
        if u64::from(bytes) > MAX_BYTES {
            return Err("input too large".to_owned());
        }
        SCRATCH.with(|s| {
            let mut s = s.borrow_mut();
            let words = (bytes as usize).div_ceil(8);
            if s.len() < words {
                s.resize(words, 0);
            }
            Ok(s.as_mut_ptr().cast())
        })
    })
}

/// The last call's output: a `u32` word count and a `u32` message length, the words, then the
/// message. A thread that has made no call yet has an empty output: a zero header (no words, no
/// message), never a dangling pointer.
#[no_mangle]
pub extern "C" fn tear_pbt_out_ptr() -> *const u8 {
    OUT.with(|o| match o.borrow().as_slice() {
        [] => EMPTY_OUT.as_ptr().cast(),
        words => words.as_ptr().cast(),
    })
}

/// A zero header (no words, no message) and the first message word, for a thread whose output is
/// still empty. Reading it as an output never dereferences an uninitialized area.
static EMPTY_OUT: [u64; 2] = [0; 2];

/// The input: `words` `u64` words, then `len` message bytes, copied out of the scratch area.
pub(crate) fn input(words: u32, len: u32) -> Res<(Vec<u64>, Vec<u8>)> {
    SCRATCH.with(|s| {
        let s = s.borrow();
        let need = u64::from(words) * 8 + u64::from(len);
        if (s.len() as u64) * 8 < need {
            return Err("input larger than the scratch area".to_owned());
        }
        let words = words as usize;
        let mut bytes = Vec::with_capacity(len as usize);
        for w in &s[words..] {
            if bytes.len() >= len as usize {
                break;
            }
            bytes.extend_from_slice(&w.to_le_bytes());
        }
        bytes.truncate(len as usize);
        Ok((s[..words].to_vec(), bytes))
    })
}

/// Sets the output.
pub(crate) fn output(words: &[u64], msg: &[u8]) {
    OUT.with(|o| {
        let mut o = o.borrow_mut();
        o.clear();
        o.push(words.len() as u64 | ((msg.len() as u64) << 32));
        o.extend_from_slice(words);
        let (chunks, rest) = msg.as_chunks::<8>();
        o.extend(chunks.iter().map(|c| u64::from_le_bytes(*c)));
        if !rest.is_empty() {
            let mut last = [0u8; 8];
            last[..rest.len()].copy_from_slice(rest);
            o.push(u64::from_le_bytes(last));
        }
    });
}

/// Writes `n` words of the SplitMix64 stream at `state` to the output; returns the next state.
#[no_mangle]
pub extern "C" fn tear_pbt_prng_fill(state: u64, n: u32) -> u64 {
    entry(state, || {
        if u64::from(n) * 8 > MAX_BYTES {
            return Err("too many words".to_owned());
        }
        let mut rng = SplitMix64::new(state);
        let words: Vec<u64> = (0..n).map(|_| rng.next_u64()).collect();
        output(&words, &[]);
        Ok(rng.state())
    })
}

/// The SplitMix64 state `n` words after `state`.
#[no_mangle]
pub extern "C" fn tear_pbt_prng_skip(state: u64, n: u64) -> u64 {
    state.wrapping_add(n.wrapping_mul(0x9E37_79B9_7F4A_7C15))
}

#[no_mangle]
pub extern "C" fn tear_pbt_derive_subseed(seed: u64, index: u64, tag: u64) -> u64 {
    tear_pbt_core::derive_subseed(seed, index, tag)
}

#[no_mangle]
pub extern "C" fn tear_pbt_mix(x: u64) -> u64 {
    mix64(x)
}

fn atom(value: u64, width: u64, toward: u64) -> Res<ChoiceAtom> {
    ChoiceAtom::try_new(value, width, toward).map_err(|e| format!("invalid atom: {e}"))
}

/// An atom's simplicity rank (§2.4); 0, with the reason in the output, if the atom is invalid.
#[no_mangle]
pub extern "C" fn tear_pbt_rank_of(value: u64, width: u64, toward: u64) -> u64 {
    entry(0, || Ok(atom(value, width, toward)?.rank()))
}

/// The value with simplicity rank `rank` (§2.4); 0 with the reason in the output if the bounds
/// or rank are invalid.
#[no_mangle]
pub extern "C" fn tear_pbt_value_of_rank(rank: u64, width: u64, toward: u64) -> u64 {
    entry(0, || {
        atom(toward, width, toward)?;
        if width != 0 && rank >= width {
            return Err("rank outside the width".to_owned());
        }
        Ok(rank_to_value(rank, width, toward))
    })
}

/// The value a replayed atom `(value, width, toward)` gives a draw with other bounds: its rank,
/// clamped to the new width, mapped back (§2.6). `new_toward` if any bounds are invalid.
#[no_mangle]
pub extern "C" fn tear_pbt_replay_clamp(
    value: u64,
    width: u64,
    toward: u64,
    new_width: u64,
    new_toward: u64,
) -> u64 {
    entry(new_toward, || {
        let rank = atom(value, width, toward)?.rank();
        atom(new_toward, new_width, new_toward)?;
        let rank = if new_width == 0 {
            rank
        } else {
            rank.min(new_width - 1)
        };
        Ok(rank_to_value(rank, new_width, new_toward))
    })
}

/// Encodes a token. Input: atoms; message `u64` seed, `str` name, `opt_str` file, spans.
/// An empty name means no identity. Output: the token (0), or why the tape can't be encoded
/// ([`ERROR`]).
#[no_mangle]
pub extern "C" fn tear_pbt_token_encode(words: u32, len: u32) -> u32 {
    entry(ERROR, || {
        let (words, msg) = input(words, len)?;
        let mut r = Reader::new(&msg);
        let seed = r.u64()?;
        let name = r.str()?;
        let file = r.opt_str()?;
        let tape = codec::tape(&words, r.spans()?)?;
        let token = if name.is_empty() {
            encode_token(seed, &tape)
        } else {
            encode_token_with_identity(seed, &tape, &PropertyIdentity::new(name, file))
        };
        let mut w = Writer::default();
        w.str(&token);
        output(&[], &w.bytes);
        Ok(0)
    })
}

/// Decodes a token, then re-encodes the decoded value. Input: message: the token. Output: atoms;
/// message `u8` version, `u64` seed, `bool` has identity, then `bytes16` id, `str` name and
/// `opt_str` file when it does, spans and the re-encoded token (0), or the decode error (1).
#[no_mangle]
pub extern "C" fn tear_pbt_token_decode(len: u32) -> u32 {
    entry(ERROR, || {
        let (_, msg) = input(0, len)?;
        let token = Reader::new(&msg).str()?;
        let mut w = Writer::default();
        Ok(match decode_token(&token) {
            Ok(dec) => {
                w.u8(dec.version);
                w.u64(dec.seed);
                w.bool(dec.identity.is_some());
                if let Some(identity) = &dec.identity {
                    w.bytes(&identity.id);
                    w.str(&identity.name);
                    w.opt_str(identity.file.as_deref());
                }
                w.spans(&dec.tape.spans);
                w.str(&reencode_token(&dec));
                output(&codec::words_from_atoms(&dec.tape.atoms), &w.bytes);
                0
            }
            Err(e) => {
                w.str(&e.0);
                output(&[], &w.bytes);
                1
            }
        })
    })
}

/// The failure file name stem for a test id (§8.1.2). Input and output: a string.
#[no_mangle]
pub extern "C" fn tear_pbt_sanitize_test_id(len: u32) -> u32 {
    entry(ERROR, || {
        let (_, msg) = input(0, len)?;
        let id = Reader::new(&msg).str()?;
        let mut w = Writer::default();
        w.str(&failure_db::sanitize_test_id(&id));
        output(&[], &w.bytes);
        Ok(0)
    })
}

enum Entry<T> {
    Free,
    /// Taken out by a call in progress.
    Busy,
    Live(T),
}

/// A slot's object state and the generation of its last insert.
struct Slot<T> {
    generation: u16,
    entry: Entry<T>,
}

/// Numbered objects that live across calls, usable from any thread. A call takes its object out
/// and puts it back afterwards, so the table is never locked while the core runs.
///
/// A handle packs a non-zero 16-bit generation above a 16-bit slot index, so a handle to a freed
/// object can't name a newer object that reused its slot (an old `free`, `put` or `take` sees the
/// generation mismatch and does nothing).
pub(crate) struct Slab<T>(Mutex<Vec<Slot<T>>>);

impl<T> Slab<T> {
    pub const fn new() -> Self {
        Self(Mutex::new(Vec::new()))
    }

    fn lock(&self) -> MutexGuard<'_, Vec<Slot<T>>> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Inserts an object and returns its handle, or an error when all 65,536 slots are in use
    /// (never a 0 handle that leaves the output untouched).
    pub fn insert(&self, v: T) -> Res<u32> {
        let mut s = self.lock();
        let idx = match s.iter().position(|slot| matches!(slot.entry, Entry::Free)) {
            Some(i) => i,
            None => {
                if s.len() >= 0x1_0000 {
                    return Err("too many live handles".to_owned());
                }
                s.push(Slot {
                    generation: 0,
                    entry: Entry::Free,
                });
                s.len() - 1
            }
        };
        let slot = &mut s[idx];
        slot.generation = next_generation(slot.generation);
        slot.entry = Entry::Live(v);
        Ok(handle(idx, slot.generation))
    }

    /// Takes the object out for a call; give it back with [`Slab::put`].
    pub fn take(&self, handle: u32) -> Res<T> {
        let (idx, generation) = split(handle);
        let mut s = self.lock();
        let Some(slot) = s.get_mut(idx).filter(|slot| slot.generation == generation) else {
            return Err(format!("no object with handle {handle}"));
        };
        match std::mem::replace(&mut slot.entry, Entry::Busy) {
            Entry::Live(v) => Ok(v),
            Entry::Busy => Err(format!("handle {handle} is in use by another call")),
            Entry::Free => {
                slot.entry = Entry::Free;
                Err(format!("no object with handle {handle}"))
            }
        }
    }

    /// Puts back an object [`Slab::take`] took, unless it was freed meanwhile.
    pub fn put(&self, handle: u32, v: T) {
        let (idx, generation) = split(handle);
        if let Some(slot) = self.lock().get_mut(idx) {
            if slot.generation == generation && matches!(slot.entry, Entry::Busy) {
                slot.entry = Entry::Live(v);
            }
        }
    }

    pub fn remove(&self, handle: u32) {
        let (idx, generation) = split(handle);
        if let Some(slot) = self.lock().get_mut(idx) {
            if slot.generation == generation {
                slot.entry = Entry::Free;
            }
        }
    }
}

fn next_generation(generation: u16) -> u16 {
    let next = generation.wrapping_add(1);
    if next == 0 {
        1
    } else {
        next
    }
}

fn handle(index: usize, generation: u16) -> u32 {
    (u32::from(generation) << 16) | (u32::try_from(index).unwrap_or(0) & 0xFFFF)
}

fn split(handle: u32) -> (usize, u16) {
    ((handle & 0xFFFF) as usize, (handle >> 16) as u16)
}

#[cfg(test)]
mod tests {
    use super::Slab;

    #[test]
    fn a_freed_handle_cannot_name_a_new_object() {
        let slab = Slab::new();
        let first = slab.insert("first").unwrap();
        assert_ne!(first, 0);
        assert_eq!(first >> 16, 1, "the generation is non-zero");
        slab.remove(first);
        let second = slab.insert("second").unwrap();
        assert_ne!(second, 0);
        assert_ne!(first, second);
        assert_eq!(
            slab.take(first).unwrap_err(),
            format!("no object with handle {first}")
        );
        assert_eq!(slab.take(second).unwrap(), "second");
    }

    #[test]
    fn freeing_a_stale_handle_leaves_the_new_object_alone() {
        let slab = Slab::new();
        let first = slab.insert(1).unwrap();
        slab.remove(first);
        let second = slab.insert(2).unwrap();
        slab.remove(first);
        assert_eq!(slab.take(second).unwrap(), 2);
    }

    #[test]
    fn a_stale_put_does_not_replace_a_new_object() {
        let slab = Slab::new();
        let first = slab.insert(1).unwrap();
        let old = slab.take(first).unwrap();
        slab.remove(first);
        let second = slab.insert(2).unwrap();
        let new = slab.take(second).unwrap();
        slab.put(first, old);
        slab.put(second, new);
        assert_eq!(slab.take(second).unwrap(), 2);
    }

    #[test]
    fn handle_zero_names_no_object() {
        let slab = Slab::new();
        assert!(slab.take(0).is_err());
        slab.put(0, 1);
        slab.remove(0);
        let handle = slab.insert(2).unwrap();
        assert_ne!(handle, 0);
    }

    #[test]
    fn a_full_slab_reports_an_error_instead_of_handle_zero() {
        let slab = Slab::new();
        let mut handles = Vec::with_capacity(0x1_0000);
        for i in 0..0x1_0000 {
            handles.push(slab.insert(i).unwrap());
        }
        assert_eq!(slab.insert(0x1_0000).unwrap_err(), "too many live handles");
        // Freeing a slot makes room for the next object.
        let last = *handles.last().unwrap();
        slab.remove(last);
        let handle = slab.insert(7).unwrap();
        assert_eq!(slab.take(handle).unwrap(), 7);
    }
}
