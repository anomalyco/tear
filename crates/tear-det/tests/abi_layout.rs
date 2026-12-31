//! Cross-OS ABI offset & config tests (compiles and runs on Linux, macOS, and Windows).

use std::mem::offset_of;
use tear_det::shm::TearPidMapEntry;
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
    // The packed atomic pid_map entry must keep the C layout byte for byte:
    // one 8-byte slot at the same offset, with slots right after the map.
    assert_eq!(std::mem::size_of::<TearPidMapEntry>(), 8);
    assert_eq!(std::mem::align_of::<TearPidMapEntry>(), 8);
    assert_eq!(offset_of!(TearPidMapEntry, packed), 0);
    assert_eq!(offset_of!(TearShmRaw, pid_map), 408);
    assert_eq!(offset_of!(TearShmRaw, slots), 664);
    assert_eq!(offset_of!(TearShmRaw, trial_gen), 1692);
    assert_eq!(offset_of!(TearShmRaw, net_strict), 1696);
    assert_eq!(offset_of!(TearShmRaw, allow_loopback_ports_len), 1700);
    assert_eq!(offset_of!(TearShmRaw, allow_loopback_ports), 1704);
    assert_eq!(offset_of!(TearShmRaw, shim_pid), 1736);
    assert_eq!(offset_of!(TearShmRaw, reserved0), 1740);
    assert_eq!(offset_of!(TearShmRaw, group_map), 1744);
    assert_eq!(offset_of!(TearShmRaw, pid_history), 2000);
    assert_eq!(offset_of!(TearShmRaw, pid_history_idx), 3024);
    assert_eq!(offset_of!(TearShmRaw, reserved1), 3028);
    assert_eq!(offset_of!(TearShmRaw, session_map), 3032);
    assert_eq!(offset_of!(TearShmRaw, reserved), 3288);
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

fn read_u64_at(path: &std::path::Path, offset: u64) -> u64 {
    use std::io::{Read, Seek, SeekFrom};
    let mut f = std::fs::File::open(path).expect("open shm file");
    f.seek(SeekFrom::Start(offset)).expect("seek shm file");
    let mut buf = [0u8; 8];
    f.read_exact(&mut buf).expect("read shm file");
    u64::from_le_bytes(buf)
}

fn read_u32_at(path: &std::path::Path, offset: u64) -> u32 {
    use std::io::{Read, Seek, SeekFrom};
    let mut f = std::fs::File::open(path).expect("open shm file");
    f.seek(SeekFrom::Start(offset)).expect("seek shm file");
    let mut buf = [0u8; 4];
    f.read_exact(&mut buf).expect("read shm file");
    u32::from_le_bytes(buf)
}

fn write_u32_at(path: &std::path::Path, offset: u64, value: u32) {
    use std::io::{Seek, SeekFrom, Write};
    let mut f = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open(path)
        .expect("open shm file for write");
    f.seek(SeekFrom::Start(offset)).expect("seek shm file");
    f.write_all(&value.to_le_bytes()).expect("write shm file");
    f.flush().expect("flush shm file");
}

fn write_u64_at(path: &std::path::Path, offset: u64, value: u64) {
    use std::io::{Seek, SeekFrom, Write};
    let mut f = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open(path)
        .expect("open shm file for write");
    f.seek(SeekFrom::Start(offset)).expect("seek shm file");
    f.write_all(&value.to_le_bytes()).expect("write shm file");
    f.flush().expect("flush shm file");
}

