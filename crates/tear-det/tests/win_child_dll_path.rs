#![cfg(target_os = "windows")]

use std::ffi::{c_void, OsStr, OsString};
use std::fs;
use std::os::windows::ffi::{OsStrExt, OsStringExt};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicU64, Ordering};

use tear_det::{
    libtear_det_path, tear_launch_path, DetMode, TearShm, TearShmRaw, TimerMode,
    TEAR_DEFAULT_EPOCH_NS,
};

static SEQ: AtomicU64 = AtomicU64::new(0);

const CP_UTF8: u32 = 65001;
const CP_GB18030: u32 = 54936;

/// Distinct non-default virtual epoch (`2028-05-06T07:08:09.123Z`) so a child or
/// grandchild that fails to attach to the shared SHM page and falls back to
/// `g_default_shm` (`TEAR_DEFAULT_EPOCH_NS`) cannot pass by coincidence.
const TEST_EPOCH_MS: u64 = 1_841_209_689_123;
const TEST_EPOCH_NS: u64 = TEST_EPOCH_MS * 1_000_000;
const _: () = assert!(TEST_EPOCH_NS != TEAR_DEFAULT_EPOCH_NS);

#[link(name = "kernel32")]
extern "system" {
    fn GetACP() -> u32;
    fn GetShortPathNameW(lpszLongPath: *const u16, lpszShortPath: *mut u16, cchBuffer: u32) -> u32;
    fn WideCharToMultiByte(
        code_page: u32,
        dw_flags: u32,
        lp_wide_char_str: *const u16,
        cch_wide_char: i32,
        lp_multi_byte_str: *mut u8,
        cb_multi_byte: i32,
        lp_default_char: *const u8,
        lp_used_default_char: *mut i32,
    ) -> i32;
    fn CreateFileW(
        lp_file_name: *const u16,
        dw_desired_access: u32,
        dw_share_mode: u32,
        lp_security_attributes: *mut c_void,
        dw_creation_disposition: u32,
        dw_flags_and_attributes: u32,
        h_template_file: *mut c_void,
    ) -> *mut c_void;
    fn CreateFileMappingW(
        h_file: *mut c_void,
        lp_file_mapping_attributes: *mut c_void,
        fl_protect: u32,
        dw_maximum_size_high: u32,
        dw_maximum_size_low: u32,
        lp_name: *const u16,
    ) -> *mut c_void;
    fn MapViewOfFile(
        h_file_mapping_object: *mut c_void,
        dw_desired_access: u32,
        dw_file_offset_high: u32,
        dw_file_offset_low: u32,
        dw_number_of_bytes_to_map: usize,
    ) -> *mut c_void;
    fn UnmapViewOfFile(lp_base_address: *const c_void) -> i32;
    fn CloseHandle(h_object: *mut c_void) -> i32;
}

struct TempDirGuard {
    path: PathBuf,
    cleaned: bool,
}

impl TempDirGuard {
    fn new(tag: &str) -> Self {
        let base = PathBuf::from(env!("CARGO_TARGET_TMPDIR"));
        let n = SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = base.join(format!("win_child_dll_{tag}_{}_{n}", std::process::id()));
        let _ = fs::remove_dir_all(extended_path(&dir));
        fs::create_dir_all(&dir).expect("create test dir under CARGO_TARGET_TMPDIR");
        Self {
            path: dir,
            cleaned: false,
        }
    }

    fn path(&self) -> &Path {
        &self.path
    }

    fn cleanup(mut self) {
        let ext = extended_path(&self.path);
        fs::remove_dir_all(&ext).unwrap_or_else(|e| {
            panic!(
                "failed to clean up extended-path temp dir {}: {e}",
                ext.display()
            )
        });
        assert!(
            !ext.exists(),
            "temp dir still exists after cleanup: {}",
            ext.display()
        );
        self.cleaned = true;
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        if !self.cleaned {
            let _ = fs::remove_dir_all(extended_path(&self.path));
        }
    }
}

/// Prefer the binaries compiled by this workspace build (`OUT_DIR`) over ambient
/// `TEAR_DET_LIB` / `TEAR_LAUNCH_EXE` env vars that could point to another worktree.
fn built_tear_det_dll() -> PathBuf {
    let p = PathBuf::from(env!("TEAR_DET_LIB_PATH"));
    if p.is_file() {
        return p;
    }
    libtear_det_path().expect("tear_det.dll must exist")
}

