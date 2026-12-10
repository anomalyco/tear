//! Minimal HTTP/1.1 request parser for external service stand-ins.

pub const MAX_HEADER_BYTES: usize = 64 * 1024;
pub const MAX_BODY_BYTES: usize = 8 * 1024 * 1024;

/// A parsed HTTP/1.1 request (headers and full body).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ParsedRequest {
    pub method: String,
    pub path: String,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

/// Parses one complete HTTP/1.1 request from `buf`.
///
/// Returns `Ok(None)` while the buffer does not yet hold a complete request,
/// `Ok(Some((request, consumed)))` once complete, or `Err(reason)` on malformed
/// or oversized input.
pub fn parse_request(buf: &[u8]) -> Result<Option<(ParsedRequest, usize)>, String> {
    let Some(header_end) = find_crlf_crlf(buf) else {
        if buf.len() > MAX_HEADER_BYTES {
            return Err(format!(
                "header block exceeds limit of {MAX_HEADER_BYTES} bytes"
            ));
        }
        return Ok(None);
    };

    if header_end > MAX_HEADER_BYTES {
        return Err(format!(
            "header block exceeds limit of {MAX_HEADER_BYTES} bytes"
        ));
    }

    let head_bytes = &buf[..header_end];
    let body_start = header_end + 4;
    let head_str = std::str::from_utf8(head_bytes)
        .map_err(|_| "request headers are not valid UTF-8".to_owned())?;

    let mut lines = head_str.split("\r\n");
    let request_line = lines
        .next()
        .ok_or_else(|| "missing HTTP request line".to_owned())?;
    let mut parts = request_line.split(' ');
    let method_raw = parts
        .next()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "missing HTTP method".to_owned())?;
    let path_raw = parts
        .next()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "missing HTTP request target".to_owned())?;
    let version = parts
        .next()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "missing HTTP version".to_owned())?;
    if parts.next().is_some() {
        return Err("malformed HTTP request line".to_owned());
    }
    if !version.starts_with("HTTP/") {
        return Err(format!("unsupported HTTP version: {version}"));
    }

    let method = method_raw.to_ascii_uppercase();
    let path = path_raw.to_owned();

    let mut headers = Vec::new();
    let mut content_length: Option<usize> = None;
    let mut is_chunked = false;

    for line in lines {
        if line.is_empty() {
            continue;
        }
        let Some((raw_name, raw_val)) = line.split_once(':') else {
            return Err(format!("malformed header line: {line}"));
        };
        let name = raw_name.trim().to_ascii_lowercase();
        if name.is_empty() {
            return Err("empty header name".to_owned());
        }
        let value = raw_val.trim().to_owned();

        if name == "transfer-encoding" {
            for token in value.split(',') {
                if token.trim().eq_ignore_ascii_case("chunked") {
                    is_chunked = true;
                }
            }
        } else if name == "content-length" {
            let parsed = value
                .parse::<usize>()
                .map_err(|_| format!("invalid Content-Length: {value}"))?;
            if let Some(prev) = content_length {
                if prev != parsed {
                    return Err("conflicting Content-Length headers".to_owned());
                }
            } else {
                content_length = Some(parsed);
            }
        }

        headers.push((name, value));
    }

    let rest = &buf[body_start..];
    if is_chunked {
        let Some((body, body_consumed)) = parse_chunked_body(rest)? else {
            return Ok(None);
        };
        Ok(Some((
            ParsedRequest {
                method,
                path,
                headers,
                body,
            },
            body_start + body_consumed,
        )))
    } else if let Some(len) = content_length {
        if len > MAX_BODY_BYTES {
            return Err(format!(
                "request body length {len} exceeds limit of {MAX_BODY_BYTES} bytes"
            ));
        }
        if rest.len() < len {
            return Ok(None);
        }
        Ok(Some((
            ParsedRequest {
                method,
                path,
                headers,
                body: rest[..len].to_vec(),
            },
            body_start + len,
        )))
    } else {
        Ok(Some((
            ParsedRequest {
                method,
                path,
                headers,
                body: Vec::new(),
            },
            body_start,
        )))
    }
}

fn find_crlf_crlf(buf: &[u8]) -> Option<usize> {
    buf.windows(4).position(|w| w == b"\r\n\r\n")
}

fn find_crlf(buf: &[u8]) -> Option<usize> {
    buf.windows(2).position(|w| w == b"\r\n")
}