#[test]
fn tear_shm_sync_trial_resets_pid_allocators_and_preserves_live_root() {
    let shm = TearShm::create_temp(7, TEAR_DEFAULT_EPOCH_NS, DetMode::Patch, TimerMode::Off)
        .expect("create temp shm");
    let path = shm.path().to_path_buf();

    // Non-default root vpid, so the allocator reset must derive from the
    // current vpid field instead of a hardcoded creation constant.
    shm.set_vpid(12345);
    assert_eq!(
        read_u64_at(&path, offset_of!(TearShmRaw, vpid) as u64),
        12345
    );

    // Advance both allocators and dirty root and pid_map state. The recorded
    // root is this test process, which is live, so sync_trial must keep the
    // root slot and its mapping for the warm next trial.
    let live_root_pid = std::process::id();
    write_u64_at(&path, offset_of!(TearShmRaw, vpid_alloc) as u64, 99999);
    write_u64_at(&path, offset_of!(TearShmRaw, vtid_alloc) as u64, 777);
    write_u64_at(
        &path,
        offset_of!(TearShmRaw, root_real_pid) as u64,
        u64::from(live_root_pid),
    );
    let pid_map_off = offset_of!(TearShmRaw, pid_map) as u64;
    write_u64_at(
        &path,
        pid_map_off,
        TearPidMapEntry::pack(live_root_pid, 12345),
    );
    write_u64_at(&path, pid_map_off + 8, TearPidMapEntry::pack(5555, 4243));
    write_u64_at(&path, pid_map_off + 16, TearPidMapEntry::pack(6666, 4244));
    let group_map_off = offset_of!(TearShmRaw, group_map) as u64;
    let history_off = offset_of!(TearShmRaw, pid_history) as u64;
    let session_map_off = offset_of!(TearShmRaw, session_map) as u64;
    write_u64_at(&path, group_map_off, TearPidMapEntry::pack(5555, 4243));
    write_u64_at(&path, group_map_off + 8, TearPidMapEntry::pack(6666, 4244));
    write_u64_at(&path, session_map_off, TearPidMapEntry::pack(5555, 4243));
    write_u64_at(
        &path,
        session_map_off + 8,
        TearPidMapEntry::pack(6666, 4244),
    );
    write_u64_at(&path, history_off, TearPidMapEntry::pack(7777, 4245));
    write_u64_at(&path, history_off + 8, TearPidMapEntry::pack(8888, 4246));
    write_u32_at(&path, offset_of!(TearShmRaw, pid_history_idx) as u64, 17);

    // Dirty per-node slot counters through the public slot API.
    shm.activate_node_slot(1, 0x1111_2222, 42);
    shm.activate_node_slot(2, 0x3333_4444, 43);

    shm.sync_trial(99, 1_700_000_000_000_000_000);

    assert_eq!(shm.seed(), 99);
    assert_eq!(shm.realtime_ns(), 1_700_000_000_000_000_000);
    assert_eq!(
        read_u64_at(&path, offset_of!(TearShmRaw, vpid) as u64),
        12345,
        "sync_trial must preserve the current vpid"
    );
    assert_eq!(
        read_u64_at(&path, offset_of!(TearShmRaw, vpid_alloc) as u64),
        12346,
        "vpid_alloc must reset to current vpid + 1"
    );
    assert_eq!(
        read_u64_at(&path, offset_of!(TearShmRaw, vtid_alloc) as u64),
        1,
        "vtid_alloc must reset to 1"
    );
    assert_eq!(
        read_u64_at(&path, offset_of!(TearShmRaw, root_real_pid) as u64),
        u64::from(live_root_pid),
        "a live root_real_pid must be preserved across a warm sync_trial"
    );
    assert_eq!(
        read_u32_at(&path, pid_map_off),
        live_root_pid,
        "the live root pid_map entry must be preserved"
    );
    assert_eq!(
        read_u32_at(&path, pid_map_off + 4),
        12345,
        "the live root pid_map entry must keep the current root vpid"
    );
    for i in 1..32u64 {
        assert_eq!(
            read_u64_at(&path, pid_map_off + i * 8),
            0,
            "non-root pid_map entry {i} must be cleared"
        );
    }
    for i in 0..32u64 {
        assert_eq!(
            read_u64_at(&path, group_map_off + i * 8),
            0,
            "group_map entry {i} must be cleared"
        );
    }
    for i in 0..32u64 {
        assert_eq!(
            read_u64_at(&path, session_map_off + i * 8),
            0,
            "session_map entry {i} must be cleared"
        );
    }
    assert_eq!(
        read_u64_at(&path, history_off),
        0,
        "pid_history must be cleared"
    );
    assert_eq!(
        read_u64_at(&path, history_off + 8),
        0,
        "pid_history second entry must be cleared"
    );
    assert_eq!(
        read_u32_at(&path, offset_of!(TearShmRaw, pid_history_idx) as u64),
        0,
        "pid_history_idx must reset to 0"
    );
    let slots_off = offset_of!(TearShmRaw, slots) as u64;
    assert_eq!(
        read_u32_at(&path, offset_of!(TearShmRaw, active_slot) as u64),
        0,
        "active_slot must reset to direct mode"
    );
    assert_eq!(
        read_u64_at(&path, slots_off + 8),
        0,
        "slot 1 rng_counter must reset to 0"
    );
    assert_eq!(
        read_u64_at(&path, slots_off + 16 + 8),
        0,
        "slot 2 rng_counter must reset to 0"
    );
    assert_eq!(
        read_u64_at(&path, slots_off),
        0x1111_2222,
        "slot 1 seed must be preserved for warm hosts that re-activate a pinned slot"
    );
}

#[cfg(unix)]
#[test]
fn tear_shm_sync_trial_clears_dead_root() {
    let shm = TearShm::create_temp(7, TEAR_DEFAULT_EPOCH_NS, DetMode::Patch, TimerMode::Off)
        .expect("create temp shm");
    let path = shm.path().to_path_buf();

    // A real pid that has already exited, recorded as the previous root.
    let mut exited = std::process::Command::new("true")
        .spawn()
        .expect("spawn short-lived child");
    let dead_root_pid = exited.id();
    let status = exited.wait().expect("wait short-lived child");
    assert!(status.success(), "true must exit successfully");

    write_u64_at(
        &path,
        offset_of!(TearShmRaw, root_real_pid) as u64,
        u64::from(dead_root_pid),
    );
    let pid_map_off = offset_of!(TearShmRaw, pid_map) as u64;
    write_u64_at(
        &path,
        pid_map_off,
        TearPidMapEntry::pack(dead_root_pid, 4242),
    );
    write_u64_at(&path, pid_map_off + 8, TearPidMapEntry::pack(5555, 4243));

    shm.sync_trial(99, 1_700_000_000_000_000_000);

    assert_eq!(
        read_u64_at(&path, offset_of!(TearShmRaw, root_real_pid) as u64),
        0,
        "a dead root_real_pid must be cleared so a new root can claim root_vpid"
    );
    for i in 0..32u64 {
        assert_eq!(
            read_u64_at(&path, pid_map_off + i * 8),
            0,
            "pid_map entry {i} must be cleared when the root is dead"
        );
    }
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
