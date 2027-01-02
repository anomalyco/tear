use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

#[path = "build/macos_arch.rs"]
mod macos_arch;

fn main() {
    let manifest_dir = PathBuf::from(env::var("CARGO_MANIFEST_DIR").expect("CARGO_MANIFEST_DIR"));
    let out_dir = PathBuf::from(env::var("OUT_DIR").expect("OUT_DIR"));
    let c_dir = manifest_dir.join("c");
    let target_os = env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();

    println!("cargo:rerun-if-changed={}", c_dir.display());
    // The macOS helper builds compile with the deployment target, so a change to it must
    // rebuild them instead of reusing the cached artifacts.
    println!("cargo:rerun-if-env-changed=MACOSX_DEPLOYMENT_TARGET");
    emit_rerun_tree(&c_dir);

    match target_os.as_str() {
        "linux" => build_linux(&c_dir, &out_dir),
        "macos" => build_macos(&c_dir, &out_dir),
        "windows" => build_windows(&c_dir, &out_dir),
        _ => {
            println!("cargo:rustc-env=TEAR_DET_LIB_PATH=");
            println!("cargo:rustc-env=TEAR_AUDIT_LIB_PATH=");
            println!("cargo:rustc-env=TEAR_LAUNCH_PATH=");
        }
    }
}

fn emit_rerun_tree(dir: &Path) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let p = entry.path();
        if p.is_dir() {
            emit_rerun_tree(&p);
        } else {
            println!("cargo:rerun-if-changed={}", p.display());
        }
    }
}

fn run_cc(cmd: &mut Command, what: &str) {
    let status = cmd
        .status()
        .unwrap_or_else(|e| panic!("failed to invoke compiler for {what}: {e}"));
    assert!(status.success(), "compiler failed while building {what}");
}

/// Runs a compiler command that is allowed to fail (an optional artifact).
/// Returns whether it succeeded; a required command panics through run_cc.
fn run_cc_optional(cmd: &mut Command, what: &str, optional: bool) -> bool {
    if optional {
        cmd.status().is_ok_and(|s| s.success())
    } else {
        run_cc(cmd, what);
        true
    }
}

fn build_tmath_unix(
    cc: &str,
    c_dir: &Path,
    obj_dir: &Path,
    is_macos: bool,
    flags: &[String],
    optional: bool,
) -> Option<Vec<PathBuf>> {
    fs::create_dir_all(obj_dir).expect("create tmath obj dir");
    let tmath_dir = c_dir.join("tmath");
    let rename_h = tmath_dir.join("tear_mrename.h");
    let mut sources: Vec<PathBuf> = fs::read_dir(&tmath_dir)
        .expect("read c/tmath")
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.extension().is_some_and(|e| e == "c"))
        .collect();
    sources.sort();

    let mut objs = Vec::with_capacity(sources.len());
    for src in sources {
        let stem = src.file_stem().expect("stem").to_string_lossy();
        let obj = obj_dir.join(format!("{stem}.o"));
        let mut cmd = Command::new(cc);
        cmd.args(flags);
        cmd.args([
            "-O2",
            "-fPIC",
            "-fvisibility=hidden",
            "-ffp-contract=off",
            "-fno-fast-math",
            "-fno-math-errno",
            "-w",
        ]);
        if is_macos {
            cmd.arg("-U__FP_FAST_FMA");
            cmd.arg("-I").arg(tmath_dir.join("compat"));
        }
        cmd.arg("-I")
            .arg(&tmath_dir)
            .arg("-include")
            .arg(&rename_h)
            .arg("-c")
            .arg(&src)
            .arg("-o")
            .arg(&obj);
        if !run_cc_optional(&mut cmd, &format!("tmath/{stem}.c"), optional) {
            return None;
        }
        objs.push(obj);
    }
    Some(objs)
}

