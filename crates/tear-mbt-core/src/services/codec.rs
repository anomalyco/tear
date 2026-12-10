//! Generic HTTP/1.1 and Server-Sent Events reply encoders.

use serde_json::Value;

/// Terminating zero-length chunk for an HTTP/1.1 `Transfer-Encoding: chunked` body.
pub const CHUNKED_TERMINATOR: &[u8] = b"0\r\n\r\n";

/// Maximum response head bytes buffered while sniffing `Transfer-Encoding: chunked`.
const MAX_HEAD_SNIFF_BYTES: usize = 64 * 1024;

fn reason_phrase(status: u16) -> &'static str {
    match status {
        200 => "OK",
        201 => "Created",
        204 => "No Content",
        400 => "Bad Request",
        401 => "Unauthorized",
        404 => "Not Found",
        429 => "Too Many Requests",
        500 => "Internal Server Error",
        502 => "Bad Gateway",
        503 => "Service Unavailable",
        _ => "Status",
    }
}

/// Encodes a complete HTTP/1.1 response with `Content-Length` and `Connection: close`.
pub fn response(status: u16, headers: &[(&str, &str)], body: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(128 + body.len());
    let reason = reason_phrase(status);
    out.extend_from_slice(format!("HTTP/1.1 {status} {reason}\r\n").as_bytes());

    let mut has_length = false;
    let mut has_connection = false;
    for (name, val) in headers {
        if name.eq_ignore_ascii_case("content-length") {
            has_length = true;
        }
        if name.eq_ignore_ascii_case("connection") {
            has_connection = true;
        }
        out.extend_from_slice(format!("{name}: {val}\r\n").as_bytes());
    }
    if !has_length {
        out.extend_from_slice(format!("Content-Length: {}\r\n", body.len()).as_bytes());
    }
    if !has_connection {
        out.extend_from_slice(b"Connection: close\r\n");
    }
    out.extend_from_slice(b"\r\n");
    out.extend_from_slice(body);
    out
}

/// Encodes a complete JSON HTTP/1.1 response (`content-type: application/json`).
pub fn json_response(status: u16, body: &Value) -> Vec<u8> {
    let bytes = serde_json::to_vec(body).unwrap_or_else(|_| b"null".to_vec());
    response(status, &[("content-type", "application/json")], &bytes)
}

/// Encodes a complete plain-text HTTP/1.1 response (`content-type: text/plain; charset=utf-8`).
pub fn text_response(status: u16, body: &str) -> Vec<u8> {
    response(
        status,
        &[("content-type", "text/plain; charset=utf-8")],
        body.as_bytes(),
    )
}

/// Encodes a chunked HTTP/1.1 response head (`Transfer-Encoding: chunked` and
/// `Connection: close`).
///
/// Frame subsequent streamed pieces with [`stream_chunk`], [`sse_event`], or [`sse_json`].
/// Ending the response cleanly (`ReplyPart::End`) writes the
/// terminating `0\r\n\r\n` chunk before closing, while `ReplyPart::Cut` resets immediately
/// without a terminator so HTTP clients can always tell a cut from a clean end.
pub fn stream_head(status: u16, headers: &[(&str, &str)]) -> Vec<u8> {
    let mut out = Vec::with_capacity(128);
    let reason = reason_phrase(status);
    out.extend_from_slice(format!("HTTP/1.1 {status} {reason}\r\n").as_bytes());

    let mut has_transfer_encoding = false;
    let mut has_connection = false;
    for (name, val) in headers {
        if name.eq_ignore_ascii_case("transfer-encoding") {
            has_transfer_encoding = true;
        }
        if name.eq_ignore_ascii_case("connection") {
            has_connection = true;
        }
        out.extend_from_slice(format!("{name}: {val}\r\n").as_bytes());
    }
    if !has_transfer_encoding {
        out.extend_from_slice(b"Transfer-Encoding: chunked\r\n");
    }
    if !has_connection {
        out.extend_from_slice(b"Connection: close\r\n");
    }
    out.extend_from_slice(b"\r\n");
    out
}