fn built_tear_launch_exe() -> PathBuf {
    let p = PathBuf::from(env!("TEAR_LAUNCH_PATH"));
    if p.is_file() {
        return p;
    }
    tear_launch_path().expect("tear_launch.exe must exist")
}

fn extended_path(path: &Path) -> PathBuf {
    let s = path.as_os_str().to_string_lossy().replace('/', "\\");
    if s.starts_with(r"\\?\") {
        PathBuf::from(s)
    } else if let Some(rest) = s.strip_prefix(r"\\") {
        PathBuf::from(format!(r"\\?\UNC\{rest}"))
    } else {
        PathBuf::from(format!(r"\\?\{s}"))
    }
}

fn utf16_len(path: &Path) -> usize {
    path.as_os_str().encode_wide().count()
}

fn wide_nul(s: &OsStr) -> Vec<u16> {
    s.encode_wide().chain(std::iter::once(0)).collect()
}

/// Build a nested directory tree deep enough that:
/// 1. `dir.join(leaf_name)` exceeds `min_utf16_len` UTF-16 code units, independent of
///    how short `CARGO_TARGET_TMPDIR` is; and
/// 2. At least `min_segments` directory segments are added so that even on NTFS volumes
///    with 8.3 short-name generation enabled (where each segment shrinks to `XXXXXXXX\`,
///    9 chars), the 8.3 short path itself still exceeds `MAX_PATH` (260) or 512 WCHARs.
fn build_deep_dir_above(
    base: &Path,
    leaf_name: &str,
    min_utf16_len: usize,
    min_segments: usize,
) -> PathBuf {
    let mut dir = base.to_path_buf();
    let mut idx = 1usize;
    while idx <= min_segments || utf16_len(&dir.join(leaf_name)) <= min_utf16_len {
        dir = dir.join(format!("s{idx:02}_01234567"));
        idx += 1;
    }
    dir
}

fn can_represent_in_acp_losslessly(s: &OsStr, acp: u32) -> bool {
    let wide = wide_nul(s);
    if acp == CP_UTF8 || acp == CP_GB18030 {
        const WC_ERR_INVALID_CHARS: u32 = 0x0000_0080;
        let need = unsafe {
            WideCharToMultiByte(
                acp,
                WC_ERR_INVALID_CHARS,
                wide.as_ptr(),
                -1,
                std::ptr::null_mut(),
                0,
                std::ptr::null(),
                std::ptr::null_mut(),
            )
        };
        need > 0
    } else {
        const WC_NO_BEST_FIT_CHARS: u32 = 0x0000_0400;
        let mut used_default: i32 = 0;
        let need = unsafe {
            WideCharToMultiByte(
                acp,
                WC_NO_BEST_FIT_CHARS,
                wide.as_ptr(),
                -1,
                std::ptr::null_mut(),
                0,
                std::ptr::null(),
                &mut used_default,
            )
        };
        need > 0 && used_default == 0
    }
}

fn query_short_path_os(path: &Path) -> Option<OsString> {
    let try_query = |candidate: &Path| -> Option<OsString> {
        let wide = wide_nul(candidate.as_os_str());
        let need = unsafe { GetShortPathNameW(wide.as_ptr(), std::ptr::null_mut(), 0) };
        if need == 0 {
            return None;
        }
        let mut buf = vec![0u16; need as usize];
        let written = unsafe { GetShortPathNameW(wide.as_ptr(), buf.as_mut_ptr(), need) };
        if written == 0 || written >= need {
            return None;
        }
        Some(OsString::from_wide(&buf[..written as usize]))
    };

    try_query(path).or_else(|| {
        let ext = extended_path(path);
        if ext != path {
            try_query(&ext)
        } else {
            None
        }
    })
}

fn has_acp_representable_short_path(path: &Path, acp: u32) -> bool {
    query_short_path_os(path)
        .is_some_and(|short_os| can_represent_in_acp_losslessly(&short_os, acp))
}

