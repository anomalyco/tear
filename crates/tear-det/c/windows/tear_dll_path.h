/* Windows wide-to-ANSI DLL path resolution for tear_launch.exe (Detours injection).
 *
 * Detours' DetourCreateProcessWithDllExW / UpdateImportsXX writes an ANSI (CP_ACP)
 * DLL name into the target process PE import table. Converting with a fixed
 * char[MAX_PATH] buffer while ignoring WideCharToMultiByte's return value causes
 * uninitialized stack reads on paths > MAX_PATH bytes and silent '?' corruption
 * when characters cannot be represented in the active ANSI code page.
 *
 * Semantics for bare DLL names vs. explicit paths:
 * - Bare names (no '\', '/', or ':', e.g. "tear_det.dll") are validated for
 *   non-emptiness, lossless CP_ACP encoding, and Detours' 4096-byte bound, then
 *   passed through unchanged so the target process loader applies standard DLL
 *   search order (including the target executable's own directory). The launcher
 *   deliberately does NOT run SearchPathW on bare names because the launcher's
 *   directory/CWD/PATH can differ from the target executable's directory and
 *   SearchPathW can also match directory entries.
 * - Explicit paths (containing '\', '/', or ':', plus '.' and '..') additionally
 *   support 8.3 short path / extended \\?\ resolution and verify that the target
 *   exists and is a file (not a directory) before calling
 *   DetourCreateProcessWithDllExW.
 */
#ifndef TEAR_DLL_PATH_H
#define TEAR_DLL_PATH_H

#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <windows.h>
#include <string.h>
#include <wchar.h>

/* Detours AllocExeHelper (creatwth.cpp) validates each DLL string with
 * StringCchLengthA(rlpDlls[n], 4096, ...), so an ANSI string including NUL
 * must not exceed 4096 bytes (4095 non-NUL bytes). */
#define TEAR_MAX_DLL_ANSI_BYTES 4096

typedef enum tear_dll_path_status_t {
    TEAR_DLL_PATH_OK = 0,
    TEAR_DLL_PATH_ERR_EMPTY = 1,
    TEAR_DLL_PATH_ERR_ENCODING = 2,
    TEAR_DLL_PATH_ERR_TOO_LONG = 3,
    TEAR_DLL_PATH_ERR_NOT_FOUND = 4,
    TEAR_DLL_PATH_ERR_OOM = 5
} tear_dll_path_status_t;

static BOOL tear_is_explicit_path_w(const wchar_t *path) {
    if (!path) return FALSE;
    if (wcscmp(path, L".") == 0 || wcscmp(path, L"..") == 0) return TRUE;
    return (wcschr(path, L'\\') != NULL || wcschr(path, L'/') != NULL || wcschr(path, L':') != NULL);
}

static BOOL tear_is_drive_abs_w(const wchar_t *p, size_t len) {
    return (len >= 3 &&
            ((p[0] >= L'A' && p[0] <= L'Z') || (p[0] >= L'a' && p[0] <= L'z')) &&
            p[1] == L':' && p[2] == L'\\');
}

/* Strip a Win32 extended-length prefix only when the resulting non-extended path
 * fits within MAX_PATH (<= 259 wide chars excl. NUL) AND is a plain drive-letter
 * path (\\?\X:\...) or UNC path (\\?\UNC\...). Never strip \\?\ from non-drive
 * paths such as \\?\Volume{...}\..., which would corrupt them into relative paths. */
static void tear_strip_extended_prefix_if_short_w(wchar_t *buf, DWORD written) {
    if (!buf) return;
    if (written >= 8 && wcsncmp(buf, L"\\\\?\\UNC\\", 8) == 0 && (written - 6) < MAX_PATH) {
        buf[0] = L'\\';
        buf[1] = L'\\';
        memmove(buf + 2, buf + 8, (SIZE_T)(written - 8 + 1) * sizeof(wchar_t));
    } else if (written >= 7 &&
               wcsncmp(buf, L"\\\\?\\", 4) == 0 &&
               tear_is_drive_abs_w(buf + 4, (size_t)(written - 4)) &&
               (written - 4) < MAX_PATH) {
        memmove(buf, buf + 4, (SIZE_T)(written - 4 + 1) * sizeof(wchar_t));
    }
}

