//! Trait Arbitrary and standard library implementations.

use std::borrow::Cow;
use std::collections::{BTreeMap, BTreeSet, BinaryHeap, HashMap, HashSet, VecDeque};
use std::hash::Hash;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::num::{
    NonZeroI128, NonZeroI16, NonZeroI32, NonZeroI64, NonZeroI8, NonZeroIsize, NonZeroU128,
    NonZeroU16, NonZeroU32, NonZeroU64, NonZeroU8, NonZeroUsize, Wrapping,
};
use std::path::PathBuf;
use std::rc::Rc;
use std::sync::Arc;
use std::time::Duration;

use crate::gen::{self, Charset, Gen};

/// Types with a canonical default tear-pbt generator.
pub trait Arbitrary: Sized + 'static {
    fn arbitrary() -> Gen<Self>;
}

impl Arbitrary for () {
    fn arbitrary() -> Gen<Self> {
        gen::constant(())
    }
}

impl Arbitrary for bool {
    fn arbitrary() -> Gen<Self> {
        gen::bool()
    }
}

impl Arbitrary for u8 {
    fn arbitrary() -> Gen<Self> {
        gen::u8_range(u8::MIN..=u8::MAX)
    }
}

impl Arbitrary for u16 {
    fn arbitrary() -> Gen<Self> {
        gen::u16_range(u16::MIN..=u16::MAX)
    }
}

impl Arbitrary for u32 {
    fn arbitrary() -> Gen<Self> {
        gen::u32_range(u32::MIN..=u32::MAX)
    }
}

impl Arbitrary for u64 {
    fn arbitrary() -> Gen<Self> {
        gen::u64_range(u64::MIN..=u64::MAX)
    }
}

impl Arbitrary for u128 {
    fn arbitrary() -> Gen<Self> {
        gen::u128_range(u128::MIN..=u128::MAX)
    }
}

impl Arbitrary for usize {
    fn arbitrary() -> Gen<Self> {
        gen::usize_range(usize::MIN..=usize::MAX)
    }
}

impl Arbitrary for i8 {
    fn arbitrary() -> Gen<Self> {
        gen::i8_range(i8::MIN..=i8::MAX)
    }
}

impl Arbitrary for i16 {
    fn arbitrary() -> Gen<Self> {
        gen::i16_range(i16::MIN..=i16::MAX)
    }
}

impl Arbitrary for i32 {
    fn arbitrary() -> Gen<Self> {
        gen::i32_range(i32::MIN..=i32::MAX)
    }
}

impl Arbitrary for i64 {
    fn arbitrary() -> Gen<Self> {
        gen::i64_range(i64::MIN..=i64::MAX)
    }
}

impl Arbitrary for i128 {
    fn arbitrary() -> Gen<Self> {
        gen::i128_range(i128::MIN..=i128::MAX)
    }
}

impl Arbitrary for isize {
    fn arbitrary() -> Gen<Self> {
        gen::isize_range(isize::MIN..=isize::MAX)
    }
}

macro_rules! impl_arbitrary_non_zero {
    ($ty:ty, $gen:expr) => {
        impl Arbitrary for $ty {
            fn arbitrary() -> Gen<Self> {
                $gen.map(|v| Self::new(v).expect("NonZero generator range excludes zero"))
            }
        }
    };
}

impl_arbitrary_non_zero!(NonZeroU8, gen::u8_range(1..=u8::MAX));
impl_arbitrary_non_zero!(NonZeroU16, gen::u16_range(1..=u16::MAX));
impl_arbitrary_non_zero!(NonZeroU32, gen::u32_range(1..=u32::MAX));
impl_arbitrary_non_zero!(NonZeroU64, gen::u64_range(1..=u64::MAX));
impl_arbitrary_non_zero!(NonZeroU128, gen::u128_range(1..=u128::MAX));
impl_arbitrary_non_zero!(NonZeroUsize, gen::usize_range(1..=usize::MAX));
// Signed non-zero integers draw both signs: the branch choice shrinks toward the positive
// range, then each branch toward its nearest bound to zero.
impl_arbitrary_non_zero!(
    NonZeroI8,
    gen::one_of([gen::i8_range(1..=i8::MAX), gen::i8_range(i8::MIN..=-1),])
);
impl_arbitrary_non_zero!(
    NonZeroI16,
    gen::one_of([gen::i16_range(1..=i16::MAX), gen::i16_range(i16::MIN..=-1),])
);
impl_arbitrary_non_zero!(
    NonZeroI32,
    gen::one_of([gen::i32_range(1..=i32::MAX), gen::i32_range(i32::MIN..=-1),])
);
impl_arbitrary_non_zero!(
    NonZeroI64,
    gen::one_of([gen::i64_range(1..=i64::MAX), gen::i64_range(i64::MIN..=-1),])
);
impl_arbitrary_non_zero!(
    NonZeroI128,
    gen::one_of([
        gen::i128_range(1..=i128::MAX),
        gen::i128_range(i128::MIN..=-1),
    ])
);
impl_arbitrary_non_zero!(
    NonZeroIsize,
    gen::one_of([
        gen::isize_range(1..=isize::MAX),
        gen::isize_range(isize::MIN..=-1),
    ])
);

impl Arbitrary for f32 {
    fn arbitrary() -> Gen<Self> {
        gen::f32()
    }
}

impl Arbitrary for f64 {
    fn arbitrary() -> Gen<Self> {
        gen::f64()
    }
}

impl Arbitrary for Duration {
    fn arbitrary() -> Gen<Self> {
        gen::u64_range(0..=86_400_000_000_000).map(Duration::from_nanos)
    }
}

impl<T: Arbitrary> Arbitrary for Wrapping<T> {
    fn arbitrary() -> Gen<Self> {
        T::arbitrary().map(Wrapping)
    }
}