/// Encodes an HTTP/1.1 response head with `Connection: close` and neither `Content-Length`
/// nor `Transfer-Encoding: chunked`, so the body ends when the connection closes.
///
/// Use [`stream_head`] unless you specifically need close-delimited framing: on a
/// close-delimited stream, a cut looks like a clean end to most clients.
pub fn stream_head_close_delimited(status: u16, headers: &[(&str, &str)]) -> Vec<u8> {
    let mut out = Vec::with_capacity(128);
    let reason = reason_phrase(status);
    out.extend_from_slice(format!("HTTP/1.1 {status} {reason}\r\n").as_bytes());

    let mut has_connection = false;
    for (name, val) in headers {
        if name.eq_ignore_ascii_case("connection") {
            has_connection = true;
        }
        out.extend_from_slice(format!("{name}: {val}\r\n").as_bytes());
    }
    if !has_connection {
        out.extend_from_slice(b"Connection: close\r\n");
    }
    out.extend_from_slice(b"\r\n");
    out
}

/// Encodes raw bytes as one HTTP/1.1 `Transfer-Encoding: chunked` chunk
/// (`<hex-len>\r\n<bytes>\r\n`).
///
/// Returns an empty `Vec` when `bytes` is empty so an empty send does not emit the
/// terminating `0\r\n\r\n` chunk prematurely; end the stream with `ReplyPart::End`
/// (or a `ReplyPart::End`).
pub fn stream_chunk(bytes: &[u8]) -> Vec<u8> {
    if bytes.is_empty() {
        return Vec::new();
    }
    let prefix = format!("{:x}\r\n", bytes.len());
    let mut out = Vec::with_capacity(prefix.len() + bytes.len() + 2);
    out.extend_from_slice(prefix.as_bytes());
    out.extend_from_slice(bytes);
    out.extend_from_slice(b"\r\n");
    out
}

/// Encodes a 200 OK chunked Server-Sent Events response head.
pub fn sse_head() -> Vec<u8> {
    stream_head(
        200,
        &[
            ("content-type", "text/event-stream"),
            ("cache-control", "no-cache"),
        ],
    )
}

/// Encodes one Server-Sent Events frame, framed as an HTTP/1.1 chunk for use with
/// [`sse_head`] and [`stream_head`].
pub fn sse_event(event: Option<&str>, data: &str) -> Vec<u8> {
    let mut frame = String::new();
    if let Some(ev) = event {
        frame.push_str("event: ");
        frame.push_str(ev);
        frame.push('\n');
    }
    for line in data.split('\n') {
        let clean = line.strip_suffix('\r').unwrap_or(line);
        frame.push_str("data: ");
        frame.push_str(clean);
        frame.push('\n');
    }
    frame.push('\n');
    stream_chunk(frame.as_bytes())
}

/// Encodes a compact JSON payload as an unnamed Server-Sent Events frame, framed as
/// an HTTP/1.1 chunk.
pub fn sse_json(data: &Value) -> Vec<u8> {
    let s = serde_json::to_string(data).unwrap_or_else(|_| "null".to_owned());
    sse_event(None, &s)
}

/// Per-connection framing detector that inspects the HTTP response head once so the
/// transport's end knows whether to write the terminating `0\r\n\r\n` chunk.
#[derive(Clone, Debug)]
pub enum HeadFraming {
    Reading(Vec<u8>),
    Plain,
    Chunked,
}

impl Default for HeadFraming {
    fn default() -> Self {
        Self::Reading(Vec::new())
    }
}

impl HeadFraming {
    pub fn observe(&mut self, bytes: &[u8]) {
        let Self::Reading(buf) = self else {
            return;
        };
        if bytes.is_empty() {
            return;
        }
        if buf.is_empty() {
            if bytes.len() >= 5 && !bytes.starts_with(b"HTTP/") {
                *self = Self::Plain;
                return;
            }
            if let Some(end) = bytes.windows(4).position(|w| w == b"\r\n\r\n") {
                *self = if head_declares_chunked(&bytes[..end]) {
                    Self::Chunked
                } else {
                    Self::Plain
                };
                return;
            }
        }

        let remaining = MAX_HEAD_SNIFF_BYTES.saturating_sub(buf.len());
        let take = bytes.len().min(remaining);
        buf.extend_from_slice(&bytes[..take]);

        if buf.len() >= 5 && !buf.starts_with(b"HTTP/") {
            *self = Self::Plain;
            return;
        }
        if let Some(end) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            let chunked = head_declares_chunked(&buf[..end]);
            *self = if chunked { Self::Chunked } else { Self::Plain };
            return;
        }
        if buf.len() >= MAX_HEAD_SNIFF_BYTES {
            *self = Self::Plain;
        }
    }

    pub fn is_chunked(&self) -> bool {
        matches!(self, Self::Chunked)
    }
}

