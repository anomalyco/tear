#![cfg(target_os = "windows")]

use std::ffi::{OsStr, OsString};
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
const EXPECTED_EPOCH_MS: u64 = TEAR_DEFAULT_EPOCH_NS / 1_000_000;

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

fn extended_path(path: &Path) -> PathBuf {
    let s = path.as_os_str().to_string_lossy().replace('/', "\\");
    if s.starts_with(r"\\?\") {
        PathBuf::from(s)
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
///    9 chars), the 8.3 short path itself still exceeds `MAX_PATH` (260).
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

fn has_acp_representable_short_path(path: &Path, acp: u32) -> bool {
    let wide = wide_nul(path.as_os_str());
    let need = unsafe { GetShortPathNameW(wide.as_ptr(), std::ptr::null_mut(), 0) };
    if need == 0 {
        return false;
    }
    let mut buf = vec![0u16; need as usize];
    let written = unsafe { GetShortPathNameW(wide.as_ptr(), buf.as_mut_ptr(), need) };
    if written == 0 || written >= need {
        return false;
    }
    let short_os = OsString::from_wide(&buf[..written as usize]);
    can_represent_in_acp_losslessly(&short_os, acp)
}

fn read_shm_u64(shm_path: &Path, offset: usize) -> u64 {
    let bytes = fs::read(shm_path).expect("read shm backing file");
    assert!(
        bytes.len() >= offset + 8,
        "shm file too short: {} < {}",
        bytes.len(),
        offset + 8
    );
    u64::from_ne_bytes(bytes[offset..offset + 8].try_into().unwrap())
}

fn read_exec_and_inline_fail(shm: &TearShm) -> (u64, u64) {
    let execve = read_shm_u64(shm.path(), std::mem::offset_of!(TearShmRaw, cnt_execve));
    let inline_fail = read_shm_u64(
        shm.path(),
        std::mem::offset_of!(TearShmRaw, cnt_inline_fail),
    );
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

    Command::new(launch)
        .arg("--dll")
        .arg(dll_arg)
        .arg("--shm")
        .arg(shm.path())
        .arg("--")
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

    Command::new(launch)
        .arg("--dll")
        .arg(dll_arg)
        .arg("--shm")
        .arg(shm.path())
        .arg("--")
        .args(["node", "-e", script])
        .output()
        .expect("run 2-level node child-injection probe via tear_launch")
}

#[test]
fn overlong_dll_path_reinjects_child_and_grandchild_processes() {
    let launch = tear_launch_path().expect("tear_launch.exe must exist");
    let dll = libtear_det_path().expect("tear_det.dll must exist");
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

    let shm = TearShm::create_temp(42, TEAR_DEFAULT_EPOCH_NS, DetMode::Patch, TimerMode::Off)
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
        parent.now_ms, EXPECTED_EPOCH_MS,
        "parent must receive virtual clock; stdout={stdout:?} stderr={stderr:?}"
    );
    assert_eq!(
        child.now_ms, EXPECTED_EPOCH_MS,
        "child must receive virtual clock (not real wall clock) when DLL path > MAX_PATH; cnt_execve={cnt_execve} cnt_inline_fail={cnt_inline_fail} stdout={stdout:?} stderr={stderr:?}"
    );
    assert_eq!(
        grandchild.now_ms, EXPECTED_EPOCH_MS,
        "grandchild must receive virtual clock when DLL path > MAX_PATH; cnt_execve={cnt_execve} cnt_inline_fail={cnt_inline_fail} stdout={stdout:?} stderr={stderr:?}"
    );
    assert_eq!(parent.pid, 4242, "parent should receive root vpid 4242");
    assert_ne!(
        child.pid, parent.pid,
        "child should receive a distinct child vpid"
    );
    assert_ne!(
        grandchild.pid, child.pid,
        "grandchild should receive a distinct grandchild vpid"
    );
    assert!(
        cnt_execve >= 2,
        "expected at least 2 child CreateProcess hooks (parent->child->grandchild), got {cnt_execve}"
    );
    assert_eq!(
        cnt_inline_fail, 0,
        "child re-injection must not fail when DLL path > MAX_PATH; cnt_execve={cnt_execve} cnt_inline_fail={cnt_inline_fail}"
    );
    guard.cleanup();
}

#[test]
fn overlong_extended_prefix_dll_path_reinjects_child_process() {
    let launch = tear_launch_path().expect("tear_launch.exe must exist");
    let dll = libtear_det_path().expect("tear_det.dll must exist");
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

    let shm = TearShm::create_temp(42, TEAR_DEFAULT_EPOCH_NS, DetMode::Patch, TimerMode::Off)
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

    assert_eq!(parent.now_ms, EXPECTED_EPOCH_MS);
    assert_eq!(
        child.now_ms, EXPECTED_EPOCH_MS,
        "child must receive virtual clock for \\\\?\\ overlong DLL path; cnt_execve={cnt_execve} cnt_inline_fail={cnt_inline_fail} stdout={stdout:?} stderr={stderr:?}"
    );
    assert_eq!(
        grandchild.now_ms, EXPECTED_EPOCH_MS,
        "grandchild must receive virtual clock for \\\\?\\ overlong DLL path; cnt_execve={cnt_execve} cnt_inline_fail={cnt_inline_fail} stdout={stdout:?} stderr={stderr:?}"
    );
    assert_eq!(parent.pid, 4242, "parent should receive root vpid 4242");
    assert_ne!(
        child.pid, parent.pid,
        "child should receive a distinct child vpid"
    );
    assert_ne!(
        grandchild.pid, child.pid,
        "grandchild should receive a distinct grandchild vpid"
    );
    assert!(
        cnt_execve >= 2,
        "expected at least 2 child CreateProcess hooks (parent->child->grandchild), got {cnt_execve}"
    );
    assert_eq!(cnt_inline_fail, 0);
    guard.cleanup();
}

#[test]
fn space_and_unicode_dll_paths_reinject_child_process() {
    let launch = tear_launch_path().expect("tear_launch.exe must exist");
    let dll = libtear_det_path().expect("tear_det.dll must exist");
    let guard = TempDirGuard::new("space_unicode");
    let acp = unsafe { GetACP() };

    // 1. ASCII path with spaces must always inject parent and child cleanly.
    {
        let space_dir = guard.path().join("space child dir");
        fs::create_dir_all(&space_dir).expect("create space dir");
        let space_dll = space_dir.join("tear_det.dll");
        fs::copy(&dll, &space_dll).expect("copy tear_det.dll");

        let shm = TearShm::create_temp(42, TEAR_DEFAULT_EPOCH_NS, DetMode::Patch, TimerMode::Off)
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

        assert_eq!(parent.now_ms, EXPECTED_EPOCH_MS);
        assert_eq!(child.now_ms, EXPECTED_EPOCH_MS);
        assert!(cnt_execve >= 1);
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

        let shm = TearShm::create_temp(42, TEAR_DEFAULT_EPOCH_NS, DetMode::Patch, TimerMode::Off)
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

            assert_eq!(parent.now_ms, EXPECTED_EPOCH_MS);
            assert_eq!(
                child.now_ms, EXPECTED_EPOCH_MS,
                "child must receive virtual clock for Chinese+space DLL path; cnt_execve={cnt_execve} cnt_inline_fail={cnt_inline_fail}"
            );
            assert!(cnt_execve >= 1);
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

        let shm = TearShm::create_temp(42, TEAR_DEFAULT_EPOCH_NS, DetMode::Patch, TimerMode::Off)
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

            assert_eq!(parent.now_ms, EXPECTED_EPOCH_MS);
            assert_eq!(
                child.now_ms, EXPECTED_EPOCH_MS,
                "child must receive virtual clock for emoji DLL path; cnt_execve={cnt_execve} cnt_inline_fail={cnt_inline_fail}"
            );
            assert!(cnt_execve >= 1);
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