impl<T: Arbitrary> Arbitrary for Box<T> {
    fn arbitrary() -> Gen<Self> {
        T::arbitrary().map(Box::new)
    }
}

impl<T: Arbitrary> Arbitrary for Rc<T> {
    fn arbitrary() -> Gen<Self> {
        T::arbitrary().map(Rc::new)
    }
}

impl<T: Arbitrary + Send + Sync> Arbitrary for Arc<T> {
    fn arbitrary() -> Gen<Self> {
        T::arbitrary().map(Arc::new)
    }
}

impl<B> Arbitrary for Cow<'static, B>
where
    B: ToOwned + ?Sized + 'static,
    B::Owned: Arbitrary,
{
    fn arbitrary() -> Gen<Self> {
        B::Owned::arbitrary().map(Cow::Owned)
    }
}

impl<T: Arbitrary, const N: usize> Arbitrary for [T; N] {
    fn arbitrary() -> Gen<Self> {
        let elem = T::arbitrary();
        Gen::from_fn(move |src| {
            let mut items = Vec::with_capacity(N);
            for _ in 0..N {
                items.push(elem.draw(src)?);
            }
            items
                .try_into()
                .map_err(|_| unreachable!("exact array length N"))
        })
    }
}

impl Arbitrary for char {
    fn arbitrary() -> Gen<Self> {
        gen::char_from(Charset::Unicode)
    }
}

impl Arbitrary for String {
    fn arbitrary() -> Gen<Self> {
        gen::string()
    }
}

impl Arbitrary for PathBuf {
    fn arbitrary() -> Gen<Self> {
        gen::string().map(PathBuf::from)
    }
}

impl Arbitrary for Ipv4Addr {
    fn arbitrary() -> Gen<Self> {
        gen::u32_range(u32::MIN..=u32::MAX).map(Ipv4Addr::from)
    }
}

impl Arbitrary for Ipv6Addr {
    fn arbitrary() -> Gen<Self> {
        gen::u128_range(u128::MIN..=u128::MAX).map(Ipv6Addr::from)
    }
}

impl Arbitrary for IpAddr {
    fn arbitrary() -> Gen<Self> {
        gen::one_of([
            Ipv4Addr::arbitrary().map(IpAddr::V4),
            Ipv6Addr::arbitrary().map(IpAddr::V6),
        ])
    }
}

impl Arbitrary for SocketAddr {
    fn arbitrary() -> Gen<Self> {
        gen::one_of([
            gen::tuple((Ipv4Addr::arbitrary(), gen::u16_range(u16::MIN..=u16::MAX)))
                .map(|(ip, port)| SocketAddr::new(IpAddr::V4(ip), port)),
            gen::tuple((Ipv6Addr::arbitrary(), gen::u16_range(u16::MIN..=u16::MAX)))
                .map(|(ip, port)| SocketAddr::new(IpAddr::V6(ip), port)),
        ])
    }
}

impl<T: Arbitrary> Arbitrary for Option<T> {
    fn arbitrary() -> Gen<Self> {
        gen::option(T::arbitrary())
    }
}

impl<T: Arbitrary, E: Arbitrary> Arbitrary for Result<T, E> {
    fn arbitrary() -> Gen<Self> {
        gen::one_of([T::arbitrary().map(Ok), E::arbitrary().map(Err)])
    }
}

impl<T: Arbitrary> Arbitrary for Vec<T> {
    fn arbitrary() -> Gen<Self> {
        gen::vec(T::arbitrary(), 0..=32)
    }
}

impl<T: Arbitrary> Arbitrary for VecDeque<T> {
    fn arbitrary() -> Gen<Self> {
        gen::vec(T::arbitrary(), 0..=32).map(VecDeque::from)
    }
}

impl<T: Arbitrary + Ord> Arbitrary for BinaryHeap<T> {
    fn arbitrary() -> Gen<Self> {
        gen::vec(T::arbitrary(), 0..=32).map(BinaryHeap::from)
    }
}

impl<T: Arbitrary + Ord + Clone> Arbitrary for BTreeSet<T> {
    fn arbitrary() -> Gen<Self> {
        gen::btree_set(T::arbitrary(), 0..=32)
    }
}

impl<T: Arbitrary + Eq + Hash + Clone> Arbitrary for HashSet<T> {
    fn arbitrary() -> Gen<Self> {
        gen::hash_set(T::arbitrary(), 0..=32)
    }
}

impl<K: Arbitrary + Ord + Clone, V: Arbitrary> Arbitrary for BTreeMap<K, V> {
    fn arbitrary() -> Gen<Self> {
        gen::btree_map(K::arbitrary(), V::arbitrary(), 0..=32)
    }
}

impl<K: Arbitrary + Eq + Hash + Clone, V: Arbitrary> Arbitrary for HashMap<K, V> {
    fn arbitrary() -> Gen<Self> {
        gen::hash_map(K::arbitrary(), V::arbitrary(), 0..=32)
    }
}

macro_rules! impl_arbitrary_tuple {
    ($($T:ident),+) => {
        impl<$($T: Arbitrary),+> Arbitrary for ($($T,)+) {
            fn arbitrary() -> Gen<Self> {
                gen::tuple(($($T::arbitrary(),)+))
            }
        }
    };
}

impl_arbitrary_tuple!(A);
impl_arbitrary_tuple!(A, B);
impl_arbitrary_tuple!(A, B, C);
impl_arbitrary_tuple!(A, B, C, D);
impl_arbitrary_tuple!(A, B, C, D, E);
impl_arbitrary_tuple!(A, B, C, D, E, F);
impl_arbitrary_tuple!(A, B, C, D, E, F, G);
impl_arbitrary_tuple!(A, B, C, D, E, F, G, H);