/// Reads `cnt_inline_fail` directly from a coherent read-only `MapViewOfFile` view of the
/// shared SHM section (avoiding `fs::read` / `ReadFile` cache incoherence against mmap writes).
fn read_mapped_inline_fail(shm_path: &Path) -> u64 {
    const GENERIC_READ: u32 = 0x8000_0000;
    const FILE_SHARE_ALL: u32 = 0x0000_0001 | 0x0000_0002 | 0x0000_0004;
    const OPEN_EXISTING: u32 = 3;
    const FILE_ATTRIBUTE_NORMAL: u32 = 0x0000_0080;
    const PAGE_READONLY: u32 = 0x02;
    const FILE_MAP_READ: u32 = 0x0004;
    const INVALID_HANDLE_VALUE: *mut c_void = (-1isize) as *mut c_void;

    let wide = wide_nul(shm_path.as_os_str());
    let map_size = std::mem::size_of::<TearShmRaw>();

    unsafe {
        let file = CreateFileW(
            wide.as_ptr(),
            GENERIC_READ,
            FILE_SHARE_ALL,
            std::ptr::null_mut(),
            OPEN_EXISTING,
            FILE_ATTRIBUTE_NORMAL,
            std::ptr::null_mut(),
        );
        assert_ne!(
            file,
            INVALID_HANDLE_VALUE,
            "CreateFileW failed for SHM {}: {}",
            shm_path.display(),
            std::io::Error::last_os_error()
        );

        let mapping = CreateFileMappingW(
            file,
            std::ptr::null_mut(),
            PAGE_READONLY,
            0,
            map_size as u32,
            std::ptr::null(),
        );
        let _ = CloseHandle(file);
        assert!(
            !mapping.is_null(),
            "CreateFileMappingW failed for SHM {}: {}",
            shm_path.display(),
            std::io::Error::last_os_error()
        );

        let view = MapViewOfFile(mapping, FILE_MAP_READ, 0, 0, map_size);
        let _ = CloseHandle(mapping);
        assert!(
            !view.is_null(),
            "MapViewOfFile failed for SHM {}: {}",
            shm_path.display(),
            std::io::Error::last_os_error()
        );

        let val = (&*(view as *const TearShmRaw))
            .cnt_inline_fail
            .load(Ordering::SeqCst);
        let _ = UnmapViewOfFile(view);
        val
    }
}

fn read_exec_and_inline_fail(shm: &TearShm) -> (u64, u64) {
    let execve = shm.telemetry().execve;
    let inline_fail = read_mapped_inline_fail(shm.path());
    (execve, inline_fail)
}

#[derive(Debug, Clone, Copy)]
struct ProbeReading {
    now_ms: u64,
    pid: u64,
}

fn parse_reading(token: &str, expected_label: &str) -> ProbeReading {
    let (label, rest) = token
        .split_once('=')
        .unwrap_or_else(|| panic!("malformed probe token {token:?}"));
    assert_eq!(label, expected_label, "unexpected probe label in {token:?}");
    let (now_s, pid_s) = rest
        .split_once(':')
        .unwrap_or_else(|| panic!("malformed probe value {rest:?}"));
    ProbeReading {
        now_ms: now_s
            .parse()
            .unwrap_or_else(|e| panic!("invalid now_ms {now_s:?}: {e}")),
        pid: pid_s
            .parse()
            .unwrap_or_else(|e| panic!("invalid pid {pid_s:?}: {e}")),
    }
}

/// Builds a `tear_launch.exe` command isolated from ambient host `TEAR_*` overrides.
fn build_isolated_launch_cmd(launch: &Path, dll_arg: &OsStr, shm: &TearShm) -> Command {
    let mut cmd = Command::new(launch);
    cmd.env_remove("TEAR_NO_CHILD_PRELOAD")
        .env_remove("TEAR_HOOKS_OFF")
        .env_remove("TEAR_HOOKS_ON")
        .env_remove("TEAR_PID_MODE")
        .env_remove("TEAR_DET_SUMMARY")
        .env("TEAR_PID_MODE", "unique")
        .arg("--dll")
        .arg(dll_arg)
        .arg("--shm")
        .arg(shm.path())
        .arg("--");
    cmd
}