/* Canonicalize a path via GetFullPathNameW (resolving relative paths, '/', '.',
 * and '..') and add the Win32 extended-length prefix:
 *   X:\...           -> \\?\X:\...
 *   \\server\share\.. -> \\?\UNC\server\share\...
 *   \\?\...          -> unchanged copy (not double-prefixed)
 * Returns a HeapAlloc'd wide string on success, or NULL with *out_err set. */
static wchar_t *tear_make_extended_path_w(const wchar_t *path, DWORD *out_err) {
    if (out_err) *out_err = 0;
    if (!path || !path[0]) {
        if (out_err) *out_err = ERROR_INVALID_PARAMETER;
        return NULL;
    }

    if (wcsncmp(path, L"\\\\?\\", 4) == 0) {
        size_t len = wcslen(path);
        wchar_t *copy = (wchar_t *)HeapAlloc(GetProcessHeap(), 0, (len + 1) * sizeof(wchar_t));
        if (!copy) {
            if (out_err) *out_err = ERROR_OUTOFMEMORY;
            return NULL;
        }
        memcpy(copy, path, (len + 1) * sizeof(wchar_t));
        return copy;
    }

    DWORD need = GetFullPathNameW(path, 0, NULL, NULL);
    if (need == 0) {
        if (out_err) *out_err = GetLastError();
        return NULL;
    }

    wchar_t *full = (wchar_t *)HeapAlloc(GetProcessHeap(), 0, (SIZE_T)need * sizeof(wchar_t));
    if (!full) {
        if (out_err) *out_err = ERROR_OUTOFMEMORY;
        return NULL;
    }

    DWORD written = GetFullPathNameW(path, need, full, NULL);
    if (written == 0 || written >= need) {
        DWORD err = (written >= need) ? ERROR_INSUFFICIENT_BUFFER : GetLastError();
        HeapFree(GetProcessHeap(), 0, full);
        if (out_err) *out_err = err ? err : ERROR_INSUFFICIENT_BUFFER;
        return NULL;
    }

    if (wcsncmp(full, L"\\\\?\\", 4) == 0) {
        return full;
    }

    /* UNC path: \\server\share\... (exclude \\.\ device namespace) */
    if (written >= 2 && full[0] == L'\\' && full[1] == L'\\' &&
        !(written >= 4 && full[2] == L'.' && full[3] == L'\\')) {
        size_t tail_len = (size_t)written - 2;
        wchar_t *ext = (wchar_t *)HeapAlloc(GetProcessHeap(), 0, (8 + tail_len + 1) * sizeof(wchar_t));
        if (!ext) {
            HeapFree(GetProcessHeap(), 0, full);
            if (out_err) *out_err = ERROR_OUTOFMEMORY;
            return NULL;
        }
        memcpy(ext, L"\\\\?\\UNC\\", 8 * sizeof(wchar_t));
        memcpy(ext + 8, full + 2, (tail_len + 1) * sizeof(wchar_t));
        HeapFree(GetProcessHeap(), 0, full);
        return ext;
    }

    /* Drive-letter absolute path: X:\... */
    if (tear_is_drive_abs_w(full, (size_t)written)) {
        wchar_t *ext = (wchar_t *)HeapAlloc(GetProcessHeap(), 0, (4 + (size_t)written + 1) * sizeof(wchar_t));
        if (!ext) {
            HeapFree(GetProcessHeap(), 0, full);
            if (out_err) *out_err = ERROR_OUTOFMEMORY;
            return NULL;
        }
        memcpy(ext, L"\\\\?\\", 4 * sizeof(wchar_t));
        memcpy(ext + 4, full, ((size_t)written + 1) * sizeof(wchar_t));
        HeapFree(GetProcessHeap(), 0, full);
        return ext;
    }

    HeapFree(GetProcessHeap(), 0, full);
    if (out_err) *out_err = ERROR_INVALID_NAME;
    return NULL;
}

