#![cfg(target_os = "windows")]

use std::ffi::{c_char, c_void, CStr, OsStr, OsString};
use std::fs;
use std::os::windows::ffi::{OsStrExt, OsStringExt};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicU64, Ordering};

use tear_det::{
    libtear_det_path, tear_launch_path, DetMode, TearShm, TimerMode, TEAR_DEFAULT_EPOCH_NS,
};

static SEQ: AtomicU64 = AtomicU64::new(0);

const TEAR_DLL_PATH_OK: i32 = 0;
const TEAR_DLL_PATH_ERR_EMPTY: i32 = 1;
const TEAR_DLL_PATH_ERR_ENCODING: i32 = 2;
const TEAR_DLL_PATH_ERR_TOO_LONG: i32 = 3;
const TEAR_DLL_PATH_ERR_NOT_FOUND: i32 = 4;

const CP_ACP: u32 = 0;
const CP_UTF7: u32 = 65000;
const CP_UTF8: u32 = 65001;
const CP_GB18030: u32 = 54936;
const CP_ISO2022_JP: u32 = 50220;
const ERROR_DIRECTORY: u32 = 267;

#[link(name = "kernel32")]
extern "system" {
    fn GetACP() -> u32;
    fn IsValidCodePage(code_page: u32) -> i32;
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

#[link(name = "tear_dll_path", kind = "static")]
extern "C" {
    fn tear_dll_path_convert_for_cp_ffi(
        cp: u32,
        dll: *const u16,
        check_exists: i32,
        out_ansi: *mut *mut c_char,
        out_bytes: *mut i32,
        out_win_err: *mut u32,
    ) -> i32;
    fn tear_dll_path_make_extended_ffi(path: *const u16, out_err: *mut u32) -> *mut u16;
    fn tear_dll_path_strip_extended_if_short_ffi(buf: *mut u16, written: u32);
    fn tear_dll_path_heap_free_ffi(ptr: *mut c_void);
}

struct TempDirGuard(PathBuf);

impl TempDirGuard {
    fn new(tag: &str) -> Self {
        let base = PathBuf::from(env!("CARGO_TARGET_TMPDIR"));
        let n = SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = base.join(format!("win_launch_dlla_{tag}_{}_{n}", std::process::id()));
        let _ = fs::remove_dir_all(extended_path(&dir));
        fs::create_dir_all(&dir).expect("create test dir under CARGO_TARGET_TMPDIR");
        Self(dir)
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(extended_path(&self.0));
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

fn wide_nul_units(units: &[u16]) -> Vec<u16> {
    units.iter().copied().chain(std::iter::once(0)).collect()
}

fn make_ascii_wide_path(total_chars: usize) -> Vec<u16> {
    let mut v = Vec::with_capacity(total_chars + 1);
    v.push(b'C' as u16);
    v.push(b':' as u16);
    v.push(b'\\' as u16);
    for i in 3..total_chars {
        v.push(if i.is_multiple_of(40) { b'\\' } else { b'a' } as u16);
    }
    v.push(0);
    v
}

/// Append fixed-size directory segments until `dir.join(leaf_name)` exceeds `min_utf16_len`
/// UTF-16 code units, independent of how short `CARGO_TARGET_TMPDIR` happens to be.
fn build_deep_dir_above(base: &Path, leaf_name: &str, min_utf16_len: usize) -> PathBuf {
    let mut dir = base.to_path_buf();
    let mut idx = 1usize;
    while utf16_len(&dir.join(leaf_name)) <= min_utf16_len {
        dir = dir.join(format!("seg{idx}_0123456789_abcdefghij_0123456789"));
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

fn call_convert_ffi(
    cp: u32,
    wide_with_nul: &[u16],
    check_exists: bool,
) -> (i32, Option<Vec<u8>>, i32, u32) {
    let mut out_ptr: *mut c_char = std::ptr::null_mut();
    let mut out_bytes: i32 = 0;
    let mut out_err: u32 = 0;
    let st = unsafe {
        tear_dll_path_convert_for_cp_ffi(
            cp,
            wide_with_nul.as_ptr(),
            i32::from(check_exists),
            &mut out_ptr,
            &mut out_bytes,
            &mut out_err,
        )
    };
    let bytes = if out_ptr.is_null() {
        None
    } else {
        let slice = unsafe { std::slice::from_raw_parts(out_ptr as *const u8, out_bytes as usize) };
        let owned = slice.to_vec();
        // Verify C-string NUL termination while buffer is live
        let cstr = unsafe { CStr::from_ptr(out_ptr) };
        assert_eq!(cstr.to_bytes().len() + 1, out_bytes as usize);
        unsafe { tear_dll_path_heap_free_ffi(out_ptr as *mut c_void) };
        Some(owned)
    };
    (st, bytes, out_bytes, out_err)
}

fn call_make_extended_ffi(input: &str) -> (Option<String>, u32) {
    let wide: Vec<u16> = input.encode_utf16().chain(std::iter::once(0)).collect();
    let mut err: u32 = 0;
    let ptr = unsafe { tear_dll_path_make_extended_ffi(wide.as_ptr(), &mut err) };
    if ptr.is_null() {
        return (None, err);
    }
    let mut len = 0usize;
    unsafe {
        while *ptr.add(len) != 0 {
            len += 1;
        }
        let slice = std::slice::from_raw_parts(ptr, len);
        let s = String::from_utf16(slice).expect("valid UTF-16 from tear_make_extended_path_w");
        tear_dll_path_heap_free_ffi(ptr as *mut c_void);
        (Some(s), err)
    }
}

fn call_strip_extended_if_short_ffi(input: &str) -> String {
    let mut wide: Vec<u16> = input.encode_utf16().chain(std::iter::once(0)).collect();
    let written = (wide.len() - 1) as u32;
    unsafe { tear_dll_path_strip_extended_if_short_ffi(wide.as_mut_ptr(), written) };
    let nul_pos = wide.iter().position(|&c| c == 0).unwrap_or(wide.len());
    String::from_utf16(&wide[..nul_pos]).expect("valid UTF-16 after strip")
}

#[test]
fn overlong_nonexistent_dll_fails_cleanly_with_diagnostic() {
    let launch = tear_launch_path().expect("tear_launch.exe must exist");
    let guard = TempDirGuard::new("long_nonexist");

    let long_dir = build_deep_dir_above(guard.path(), "tear_det.dll", 300);
    let long_nonexist = long_dir.join("tear_det.dll");
    assert!(
        utf16_len(&long_nonexist) > 300,
        "expected >300 UTF-16 code units, got {}",
        utf16_len(&long_nonexist)
    );

    let out = Command::new(&launch)
        .arg("--dll")
        .arg(&long_nonexist)
        .arg("--")
        .args(["cmd.exe", "/c", "exit", "0"])
        .output()
        .expect("run tear_launch with long nonexistent dll");
    let stderr = String::from_utf8_lossy(&out.stderr);

    assert_eq!(
        out.status.code(),
        Some(2),
        "expected deterministic exit code 2 (not 0xC0000135 crash), got {:?}, stderr={stderr:?}",
        out.status.code()
    );
    assert!(
        stderr.contains("tear_launch:") && stderr.contains("does not exist"),
        "expected clear tear_launch diagnostic on stderr, got: {stderr:?}"
    );
}

#[test]
fn overlong_beyond_detours_limit_fails_cleanly_with_diagnostic() {
    let launch = tear_launch_path().expect("tear_launch.exe must exist");
    let guard = TempDirGuard::new("over_4096");

    let huge = build_deep_dir_above(guard.path(), "tear_det.dll", 4150).join("tear_det.dll");
    assert!(utf16_len(&huge) > 4150);

    let out = Command::new(&launch)
        .arg("--dll")
        .arg(&huge)
        .arg("--")
        .args(["cmd.exe", "/c", "exit", "0"])
        .output()
        .expect("run tear_launch with >4096 dll path");
    let stderr = String::from_utf8_lossy(&out.stderr);

    assert_eq!(
        out.status.code(),
        Some(2),
        "expected exit code 2 for >4095 byte DLL path, got {:?}, stderr={stderr:?}",
        out.status.code()
    );
    assert!(
        stderr.contains("tear_launch:") && stderr.contains("exceeds maximum"),
        "expected length-limit diagnostic on stderr, got: {stderr:?}"
    );
}

#[test]
fn empty_and_invalid_utf16_dll_paths_rejected_before_detours() {
    let launch = tear_launch_path().expect("tear_launch.exe must exist");

    // 1. Empty --dll argument
    let out_empty = Command::new(&launch)
        .arg("--dll")
        .arg("")
        .arg("--")
        .args(["cmd.exe", "/c", "exit", "0"])
        .output()
        .expect("run tear_launch with empty --dll");
    let stderr_empty = String::from_utf8_lossy(&out_empty.stderr);
    assert_eq!(out_empty.status.code(), Some(2));
    assert!(
        stderr_empty.contains("tear_launch:") && stderr_empty.contains("empty"),
        "expected empty --dll diagnostic, got: {stderr_empty:?}"
    );

    // 2. Unpaired UTF-16 surrogate: guaranteed unrepresentable even when GetACP() is UTF-8 (65001) or GB18030 (54936)
    let mut bad_wide: Vec<u16> = "D:\\tear_invalid_".encode_utf16().collect();
    bad_wide.push(0xD800); // lone high surrogate
    bad_wide.extend("\\tear_det.dll".encode_utf16());
    let bad_os = OsString::from_wide(&bad_wide);

    let out_surr = Command::new(&launch)
        .arg("--dll")
        .arg(&bad_os)
        .arg("--")
        .args(["cmd.exe", "/c", "exit", "0"])
        .output()
        .expect("run tear_launch with unpaired UTF-16 surrogate");
    let stderr_surr = String::from_utf8_lossy(&out_surr.stderr);
    assert_eq!(
        out_surr.status.code(),
        Some(2),
        "expected exit code 2 for unrepresentable UTF-16 path, got {:?}, stderr={stderr_surr:?}",
        out_surr.status.code()
    );
    assert!(
        stderr_surr.contains("tear_launch:") && stderr_surr.contains("code page"),
        "expected ANSI code page diagnostic, got: {stderr_surr:?}"
    );

    // 3. On system code pages that cannot encode emoji (neither UTF-8 65001 nor GB18030 54936),
    //    a nonexistent emoji path must fail at the encoding check before reaching Detours.
    let acp = unsafe { GetACP() };
    if acp != CP_UTF8 && acp != CP_GB18030 {
        let guard = TempDirGuard::new("unrep_emoji");
        let emoji_nonexist = guard
            .path()
            .join("emoji_\u{1F680}_dir")
            .join("tear_det.dll");
        if !can_represent_in_acp_losslessly(emoji_nonexist.as_os_str(), acp) {
            let out_emoji = Command::new(&launch)
                .arg("--dll")
                .arg(&emoji_nonexist)
                .arg("--")
                .args(["cmd.exe", "/c", "exit", "0"])
                .output()
                .expect("run tear_launch with non-ACP emoji path");
            let stderr_emoji = String::from_utf8_lossy(&out_emoji.stderr);
            assert_eq!(out_emoji.status.code(), Some(2));
            assert!(
                stderr_emoji.contains("tear_launch:") && stderr_emoji.contains("code page"),
                "expected code page error for non-ACP emoji, got: {stderr_emoji:?}"
            );
        }
    }
}

#[test]
fn explicit_directory_and_dot_paths_are_rejected_before_detours() {
    let launch = tear_launch_path().expect("tear_launch.exe must exist");
    let guard = TempDirGuard::new("dir_reject");

    for dir_arg in [guard.path().as_os_str(), OsStr::new("."), OsStr::new("..")] {
        let out = Command::new(&launch)
            .arg("--dll")
            .arg(dir_arg)
            .arg("--")
            .args(["cmd.exe", "/c", "exit", "0"])
            .output()
            .expect("run tear_launch with directory as --dll");
        let stderr = String::from_utf8_lossy(&out.stderr);
        assert_eq!(
            out.status.code(),
            Some(2),
            "directory argument {dir_arg:?} must be rejected with exit code 2, got {:?}, stderr={stderr:?}",
            out.status.code()
        );
        assert!(
            stderr.contains("tear_launch:") && stderr.contains("not a file"),
            "expected not-a-file diagnostic for {dir_arg:?}, got: {stderr:?}"
        );
    }
}

#[test]
fn bare_dll_name_loads_from_target_exe_dir_without_launcher_search_path() {
    let launch = tear_launch_path().expect("tear_launch.exe must exist");
    let dll = libtear_det_path().expect("tear_det.dll must exist");
    let app_guard = TempDirGuard::new("bare_app");
    let cwd_guard = TempDirGuard::new("bare_cwd");

    // Put a standalone target executable and a uniquely named copy of tear_det.dll
    // side-by-side in app_guard, absent from tear_launch.exe's dir, cwd_guard, and PATH.
    let target_exe = app_guard.path().join("dummy_target.exe");
    fs::copy(&launch, &target_exe).expect("copy tear_launch.exe as isolated target exe");
    let bare_dll_name = format!("tear_det_bare_probe_{}.dll", std::process::id());
    let target_dll = app_guard.path().join(&bare_dll_name);
    fs::copy(&dll, &target_dll).expect("copy tear_det.dll next to target exe");

    let shm = TearShm::create_temp(42, TEAR_DEFAULT_EPOCH_NS, DetMode::Patch, TimerMode::Off)
        .expect("create shm");

    let system_root = std::env::var("SystemRoot").unwrap_or_else(|_| r"C:\Windows".to_owned());
    let minimal_path = format!(r"{system_root}\System32");

    let out = Command::new(&launch)
        .current_dir(cwd_guard.path())
        .env("PATH", &minimal_path)
        .env("TEAR_DET_SUMMARY", "1")
        .arg("--dll")
        .arg(&bare_dll_name)
        .arg("--shm")
        .arg(shm.path())
        .arg("--")
        .arg(&target_exe)
        .arg("show")
        .arg(shm.path())
        .output()
        .expect("run tear_launch with bare DLL name located next to target exe");

    let stdout = String::from_utf8_lossy(&out.stdout);
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert!(
        out.status.success(),
        "bare DLL name in target exe directory must succeed (not be pre-rejected by launcher SearchPathW): code={:?}\nstdout={stdout:?}\nstderr={stderr:?}",
        out.status.code()
    );
    assert!(
        stderr.contains("[tear_det] vpid=4242"),
        "expected tear_det.dll summary proving DLL loaded from target exe dir, got stderr={stderr:?}"
    );
}

#[test]
fn overlong_existing_dll_path_injects_cleanly_into_node_and_cmd() {
    let launch = tear_launch_path().expect("tear_launch.exe must exist");
    let dll = libtear_det_path().expect("tear_det.dll must exist");
    let guard = TempDirGuard::new("long_real");

    let deep_dir = build_deep_dir_above(guard.path(), "tear_det.dll", 260);
    fs::create_dir_all(extended_path(&deep_dir)).expect("create >260 char dir");
    let deep_dll = deep_dir.join("tear_det.dll");
    fs::copy(&dll, extended_path(&deep_dll)).expect("copy tear_det.dll into >260 char dir");
    assert!(
        utf16_len(&deep_dll) > 260,
        "expected >260 UTF-16 code units, got {}",
        utf16_len(&deep_dll)
    );

    // Verify cmd.exe runs cleanly without crash
    let out_cmd = Command::new(&launch)
        .arg("--dll")
        .arg(&deep_dll)
        .arg("--")
        .args(["cmd.exe", "/c", "exit", "0"])
        .output()
        .expect("run cmd.exe with >260 char existing dll");
    assert!(
        out_cmd.status.success(),
        "cmd.exe with >260 char existing dll failed: code={:?} stderr={:?}",
        out_cmd.status.code(),
        String::from_utf8_lossy(&out_cmd.stderr)
    );

    // Verify node.exe receives tear_det.dll virtual clock injection (1767225600000)
    let shm = TearShm::create_temp(42, TEAR_DEFAULT_EPOCH_NS, DetMode::Patch, TimerMode::Off)
        .expect("create shm");
    let out_node = Command::new(&launch)
        .arg("--dll")
        .arg(&deep_dll)
        .arg("--shm")
        .arg(shm.path())
        .arg("--")
        .args(["node", "-e", "console.log(Date.now())"])
        .output()
        .expect("run node with >260 char existing dll");
    let stdout_node = String::from_utf8_lossy(&out_node.stdout);
    let stderr_node = String::from_utf8_lossy(&out_node.stderr);
    assert!(
        out_node.status.success(),
        "node with >260 char existing dll failed: code={:?} stderr={stderr_node:?}",
        out_node.status.code()
    );
    assert_eq!(
        stdout_node.trim(),
        "1767225600000",
        "virtual clock hook must fire when tear_det.dll is loaded from a >260 char path; stderr={stderr_node:?}"
    );
}

#[test]
fn overlong_path_with_dotdot_segments_injects_cleanly() {
    let launch = tear_launch_path().expect("tear_launch.exe must exist");
    let dll = libtear_det_path().expect("tear_det.dll must exist");
    let guard = TempDirGuard::new("long_dotdot");

    let base_branch = guard.path().join("seg0_0123456789_abcdefghij_0123456789");
    let dummy_branch = base_branch.join("dummy_branch_0123456789_0123456789");
    fs::create_dir_all(extended_path(&dummy_branch)).expect("create dummy branch");

    // Dynamically grow relative suffix until dummy_branch/../<suffix>/tear_det.dll > 290 UTF-16 code units
    let mut rel_tail = PathBuf::from("real_leaf_0123456789_abcdefghij");
    let mut idx = 1usize;
    let mut dotdot_dll = PathBuf::from(format!(
        "{}/../{}\\tear_det.dll",
        dummy_branch.display(),
        rel_tail.display()
    ));
    while utf16_len(&dotdot_dll) <= 290 {
        rel_tail = rel_tail.join(format!("seg{idx}_0123456789_abcdefghij_0123456789"));
        idx += 1;
        dotdot_dll = PathBuf::from(format!(
            "{}/../{}\\tear_det.dll",
            dummy_branch.display(),
            rel_tail.display()
        ));
    }

    let real_leaf = base_branch.join(&rel_tail);
    fs::create_dir_all(extended_path(&real_leaf)).expect("create real leaf");
    let real_dll = real_leaf.join("tear_det.dll");
    fs::copy(&dll, extended_path(&real_dll)).expect("copy tear_det.dll");

    assert!(
        utf16_len(&dotdot_dll) > 290,
        "expected >290 UTF-16 code units, got {}",
        utf16_len(&dotdot_dll)
    );

    let shm = TearShm::create_temp(42, TEAR_DEFAULT_EPOCH_NS, DetMode::Patch, TimerMode::Off)
        .expect("create shm");
    let out = Command::new(&launch)
        .arg("--dll")
        .arg(&dotdot_dll)
        .arg("--shm")
        .arg(shm.path())
        .arg("--")
        .args(["node", "-e", "console.log(Date.now())"])
        .output()
        .expect("run node with >290 char path containing '..'");
    let stdout = String::from_utf8_lossy(&out.stdout);
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert!(
        out.status.success(),
        "overlong path with '..' segments must canonicalize and inject cleanly: code={:?} stderr={stderr:?}",
        out.status.code()
    );
    assert_eq!(
        stdout.trim(),
        "1767225600000",
        "virtual clock hook must fire for overlong '..' DLL path; stderr={stderr:?}"
    );
}

#[test]
fn normal_unicode_and_space_dll_path_regression() {
    let launch = tear_launch_path().expect("tear_launch.exe must exist");
    let dll = libtear_det_path().expect("tear_det.dll must exist");
    let guard = TempDirGuard::new("normal_paths");
    let shm = TearShm::create_temp(42, TEAR_DEFAULT_EPOCH_NS, DetMode::Patch, TimerMode::Off)
        .expect("create shm");

    // 1. ASCII path with spaces must work on every Windows code page
    let space_dir = guard.path().join("space dir");
    fs::create_dir_all(&space_dir).expect("create space dir");
    let space_dll = space_dir.join("tear_det.dll");
    fs::copy(&dll, &space_dll).expect("copy tear_det.dll");

    let out_space = Command::new(&launch)
        .arg("--dll")
        .arg(&space_dll)
        .arg("--shm")
        .arg(shm.path())
        .arg("--")
        .args(["node", "-e", "console.log(Date.now())"])
        .output()
        .expect("run node with space dll path");
    assert!(
        out_space.status.success(),
        "node with space dll failed: code={:?} stderr={:?}",
        out_space.status.code(),
        String::from_utf8_lossy(&out_space.stderr)
    );
    assert_eq!(
        String::from_utf8_lossy(&out_space.stdout).trim(),
        "1767225600000"
    );

    // 2. Chinese + space path: must inject cleanly whenever active ACP or 8.3 short path
    //    can represent it losslessly; on non-CJK code pages without 8.3 short names, it must
    //    fail cleanly with exit code 2 and a code page diagnostic instead of silent corruption.
    let cn_dir = guard.path().join("测试 目录");
    fs::create_dir_all(&cn_dir).expect("create Chinese+space dir");
    let cn_dll = cn_dir.join("tear_det.dll");
    fs::copy(&dll, &cn_dll).expect("copy tear_det.dll");

    let acp = unsafe { GetACP() };
    let cn_supported = can_represent_in_acp_losslessly(cn_dll.as_os_str(), acp)
        || has_acp_representable_short_path(&cn_dll, acp);

    let out_cn = Command::new(&launch)
        .arg("--dll")
        .arg(&cn_dll)
        .arg("--shm")
        .arg(shm.path())
        .arg("--")
        .args(["node", "-e", "console.log(Date.now())"])
        .output()
        .expect("run node with Chinese+space dll path");
    let stdout_cn = String::from_utf8_lossy(&out_cn.stdout);
    let stderr_cn = String::from_utf8_lossy(&out_cn.stderr);
    if cn_supported {
        assert!(
            out_cn.status.success(),
            "node with representable Chinese+space dll failed: code={:?} stderr={stderr_cn:?}",
            out_cn.status.code()
        );
        assert_eq!(
            stdout_cn.trim(),
            "1767225600000",
            "virtual clock hook must fire for Chinese+space dll path; stderr={stderr_cn:?}"
        );
    } else {
        assert_eq!(
            out_cn.status.code(),
            Some(2),
            "unrepresentable Chinese path without 8.3 short name must exit 2, got {:?} stderr={stderr_cn:?}",
            out_cn.status.code()
        );
        assert!(
            stderr_cn.contains("tear_launch:") && stderr_cn.contains("code page"),
            "expected code page diagnostic, got: {stderr_cn:?}"
        );
    }
}

#[test]
fn c_helper_codepage_and_length_boundary_unit_tests() {
    let guard = TempDirGuard::new("c_unit");

    // 1. Empty string rejected
    let (st, out, _, _) = call_convert_ffi(CP_UTF8, &[0], false);
    assert_eq!(st, TEAR_DLL_PATH_ERR_EMPTY);
    assert!(out.is_none());

    // 2. Exact length boundaries around MAX_PATH (258, 259, 260, 300) and TEAR_MAX_DLL_ANSI_BYTES (4094, 4095)
    for len in [258usize, 259, 260, 300, 4094, 4095] {
        let w = make_ascii_wide_path(len);
        let (st, out, bytes, _) = call_convert_ffi(1252, &w, false);
        assert_eq!(st, TEAR_DLL_PATH_OK, "expected OK for length {len}");
        let out = out.expect("non-null ANSI output");
        assert_eq!(bytes as usize, len + 1);
        assert_eq!(out.len(), len + 1);
        assert_eq!(out[len], 0);
    }

    // 3. 4096 chars (4097 bytes incl NUL) exceeds TEAR_MAX_DLL_ANSI_BYTES
    {
        let w = make_ascii_wide_path(4096);
        let (st, out, _, _) = call_convert_ffi(1252, &w, false);
        assert_eq!(st, TEAR_DLL_PATH_ERR_TOO_LONG);
        assert!(out.is_none());
    }

    // 4. CP1252: Chinese chars trigger used_default == TRUE -> ERR_ENCODING
    {
        let w = wide_nul_units(&[
            b'C' as u16,
            b':' as u16,
            b'\\' as u16,
            0x6D4B,
            0x8BD5,
            b'\\' as u16,
            b'a' as u16,
            b'.' as u16,
            b'd' as u16,
            b'l' as u16,
            b'l' as u16,
        ]);
        let (st, out, _, err) = call_convert_ffi(1252, &w, false);
        assert_eq!(st, TEAR_DLL_PATH_ERR_ENCODING);
        assert!(out.is_none());
        assert_ne!(
            err, 0,
            "CP1252 encoding failure must preserve non-zero Win32 error"
        );
    }

    // 5. CP1252: fullwidth Latin 'A' (U+FF21) would best-fit to 'A' without WC_NO_BEST_FIT_CHARS
    {
        let w = wide_nul_units(&[
            b'C' as u16,
            b':' as u16,
            b'\\' as u16,
            0xFF21,
            b'\\' as u16,
            b'a' as u16,
            b'.' as u16,
            b'd' as u16,
            b'l' as u16,
            b'l' as u16,
        ]);
        let (st, out, _, _) = call_convert_ffi(1252, &w, false);
        assert_eq!(st, TEAR_DLL_PATH_ERR_ENCODING);
        assert!(out.is_none());
    }

    // 6. CP936 (GBK): emoji U+1F680 (surrogate pair D83D DE80) triggers used_default -> ERR_ENCODING
    {
        let w = wide_nul_units(&[
            b'C' as u16,
            b':' as u16,
            b'\\' as u16,
            0xD83D,
            0xDE80,
            b'\\' as u16,
            b'a' as u16,
            b'.' as u16,
            b'd' as u16,
            b'l' as u16,
            b'l' as u16,
        ]);
        let (st, out, _, _) = call_convert_ffi(936, &w, false);
        assert_eq!(st, TEAR_DLL_PATH_ERR_ENCODING);
        assert!(out.is_none());
    }

    // 7. CP_UTF8 (65001): Chinese + emoji succeed (no ERROR_INVALID_FLAGS), lone surrogate fails
    {
        let ok_w = wide_nul(OsStr::new("C:\\测试_\u{1F680}\\a.dll"));
        let (st, out, bytes, _) = call_convert_ffi(CP_UTF8, &ok_w, false);
        assert_eq!(st, TEAR_DLL_PATH_OK);
        let out = out.expect("UTF-8 output");
        assert!(bytes > 0 && out[bytes as usize - 1] == 0);
        assert_eq!(
            &out[..bytes as usize - 1],
            "C:\\测试_\u{1F680}\\a.dll".as_bytes()
        );

        let bad_w = wide_nul_units(&[
            b'C' as u16,
            b':' as u16,
            b'\\' as u16,
            0xD800,
            b'\\' as u16,
            b'a' as u16,
            b'.' as u16,
            b'd' as u16,
            b'l' as u16,
            b'l' as u16,
        ]);
        let (st, out, _, _) = call_convert_ffi(CP_UTF8, &bad_w, false);
        assert_eq!(st, TEAR_DLL_PATH_ERR_ENCODING);
        assert!(out.is_none());
    }

    // 8. CP54936 (GB18030): Chinese + emoji succeed losslessly, lone surrogate fails
    if unsafe { IsValidCodePage(CP_GB18030) } != 0 {
        let ok_w = wide_nul(OsStr::new("C:\\测试_\u{1F680}\\a.dll"));
        let (st, out, bytes, _) = call_convert_ffi(CP_GB18030, &ok_w, false);
        assert_eq!(st, TEAR_DLL_PATH_OK);
        let out = out.expect("GB18030 output");
        assert!(bytes > 0 && out[bytes as usize - 1] == 0);

        let bad_w = wide_nul_units(&[
            b'C' as u16,
            b':' as u16,
            b'\\' as u16,
            0xD800,
            b'\\' as u16,
            b'a' as u16,
            b'.' as u16,
            b'd' as u16,
            b'l' as u16,
            b'l' as u16,
        ]);
        let (st, out, _, _) = call_convert_ffi(CP_GB18030, &bad_w, false);
        assert_eq!(st, TEAR_DLL_PATH_ERR_ENCODING);
        assert!(out.is_none());
    }

    // 9. Bare DLL names skip launcher SearchPathW existence check; explicit paths & '.'/'..' still check
    {
        let bare = wide_nul(OsStr::new("nonexistent_bare_target_dir_dll.dll"));
        let (st, out, _, _) = call_convert_ffi(CP_UTF8, &bare, true);
        assert_eq!(st, TEAR_DLL_PATH_OK);
        let out = out.expect("bare name output");
        assert_eq!(
            &out[..out.len() - 1],
            b"nonexistent_bare_target_dir_dll.dll"
        );

        let explicit = wide_nul(OsStr::new(".\\nonexistent_bare_target_dir_dll.dll"));
        let (st, out, _, _) = call_convert_ffi(CP_UTF8, &explicit, true);
        assert_eq!(st, TEAR_DLL_PATH_ERR_NOT_FOUND);
        assert!(out.is_none());

        for dot in [".", ".."] {
            let dot_w = wide_nul(OsStr::new(dot));
            let (st, out, _, err) = call_convert_ffi(CP_UTF8, &dot_w, true);
            assert_eq!(
                st, TEAR_DLL_PATH_ERR_NOT_FOUND,
                "dot path {dot:?} must fail"
            );
            assert!(out.is_none());
            assert_eq!(err, ERROR_DIRECTORY);
        }
    }

    // 10. Extended path canonicalization: '..', '/', existing \\?\, and UNC \\?\UNC\
    {
        let (e1, _) = call_make_extended_ffi("C:/alpha/beta/../gamma/./tear_det.dll");
        assert_eq!(e1.as_deref(), Some(r"\\?\C:\alpha\gamma\tear_det.dll"));

        let (e2, _) = call_make_extended_ffi(r"\\?\C:\already\extended.dll");
        assert_eq!(e2.as_deref(), Some(r"\\?\C:\already\extended.dll"));

        let (e3, _) = call_make_extended_ffi(r"\\server\share\sub\..\tear_det.dll");
        assert_eq!(e3.as_deref(), Some(r"\\?\UNC\server\share\tear_det.dll"));
    }

    // 11. Explicit directory passed with check_exists=TRUE must fail with ERR_NOT_FOUND + ERROR_DIRECTORY
    {
        let dir_w = wide_nul(guard.path().as_os_str());
        let (st, out, _, err) = call_convert_ffi(CP_UTF8, &dir_w, true);
        assert_eq!(st, TEAR_DLL_PATH_ERR_NOT_FOUND);
        assert!(out.is_none());
        assert_eq!(err, ERROR_DIRECTORY);
    }

    // 12. Exact MAX_PATH boundary (259 non-NUL / 260 bytes incl. NUL passes through unchanged;
    //     260 non-NUL / 261 bytes incl. NUL triggers short/extended path fallback).
    {
        let base_str = guard.path().to_string_lossy().replace('/', "\\");
        // Ensure enough headroom to craft exact 259-byte and 260-byte existing paths.
        if base_str.is_ascii() && base_str.len() + 12 <= 259 {
            let mut dir_str = base_str.clone();
            // Grow subdirectories while leaving room for "/<name>.dll" (<= 60 chars)
            while dir_str.len() + 60 < 259 {
                let seg = "d_0123456789_abcdefghij";
                dir_str.push('\\');
                dir_str.push_str(seg);
            }
            fs::create_dir_all(extended_path(Path::new(&dir_str))).expect("create exact-len dir");

            // Exact 259 non-NUL chars (= 260 bytes incl. NUL = MAX_PATH) with a '/' separator
            let rem_259 = 259 - dir_str.len() - 1 - 4; // '/' + ".dll"
            let name_259 = format!("{}.dll", "a".repeat(rem_259));
            let disk_259 = PathBuf::from(&dir_str).join(&name_259);
            fs::write(extended_path(&disk_259), b"stub").expect("create 259-char file");
            let input_259 = format!("{dir_str}/{name_259}");
            assert_eq!(input_259.len(), 259);

            let w259 = wide_nul(OsStr::new(&input_259));
            let (st259, out259, bytes259, _) = call_convert_ffi(CP_UTF8, &w259, true);
            assert_eq!(st259, TEAR_DLL_PATH_OK);
            assert_eq!(bytes259, 260);
            let out259 = out259.expect("259-char ANSI output");
            assert_eq!(
                &out259[..259],
                input_259.as_bytes(),
                "259-char (260-byte incl. NUL) path fits MAX_PATH and must NOT be rewritten"
            );

            // Exact 260 non-NUL chars (= 261 bytes incl. NUL = MAX_PATH + 1) with a '/' separator
            let rem_260 = 260 - dir_str.len() - 1 - 4;
            let name_260 = format!("{}.dll", "b".repeat(rem_260));
            let disk_260 = PathBuf::from(&dir_str).join(&name_260);
            fs::write(extended_path(&disk_260), b"stub").expect("create 260-char file");
            let input_260 = format!("{dir_str}/{name_260}");
            assert_eq!(input_260.len(), 260);

            let w260 = wide_nul(OsStr::new(&input_260));
            let (st260, out260, bytes260, _) = call_convert_ffi(CP_UTF8, &w260, true);
            assert_eq!(st260, TEAR_DLL_PATH_OK);
            let out260 = out260.expect("260-char ANSI output");
            let out260_str = std::str::from_utf8(&out260[..bytes260 as usize - 1]).unwrap();
            assert_ne!(
                out260_str, input_260,
                "260-char (261-byte incl. NUL) path exceeds MAX_PATH and must resolve via short/extended path"
            );
            assert!(
                !out260_str.contains('/'),
                "resolved >MAX_PATH path must canonicalize '/': got {out260_str:?}"
            );
        }
    }

    // 13. Never strip \\?\ from non-drive paths such as \\?\Volume{...}\a.dll
    {
        let vol_slash = "//?/Volume{01234567-89ab-cdef-0123-456789abcdef}/a.dll";
        let (vol_ext, _) = call_make_extended_ffi(vol_slash);
        assert_eq!(
            vol_ext.as_deref(),
            Some(r"\\?\Volume{01234567-89ab-cdef-0123-456789abcdef}\a.dll")
        );
        let vol_after_strip =
            call_strip_extended_if_short_ffi(vol_ext.as_deref().expect("volume extended path"));
        assert_eq!(
            vol_after_strip, r"\\?\Volume{01234567-89ab-cdef-0123-456789abcdef}\a.dll",
            "\\\\?\\Volume{{...}} must never be stripped into a relative path"
        );

        // Plain drive and UNC paths under MAX_PATH still strip cleanly
        assert_eq!(
            call_strip_extended_if_short_ffi(r"\\?\C:\short\a.dll"),
            r"C:\short\a.dll"
        );
        assert_eq!(
            call_strip_extended_if_short_ffi(r"\\?\UNC\server\share\a.dll"),
            r"\\server\share\a.dll"
        );
    }

    // 14. CP_ACP (0) resolution and no-flag code pages (UTF-7 65000, ISO-2022-JP 50220)
    {
        let ascii_w = wide_nul(OsStr::new(r"C:\a.dll"));
        let (st_acp, out_acp, _, _) = call_convert_ffi(CP_ACP, &ascii_w, false);
        assert_eq!(
            st_acp, TEAR_DLL_PATH_OK,
            "CP_ACP (0) must resolve GetACP() cleanly without ERROR_INVALID_PARAMETER"
        );
        assert_eq!(
            out_acp.as_deref(),
            Some(&b"C:\\a.dll\0"[..]),
            "CP_ACP ASCII path must match verbatim"
        );

        let bad_surr = wide_nul_units(&[
            b'C' as u16,
            b':' as u16,
            b'\\' as u16,
            0xD800,
            b'\\' as u16,
            b'a' as u16,
            b'.' as u16,
            b'd' as u16,
            b'l' as u16,
            b'l' as u16,
        ]);
        let (st_acp_bad, out_acp_bad, _, _) = call_convert_ffi(CP_ACP, &bad_surr, false);
        assert_eq!(st_acp_bad, TEAR_DLL_PATH_ERR_ENCODING);
        assert!(out_acp_bad.is_none());

        if unsafe { IsValidCodePage(CP_UTF7) } != 0 {
            let (st_utf7, out_utf7, bytes_utf7, _) = call_convert_ffi(CP_UTF7, &ascii_w, false);
            assert_eq!(
                st_utf7, TEAR_DLL_PATH_OK,
                "CP_UTF7 (65000) must accept C:\\a.dll via dwFlags=0 round-trip"
            );
            let out_utf7 = out_utf7.expect("UTF-7 output");
            assert!(bytes_utf7 > 0 && out_utf7[bytes_utf7 as usize - 1] == 0);
        }

        if unsafe { IsValidCodePage(CP_ISO2022_JP) } != 0 {
            let (st_iso, out_iso, bytes_iso, _) = call_convert_ffi(CP_ISO2022_JP, &ascii_w, false);
            assert_eq!(
                st_iso, TEAR_DLL_PATH_OK,
                "CP 50220 (ISO-2022-JP) must accept C:\\a.dll via dwFlags=0 round-trip"
            );
            let out_iso = out_iso.expect("ISO-2022-JP output");
            assert!(bytes_iso > 0 && out_iso[bytes_iso as usize - 1] == 0);

            let emoji_w = wide_nul_units(&[
                b'C' as u16,
                b':' as u16,
                b'\\' as u16,
                0xD83D,
                0xDE80,
                b'\\' as u16,
                b'a' as u16,
                b'.' as u16,
                b'd' as u16,
                b'l' as u16,
                b'l' as u16,
            ]);
            let (st_iso_bad, out_iso_bad, _, _) = call_convert_ffi(CP_ISO2022_JP, &emoji_w, false);
            assert_eq!(
                st_iso_bad, TEAR_DLL_PATH_ERR_ENCODING,
                "CP 50220 (ISO-2022-JP) must reject unrepresentable emoji via round-trip check"
            );
            assert!(out_iso_bad.is_none());
        }
    }
}
