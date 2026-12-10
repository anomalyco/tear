//! The channel between tear and the host process it starts.
//!
//! tear passes the process two descriptors of its own and names them in `TEAR_CHANNEL_FDS`:
//! `3,4` means read requests from fd 3 and write frames to fd 4. The process's stdout and
//! stderr are then the app's alone (tear keeps them as the trial's log), so nothing the app
//! prints, before or after the helper starts serving, can reach the channel.

/// The environment variable naming the channel's descriptors: `<read>,<write>`.
pub const CHANNEL_ENV: &str = "TEAR_CHANNEL_FDS";

/// The descriptors tear gives a process it starts: read requests from 3, write frames to 4.
pub const CHANNEL_FDS: (i32, i32) = (3, 4);

/// The value of [`CHANNEL_ENV`] for `fds`.
pub fn channel_value(fds: (i32, i32)) -> String {
    format!("{},{}", fds.0, fds.1)
}

/// Reads [`CHANNEL_ENV`]'s value: `Some((read, write))`, or `None` if it isn't two
/// non-negative descriptors.
pub fn parse_channel(value: &str) -> Option<(i32, i32)> {
    let (r, w) = value.split_once(',')?;
    let r: i32 = r.trim().parse().ok()?;
    let w: i32 = w.trim().parse().ok()?;
    (r >= 0 && w >= 0).then_some((r, w))
}

/// Takes the channel tear gave this process: reads [`CHANNEL_ENV`] and removes it from the
/// environment, so processes this one starts don't inherit a variable naming descriptors they
/// don't have (they then dial `TEAR_SOCKET`, or use stdio, as their own parent intended). Call
/// it before starting threads that read the environment.
pub fn take_channel() -> Option<(i32, i32)> {
    let fds = parse_channel(&std::env::var(CHANNEL_ENV).ok()?);
    std::env::remove_var(CHANNEL_ENV);
    fds
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_channel_is_two_descriptors() {
        assert_eq!(parse_channel(&channel_value(CHANNEL_FDS)), Some((3, 4)));
        assert_eq!(parse_channel("0, 4"), Some((0, 4)));
        for bad in ["", "3", "3,", "a,4", "-1,4", "3,4,5"] {
            assert_eq!(parse_channel(bad), None, "{bad}");
        }
    }

    #[test]
    fn taking_the_channel_removes_it_from_the_environment() {
        std::env::set_var(CHANNEL_ENV, "3,4");
        assert_eq!(take_channel(), Some((3, 4)));
        assert!(std::env::var_os(CHANNEL_ENV).is_none());
        assert_eq!(take_channel(), None);
    }
}