/// Runs a 3-level process tree under `tear_launch.exe`:
///   parent (node) -> child (node) -> grandchild (node)
/// Each level reports `Date.now()` and `process.pid`.
fn run_three_level_node_probe(
    launch: &Path,
    dll_arg: &OsStr,
    shm: &TearShm,
) -> std::process::Output {
    let script = concat!(
        "const { execFileSync } = require('child_process');",
        "const gc = 'console.log(\"grandchild=\" + Date.now() + \":\" + process.pid)';",
        "const ch = 'const { execFileSync } = require(\"child_process\");",
        "const g = execFileSync(process.execPath, [\"-e\", ' + JSON.stringify(gc) + '], { encoding: \"utf8\" }).trim();",
        "console.log(\"child=\" + Date.now() + \":\" + process.pid + \" \" + g)';",
        "const c = execFileSync(process.execPath, ['-e', ch], { encoding: 'utf8' }).trim();",
        "console.log('parent=' + Date.now() + ':' + process.pid + ' ' + c);"
    );

    build_isolated_launch_cmd(launch, dll_arg, shm)
        .args(["node", "-e", script])
        .output()
        .expect("run 3-level node child-injection probe via tear_launch")
}

/// Runs a 2-level process tree under `tear_launch.exe`:
///   parent (node) -> child (node)
fn run_two_level_node_probe(launch: &Path, dll_arg: &OsStr, shm: &TearShm) -> std::process::Output {
    let script = concat!(
        "const { execFileSync } = require('child_process');",
        "const ch = 'console.log(\"child=\" + Date.now() + \":\" + process.pid)';",
        "const c = execFileSync(process.execPath, ['-e', ch], { encoding: 'utf8' }).trim();",
        "console.log('parent=' + Date.now() + ':' + process.pid + ' ' + c);"
    );

    build_isolated_launch_cmd(launch, dll_arg, shm)
        .args(["node", "-e", script])
        .output()
        .expect("run 2-level node child-injection probe via tear_launch")
}

#[test]
fn overlong_dll_path_reinjects_child_and_grandchild_processes() {
    let launch = built_tear_launch_exe();
    let dll = built_tear_det_dll();
    let guard = TempDirGuard::new("overlong_tree");

    let deep_dir = build_deep_dir_above(guard.path(), "tear_det.dll", 300, 30);
    fs::create_dir_all(extended_path(&deep_dir)).expect("create >300 char deep dir");
    let deep_dll = deep_dir.join("tear_det.dll");
    fs::copy(&dll, extended_path(&deep_dll)).expect("copy tear_det.dll into deep dir");
    assert!(
        utf16_len(&deep_dll) > 300,
        "expected >300 UTF-16 code units, got {}",
        utf16_len(&deep_dll)
    );
    let candidate_len = query_short_path_os(&deep_dll)
        .map(|s| s.encode_wide().count())
        .unwrap_or_else(|| utf16_len(&deep_dll));
    assert!(
        candidate_len > 260,
        "resolved DLL path candidate must still exceed MAX_PATH (260), got {candidate_len}"
    );

    let shm = TearShm::create_temp(42, TEST_EPOCH_NS, DetMode::Patch, TimerMode::Off)
        .expect("create shm");

    let out = run_three_level_node_probe(&launch, deep_dll.as_os_str(), &shm);
    let stdout = String::from_utf8_lossy(&out.stdout);
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert!(
        out.status.success(),
        "3-level node probe with >300 char DLL path failed: code={:?}\nstdout={stdout:?}\nstderr={stderr:?}",
        out.status.code()
    );

    let tokens: Vec<&str> = stdout.split_whitespace().collect();
    assert_eq!(
        tokens.len(),
        3,
        "expected parent/child/grandchild tokens, got stdout={stdout:?} stderr={stderr:?}"
    );
    let parent = parse_reading(tokens[0], "parent");
    let child = parse_reading(tokens[1], "child");
    let grandchild = parse_reading(tokens[2], "grandchild");

    let (cnt_execve, cnt_inline_fail) = read_exec_and_inline_fail(&shm);

    assert_eq!(
        parent.now_ms, TEST_EPOCH_MS,
        "parent must receive non-default virtual clock; stdout={stdout:?} stderr={stderr:?}"
    );
    assert_eq!(
        child.now_ms, TEST_EPOCH_MS,
        "child must receive non-default virtual clock when DLL path > MAX_PATH; cnt_execve={cnt_execve} cnt_inline_fail={cnt_inline_fail} stdout={stdout:?} stderr={stderr:?}"
    );
    assert_eq!(
        grandchild.now_ms, TEST_EPOCH_MS,
        "grandchild must receive non-default virtual clock when DLL path > MAX_PATH; cnt_execve={cnt_execve} cnt_inline_fail={cnt_inline_fail} stdout={stdout:?} stderr={stderr:?}"
    );
    assert_eq!(parent.pid, 4242, "parent should receive root vpid 4242");
    assert_eq!(child.pid, 4243, "child should receive vpid 4243");
    assert_eq!(grandchild.pid, 4244, "grandchild should receive vpid 4244");
    assert_eq!(
        cnt_execve, 2,
        "expected exactly 2 child CreateProcess hooks (parent->child->grandchild), got {cnt_execve}"
    );
    assert_eq!(
        cnt_inline_fail, 0,
        "child re-injection must not fail when DLL path > MAX_PATH; cnt_execve={cnt_execve} cnt_inline_fail={cnt_inline_fail}"
    );
    guard.cleanup();
}