fn build_linux(c_dir: &Path, out_dir: &Path) {
    let cc = env::var("CC").unwrap_or_else(|_| "cc".to_owned());
    let tmath_objs =
        build_tmath_unix(&cc, c_dir, &out_dir.join("tmath"), false, &[], false).unwrap();

    // 1. libtear_audit.so (-nostdlib child execve bootstrap)
    let audit_src = c_dir.join("linux/libtear_audit.c");
    let audit_so = out_dir.join("libtear_audit.so");
    let mut cmd = Command::new(&cc);
    cmd.args(["-O2", "-fPIC", "-shared", "-nostdlib"])
        .arg(&audit_src)
        .arg("-o")
        .arg(&audit_so);
    run_cc(&mut cmd, "libtear_audit.so");

    // 2. libtear_det.so
    let det_src = c_dir.join("linux/libtear_det.c");
    let det_obj = out_dir.join("libtear_det.o");
    let det_so = out_dir.join("libtear_det.so");
    let mut cmd = Command::new(&cc);
    cmd.args([
        "-O2",
        "-fPIC",
        "-ffp-contract=off",
        "-fno-fast-math",
        "-fno-math-errno",
        "-Wno-nonnull-compare",
        "-Wno-unused-function",
        "-I",
    ])
    .arg(c_dir)
    .arg("-c")
    .arg(&det_src)
    .arg("-o")
    .arg(&det_obj);
    run_cc(&mut cmd, "libtear_det.o");

    let mut link = Command::new(&cc);
    link.arg("-shared").arg("-o").arg(&det_so).arg(&det_obj);
    for obj in &tmath_objs {
        link.arg(obj);
    }
    link.args(["-ldl", "-lpthread"]);
    run_cc(&mut link, "libtear_det.so");

    println!("cargo:rustc-env=TEAR_DET_LIB_PATH={}", det_so.display());
    println!("cargo:rustc-env=TEAR_AUDIT_LIB_PATH={}", audit_so.display());
    println!("cargo:rustc-env=TEAR_LAUNCH_PATH=");
}

fn build_macos_dylib_slice(
    cc: &str,
    c_dir: &Path,
    slice_dir: &Path,
    out_dylib: &Path,
    flags: &[String],
    optional: bool,
) -> bool {
    let Some(tmath_objs) =
        build_tmath_unix(cc, c_dir, &slice_dir.join("tmath"), true, flags, optional)
    else {
        return false;
    };

    let url_src = c_dir.join("macos/urlsession_swizzle.m");
    let url_obj = slice_dir.join("urlsession_swizzle.o");
    let mut cmd = Command::new(cc);
    cmd.args(flags);
    cmd.args(["-O2", "-fPIC", "-fobjc-arc", "-c"])
        .arg(&url_src)
        .arg("-o")
        .arg(&url_obj);
    if !run_cc_optional(&mut cmd, "urlsession_swizzle.o", optional) {
        return false;
    }

    let det_src = c_dir.join("macos/libtear_det_mac.c");
    let det_obj = slice_dir.join("libtear_det_mac.o");
    let mut cmd = Command::new(cc);
    cmd.args(flags);
    cmd.args([
        "-O2",
        "-fPIC",
        "-ffp-contract=off",
        "-fno-fast-math",
        "-fno-math-errno",
        "-Wno-unused-function",
        "-I",
    ])
    .arg(c_dir)
    .arg("-c")
    .arg(&det_src)
    .arg("-o")
    .arg(&det_obj);
    // The first attempt is expected to fail on SDKs without the nocancel variants;
    // only the retry decides whether the slice could be built.
    if !cmd.status().is_ok_and(|s| s.success()) {
        let mut retry = Command::new(cc);
        retry.args(flags);
        retry
            .args([
                "-O2",
                "-fPIC",
                "-ffp-contract=off",
                "-fno-fast-math",
                "-fno-math-errno",
                "-DTEAR_NO_NOCANCEL",
                "-Wno-unused-function",
                "-I",
            ])
            .arg(c_dir)
            .arg("-c")
            .arg(&det_src)
            .arg("-o")
            .arg(&det_obj);
        if !run_cc_optional(&mut retry, "libtear_det_mac.o (TEAR_NO_NOCANCEL)", optional) {
            return false;
        }
    }

    let mut link = Command::new(cc);
    link.args(flags);
    link.arg("-dynamiclib")
        .arg("-o")
        .arg(out_dylib)
        .arg(&det_obj)
        .arg(&url_obj);
    for obj in &tmath_objs {
        link.arg(obj);
    }
    link.args([
        "-lobjc",
        "-framework",
        "Foundation",
        "-framework",
        "CoreFoundation",
        "-framework",
        "Security",
        "-framework",
        "Network",
        "-framework",
        "CFNetwork",
        "-framework",
        "SystemConfiguration",
    ]);
    run_cc_optional(&mut link, "libtear_det.dylib", optional)
}

/// Fails the build when an artifact was built for another architecture.
fn verify_macos_arch(path: &Path, arch: &str) {
    let output = Command::new("lipo")
        .arg("-archs")
        .arg(path)
        .output()
        .unwrap_or_else(|e| panic!("failed to run lipo on {}: {e}", path.display()));
    assert!(output.status.success(), "lipo failed on {}", path.display());
    let archs = String::from_utf8_lossy(&output.stdout);
    let archs = archs.trim();
    assert!(
        archs.split_whitespace().any(|found| found == arch),
        "{} is built for '{archs}', not '{arch}': embedded helpers must match the target",
        path.display()
    );
}

