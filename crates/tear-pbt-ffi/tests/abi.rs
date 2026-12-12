//! Drives the ABI natively, as the TypeScript wrapper does through WebAssembly.

use tear_pbt_core::{decode_token, ChoiceAtom, PlainTape};
use tear_pbt_ffi::codec::{Reader, Writer};
use tear_pbt_ffi::*;

fn send(words: &[u64], msg: &[u8]) -> u32 {
    let ptr = tear_pbt_scratch(u32::try_from(words.len() * 8 + msg.len()).unwrap());
    // SAFETY: scratch returned room for the words and the message.
    unsafe {
        std::ptr::copy_nonoverlapping(words.as_ptr().cast::<u8>(), ptr, words.len() * 8);
        std::ptr::copy_nonoverlapping(msg.as_ptr(), ptr.add(words.len() * 8), msg.len());
    }
    u32::try_from(words.len()).unwrap()
}

fn receive() -> (Vec<u64>, Vec<u8>) {
    let ptr = tear_pbt_out_ptr();
    // SAFETY: the output area starts with the word count and message length, then holds both.
    unsafe {
        let header = std::ptr::read(ptr.cast::<u64>());
        let count = (header & 0xFFFF_FFFF) as usize;
        let len = (header >> 32) as usize;
        let words = std::slice::from_raw_parts(ptr.add(8).cast::<u64>(), count).to_vec();
        let msg = std::slice::from_raw_parts(ptr.add(8 + count * 8), len).to_vec();
        (words, msg)
    }
}

fn message() -> String {
    Reader::new(&receive().1).str().unwrap()
}

fn encode(words: &[u64], span_kind: u8) -> u32 {
    let mut w = Writer::default();
    w.u64(42);
    w.str("");
    w.opt_str(None);
    w.count(1);
    w.u8(span_kind);
    w.u32(0);
    w.u32(2);
    tear_pbt_token_encode(send(words, &w.bytes), w.bytes.len() as u32)
}

#[test]
fn tokens_round_trip_through_the_abi() {
    assert_eq!(tear_pbt_abi_version(), ABI_VERSION);
    let words = [17, 62, 0, 0, 2, 0];
    assert_eq!(encode(&words, 0), 0);
    let token = message();
    let dec = decode_token(&token).unwrap();
    assert_eq!(dec.seed, 42);
    assert_eq!(
        dec.tape.atoms,
        vec![ChoiceAtom::new(17, 62, 0), ChoiceAtom::new(0, 2, 0)]
    );

    let mut w = Writer::default();
    w.str(&token);
    send(&[], &w.bytes);
    assert_eq!(tear_pbt_token_decode(w.bytes.len() as u32), 0);
    let (words_back, msg) = receive();
    assert_eq!(words_back, words);
    let mut r = Reader::new(&msg);
    assert_eq!((r.u8().unwrap(), r.u64().unwrap()), (2, 42));
    assert!(!r.bool().unwrap(), "no identity was encoded");
    r.spans().unwrap();
    assert_eq!(r.str().unwrap(), token, "the ABI re-encodes the token");
}

#[test]
fn a_bad_call_fails_and_the_next_call_works() {
    // An unknown span kind, an atom outside its width, a truncated message, an input larger than
    // the scratch area: each fails with a reason, and leaves the module working.
    assert_eq!(encode(&[17, 62, 0, 0, 2, 0], 9), ERROR);
    assert!(message().contains("SpanKind"), "{}", message());
    assert_eq!(encode(&[70, 62, 0, 0, 2, 0], 0), ERROR);
    assert!(message().contains("invalid atom"));
    send(&[], &[1, 2, 3]);
    assert_eq!(tear_pbt_token_encode(0, 3), ERROR);
    assert!(message().contains("ends too soon"));
    tear_pbt_scratch(8);
    assert_eq!(tear_pbt_token_encode(0x2000_0001, 0), ERROR);
    assert!(message().contains("larger than the scratch area"));
    assert_eq!(tear_pbt_run_next(12345), ERROR);
    assert!(message().contains("no object"));
    assert_eq!(encode(&[17, 62, 0, 0, 2, 0], 0), 0);
    assert_eq!(decode_token(&message()).unwrap().seed, 42);
}

fn config(seed: u64, runs: u32, suppressed: &[u8]) -> Vec<u8> {
    let mut w = Writer::default();
    w.str("abi-test");
    w.opt_str(None);
    w.str("pr");
    for n in [runs, 0, 100, 10] {
        w.u32(n);
    }
    w.bool(false);
    w.bool(false);
    w.u64(seed);
    w.bool(false);
    w.count(0);
    w.count(0);
    w.count(suppressed.len());
    for &code in suppressed {
        w.u8(code);
    }
    w.bool(false);
    w.bytes
}

fn passing_trial() -> Vec<u8> {
    let mut reply = Writer::default();
    reply.u8(0);
    for _ in 0..4 {
        reply.count(0);
    }
    reply.u64(0);
    reply.u64(0);
    reply.bytes
}

/// Answers every need of `run` with passing trials and no saved failures; returns the trials.
fn drive(run: u32) -> u32 {
    let mut trials = 0;
    loop {
        let reply = match tear_pbt_run_next(run) {
            0 => return trials,
            1 => {
                trials += 1;
                passing_trial()
            }
            2 => vec![0],
            other => panic!("unexpected need {other}: {}", message()),
        };
        assert_eq!(
            tear_pbt_run_report(run, send(&[], &reply), reply.len() as u32),
            0
        );
    }
}

