//! Cross-OS ABI offset & config tests (compiles and runs on Linux, macOS, and Windows).

use std::mem::offset_of;
use tear_det::{DetMode, TearShm, TearShmRaw, TimerMode, TEAR_DEFAULT_EPOCH_NS};

#[test]
fn tear_shm_abi_offsets_match_c_header_all_platforms() {
    assert_eq!(offset_of!(TearShmRaw, magic), 0);
    assert_eq!(offset_of!(TearShmRaw, realtime_ns), 8);
    assert_eq!(offset_of!(TearShmRaw, epoch_ns), 16);
    assert_eq!(offset_of!(TearShmRaw, mono_base_ns), 24);
    assert_eq!(offset_of!(TearShmRaw, rng_counter), 32);
    assert_eq!(offset_of!(TearShmRaw, seed), 40);
    assert_eq!(offset_of!(TearShmRaw, priv_rng_counter), 48);
    assert_eq!(offset_of!(TearShmRaw, timer_wake_seq), 56);
    assert_eq!(offset_of!(TearShmRaw, mode), 60);
    assert_eq!(offset_of!(TearShmRaw, timer_mode), 64);
    assert_eq!(offset_of!(TearShmRaw, active_slot), 68);
    assert_eq!(offset_of!(TearShmRaw, next_timer_ns), 72);
    assert_eq!(offset_of!(TearShmRaw, cnt_main_realtime_clock), 120);
    assert_eq!(offset_of!(TearShmRaw, cnt_main_rand), 128);
    assert_eq!(offset_of!(TearShmRaw, trial_gen), 1692);
    assert_eq!(offset_of!(TearShmRaw, net_strict), 1696);
    assert_eq!(offset_of!(TearShmRaw, allow_loopback_ports_len), 1700);
    assert_eq!(offset_of!(TearShmRaw, allow_loopback_ports), 1704);
    assert_eq!(std::mem::size_of::<TearShmRaw>(), 4096);
}

#[test]
fn tear_shm_sync_trial_and_temp_cleanup() {
    let path;
    {
        let shm = TearShm::create_temp(7, TEAR_DEFAULT_EPOCH_NS, DetMode::Patch, TimerMode::Off)
            .expect("create temp shm");
        path = shm.path().to_path_buf();
        assert!(path.exists());
        shm.sync_trial(99, 1_700_000_000_000_000_000);
        assert_eq!(shm.seed(), 99);
        assert_eq!(shm.realtime_ns(), 1_700_000_000_000_000_000);
        assert_eq!(shm.rng_counter(), 0);
    }
    assert!(!path.exists(), "temp TearShm file must be removed on drop");
}

#[test]
fn tear_shm_dynamic_net_controls_and_open() {
    let shm = TearShm::create_temp(7, TEAR_DEFAULT_EPOCH_NS, DetMode::Patch, TimerMode::Off)
        .expect("create temp shm");
    assert_eq!(shm.net_strict(), 0);
    assert!(shm.allow_loopback_ports().is_empty());

    shm.set_net_strict(2);
    shm.set_allow_loopback_ports(&[8080, 9090, 12345]);
    assert_eq!(shm.net_strict(), 2);
    assert_eq!(shm.allow_loopback_ports(), vec![8080, 9090, 12345]);

    let reopened = TearShm::open(shm.path()).expect("open existing shm");
    assert_eq!(reopened.net_strict(), 2);
    assert_eq!(reopened.allow_loopback_ports(), vec![8080, 9090, 12345]);

    reopened.set_allow_loopback_ports(&[]);
    reopened.set_net_strict(1);
    assert_eq!(shm.net_strict(), 1);
    assert!(shm.allow_loopback_ports().is_empty());
}