fn build_macos(c_dir: &Path, out_dir: &Path) {
    let cc = env::var("CC").unwrap_or_else(|_| "clang".to_owned());
    let target_arch = env::var("CARGO_CFG_TARGET_ARCH").unwrap_or_default();
    let deployment_target = env::var("MACOSX_DEPLOYMENT_TARGET").ok();
    // Every native artifact here is embedded in the Rust binary, so it is built
    // for the Rust target's architecture, not the host's.
    let (target_clang_arch, flags) =
        macos_arch::macos_target_flags(&target_arch, deployment_target.as_deref())
            .unwrap_or_else(|| panic!("unsupported macOS target arch '{target_arch}'"));
    let det_dylib = out_dir.join("libtear_det.dylib");

    assert!(build_macos_dylib_slice(
        &cc, c_dir, out_dir, &det_dylib, &flags, false
    ));

    // On Apple Silicon (aarch64), also compile an arm64e slice and lipo into a fat arm64+arm64e
    // dylib so DYLD_INSERT_LIBRARIES loads cleanly into arm64e Apple system binaries (/bin/sh, /usr/bin/env).
    if target_arch == "aarch64" {
        let arm64e_dir = out_dir.join("arm64e");
        let arm64e_dylib = out_dir.join("libtear_det_arm64e.dylib");
        let fat_dylib = out_dir.join("libtear_det_fat.dylib");
        let arm64e_flags = macos_arch::macos_slice_flags("arm64e", deployment_target.as_deref());
        if build_macos_dylib_slice(&cc, c_dir, &arm64e_dir, &arm64e_dylib, &arm64e_flags, true)
            && Command::new("lipo")
                .args(["-create", "-output"])
                .arg(&fat_dylib)
                .arg(&det_dylib)
                .arg(&arm64e_dylib)
                .status()
                .is_ok_and(|s| s.success())
        {
            let _ = fs::rename(&fat_dylib, &det_dylib);
            let _ = fs::remove_file(&arm64e_dylib);
        }
    }

    let _ = Command::new("codesign")
        .args(["-s", "-", "--force"])
        .arg(&det_dylib)
        .status();

    let spawn_src = c_dir.join("macos/tear_spawn.c");
    let spawn_bin = out_dir.join("tear_spawn");
    let mut scmd = Command::new(&cc);
    scmd.args(&flags);
    scmd.args(["-O2", "-I"])
        .arg(c_dir)
        .arg("-o")
        .arg(&spawn_bin)
        .arg(&spawn_src);
    run_cc(&mut scmd, "tear_spawn");
    let _ = Command::new("codesign")
        .args(["-s", "-", "--force"])
        .arg(&spawn_bin)
        .status();

    // include_bytes! hides these inside the Rust binary, so a helper built for
    // the wrong architecture only fails at run time on the target machine.
    verify_macos_arch(&det_dylib, target_clang_arch);
    verify_macos_arch(&spawn_bin, target_clang_arch);

    println!("cargo:rustc-env=TEAR_DET_LIB_PATH={}", det_dylib.display());
    println!("cargo:rustc-env=TEAR_AUDIT_LIB_PATH=");
    println!("cargo:rustc-env=TEAR_SPAWN_PATH={}", spawn_bin.display());
    println!("cargo:rustc-env=TEAR_LAUNCH_PATH=");
}

