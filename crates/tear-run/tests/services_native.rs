//! Native stand-in services: every request is a call with an id, its body decoded as the host
//! protocol says, answered by id; a call whose peer closed is pruned.
#![cfg(unix)]

use std::io::{Read, Write};
use std::net::TcpStream;
use tear_mbt_core::test::ReplyPart;
use tear_run::services::NativeServices;

fn start() -> (NativeServices, String) {
    let services = NativeServices::start(&["llm".to_owned()]).expect("starts");
    let url = services.base_urls()["llm"].clone();
    (services, url)
}

fn addr(url: &str) -> String {
    url.trim_start_matches("http://").to_owned()
}

fn connect(url: &str) -> TcpStream {
    TcpStream::connect(addr(url)).expect("connects")
}

fn send_json(stream: &mut TcpStream, path: &str, body: &str) {
    let request = format!(
        "POST {path} HTTP/1.1\r\nHost: llm.tear.test\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    stream.write_all(request.as_bytes()).unwrap();
    stream.flush().unwrap();
}

fn read_to_end(stream: &mut TcpStream) -> String {
    let mut out = Vec::new();
    let _ = stream.read_to_end(&mut out);
    String::from_utf8_lossy(&out).into_owned()
}

#[test]
fn calls_have_ids_in_arrival_order_and_decoded_bodies() {
    let (mut services, url) = start();
    let mut first = connect(&url);
    send_json(&mut first, "/v1/chat", "{\"prompt\":\"hi\"}");

    let calls = services.calls().expect("snapshots");
    assert_eq!(calls.len(), 1);
    let call = &calls[0];
    assert_eq!(call.id, "llm#1");
    assert_eq!(call.service, "llm");
    assert_eq!(call.method, "POST");
    assert_eq!(call.path, "/v1/chat");
    assert!(call.started);
    assert_eq!(call.body.get(), "{\"prompt\":\"hi\"}");
    assert_eq!(
        call.headers.get("content-type"),
        Some(&tear_protocol::HeaderValue::One(
            "application/json".to_owned()
        ))
    );

    let mut second = connect(&url);
    send_json(&mut second, "/v1/again", "plain text");
    let calls = services.calls().expect("snapshots");
    assert_eq!(
        calls.iter().map(|c| c.id.as_str()).collect::<Vec<_>>(),
        ["llm#1", "llm#2"]
    );
    assert_eq!(calls[1].body.get(), "\"plain text\"");

    let skipped_one = services
        .deliver(
            "llm#2",
            &ReplyPart::Respond {
                bytes: b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok"
                    .to_vec(),
            },
        )
        .expect("delivers by id");
    assert!(skipped_one);
    assert!(read_to_end(&mut second).ends_with("ok"));
    let calls = services.calls().expect("snapshots");
    assert_eq!(
        calls.iter().map(|c| c.id.as_str()).collect::<Vec<_>>(),
        ["llm#1"],
        "the answered call is gone"
    );
    drop(first);
    let _ = services.deliver("llm#9", &ReplyPart::End);
}

#[test]
fn a_call_whose_peer_closed_is_pruned() {
    let (mut services, url) = start();
    let mut client = connect(&url);
    send_json(&mut client, "/v1/chat", "{}");
    drop(client);
    let calls = services.calls().expect("snapshots");
    assert!(calls.is_empty(), "{calls:?}");

    let mut next = connect(&url);
    send_json(&mut next, "/v1/chat", "{}");
    services.calls().unwrap();
    assert!(services.deliver("llm#2", &ReplyPart::Cut).unwrap());
}

#[test]
fn a_connection_that_sends_nothing_is_not_a_skipped_request() {
    let (mut services, url) = start();
    drop(connect(&url));
    let mut client = connect(&url);
    send_json(&mut client, "/v1/chat", "{}");
    services.calls().unwrap();
    assert!(!services.deliver("llm#2", &ReplyPart::Cut).unwrap());
}

#[test]
fn a_new_trial_starts_its_call_numbers_again() {
    let (mut services, url) = start();
    let mut first = connect(&url);
    send_json(&mut first, "/one", "{}");
    assert_eq!(services.calls().unwrap()[0].id, "llm#1");
    services.reset_trial();
    assert!(services.calls().unwrap().is_empty());
    let mut second = connect(&url);
    send_json(&mut second, "/two", "{}");
    assert_eq!(services.calls().unwrap()[0].id, "llm#1");
}

#[test]
fn a_streamed_reply_ends_with_the_chunked_terminator() {
    let (mut services, url) = start();
    let mut client = connect(&url);
    send_json(&mut client, "/stream", "{}");
    let call = services.calls().unwrap().remove(0);
    services
        .deliver(
            &call.id,
            &ReplyPart::Send {
                bytes: b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n5\r\nhello\r\n"
                    .to_vec(),
            },
        )
        .unwrap();
    services.deliver(&call.id, &ReplyPart::End).unwrap();
    let text = read_to_end(&mut client);
    assert!(text.contains("hello"), "{text:?}");
    assert!(text.ends_with("0\r\n\r\n"), "{text:?}");
    assert_eq!(
        services.calls().unwrap().len(),
        0,
        "the streamed call is finished"
    );
}
