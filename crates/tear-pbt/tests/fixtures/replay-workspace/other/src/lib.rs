//! Another package with a test of the same name, which a command without `-p` would also run.

#[cfg(test)]
mod tests {
    use tear_pbt::prelude::*;

    #[tear_pbt::test(seed = 1)]
    fn round_trip(_cx: &mut PropCx, _x: u8) {}
}
