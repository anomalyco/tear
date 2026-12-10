//! `--twice`: every request and reply of a run, hashed, to compare with a second run.

use serde::Serialize;

/// One request and its reply.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Exchange {
    /// The trial it belongs to (1-based: trials start with the first host's `open`).
    pub trial: usize,
    /// Its position in the trial (1-based).
    pub index: usize,
    /// What it was: `turn server: deliver #41 tui>server:request POST /session/*/message`.
    pub what: String,
    #[serde(skip)]
    request_hash: u64,
    #[serde(skip)]
    reply_hash: u64,
    /// Hash of out-of-band side effects captured at `Close` (raw stdout/stderr bytes plus
    /// host `dataDir` and `sharedDir` files/symlinks). Zero for non-`Close` exchanges.
    #[serde(skip)]
    artifacts_hash: u64,
    /// The reply as the host sent it (or why there was none).
    pub reply: String,
}

/// Where a second run first differed from the first.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Divergence {
    pub trial: usize,
    pub index: usize,
    /// The first run's exchange there (none if the first run had ended).
    pub first: Option<Exchange>,
    /// The second run's (none if the second run ended first).
    pub second: Option<Exchange>,
}

impl Divergence {
    /// One line naming the turn.
    pub fn describe(&self) -> String {
        fn what(e: &Option<Exchange>) -> &str {
            e.as_ref()
                .map_or("nothing (the run had ended)", |e| e.what.as_str())
        }
        match (&self.first, &self.second) {
            (Some(a), Some(b))
                if a.what == b.what
                    && a.reply_hash == b.reply_hash
                    && a.artifacts_hash != b.artifacts_hash =>
            {
                format!(
                    "trial {}, request {} ({}): the host's out-of-band output or files differed",
                    self.trial, self.index, a.what
                )
            }
            (Some(a), Some(b)) if a.what == b.what => format!(
                "trial {}, request {} ({}): the host replied differently",
                self.trial, self.index, a.what
            ),
            _ => format!(
                "trial {}, request {}: the first run sent {}, the second {}",
                self.trial,
                self.index,
                what(&self.first),
                what(&self.second)
            ),
        }
    }
}

