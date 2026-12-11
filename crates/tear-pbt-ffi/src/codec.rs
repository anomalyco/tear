//! The little-endian message codec shared with `pbt/typescript/src/core/codec.ts`.
//!
//! `u8`, `u32`, `u64` and `f64` are little-endian; a string is a `u32` byte length and UTF-8;
//! an optional value is a `u8` flag (0 or 1) and the value. Atoms travel separately, as `u64`
//! triples (value, width, shrink toward) in an 8-byte-aligned region.

use tear_pbt_core::{ChoiceAtom, FailureOrigin, PlainTape, Span, SpanKind};

#[derive(Default)]
pub struct Writer {
    pub bytes: Vec<u8>,
}

impl Writer {
    pub fn u8(&mut self, v: u8) {
        self.bytes.push(v);
    }

    pub fn bool(&mut self, v: bool) {
        self.u8(u8::from(v));
    }

    pub fn u32(&mut self, v: u32) {
        self.bytes.extend_from_slice(&v.to_le_bytes());
    }

    pub fn count(&mut self, n: usize) {
        self.u32(u32::try_from(n).expect("length fits in u32"));
    }

    pub fn u64(&mut self, v: u64) {
        self.bytes.extend_from_slice(&v.to_le_bytes());
    }

    pub fn f64(&mut self, v: f64) {
        self.bytes.extend_from_slice(&v.to_le_bytes());
    }

    pub fn str(&mut self, s: &str) {
        self.count(s.len());
        self.bytes.extend_from_slice(s.as_bytes());
    }

    /// Fixed binary bytes, length-prefixed like a string (a reader uses `bytes(n)`).
    pub fn bytes(&mut self, data: &[u8]) {
        self.count(data.len());
        self.bytes.extend_from_slice(data);
    }

    pub fn opt_str(&mut self, s: Option<&str>) {
        self.bool(s.is_some());
        if let Some(s) = s {
            self.str(s);
        }
    }

    pub fn origin(&mut self, o: &FailureOrigin) {
        self.str(&o.property);
        self.str(&o.operator);
        self.str(&o.verdict);
    }

    pub fn spans(&mut self, spans: &[Span]) {
        self.count(spans.len());
        for s in spans {
            self.u8(s.kind as u8);
            self.u32(s.start);
            self.u32(s.end);
        }
    }

    /// Atoms inline in the message, for messages carrying several tapes.
    pub fn atoms(&mut self, atoms: &[ChoiceAtom]) {
        self.count(atoms.len());
        for a in atoms {
            self.u64(a.value);
            self.u64(a.width);
            self.u64(a.shrink_toward);
        }
    }
}

/// A message reader. Every read checks the message: a short or malformed message is an error,
/// never a panic.
pub struct Reader<'a> {
    bytes: &'a [u8],
    pos: usize,
}

/// A read or validation error, reported to the caller as the call's error message.
pub type Res<T> = Result<T, String>;

impl<'a> Reader<'a> {
    pub fn new(bytes: &'a [u8]) -> Self {
        Self { bytes, pos: 0 }
    }

    fn take(&mut self, n: usize) -> Res<&'a [u8]> {
        let end = self
            .pos
            .checked_add(n)
            .filter(|&end| end <= self.bytes.len())
            .ok_or_else(|| "message ends too soon".to_owned())?;
        let s = &self.bytes[self.pos..end];
        self.pos = end;
        Ok(s)
    }

    fn array<const N: usize>(&mut self) -> Res<[u8; N]> {
        let mut out = [0u8; N];
        out.copy_from_slice(self.take(N)?);
        Ok(out)
    }

    pub fn u8(&mut self) -> Res<u8> {
        Ok(self.array::<1>()?[0])
    }

    pub fn bool(&mut self) -> Res<bool> {
        match self.u8()? {
            0 => Ok(false),
            1 => Ok(true),
            other => Err(format!("invalid flag {other}")),
        }
    }

    pub fn u32(&mut self) -> Res<u32> {
        Ok(u32::from_le_bytes(self.array()?))
    }

    pub fn count(&mut self) -> Res<usize> {
        Ok(self.u32()? as usize)
    }

    pub fn u64(&mut self) -> Res<u64> {
        Ok(u64::from_le_bytes(self.array()?))
    }

    pub fn f64(&mut self) -> Res<f64> {
        Ok(f64::from_le_bytes(self.array()?))
    }

    pub fn str(&mut self) -> Res<String> {
        let n = self.count()?;
        String::from_utf8(self.take(n)?.to_vec()).map_err(|_| "a string is not UTF-8".to_owned())
    }

    /// `n` binary bytes, length-checked against the message.
    pub fn bytes(&mut self, n: usize) -> Res<Vec<u8>> {
        Ok(self.take(n)?.to_vec())
    }

    pub fn opt_u64(&mut self) -> Res<Option<u64>> {
        Ok(if self.bool()? {
            Some(self.u64()?)
        } else {
            None
        })
    }

    pub fn opt_str(&mut self) -> Res<Option<String>> {
        Ok(if self.bool()? {
            Some(self.str()?)
        } else {
            None
        })
    }

    pub fn origin(&mut self) -> Res<FailureOrigin> {
        let property = self.str()?;
        let operator = self.str()?;
        let verdict = self.str()?;
        Ok(FailureOrigin::new(property, operator, verdict))
    }

    /// A list of `n` items read with `item`, `n` read first.
    pub fn list<T>(&mut self, mut item: impl FnMut(&mut Self) -> Res<T>) -> Res<Vec<T>> {
        let n = self.count()?;
        // Each item takes at least one byte, so a count beyond the message is malformed.
        if n > self.bytes.len() - self.pos {
            return Err("a list is longer than its message".to_owned());
        }
        (0..n).map(|_| item(self)).collect()
    }

    pub fn spans(&mut self) -> Res<Vec<Span>> {
        self.list(|r| {
            let kind = SpanKind::from_u8(r.u8()?).map_err(str::to_owned)?;
            let start = r.u32()?;
            let end = r.u32()?;
            Ok(Span { kind, start, end })
        })
    }

    pub fn atoms(&mut self) -> Res<Vec<ChoiceAtom>> {
        let words = self.list(|r| Ok([r.u64()?, r.u64()?, r.u64()?]))?;
        atoms_from_words(&words.concat())
    }
}

/// Atoms from `u64` triples, each checked (§2.4).
pub fn atoms_from_words(words: &[u64]) -> Res<Vec<ChoiceAtom>> {
    let (triples, rest) = words.as_chunks::<3>();
    if !rest.is_empty() {
        return Err("atom words are not a whole number of triples".to_owned());
    }
    triples
        .iter()
        .map(|&[value, width, toward]| {
            ChoiceAtom::try_new(value, width, toward).map_err(|e| format!("invalid atom: {e}"))
        })
        .collect()
}

/// A tape from atom words and spans, checked (§2.5, §7.4).
pub fn tape(words: &[u64], spans: Vec<Span>) -> Res<PlainTape> {
    let tape = PlainTape::new(atoms_from_words(words)?, spans);
    tape.validate().map_err(|e| format!("invalid tape: {e}"))?;
    Ok(tape)
}

/// `u64` triples from atoms.
pub fn words_from_atoms(atoms: &[ChoiceAtom]) -> Vec<u64> {
    let mut words = Vec::with_capacity(atoms.len() * 3);
    for a in atoms {
        words.extend_from_slice(&[a.value, a.width, a.shrink_toward]);
    }
    words
}