fn parse_chunked_body(buf: &[u8]) -> Result<Option<(Vec<u8>, usize)>, String> {
    let mut pos = 0usize;
    let mut body = Vec::new();

    loop {
        let slice = &buf[pos..];
        let Some(line_end) = find_crlf(slice) else {
            if slice.len() > MAX_HEADER_BYTES {
                return Err("chunk size line too long".to_owned());
            }
            return Ok(None);
        };
        let size_line = std::str::from_utf8(&slice[..line_end])
            .map_err(|_| "invalid UTF-8 in chunk size line".to_owned())?;
        let hex_part = size_line.split(';').next().unwrap_or("").trim();
        if hex_part.is_empty() {
            return Err("empty chunk size".to_owned());
        }
        let chunk_size = usize::from_str_radix(hex_part, 16)
            .map_err(|_| format!("invalid chunk size: {hex_part}"))?;
        pos += line_end + 2;

        if chunk_size == 0 {
            let trailer_start = pos;
            loop {
                let tail = &buf[pos..];
                let Some(t_end) = find_crlf(tail) else {
                    if (pos - trailer_start) + tail.len() > MAX_HEADER_BYTES {
                        return Err("chunked trailers exceed header limit".to_owned());
                    }
                    return Ok(None);
                };
                pos += t_end + 2;
                if pos - trailer_start > MAX_HEADER_BYTES {
                    return Err("chunked trailers exceed header limit".to_owned());
                }
                if t_end == 0 {
                    return Ok(Some((body, pos)));
                }
            }
        }

        let new_len = body
            .len()
            .checked_add(chunk_size)
            .ok_or_else(|| "chunked body size overflow".to_owned())?;
        if new_len > MAX_BODY_BYTES {
            return Err(format!(
                "chunked request body exceeds limit of {MAX_BODY_BYTES} bytes"
            ));
        }

        let need = chunk_size
            .checked_add(2)
            .ok_or_else(|| "chunk size overflow".to_owned())?;
        if buf.len() - pos < need {
            return Ok(None);
        }
        if &buf[pos + chunk_size..pos + chunk_size + 2] != b"\r\n" {
            return Err("missing CRLF after chunk payload".to_owned());
        }
        body.extend_from_slice(&buf[pos..pos + chunk_size]);
        pos += need;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn get_without_body() {
        let raw = b"get /v1/items?limit=5 HTTP/1.1\r\nHost: 127.0.0.1\r\nX-Trace-Id: abc\r\n\r\n";
        let (req, consumed) = parse_request(raw).unwrap().unwrap();
        assert_eq!(consumed, raw.len());
        assert_eq!(req.method, "GET");
        assert_eq!(req.path, "/v1/items?limit=5");
        assert_eq!(
            req.headers,
            vec![
                ("host".to_owned(), "127.0.0.1".to_owned()),
                ("x-trace-id".to_owned(), "abc".to_owned()),
            ]
        );
        assert!(req.body.is_empty());
    }

    #[test]
    fn post_with_content_length() {
        let body = br#"{"prompt":"hi"}"#;
        let raw = format!(
            "POST /v1/chat HTTP/1.1\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
            body.len(),
            std::str::from_utf8(body).unwrap()
        );
        let (req, consumed) = parse_request(raw.as_bytes()).unwrap().unwrap();
        assert_eq!(consumed, raw.len());
        assert_eq!(req.method, "POST");
        assert_eq!(req.path, "/v1/chat");
        assert_eq!(
            req.headers,
            vec![
                ("content-type".to_owned(), "application/json".to_owned()),
                ("content-length".to_owned(), body.len().to_string()),
            ]
        );
        assert_eq!(req.body, body);
    }

    #[test]
    fn chunked_post_split_across_two_buffers() {
        let part1 = b"POST /upload HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n";
        let part2 = b"6\r\n world\r\n0\r\n\r\n";

        assert_eq!(parse_request(part1).unwrap(), None);

        let mut combined = Vec::from(&part1[..]);
        combined.extend_from_slice(part2);
        let (req, consumed) = parse_request(&combined).unwrap().unwrap();
        assert_eq!(consumed, combined.len());
        assert_eq!(req.method, "POST");
        assert_eq!(req.path, "/upload");
        assert_eq!(req.body, b"hello world");
    }

    #[test]
    fn incomplete_request_returns_none() {
        assert_eq!(
            parse_request(b"GET /a HTTP/1.1\r\nHost: x\r\n").unwrap(),
            None
        );
        assert_eq!(
            parse_request(b"POST /a HTTP/1.1\r\nContent-Length: 10\r\n\r\n1234").unwrap(),
            None
        );
    }

    #[test]
    fn oversized_header_block_errors() {
        let mut raw = b"GET / HTTP/1.1\r\nX-Big: ".to_vec();
        raw.extend(std::iter::repeat_n(b'a', MAX_HEADER_BYTES + 16));
        assert!(parse_request(&raw).is_err());

        raw.extend_from_slice(b"\r\n\r\n");
        assert!(parse_request(&raw).is_err());
    }

    #[test]
    fn oversized_body_errors() {
        let cl_raw = format!(
            "POST / HTTP/1.1\r\nContent-Length: {}\r\n\r\n",
            MAX_BODY_BYTES + 1
        );
        assert!(parse_request(cl_raw.as_bytes()).is_err());

        let chunk_raw = format!(
            "POST / HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\n{:x}\r\n",
            MAX_BODY_BYTES + 1
        );
        assert!(parse_request(chunk_raw.as_bytes()).is_err());
    }
}