/// `bytes` with `root` (the run's data root) written `with` wherever it appears: as is, or
/// as a URL or JSON writes it, so two runs compare equal wherever their data roots are. Any of
/// its bytes may be percent-encoded (`%2F` or `%2f`: `encodeURIComponent`, `encodeURI` and
/// every mix of them), a space may be a form's `+`, and a slash JSON's `\/`.
pub(crate) fn write_data_root(bytes: &[u8], root: &[u8], with: &[u8]) -> Vec<u8> {
    if root.is_empty() {
        return bytes.to_vec();
    }
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if let Some(end) = root_at(bytes, i, root) {
            out.extend_from_slice(with);
            i = end;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    out
}

/// Where `root`, written any way [`write_data_root`] reads, ends if it starts at `at`.
fn root_at(bytes: &[u8], mut at: usize, root: &[u8]) -> Option<usize> {
    for &b in root {
        at += match bytes.get(at..)? {
            [c, ..] if *c == b => 1,
            [b'%', hi, lo, ..] if unhex(*hi, *lo) == Some(b) => 3,
            [b'+', ..] if b == b' ' => 1,
            [b'\\', b'/', ..] if b == b'/' => 2,
            _ => return None,
        };
    }
    Some(at)
}

/// The byte two hex digits (either case) write.
fn unhex(hi: u8, lo: u8) -> Option<u8> {
    let digit = |d: u8| char::from(d).to_digit(16);
    Some(u8::try_from(digit(hi)? * 16 + digit(lo)?).unwrap_or(0))
}

/// FNV-1a, stable across processes and runs.
pub(crate) fn hash(bytes: &[u8]) -> u64 {
    bytes.iter().fold(0xcbf2_9ce4_8422_2325_u64, |h, b| {
        (h ^ u64::from(*b)).wrapping_mul(0x0000_0100_0000_01b3)
    })
}

/// What a run's hosts keep of their exchanges.
#[derive(Debug, Default)]
pub enum Transcript {
    /// Nothing.
    #[default]
    Off,
    /// Every exchange.
    Record(Vec<Exchange>),
    /// Checks each exchange against an earlier run's, in order; the first that differs is kept.
    Compare {
        reference: Vec<Exchange>,
        at: usize,
        divergence: Option<Divergence>,
    },
}

impl Transcript {
    /// Compares the next run against `reference`.
    pub fn compare(reference: Vec<Exchange>) -> Self {
        Self::Compare {
            reference,
            at: 0,
            divergence: None,
        }
    }

    pub fn len(&self) -> usize {
        match self {
            Self::Off => 0,
            Self::Record(v) => v.len(),
            Self::Compare { at, .. } => *at,
        }
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    /// Whether it keeps nothing.
    pub const fn is_off(&self) -> bool {
        matches!(self, Self::Off)
    }

    #[cfg(test)]
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn note(
        &mut self,
        trial: usize,
        index: usize,
        what: impl FnOnce() -> String,
        request: &[u8],
        reply: &[u8],
    ) {
        self.note_with_artifacts(trial, index, what, request, reply, 0);
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) fn note_with_artifacts(
        &mut self,
        trial: usize,
        index: usize,
        what: impl FnOnce() -> String,
        request: &[u8],
        reply: &[u8],
        artifacts_hash: u64,
    ) {
        let make = |what: String| Exchange {
            trial,
            index,
            what,
            request_hash: hash(request),
            reply_hash: hash(reply),
            artifacts_hash,
            reply: String::from_utf8_lossy(reply).trim_end().to_owned(),
        };
        match self {
            Self::Off => {}
            Self::Record(v) => v.push(make(what())),
            Self::Compare {
                reference,
                at,
                divergence,
            } => {
                if divergence.is_some() {
                    return;
                }
                let ours = make(what());
                let theirs = reference.get(*at).cloned();
                *at += 1;
                let same = theirs.as_ref().is_some_and(|t| {
                    t.request_hash == ours.request_hash
                        && t.reply_hash == ours.reply_hash
                        && t.artifacts_hash == ours.artifacts_hash
                        && t.reply == ours.reply
                });
                if !same {
                    *divergence = Some(Divergence {
                        trial,
                        index,
                        first: theirs,
                        second: Some(ours),
                    });
                }
            }
        }
    }

    /// The divergence found, taken (it's reported once).
    pub(crate) fn take_divergence(&mut self) -> Option<Divergence> {
        match self {
            Self::Compare { divergence, .. } => divergence.take(),
            _ => None,
        }
    }

    /// At the end of the second run: a first run that went on further differs too.
    pub(crate) fn finish(&mut self) -> Option<Divergence> {
        match self {
            Self::Compare {
                reference,
                at,
                divergence,
            } => divergence.take().or_else(|| {
                reference.get(*at).map(|e| Divergence {
                    trial: e.trial,
                    index: e.index,
                    first: Some(e.clone()),
                    second: None,
                })
            }),
            _ => None,
        }
    }

    /// The recorded exchanges.
    pub fn into_exchanges(self) -> Vec<Exchange> {
        match self {
            Self::Record(v) => v,
            Self::Compare { reference, .. } => reference,
            Self::Off => Vec::new(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_data_root_is_written_the_same_however_a_url_or_json_writes_it() {
        let root = b"/tmp/tear-system-12-Ab c:d";
        let w = |bytes: &str| {
            String::from_utf8(write_data_root(bytes.as_bytes(), root, b"<dataRoot>")).unwrap()
        };
        // As is, encodeURIComponent, encodeURI, lowercase hex, a mix, a form's + and JSON's \/.
        for (written, rest) in [
            ("/tmp/tear-system-12-Ab c:d", "/a"),
            ("%2Ftmp%2Ftear-system-12-Ab%20c%3Ad", "%2Fa"),
            ("/tmp/tear-system-12-Ab%20c:d", "/a"),
            ("%2ftmp%2ftear-system-12-Ab%20c%3ad", "%2fa"),
            ("%2Ftmp/tear%2Dsystem-12-%41b+c%3ad", "/a"),
            ("\\/tmp\\/tear-system-12-Ab c:d", "\\/a"),
        ] {
            assert_eq!(
                w(&format!(
                    "GET /x?location%5Bdirectory%5D={written}{rest}&n=1"
                )),
                format!("GET /x?location%5Bdirectory%5D=<dataRoot>{rest}&n=1"),
                "{written}"
            );
        }
        // Only the root: another directory, a cut-short root and stray escapes stay as they are.
        for other in [
            "%2Ftmp%2Ftear-system-13-Ab%20c%3Ad",
            "%2Ftmp%2Ftear-system-12-Ab%20c",
            "%2Ftmp%2Ftear-system-12-Ab%2",
            "%zz%2F%",
            "/tmp/tear-system-12-Ab%2Bc:d",
        ] {
            assert_eq!(w(other), other);
        }
        assert_eq!(
            w("a/tmp/tear-system-12-Ab c:d/b%2Ftmp%2Ftear-system-12-Ab%20c%3Ad"),
            "a<dataRoot>/b<dataRoot>"
        );
        assert_eq!(write_data_root(b"abc", b"", b"z"), b"abc");
    }

    #[test]
    fn two_runs_with_their_data_roots_elsewhere_compare_equal_url_encoded_or_not() {
        let exchange = |root: &str| {
            let enc = root.replace('/', "%2F");
            let low = root.replace('/', "%2f");
            let req = format!(
                r#"{{"op":"deliver","url":"http://server/q?dir={enc}%2Fa&low={low}","dataDir":"{root}/a"}}"#
            );
            let reply = format!(r#"{{"result":{{"dir":"{enc}%2Fa","raw":"{root}/a"}}}}"#);
            let w = |b: &str| write_data_root(b.as_bytes(), root.as_bytes(), b"<dataRoot>");
            (w(&req), w(&reply))
        };
        let (req1, reply1) = exchange("/tmp/tear-system-1-AbCdEf");
        let mut rec = Transcript::Record(Vec::new());
        rec.note(1, 1, || "turn server".into(), &req1, &reply1);
        let (req2, reply2) = exchange("/tmp/tear-system-2-GhIjKl");
        let mut cmp = Transcript::compare(rec.into_exchanges());
        cmp.note(1, 1, || "turn server".into(), &req2, &reply2);
        assert!(cmp.take_divergence().is_none());
        assert!(cmp.finish().is_none());
    }

    #[test]
    fn the_first_differing_exchange_is_named_and_a_shorter_run_differs_too() {
        let mut rec = Transcript::Record(Vec::new());
        rec.note(1, 1, || "open tui".into(), b"o", b"r1");
        rec.note(1, 2, || "act tui".into(), b"a", b"r2");
        let reference = rec.into_exchanges();

        let mut same = Transcript::compare(reference.clone());
        same.note(1, 1, || "open tui".into(), b"o", b"r1");
        same.note(1, 2, || "act tui".into(), b"a", b"r2");
        assert!(same.take_divergence().is_none());
        assert!(same.finish().is_none());

        let mut other = Transcript::compare(reference.clone());
        other.note(1, 1, || "open tui".into(), b"o", b"r1");
        other.note(1, 2, || "act tui".into(), b"a", b"r2-noise");
        let d = other.take_divergence().expect("differs");
        assert_eq!((d.trial, d.index), (1, 2));
        assert!(d.describe().contains("act tui"), "{}", d.describe());

        // Same hashes (a collision), different reply: still a difference.
        let mut collided = reference.clone();
        collided[1].reply = "r2-other".into();
        let mut cmp = Transcript::compare(collided);
        cmp.note(1, 1, || "open tui".into(), b"o", b"r1");
        cmp.note(1, 2, || "act tui".into(), b"a", b"r2");
        assert!(cmp.take_divergence().is_some(), "the reply text differs");

        let mut short = Transcript::compare(reference);
        short.note(1, 1, || "open tui".into(), b"o", b"r1");
        let d = short.finish().expect("the first run went on");
        assert!(d.second.is_none());
    }
}