/* Query 8.3 short path (or canonicalized extended path) for an explicit path.
 * Retries via tear_make_extended_path_w when GetShortPathNameW fails on paths
 * containing '..', '/', relative components, UNC, or >MAX_PATH lengths.
 * Returns HeapAlloc'd wide string on success, or NULL with *out_err preserved. */
static wchar_t *tear_query_short_path_w(const wchar_t *path, DWORD *out_err) {
    if (out_err) *out_err = 0;
    if (!path || !path[0]) {
        if (out_err) *out_err = ERROR_INVALID_PARAMETER;
        return NULL;
    }

    const wchar_t *probe = path;
    wchar_t *ext_buf = NULL;
    BOOL input_had_ext = (wcsncmp(path, L"\\\\?\\", 4) == 0);

    DWORD need = GetShortPathNameW(probe, NULL, 0);
    DWORD probe_err = (need == 0) ? GetLastError() : 0;
    if (need == 0) {
        DWORD ext_err = 0;
        ext_buf = tear_make_extended_path_w(path, &ext_err);
        if (ext_buf) {
            probe = ext_buf;
            need = GetShortPathNameW(probe, NULL, 0);
            probe_err = (need == 0) ? GetLastError() : 0;
        } else if (ext_err == ERROR_OUTOFMEMORY) {
            if (out_err) *out_err = ERROR_OUTOFMEMORY;
            return NULL;
        } else if (!probe_err && ext_err) {
            probe_err = ext_err;
        }
    }

    if (need == 0) {
        if (ext_buf) HeapFree(GetProcessHeap(), 0, ext_buf);
        if (out_err) *out_err = probe_err ? probe_err : ERROR_PATH_NOT_FOUND;
        return NULL;
    }

    wchar_t *short_w = (wchar_t *)HeapAlloc(GetProcessHeap(), 0, (SIZE_T)need * sizeof(wchar_t));
    if (!short_w) {
        if (ext_buf) HeapFree(GetProcessHeap(), 0, ext_buf);
        if (out_err) *out_err = ERROR_OUTOFMEMORY;
        return NULL;
    }

    DWORD written = GetShortPathNameW(probe, short_w, need);
    if (written == 0 || written >= need) {
        DWORD err = (written >= need) ? ERROR_INSUFFICIENT_BUFFER : GetLastError();
        HeapFree(GetProcessHeap(), 0, short_w);
        if (ext_buf) HeapFree(GetProcessHeap(), 0, ext_buf);
        if (out_err) *out_err = err ? err : ERROR_INSUFFICIENT_BUFFER;
        return NULL;
    }

    if (!input_had_ext && ext_buf) {
        tear_strip_extended_prefix_if_short_w(short_w, written);
    }

    if (ext_buf) HeapFree(GetProcessHeap(), 0, ext_buf);
    return short_w;
}

/* Verify that an explicit DLL path exists and is not a directory.
 * Caller must only invoke this for explicit paths (tear_is_explicit_path_w). */
static BOOL tear_dll_explicit_file_exists_w(const wchar_t *path, DWORD *out_err) {
    if (out_err) *out_err = 0;
    if (!path || !path[0]) {
        if (out_err) *out_err = ERROR_INVALID_PARAMETER;
        return FALSE;
    }

    DWORD attrs = GetFileAttributesW(path);
    DWORD err = (attrs == INVALID_FILE_ATTRIBUTES) ? GetLastError() : 0;
    if (attrs == INVALID_FILE_ATTRIBUTES) {
        DWORD ext_err = 0;
        wchar_t *ext = tear_make_extended_path_w(path, &ext_err);
        if (ext) {
            attrs = GetFileAttributesW(ext);
            err = (attrs == INVALID_FILE_ATTRIBUTES) ? GetLastError() : 0;
            HeapFree(GetProcessHeap(), 0, ext);
        } else if (ext_err == ERROR_OUTOFMEMORY) {
            if (out_err) *out_err = ERROR_OUTOFMEMORY;
            return FALSE;
        }
    }
    if (attrs == INVALID_FILE_ATTRIBUTES) {
        if (out_err) *out_err = err ? err : ERROR_FILE_NOT_FOUND;
        return FALSE;
    }
    if (attrs & FILE_ATTRIBUTE_DIRECTORY) {
        if (out_err) *out_err = ERROR_DIRECTORY;
        return FALSE;
    }
    return TRUE;
}