#[test]
fn overlong_extended_prefix_dll_path_reinjects_child_process() {
    let launch = built_tear_launch_exe();
    let dll = built_tear_det_dll();
    let guard = TempDirGuard::new("overlong_ext_prefix");

    // Use at least 64 nested segments (64 * 9 = 576 > 512 even when NTFS 8.3 short names are
    // enabled) so tear_det.c's GetModuleFileNameW loop (starting at 512 WCHARs) must grow its
    // buffer to 1024 WCHARs in both parent and child processes, then verify 3-level re-injection.
    let deep_dir = build_deep_dir_above(guard.path(), "tear_det.dll", 550, 64);
    fs::create_dir_all(extended_path(&deep_dir)).expect("create >550 char deep dir");
    let deep_dll = deep_dir.join("tear_det.dll");
    let ext_dll = extended_path(&deep_dll);
    fs::copy(&dll, &ext_dll).expect("copy tear_det.dll into deep dir");
    assert!(
        utf16_len(&ext_dll) > 554,
        "expected extended path >554 UTF-16 code units, got {}",
        utf16_len(&ext_dll)
    );
    let candidate_len = query_short_path_os(&ext_dll)
        .map(|s| s.encode_wide().count())
        .unwrap_or_else(|| utf16_len(&ext_dll));
    assert!(
        candidate_len > 512,
        "final resolved DLL path candidate must exceed 512 UTF-16 code units to exercise GetModuleFileNameW growth, got {candidate_len}"
    );

    let shm = TearShm::create_temp(42, TEST_EPOCH_NS, DetMode::Patch, TimerMode::Off)
        .expect("create shm");

    let out = run_three_level_node_probe(&launch, ext_dll.as_os_str(), &shm);
    let stdout = String::from_utf8_lossy(&out.stdout);
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert!(
        out.status.success(),
        "3-level node probe with \\\\?\\ overlong DLL path failed: code={:?}\nstdout={stdout:?}\nstderr={stderr:?}",
        out.status.code()
    );

    let tokens: Vec<&str> = stdout.split_whitespace().collect();
    assert_eq!(
        tokens.len(),
        3,
        "expected parent/child/grandchild tokens, got stdout={stdout:?} stderr={stderr:?}"
    );
    let parent = parse_reading(tokens[0], "parent");
    let child = parse_reading(tokens[1], "child");
    let grandchild = parse_reading(tokens[2], "grandchild");
    let (cnt_execve, cnt_inline_fail) = read_exec_and_inline_fail(&shm);

    assert_eq!(parent.now_ms, TEST_EPOCH_MS);
    assert_eq!(
        child.now_ms, TEST_EPOCH_MS,
        "child must receive non-default virtual clock for \\\\?\\ overlong DLL path; cnt_execve={cnt_execve} cnt_inline_fail={cnt_inline_fail} stdout={stdout:?} stderr={stderr:?}"
    );
    assert_eq!(
        grandchild.now_ms, TEST_EPOCH_MS,
        "grandchild must receive non-default virtual clock for \\\\?\\ overlong DLL path; cnt_execve={cnt_execve} cnt_inline_fail={cnt_inline_fail} stdout={stdout:?} stderr={stderr:?}"
    );
    assert_eq!(parent.pid, 4242, "parent should receive root vpid 4242");
    assert_eq!(child.pid, 4243, "child should receive vpid 4243");
    assert_eq!(grandchild.pid, 4244, "grandchild should receive vpid 4244");
    assert_eq!(
        cnt_execve, 2,
        "expected exactly 2 child CreateProcess hooks (parent->child->grandchild), got {cnt_execve}"
    );
    assert_eq!(cnt_inline_fail, 0);
    guard.cleanup();
}

