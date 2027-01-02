/* Windows tear_launch.exe command-line `--` separator parser.
 *
 * Scans the raw UTF-16 command line from GetCommandLineW() using the exact
 * Windows CRT (UCRT) argv lexing rules:
 * - argv[0] toggles quote state on `"` and treats `\` literally;
 * - argv[1..] applies the 2N / 2N+1 backslash-before-quote rule, `""` inside
 *   quotes, and space/tab separators;
 * - consumes tear_launch's own options (`--dll`, `--shm`, `--seed`,
 *   `--affinity` with one value token each; `--no-aslr`, `--time` without a
 *   value) until the `--` separator token;
 * - skips spaces/tabs after `--` and returns a pointer directly into `cmdline`
 *   at the verbatim `<target command line>` start, or NULL if missing/empty.
 *
 * Header-only and freestanding (zero CRT symbol dependencies) so both
 * tear_launch.exe (/MT) and Rust FFI tests (/MD or /MT) compile the exact same
 * implementation without CRT conflicts.
 */
#ifndef TEAR_LAUNCH_CMDLINE_H
#define TEAR_LAUNCH_CMDLINE_H

#include <stddef.h>
#include <wchar.h>

static inline int tear_cmdline_is_space(wchar_t c) {
    return c == L' ' || c == L'\t';
}

static inline int tear_cmdline_wseq(const wchar_t *a, const wchar_t *b) {
    while (*a != L'\0' && *a == *b) {
        a++;
        b++;
    }
    return *a == *b;
}

static inline const wchar_t *tear_cmdline_skip_argv0(const wchar_t *p) {
    int in_quotes = 0;
    while (*p != L'\0') {
        if (*p == L'"') {
            in_quotes = !in_quotes;
            p++;
        } else if (!in_quotes && tear_cmdline_is_space(*p)) {
            break;
        } else {
            p++;
        }
    }
    return p;
}

static inline int tear_cmdline_next_token(
    const wchar_t **pp,
    wchar_t *buf,
    size_t cap,
    int *truncated
) {
    const wchar_t *p = *pp;
    while (tear_cmdline_is_space(*p)) {
        p++;
    }
    if (*p == L'\0') {
        *pp = p;
        if (buf && cap > 0) {
            buf[0] = L'\0';
        }
        if (truncated) {
            *truncated = 0;
        }
        return 0;
    }

    size_t len = 0;
    int trunc = 0;
    int in_quotes = 0;

    for (;;) {
        int copy_char = 1;
        size_t slashes = 0;
        while (*p == L'\\') {
            slashes++;
            p++;
        }
        if (*p == L'"') {
            if ((slashes & 1U) == 0U) {
                if (in_quotes && p[1] == L'"') {
                    /* UCRT rule: two adjacent quotes inside quotes emit one literal `"`. */
                    p++;
                } else {
                    copy_char = 0;
                    in_quotes = !in_quotes;
                }
            }
            slashes >>= 1;
        }
        while (slashes > 0) {
            if (buf) {
                if (len + 1 < cap) {
                    buf[len++] = L'\\';
                } else {
                    trunc = 1;
                }
            }
            slashes--;
        }
        if (*p == L'\0' || (!in_quotes && tear_cmdline_is_space(*p))) {
            break;
        }
        if (copy_char && buf) {
            if (len + 1 < cap) {
                buf[len++] = *p;
            } else {
                trunc = 1;
            }
        }
        p++;
    }

    if (buf && cap > 0) {
        buf[len] = L'\0';
    }
    if (truncated) {
        *truncated = trunc;
    }
    *pp = p;
    return 1;
}

static inline const wchar_t *tear_launch_find_target_cmdline(const wchar_t *cmdline) {
    if (!cmdline || *cmdline == L'\0') {
        return NULL;
    }

    const wchar_t *p = tear_cmdline_skip_argv0(cmdline);
    wchar_t tok[32];
    int truncated = 0;

    while (tear_cmdline_next_token(&p, tok, sizeof(tok) / sizeof(tok[0]), &truncated)) {
        if (!truncated && tear_cmdline_wseq(tok, L"--")) {
            while (tear_cmdline_is_space(*p)) {
                p++;
            }
            return (*p != L'\0') ? p : NULL;
        }
        if (!truncated &&
            (tear_cmdline_wseq(tok, L"--dll") ||
             tear_cmdline_wseq(tok, L"--shm") ||
             tear_cmdline_wseq(tok, L"--seed") ||
             tear_cmdline_wseq(tok, L"--affinity"))) {
            if (!tear_cmdline_next_token(&p, NULL, 0, NULL)) {
                return NULL;
            }
            continue;
        }
        if (!truncated &&
            (tear_cmdline_wseq(tok, L"--no-aslr") ||
             tear_cmdline_wseq(tok, L"--time"))) {
            continue;
        }
        /* Matches wmain: any unknown launcher argument before `--` is invalid. */
        return NULL;
    }

    return NULL;
}

#endif /* TEAR_LAUNCH_CMDLINE_H */