fn head_declares_chunked(head: &[u8]) -> bool {
    let Ok(head_str) = std::str::from_utf8(head) else {
        return false;
    };
    for line in head_str.split("\r\n").skip(1) {
        if let Some((name, val)) = line.split_once(':') {
            if name.trim().eq_ignore_ascii_case("transfer-encoding")
                && val
                    .split(',')
                    .any(|token| token.trim().eq_ignore_ascii_case("chunked"))
            {
                return true;
            }
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn response_exact_bytes() {
        let got = response(201, &[("x-id", "7")], b"ok");
        assert_eq!(
            got,
            b"HTTP/1.1 201 Created\r\nx-id: 7\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok"
        );

        let fallback = response(418, &[], b"");
        assert_eq!(
            fallback,
            b"HTTP/1.1 418 Status\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
        );
    }

    #[test]
    fn json_response_exact_bytes() {
        let got = json_response(200, &json!({"ok": true}));
        assert_eq!(
            got,
            b"HTTP/1.1 200 OK\r\ncontent-type: application/json\r\nContent-Length: 11\r\nConnection: close\r\n\r\n{\"ok\":true}"
        );
    }

    #[test]
    fn text_response_exact_bytes() {
        let got = text_response(429, "slow down");
        assert_eq!(
            got,
            b"HTTP/1.1 429 Too Many Requests\r\ncontent-type: text/plain; charset=utf-8\r\nContent-Length: 9\r\nConnection: close\r\n\r\nslow down"
        );
    }

    #[test]
    fn stream_head_exact_bytes() {
        let got = stream_head(200, &[("x-stream", "yes")]);
        assert_eq!(
            got,
            b"HTTP/1.1 200 OK\r\nx-stream: yes\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n"
        );
    }

    #[test]
    fn stream_head_close_delimited_exact_bytes() {
        let got = stream_head_close_delimited(200, &[("x-stream", "yes")]);
        assert_eq!(
            got,
            b"HTTP/1.1 200 OK\r\nx-stream: yes\r\nConnection: close\r\n\r\n"
        );
    }

    #[test]
    fn stream_chunk_exact_bytes() {
        assert_eq!(stream_chunk(b"hello"), b"5\r\nhello\r\n");
        assert_eq!(
            stream_chunk(b"0123456789abcdef"),
            b"10\r\n0123456789abcdef\r\n"
        );
        assert!(stream_chunk(b"").is_empty());
    }

    #[test]
    fn sse_head_exact_bytes() {
        assert_eq!(
            sse_head(),
            b"HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\ncache-control: no-cache\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n"
        );
    }

    #[test]
    fn sse_event_exact_bytes() {
        assert_eq!(
            sse_event(Some("delta"), "line1\nline2"),
            b"26\r\nevent: delta\ndata: line1\ndata: line2\n\n\r\n"
        );
        assert_eq!(sse_event(None, "[DONE]"), b"e\r\ndata: [DONE]\n\n\r\n");
    }

    #[test]
    fn sse_json_exact_bytes() {
        assert_eq!(
            sse_json(&json!({"delta": "hi"})),
            b"16\r\ndata: {\"delta\":\"hi\"}\n\n\r\n"
        );
    }

    #[test]
    fn head_framing_detects_chunked_plain_and_split_heads() {
        let mut f = HeadFraming::default();
        f.observe(&sse_head());
        assert!(f.is_chunked());

        let mut split = HeadFraming::default();
        let head = stream_head(200, &[("transfer-encoding", "gzip, chunked")]);
        split.observe(&head[..12]);
        assert!(!split.is_chunked());
        split.observe(&head[12..]);
        assert!(split.is_chunked());

        let mut close_delim = HeadFraming::default();
        close_delim.observe(&stream_head_close_delimited(200, &[]));
        assert!(!close_delim.is_chunked());

        let mut fixed = HeadFraming::default();
        fixed.observe(&json_response(200, &json!({"ok": true})));
        assert!(!fixed.is_chunked());

        let mut raw = HeadFraming::default();
        raw.observe(b"not-http");
        assert!(!raw.is_chunked());
    }
}