/* Code pages for which both WideCharToMultiByte and MultiByteToWideChar require
 * dwFlags == 0 (and WideCharToMultiByte requires lpUsedDefaultChar == NULL). */
static BOOL tear_cp_rejects_flags(UINT cp) {
    return (cp == CP_SYMBOL /* 42 */ ||
            cp == CP_UTF7 /* 65000 */ ||
            (cp >= 50220 && cp <= 50229) ||
            (cp >= 57002 && cp <= 57011));
}

static UINT tear_resolve_codepage(UINT cp) {
    if (cp == CP_ACP) return GetACP();
    if (cp == CP_OEMCP) return GetOEMCP();
    return cp;
}

/* Convert a wide string into a HeapAlloc'd byte string for the given code page
 * without silent substitution or truncation. *out_bytes includes trailing NUL. */
static tear_dll_path_status_t tear_wide_to_codepage_lossless(
    UINT cp,
    const wchar_t *src,
    char **out_ansi,
    int *out_bytes,
    DWORD *out_win_err
) {
    *out_ansi = NULL;
    if (out_bytes) *out_bytes = 0;
    if (out_win_err) *out_win_err = 0;
    if (!src || !src[0]) {
        if (out_win_err) *out_win_err = ERROR_INVALID_PARAMETER;
        return TEAR_DLL_PATH_ERR_EMPTY;
    }

    cp = tear_resolve_codepage(cp);

    int need = 0;
    DWORD flags = 0;
    DWORD rt_flags = 0;
    BOOL use_default_check = FALSE;
    BOOL used_default = FALSE;
    BOOL need_roundtrip = FALSE;

    if (cp == CP_UTF8 || cp == 54936 /* GB18030 */) {
        /* UTF-8 / GB18030 reject WC_NO_BEST_FIT_CHARS and lpUsedDefaultChar
         * with ERROR_INVALID_FLAGS / ERROR_INVALID_PARAMETER; use WC_ERR_INVALID_CHARS. */
        flags = WC_ERR_INVALID_CHARS;
        need = WideCharToMultiByte(cp, flags, src, -1, NULL, 0, NULL, NULL);
        if (need == 0) {
            DWORD err = GetLastError();
            if (err == ERROR_INVALID_FLAGS || err == ERROR_INVALID_PARAMETER) {
                flags = 0;
                rt_flags = 0;
                need_roundtrip = TRUE;
                need = WideCharToMultiByte(cp, 0, src, -1, NULL, 0, NULL, NULL);
            }
        }
    } else if (tear_cp_rejects_flags(cp)) {
        /* ISO-2022 (50220-50229), ISCII (57002-57011), UTF-7 (65000), and
         * CP_SYMBOL (42) require dwFlags == 0 and lpUsedDefaultChar == NULL in
         * both WideCharToMultiByte and MultiByteToWideChar. */
        flags = 0;
        rt_flags = 0;
        need_roundtrip = TRUE;
        need = WideCharToMultiByte(cp, 0, src, -1, NULL, 0, NULL, NULL);
    } else {
        flags = WC_NO_BEST_FIT_CHARS;
        use_default_check = TRUE;
        need = WideCharToMultiByte(cp, flags, src, -1, NULL, 0, NULL, &used_default);
        if (need == 0) {
            DWORD err = GetLastError();
            if (err == ERROR_INVALID_FLAGS || err == ERROR_INVALID_PARAMETER) {
                flags = 0;
                rt_flags = 0;
                use_default_check = FALSE;
                used_default = FALSE;
                need_roundtrip = TRUE;
                need = WideCharToMultiByte(cp, 0, src, -1, NULL, 0, NULL, NULL);
            }
        }
    }

    if (need <= 0 || used_default) {
        DWORD err = used_default ? ERROR_NO_UNICODE_TRANSLATION : GetLastError();
        if (out_win_err) *out_win_err = err ? err : ERROR_NO_UNICODE_TRANSLATION;
        return TEAR_DLL_PATH_ERR_ENCODING;
    }

    char *buf = (char *)HeapAlloc(GetProcessHeap(), 0, (SIZE_T)need);
    if (!buf) {
        if (out_win_err) *out_win_err = ERROR_OUTOFMEMORY;
        return TEAR_DLL_PATH_ERR_OOM;
    }

    used_default = FALSE;
    int written = WideCharToMultiByte(
        cp, flags, src, -1, buf, need, NULL, use_default_check ? &used_default : NULL);
    if (written <= 0 || written > need || buf[written - 1] != '\0' || used_default) {
        DWORD err = used_default ? ERROR_NO_UNICODE_TRANSLATION : GetLastError();
        HeapFree(GetProcessHeap(), 0, buf);
        if (out_win_err) *out_win_err = err ? err : ERROR_NO_UNICODE_TRANSLATION;
        return TEAR_DLL_PATH_ERR_ENCODING;
    }

    if (need_roundtrip) {
        int rt_need = MultiByteToWideChar(cp, rt_flags, buf, written, NULL, 0);
        if (rt_need <= 0 && rt_flags != 0) {
            DWORD err = GetLastError();
            if (err == ERROR_INVALID_FLAGS || err == ERROR_INVALID_PARAMETER) {
                rt_flags = 0;
                rt_need = MultiByteToWideChar(cp, 0, buf, written, NULL, 0);
            }
        }
        if (rt_need <= 0) {
            DWORD err = GetLastError();
            HeapFree(GetProcessHeap(), 0, buf);
            if (out_win_err) *out_win_err = err ? err : ERROR_NO_UNICODE_TRANSLATION;
            return TEAR_DLL_PATH_ERR_ENCODING;
        }
        wchar_t *rt = (wchar_t *)HeapAlloc(GetProcessHeap(), 0, (SIZE_T)rt_need * sizeof(wchar_t));
        if (!rt) {
            HeapFree(GetProcessHeap(), 0, buf);
            if (out_win_err) *out_win_err = ERROR_OUTOFMEMORY;
            return TEAR_DLL_PATH_ERR_OOM;
        }
        int rt_written = MultiByteToWideChar(cp, rt_flags, buf, written, rt, rt_need);
        BOOL match = (rt_written > 0 && rt_written <= rt_need && rt[rt_written - 1] == L'\0' && wcscmp(rt, src) == 0);
        HeapFree(GetProcessHeap(), 0, rt);
        if (!match) {
            HeapFree(GetProcessHeap(), 0, buf);
            if (out_win_err) *out_win_err = ERROR_NO_UNICODE_TRANSLATION;
            return TEAR_DLL_PATH_ERR_ENCODING;
        }
    }

    *out_ansi = buf;
    if (out_bytes) *out_bytes = written;
    return TEAR_DLL_PATH_OK;
}