fn build_windows(c_dir: &Path, out_dir: &Path) {
    let target_arch = env::var("CARGO_CFG_TARGET_ARCH").unwrap_or_else(|_| "x86_64".to_owned());
    let machine = match target_arch.as_str() {
        "aarch64" => "ARM64",
        "x86" => "X86",
        _ => "X64",
    };

    if Command::new("cl.exe").arg("/?").output().is_err() {
        panic!(
            "MSVC compiler cl.exe was not found on PATH. Run from a Visual Studio Developer Prompt (vcvarsall.bat) or use ilammy/msvc-dev-cmd in CI."
        );
    }

    let win_dir = c_dir.join("windows");
    let detours_dir = win_dir.join("detours");
    let detours_obj_dir = out_dir.join("detours");
    let tmath_dir = c_dir.join("tmath");
    let tmath_obj_dir = out_dir.join("tmath");
    fs::create_dir_all(&detours_obj_dir).expect("create detours obj dir");
    fs::create_dir_all(&tmath_obj_dir).expect("create tmath obj dir");

    // 1. Build vendored Microsoft Detours (MIT) into detours.lib
    let detours_srcs = [
        "detours.cpp",
        "modules.cpp",
        "disasm.cpp",
        "image.cpp",
        "creatwth.cpp",
        "disolx86.cpp",
        "disolx64.cpp",
        "disolia64.cpp",
        "disolarm.cpp",
        "disolarm64.cpp",
    ];
    let mut detours_objs = Vec::with_capacity(detours_srcs.len());
    for file in detours_srcs {
        let src = detours_dir.join(file);
        let stem = Path::new(file).file_stem().expect("stem").to_string_lossy();
        let obj = detours_obj_dir.join(format!("{stem}.obj"));
        let mut cmd = Command::new("cl.exe");
        cmd.args([
            "/nologo",
            "/W3",
            "/MT",
            "/Gy",
            "/Gm-",
            "/Zl",
            "/Od",
            "/DDETOUR_DEBUG=0",
            "/DWIN32_LEAN_AND_MEAN",
            "/D_WIN32_WINNT=0x501",
        ])
        .arg(format!("/I{}", detours_dir.display()))
        .arg(format!("/Fo{}", obj.display()))
        .arg("/c")
        .arg(&src);
        run_cc(&mut cmd, &format!("detours/{file}"));
        detours_objs.push(obj);
    }
    let detours_lib = out_dir.join("detours.lib");
    let mut lib_cmd = Command::new("lib.exe");
    lib_cmd
        .arg("/nologo")
        .arg(format!("/machine:{machine}"))
        .arg(format!("/out:{}", detours_lib.display()));
    for obj in &detours_objs {
        lib_cmd.arg(obj);
    }
    run_cc(&mut lib_cmd, "detours.lib");

    // 2. Build portable tmath into tmath.lib (/std:c11 /fp:precise + #pragma fp_contract(off))
    let rename_h = tmath_dir.join("tear_mrename.h");
    let compat_dir = tmath_dir.join("compat");
    let mut tmath_srcs: Vec<PathBuf> = fs::read_dir(&tmath_dir)
        .expect("read c/tmath")
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.extension().is_some_and(|e| e == "c"))
        .collect();
    tmath_srcs.sort();
    let mut tmath_objs = Vec::with_capacity(tmath_srcs.len());
    for src in tmath_srcs {
        let stem = src.file_stem().expect("stem").to_string_lossy();
        let obj = tmath_obj_dir.join(format!("{stem}.obj"));
        let mut cmd = Command::new("cl.exe");
        cmd.args(["/nologo", "/std:c11", "/O2", "/fp:precise", "/MT", "/w"])
            .arg(format!("/I{}", tmath_dir.display()))
            .arg(format!("/I{}", compat_dir.display()))
            .arg(format!("/FI{}", rename_h.display()))
            .arg(format!("/Fo{}", obj.display()))
            .arg("/c")
            .arg(&src);
        run_cc(&mut cmd, &format!("tmath/{stem}.c"));
        tmath_objs.push(obj);
    }
    let tmath_lib = out_dir.join("tmath.lib");
    let mut tlib = Command::new("lib.exe");
    tlib.arg("/nologo")
        .arg(format!("/machine:{machine}"))
        .arg(format!("/out:{}", tmath_lib.display()));
    for obj in &tmath_objs {
        tlib.arg(obj);
    }
    run_cc(&mut tlib, "tmath.lib");

    // 3. Build bcryptprimitives.lib import library for ProcessPrng
    let bcrypt_lib = out_dir.join("bcryptprimitives.lib");
    let mut blib = Command::new("lib.exe");
    blib.arg("/nologo")
        .arg(format!(
            "/def:{}",
            win_dir.join("bcryptprimitives.def").display()
        ))
        .arg(format!("/out:{}", bcrypt_lib.display()))
        .arg(format!("/machine:{machine}"));
    run_cc(&mut blib, "bcryptprimitives.lib");

    // 4. Build tear_det.dll (exports DetourFinishHelperProcess and sqlite3_tearsqlite_init)
    let det_dll = out_dir.join("tear_det.dll");
    let det_obj = out_dir.join("tear_det.obj");
    let mut dcmd = Command::new("cl.exe");
    dcmd.args(["/nologo", "/O2", "/W3", "/LD", "/MT"])
        .arg(format!("/I{}", c_dir.display()))
        .arg(format!("/I{}", win_dir.display()))
        .arg(format!("/I{}", detours_dir.display()))
        .arg(win_dir.join("tear_det.c"))
        .arg(format!("/Fo{}", det_obj.display()))
        .arg(format!("/Fe{}", det_dll.display()))
        .arg("/link")
        .arg(format!("/DEF:{}", win_dir.join("tear_det.def").display()))
        .arg(format!("/MACHINE:{machine}"))
        .arg(&detours_lib)
        .arg(&tmath_lib)
        .arg(&bcrypt_lib)
        .args([
            "ws2_32.lib",
            "bcrypt.lib",
            "advapi32.lib",
            "winmm.lib",
            "rpcrt4.lib",
            "ntdll.lib",
            "kernel32.lib",
            "user32.lib",
        ]);
    run_cc(&mut dcmd, "tear_det.dll");

    // 5. Build tear_launch.exe
    let launch_exe = out_dir.join("tear_launch.exe");
    let launch_obj = out_dir.join("tear_launch.obj");
    let mut lcmd = Command::new("cl.exe");
    lcmd.args(["/nologo", "/O2", "/W3", "/MT"])
        .arg(format!("/I{}", c_dir.display()))
        .arg(format!("/I{}", win_dir.display()))
        .arg(format!("/I{}", detours_dir.display()))
        .arg(win_dir.join("tear_launch.c"))
        .arg(format!("/Fo{}", launch_obj.display()))
        .arg(format!("/Fe{}", launch_exe.display()))
        .arg("/link")
        .arg(format!("/MACHINE:{machine}"))
        .arg(&detours_lib);
    run_cc(&mut lcmd, "tear_launch.exe");

    // 6. Build freestanding static library exposing tear_launch_find_target_cmdline for tests
    let cmdline_ffi_src = out_dir.join("tear_launch_cmdline_ffi.c");
    fs::write(
        &cmdline_ffi_src,
        "#include \"tear_launch_cmdline.h\"\n\
         const wchar_t *tear_det_win_find_target_cmdline(const wchar_t *cmdline) {\n\
             return tear_launch_find_target_cmdline(cmdline);\n\
         }\n",
    )
    .expect("write tear_launch_cmdline_ffi.c");
    let cmdline_ffi_obj = out_dir.join("tear_launch_cmdline_ffi.obj");
    let mut ccmd = Command::new("cl.exe");
    ccmd.args(["/nologo", "/std:c11", "/O2", "/W4", "/Zl", "/c"])
        .arg(format!("/I{}", win_dir.display()))
        .arg(format!("/Fo{}", cmdline_ffi_obj.display()))
        .arg(&cmdline_ffi_src);
    run_cc(&mut ccmd, "tear_launch_cmdline_ffi.obj");

    let cmdline_ffi_lib = out_dir.join("tear_launch_cmdline.lib");
    let mut clib = Command::new("lib.exe");
    clib.arg("/nologo")
        .arg(format!("/machine:{machine}"))
        .arg(format!("/out:{}", cmdline_ffi_lib.display()))
        .arg(&cmdline_ffi_obj);
    run_cc(&mut clib, "tear_launch_cmdline.lib");

    // 7. Build tear_dll_path.lib (/Zl: CRT-neutral static library exposing the
    //    tear_dll_path.h helpers directly to Windows Rust tests without needing cl.exe at test time)
    let dll_path_obj = out_dir.join("tear_dll_path_ffi.obj");
    let dll_path_lib = out_dir.join("tear_dll_path.lib");
    let mut pcmd = Command::new("cl.exe");
    pcmd.args(["/nologo", "/O2", "/W3", "/WX", "/Zl", "/GS-", "/c"])
        .arg(format!("/I{}", win_dir.display()))
        .arg(format!("/Fo{}", dll_path_obj.display()))
        .arg(win_dir.join("tear_dll_path_ffi.c"));
    run_cc(&mut pcmd, "tear_dll_path_ffi.obj");

    let mut plib = Command::new("lib.exe");
    plib.arg("/nologo")
        .arg(format!("/machine:{machine}"))
        .arg(format!("/out:{}", dll_path_lib.display()))
        .arg(&dll_path_obj);
    run_cc(&mut plib, "tear_dll_path.lib");

    println!("cargo:rustc-link-search=native={}", out_dir.display());
    println!("cargo:rustc-link-lib=static=tear_launch_cmdline");
    println!("cargo:rustc-env=TEAR_DET_LIB_PATH={}", det_dll.display());
    println!("cargo:rustc-env=TEAR_LAUNCH_PATH={}", launch_exe.display());
    println!("cargo:rustc-env=TEAR_AUDIT_LIB_PATH=");
}
