//! A bench only nightly builds. A replay command must not compile it on stable unless the failing
//! test is in it.
#![feature(test)]

extern crate test;

#[bench]
fn nothing(b: &mut test::Bencher) {
    b.iter(|| ());
}