#[test]
fn space_and_unicode_dll_paths_reinject_child_process() {
    let launch = built_tear_launch_exe();
    let dll = built_tear_det_dll();
    let guard = TempDirGuard::new("space_unicode");
    let acp = unsafe { GetACP() };

    // 1. ASCII path with spaces must always inject parent and child cleanly.
    {
        let space_dir = guard.path().join("space child dir");
        fs::create_dir_all(&space_dir).expect("create space dir");
        let space_dll = space_dir.join("tear_det.dll");
        fs::copy(&dll, &space_dll).expect("copy tear_det.dll");

        let shm = TearShm::create_temp(42, TEST_EPOCH_NS, DetMode::Patch, TimerMode::Off)
            .expect("create shm");
        let out = run_two_level_node_probe(&launch, space_dll.as_os_str(), &shm);
        let stdout = String::from_utf8_lossy(&out.stdout);
        let stderr = String::from_utf8_lossy(&out.stderr);
        assert!(
            out.status.success(),
            "space DLL path failed: code={:?} stdout={stdout:?} stderr={stderr:?}",
            out.status.code()
        );
        let tokens: Vec<&str> = stdout.split_whitespace().collect();
        assert_eq!(tokens.len(), 2, "stdout={stdout:?}");
        let parent = parse_reading(tokens[0], "parent");
        let child = parse_reading(tokens[1], "child");
        let (cnt_execve, cnt_inline_fail) = read_exec_and_inline_fail(&shm);

        assert_eq!(parent.now_ms, TEST_EPOCH_MS);
        assert_eq!(child.now_ms, TEST_EPOCH_MS);
        assert_eq!(parent.pid, 4242);
        assert_eq!(child.pid, 4243);
        assert_eq!(cnt_execve, 1);
        assert_eq!(cnt_inline_fail, 0);
    }

    // 2. Chinese + space path: inject parent -> child whenever active ACP or 8.3 short path
    //    can represent it losslessly; otherwise tear_launch must fail cleanly with exit code 2.
    {
        let cn_dir = guard.path().join("测试 子进程 目录");
        fs::create_dir_all(&cn_dir).expect("create Chinese+space dir");
        let cn_dll = cn_dir.join("tear_det.dll");
        fs::copy(&dll, &cn_dll).expect("copy tear_det.dll");

        let cn_supported = can_represent_in_acp_losslessly(cn_dll.as_os_str(), acp)
            || has_acp_representable_short_path(&cn_dll, acp);

        let shm = TearShm::create_temp(42, TEST_EPOCH_NS, DetMode::Patch, TimerMode::Off)
            .expect("create shm");
        let out = run_two_level_node_probe(&launch, cn_dll.as_os_str(), &shm);
        let stdout = String::from_utf8_lossy(&out.stdout);
        let stderr = String::from_utf8_lossy(&out.stderr);
        if cn_supported {
            assert!(
                out.status.success(),
                "Chinese+space DLL path failed: code={:?} stdout={stdout:?} stderr={stderr:?}",
                out.status.code()
            );
            let tokens: Vec<&str> = stdout.split_whitespace().collect();
            assert_eq!(tokens.len(), 2, "stdout={stdout:?}");
            let parent = parse_reading(tokens[0], "parent");
            let child = parse_reading(tokens[1], "child");
            let (cnt_execve, cnt_inline_fail) = read_exec_and_inline_fail(&shm);

            assert_eq!(parent.now_ms, TEST_EPOCH_MS);
            assert_eq!(
                child.now_ms, TEST_EPOCH_MS,
                "child must receive non-default virtual clock for Chinese+space DLL path; cnt_execve={cnt_execve} cnt_inline_fail={cnt_inline_fail}"
            );
            assert_eq!(parent.pid, 4242);
            assert_eq!(child.pid, 4243);
            assert_eq!(cnt_execve, 1);
            assert_eq!(cnt_inline_fail, 0);
        } else {
            assert_eq!(
                out.status.code(),
                Some(2),
                "unrepresentable Chinese path without 8.3 short name must exit 2, got {:?} stderr={stderr:?}",
                out.status.code()
            );
            assert!(
                stderr.contains("tear_launch:") && stderr.contains("code page"),
                "expected code page diagnostic, got: {stderr:?}"
            );
        }
    }

    // 3. Non-BMP Unicode (emoji) path: exercises 8.3 short-path fallback in both tear_launch
    //    and tear_det child re-injection on non-UTF-8/non-GB18030 code pages when 8.3 is enabled,
    //    direct UTF-8/GB18030 lossless conversion when supported, or deterministic exit 2 otherwise.
    {
        let emoji_dir = guard.path().join("emoji_\u{1F680}_child");
        fs::create_dir_all(&emoji_dir).expect("create emoji dir");
        let emoji_dll = emoji_dir.join("tear_det.dll");
        fs::copy(&dll, &emoji_dll).expect("copy tear_det.dll");

        let emoji_supported = can_represent_in_acp_losslessly(emoji_dll.as_os_str(), acp)
            || has_acp_representable_short_path(&emoji_dll, acp);

        let shm = TearShm::create_temp(42, TEST_EPOCH_NS, DetMode::Patch, TimerMode::Off)
            .expect("create shm");
        let out = run_two_level_node_probe(&launch, emoji_dll.as_os_str(), &shm);
        let stdout = String::from_utf8_lossy(&out.stdout);
        let stderr = String::from_utf8_lossy(&out.stderr);
        if emoji_supported {
            assert!(
                out.status.success(),
                "emoji DLL path failed: code={:?} stdout={stdout:?} stderr={stderr:?}",
                out.status.code()
            );
            let tokens: Vec<&str> = stdout.split_whitespace().collect();
            assert_eq!(tokens.len(), 2, "stdout={stdout:?}");
            let parent = parse_reading(tokens[0], "parent");
            let child = parse_reading(tokens[1], "child");
            let (cnt_execve, cnt_inline_fail) = read_exec_and_inline_fail(&shm);

            assert_eq!(parent.now_ms, TEST_EPOCH_MS);
            assert_eq!(
                child.now_ms, TEST_EPOCH_MS,
                "child must receive non-default virtual clock for emoji DLL path; cnt_execve={cnt_execve} cnt_inline_fail={cnt_inline_fail}"
            );
            assert_eq!(parent.pid, 4242);
            assert_eq!(child.pid, 4243);
            assert_eq!(cnt_execve, 1);
            assert_eq!(cnt_inline_fail, 0);
        } else {
            assert_eq!(
                out.status.code(),
                Some(2),
                "unrepresentable emoji path without 8.3 short name must exit 2, got {:?} stderr={stderr:?}",
                out.status.code()
            );
            assert!(
                stderr.contains("tear_launch:") && stderr.contains("code page"),
                "expected code page diagnostic, got: {stderr:?}"
            );
        }
    }

    guard.cleanup();
}

#[test]
fn extended_path_handles_drive_unc_and_prefixed_paths() {
    assert_eq!(
        extended_path(Path::new(r"D:\dir\tear_det.dll")),
        PathBuf::from(r"\\?\D:\dir\tear_det.dll")
    );
    assert_eq!(
        extended_path(Path::new(r"\\server\share\dir\tear_det.dll")),
        PathBuf::from(r"\\?\UNC\server\share\dir\tear_det.dll")
    );
    assert_eq!(
        extended_path(Path::new(r"\\?\D:\dir\tear_det.dll")),
        PathBuf::from(r"\\?\D:\dir\tear_det.dll")
    );
}