#[test]
fn a_run_asks_for_trials_until_it_is_done() {
    let cfg = config(9, 7, &[]);
    send(&[], &cfg);
    let run = tear_pbt_run_new(cfg.len() as u32);
    assert_eq!(drive(run), 7);
    let (_, msg) = receive();
    let mut r = Reader::new(&msg);
    assert_eq!(
        (r.u64().unwrap(), r.u32().unwrap(), r.u32().unwrap()),
        (9, 7, 0)
    );
    tear_pbt_run_free(run);
}

#[test]
fn a_bad_config_or_reply_is_an_error_not_a_panic() {
    let cfg = config(9, 7, &[200]);
    send(&[], &cfg);
    assert_eq!(tear_pbt_run_new(cfg.len() as u32), 0);
    assert!(message().contains("unknown health check 200"));

    let cfg = config(9, 3, &[0]);
    send(&[], &cfg);
    let run = tear_pbt_run_new(cfg.len() as u32);
    assert_ne!(run, 0);
    assert_eq!(tear_pbt_run_report(run, 0, 0), ERROR, "nothing asked yet");
    assert_eq!(tear_pbt_run_next(run), 2);
    assert_eq!(tear_pbt_run_next(run), ERROR, "the need wasn't answered");
    send(&[], &[7]);
    assert_eq!(tear_pbt_run_report(run, 0, 1), ERROR, "not a flag");
    send(&[], &[0]);
    assert_eq!(tear_pbt_run_report(run, 0, 1), 0, "the need still waits");
    assert_eq!(drive(run), 3);
    tear_pbt_run_free(run);
}

#[test]
fn a_full_handle_table_fails_with_its_reason_in_the_output() {
    // Leave a message behind first: a failing call that writes none would be caught reading it.
    send(&[], &[1, 2, 3]);
    assert_eq!(tear_pbt_token_encode(0, 3), ERROR);
    assert!(message().contains("ends too soon"));

    // Occupy every slot of the archive table: the next call fails with a reason of its own, and a
    // handle of 0 that carried no message would be a dangling or stale read for the wrappers.
    let mut handles = Vec::with_capacity(0x1_0000);
    for _ in 0..0x1_0000 {
        let handle = tear_pbt_archive_new();
        assert_ne!(handle, 0);
        handles.push(handle);
    }
    assert_eq!(tear_pbt_archive_new(), 0);
    assert_eq!(message(), "too many live handles");

    // Freeing a slot makes room for the next object.
    for handle in handles {
        tear_pbt_archive_free(handle);
    }
    let freed = tear_pbt_archive_new();
    assert_ne!(freed, 0, "a freed slot takes a handle again");
    tear_pbt_archive_free(freed);
}

#[test]
fn a_thread_with_no_call_reads_an_empty_output() {
    // A thread's output area starts empty. Reading it (as a wrapper does after a 0 handle) must
    // find a zero header, not a dangling pointer.
    std::thread::spawn(|| {
        assert!(!tear_pbt_out_ptr().is_null());
        let (words, msg) = receive();
        assert!(words.is_empty());
        assert!(msg.is_empty());
    })
    .join()
    .unwrap();
}

#[test]
fn an_unsuppressible_health_check_cannot_be_suppressed() {
    let names = [
        "FilterTooMuch",
        "DataTooLarge",
        "TooSlow",
        "FlakyFailure",
        "UnexpectedPass",
        "InsufficientCoverage",
    ];
    for (code, name) in names.iter().enumerate() {
        let cfg = config(9, 3, &[u8::try_from(code).unwrap()]);
        send(&[], &cfg);
        let run = tear_pbt_run_new(cfg.len() as u32);
        if code < 3 {
            assert_ne!(run, 0, "{name} can be suppressed");
            tear_pbt_run_free(run);
        } else {
            assert_eq!(run, 0, "{name} cannot be suppressed");
            assert_eq!(
                message(),
                format!("HealthCheck::{name} cannot be suppressed")
            );
        }
    }
}

#[test]
fn a_freed_run_handle_does_not_free_a_new_run() {
    let cfg = config(9, 2, &[]);
    send(&[], &cfg);
    let first = tear_pbt_run_new(cfg.len() as u32);
    assert_ne!(first, 0);
    tear_pbt_run_free(first);
    send(&[], &cfg);
    let second = tear_pbt_run_new(cfg.len() as u32);
    assert_ne!(second, 0);
    assert_ne!(first, second);
    tear_pbt_run_free(first);
    assert_eq!(drive(second), 2);
    tear_pbt_run_free(second);
}

#[test]
fn a_run_moves_between_threads() {
    let cfg = config(5, 4, &[]);
    send(&[], &cfg);
    let run = tear_pbt_run_new(cfg.len() as u32);
    assert_eq!(tear_pbt_run_next(run), 2);
    send(&[], &[0]);
    assert_eq!(tear_pbt_run_report(run, 0, 1), 0);
    // A Swift task can resume on another thread: the handle works there.
    let trials = std::thread::spawn(move || drive(run)).join().unwrap();
    assert_eq!(trials, 4);
    tear_pbt_run_free(run);
    let _ = PlainTape::default();
}

#[test]
fn tokens_carry_an_identity_through_the_abi() {
    let words = [3, 101, 0];
    let mut w = Writer::default();
    w.u64(9);
    w.str("first int property");
    w.opt_str(Some("pbt/test/props.test.ts"));
    w.count(0);
    assert_eq!(
        tear_pbt_token_encode(send(&words, &w.bytes), w.bytes.len() as u32),
        0
    );
    let token = message();
    assert!(token.starts_with("tpbt2_"));
    let dec = decode_token(&token).unwrap();
    let identity = dec.identity.expect("identity");
    assert_eq!(identity.name, "first int property");
    assert_eq!(identity.file.as_deref(), Some("pbt/test/props.test.ts"));
}
