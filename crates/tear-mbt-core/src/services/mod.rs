//! External service stand-ins, HTTP/1.1 request parsing, and generic reply codecs.

pub mod codec;
pub mod http;

use serde::Serialize;

/// A request a stand-in received, complete (headers and whole body).
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ObservedRequest {
    pub service: String,
    pub conn: u64,
    pub method: String,
    pub path: String,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

/// Sorts requests collected in the same step into a deterministic order independent of arrival
/// timing.
pub fn sort_observed_requests(requests: &mut [ObservedRequest]) {
    requests.sort_by(|a, b| {
        a.service
            .cmp(&b.service)
            .then_with(|| a.method.cmp(&b.method))
            .then_with(|| a.path.cmp(&b.path))
            .then_with(|| a.body.cmp(&b.body))
            .then_with(|| a.headers.cmp(&b.headers))
            .then_with(|| a.conn.cmp(&b.conn))
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn obs(service: &str, conn: u64, method: &str, path: &str, body: &[u8]) -> ObservedRequest {
        ObservedRequest {
            service: service.to_owned(),
            conn,
            method: method.to_owned(),
            path: path.to_owned(),
            headers: Vec::new(),
            body: body.to_vec(),
        }
    }

    #[test]
    fn sort_observed_requests_is_independent_of_arrival_order() {
        let a = obs("a", 9, "POST", "/v1", b"2");
        let b = obs("b", 1, "GET", "/v1", b"1");
        let c = obs("a", 5, "POST", "/v1", b"1");
        let d = obs("a", 2, "GET", "/v1", b"9");

        let mut forward = vec![a.clone(), b.clone(), c.clone(), d.clone()];
        let mut reverse = vec![d.clone(), c.clone(), b.clone(), a.clone()];
        sort_observed_requests(&mut forward);
        sort_observed_requests(&mut reverse);
        assert_eq!(forward, reverse);
        assert_eq!(forward, vec![d, c, a, b]);
    }
}
