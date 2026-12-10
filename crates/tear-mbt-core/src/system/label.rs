//! Stable labels for switch messages: `<from>><to>:<kind> <METHOD> <path pattern>`, so a recorded
//! delivery decision names the same messages when IDs in the traffic change from run to run.

/// The path pattern of a URL: its path with IDs replaced by `*`, and its query's keys without
/// their values.
///
/// A segment is an ID when it is all digits, a UUID, a ULID, a prefixed ID (`ses_01J…`,
/// `msg_42`: letters, `_`, then an ID with a digit or of 16 characters or more), a short
/// lettered number (`s1`, `u42`), or a long hexadecimal string. API version segments (`v1`,
/// `v2`) are kept.
///
/// `http://server.tear.test/session/ses_01/message?after=12&x` is `/session/*/message?after&x`.
pub fn path_pattern(url: &str) -> String {
    let rest = match url.find("://") {
        Some(i) => {
            let after = &url[i + 3..];
            after.find(['/', '?']).map_or("/", |j| &after[j..])
        }
        None => url,
    };
    let rest = rest.split('#').next().unwrap_or("");
    let (path, query) = match rest.split_once('?') {
        Some((p, q)) => (p, Some(q)),
        None => (rest, None),
    };
    let mut out: String = path
        .split('/')
        .map(|seg| if is_id(seg) { "*" } else { seg })
        .collect::<Vec<_>>()
        .join("/");
    if out.is_empty() {
        out.push('/');
    }
    if let Some(q) = query {
        let keys: Vec<&str> = q
            .split('&')
            .filter(|kv| !kv.is_empty())
            .map(|kv| kv.split('=').next().unwrap_or(kv))
            .collect();
        if !keys.is_empty() {
            out.push('?');
            out.push_str(&keys.join("&"));
        }
    }
    out
}

fn is_version(seg: &str) -> bool {
    seg.len() >= 2
        && (seg.starts_with('v') || seg.starts_with('V'))
        && seg[1..].bytes().all(|b| b.is_ascii_digit())
}

fn is_uuid(seg: &str) -> bool {
    let parts: Vec<&str> = seg.split('-').collect();
    parts.len() == 5
        && parts
            .iter()
            .zip([8, 4, 4, 4, 12])
            .all(|(p, n)| p.len() == n && p.bytes().all(|b| b.is_ascii_hexdigit()))
}

fn is_ulid(seg: &str) -> bool {
    seg.len() == 26
        && seg.bytes().all(|b| {
            let c = b.to_ascii_uppercase();
            c.is_ascii_digit()
                || (c.is_ascii_uppercase() && !matches!(c, b'I' | b'L' | b'O' | b'U'))
        })
        && seg.as_bytes()[0] <= b'7'
}

fn has_digit(s: &str) -> bool {
    s.bytes().any(|b| b.is_ascii_digit())
}

fn is_prefixed_id(seg: &str) -> bool {
    let Some((prefix, id)) = seg.split_once('_') else {
        return false;
    };
    !prefix.is_empty()
        && prefix.bytes().all(|b| b.is_ascii_alphabetic())
        && !id.is_empty()
        && id.bytes().all(|b| b.is_ascii_alphanumeric())
        && (has_digit(id) || id.len() >= 16)
}

fn is_lettered_number(seg: &str) -> bool {
    let letters = seg.bytes().take_while(u8::is_ascii_alphabetic).count();
    (1..=3).contains(&letters)
        && seg.len() > letters
        && seg[letters..].bytes().all(|b| b.is_ascii_digit())
}

fn is_long_hex(seg: &str) -> bool {
    seg.len() >= 16 && has_digit(seg) && seg.bytes().all(|b| b.is_ascii_hexdigit())
}

fn is_id(seg: &str) -> bool {
    if seg.is_empty() || is_version(seg) {
        return false;
    }
    seg.bytes().all(|b| b.is_ascii_digit())
        || is_uuid(seg)
        || is_ulid(seg)
        || is_prefixed_id(seg)
        || is_lettered_number(seg)
        || is_long_hex(seg)
}

/// The label of a message from `from` to `to` of kind `kind` on a connection opened with
/// `method` `url`: `server>tui:chunk GET /event`.
pub fn message_label(from: &str, to: &str, kind: &str, method: &str, url: &str) -> String {
    format!(
        "{from}>{to}:{kind} {} {}",
        method.to_ascii_uppercase(),
        path_pattern(url)
    )
}

/// The label of the ready item "`node`'s timers are due".
pub fn timers_label(node: &str) -> String {
    format!("timers@{node}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wildcards_ids_and_keeps_versions_and_query_keys() {
        let cases = [
            (
                "http://server.tear.test/session/s1/message",
                "/session/*/message",
            ),
            (
                "http://server.tear.test/session/ses_01/message",
                "/session/*/message",
            ),
            ("http://x.tear.test/v1/chat", "/v1/chat"),
            ("http://x.tear.test/v2/items/42", "/v2/items/*"),
            (
                "http://x.tear.test/u/123e4567-e89b-12d3-a456-426614174000/x",
                "/u/*/x",
            ),
            ("http://x.tear.test/m/01ARZ3NDEKTSV4RRFFQ69G5FAV", "/m/*"),
            ("http://x.tear.test/m/msg_abcdefghijklmnop", "/m/*"),
            (
                "http://x.tear.test/event?after=12&session=ses_9&flag",
                "/event?after&session&flag",
            ),
            ("http://x.tear.test", "/"),
            ("http://x.tear.test/oauth2/token", "/oauth2/token"),
            ("http://x.tear.test/user_profile", "/user_profile"),
            ("http://x.tear.test/blob/deadbeef00112233aa", "/blob/*"),
            ("/relative/7", "/relative/*"),
        ];
        for (url, want) in cases {
            assert_eq!(path_pattern(url), want, "{url}");
        }
    }

    #[test]
    fn labels_name_sender_receiver_kind_method_and_pattern() {
        assert_eq!(
            message_label(
                "server",
                "tui",
                "chunk",
                "get",
                "http://server.tear.test/event"
            ),
            "server>tui:chunk GET /event"
        );
        assert_eq!(timers_label("tui"), "timers@tui");
    }
}