/* Resolve a wide DLL path or bare DLL name into a HeapAlloc'd ANSI string for
 * code page `cp`.
 * - For explicit paths (containing '\', '/', or ':', plus '.' and '..'): falls
 *   back to GetShortPathNameW (with canonicalized \\?\ / \\?\UNC\ support) when
 *   direct conversion fails or exceeds MAX_PATH bytes (incl. NUL), and when
 *   check_exists is TRUE verifies that the path exists and is a regular file
 *   (not a directory).
 * - For bare DLL names (no '\', '/', or ':'): skips launcher-side filesystem
 *   existence checks and short-path rewrites so the target process resolves the
 *   DLL using its own standard loader search order (e.g. target exe directory). */
static tear_dll_path_status_t tear_convert_dll_path_for_cp(
    UINT cp,
    const wchar_t *dll,
    BOOL check_exists,
    char **out_ansi,
    int *out_bytes,
    DWORD *out_win_err
) {
    *out_ansi = NULL;
    if (out_bytes) *out_bytes = 0;
    if (out_win_err) *out_win_err = 0;

    if (!dll || !dll[0]) {
        if (out_win_err) *out_win_err = ERROR_INVALID_PARAMETER;
        return TEAR_DLL_PATH_ERR_EMPTY;
    }

    cp = tear_resolve_codepage(cp);
    BOOL is_explicit = tear_is_explicit_path_w(dll);

    char *direct = NULL;
    int direct_bytes = 0;
    DWORD direct_err = 0;
    tear_dll_path_status_t st = tear_wide_to_codepage_lossless(cp, dll, &direct, &direct_bytes, &direct_err);
    if (st == TEAR_DLL_PATH_ERR_OOM) {
        if (out_win_err) *out_win_err = direct_err;
        return st;
    }

    if (is_explicit && (st != TEAR_DLL_PATH_OK || direct_bytes > MAX_PATH)) {
        DWORD short_query_err = 0;
        wchar_t *short_w = tear_query_short_path_w(dll, &short_query_err);
        if (!short_w && short_query_err == ERROR_OUTOFMEMORY) {
            if (direct) HeapFree(GetProcessHeap(), 0, direct);
            if (out_win_err) *out_win_err = ERROR_OUTOFMEMORY;
            return TEAR_DLL_PATH_ERR_OOM;
        }
        if (short_w) {
            char *short_ansi = NULL;
            int short_bytes = 0;
            DWORD short_err = 0;
            tear_dll_path_status_t short_st = tear_wide_to_codepage_lossless(
                cp, short_w, &short_ansi, &short_bytes, &short_err);
            HeapFree(GetProcessHeap(), 0, short_w);
            if (short_st == TEAR_DLL_PATH_ERR_OOM) {
                if (direct) HeapFree(GetProcessHeap(), 0, direct);
                if (out_win_err) *out_win_err = short_err ? short_err : ERROR_OUTOFMEMORY;
                return TEAR_DLL_PATH_ERR_OOM;
            }
            if (short_st == TEAR_DLL_PATH_OK) {
                /* Prefer the resolved short/extended path when direct conversion failed,
                 * when the short path fits within MAX_PATH (incl. NUL), or when direct
                 * exceeds MAX_PATH (so \\?\ + canonicalized backslashes are used for
                 * non-longPathAware loaders). */
                if (st != TEAR_DLL_PATH_OK ||
                    short_bytes <= MAX_PATH ||
                    (direct_bytes > MAX_PATH && short_bytes <= TEAR_MAX_DLL_ANSI_BYTES)) {
                    if (direct) HeapFree(GetProcessHeap(), 0, direct);
                    direct = short_ansi;
                    direct_bytes = short_bytes;
                    st = TEAR_DLL_PATH_OK;
                    direct_err = 0;
                } else {
                    HeapFree(GetProcessHeap(), 0, short_ansi);
                }
            } else if (st != TEAR_DLL_PATH_OK && short_err) {
                direct_err = short_err;
            }
        }
    }

    if (st != TEAR_DLL_PATH_OK) {
        if (direct) HeapFree(GetProcessHeap(), 0, direct);
        if (out_win_err) *out_win_err = direct_err;
        return st;
    }

    if (direct_bytes > TEAR_MAX_DLL_ANSI_BYTES) {
        HeapFree(GetProcessHeap(), 0, direct);
        if (out_win_err) *out_win_err = ERROR_FILENAME_EXCED_RANGE;
        return TEAR_DLL_PATH_ERR_TOO_LONG;
    }

    if (check_exists && is_explicit) {
        DWORD exist_err = 0;
        if (!tear_dll_explicit_file_exists_w(dll, &exist_err)) {
            HeapFree(GetProcessHeap(), 0, direct);
            if (out_win_err) *out_win_err = exist_err;
            return (exist_err == ERROR_OUTOFMEMORY)
                ? TEAR_DLL_PATH_ERR_OOM
                : TEAR_DLL_PATH_ERR_NOT_FOUND;
        }
    }

    *out_ansi = direct;
    if (out_bytes) *out_bytes = direct_bytes;
    return TEAR_DLL_PATH_OK;
}

#endif /* TEAR_DLL_PATH_H */
