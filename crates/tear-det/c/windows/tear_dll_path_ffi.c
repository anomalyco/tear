/* C ABI wrapper exposing tear_dll_path.h helpers as a CRT-neutral static library
 * (tear_dll_path.lib) built by build.rs so Windows Rust integration tests exercise
 * the real C implementation directly without requiring cl.exe on PATH at test time.
 */
#include "tear_dll_path.h"

int tear_dll_path_convert_for_cp_ffi(
    UINT cp,
    const wchar_t *dll,
    BOOL check_exists,
    char **out_ansi,
    int *out_bytes,
    DWORD *out_win_err
) {
    return (int)tear_convert_dll_path_for_cp(cp, dll, check_exists, out_ansi, out_bytes, out_win_err);
}

wchar_t *tear_dll_path_make_extended_ffi(const wchar_t *path, DWORD *out_err) {
    return tear_make_extended_path_w(path, out_err);
}

void tear_dll_path_strip_extended_if_short_ffi(wchar_t *buf, DWORD written) {
    tear_strip_extended_prefix_if_short_w(buf, written);
}

void tear_dll_path_heap_free_ffi(void *ptr) {
    if (ptr) {
        HeapFree(GetProcessHeap(), 0, ptr);
    }
}
