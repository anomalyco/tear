/** Signals by name and number, as `process.kill` and a subprocess's `kill` take them. */

/** Signal numbers (Linux): `128 + n` is the exit status Bun reports for a process killed by one. */
const SIGNALS: Record<string, number> = {
  SIGHUP: 1, SIGINT: 2, SIGQUIT: 3, SIGILL: 4, SIGTRAP: 5, SIGABRT: 6, SIGBUS: 7, SIGFPE: 8, SIGKILL: 9, SIGUSR1: 10,
  SIGSEGV: 11, SIGUSR2: 12, SIGPIPE: 13, SIGALRM: 14, SIGTERM: 15, SIGSTKFLT: 16, SIGCHLD: 17, SIGCONT: 18, SIGSTOP: 19,
  SIGTSTP: 20, SIGTTIN: 21, SIGTTOU: 22, SIGURG: 23, SIGXCPU: 24, SIGXFSZ: 25, SIGVTALRM: 26, SIGPROF: 27, SIGWINCH: 28,
  SIGIO: 29, SIGPWR: 30, SIGSYS: 31,
};
const SIGNAL_NAMES = Object.fromEntries(Object.entries(SIGNALS).map(([k, v]) => [v, k])) as Record<number, string>;

/** A signal by name or number, as its name; `null` for signal 0 (a liveness check). */
export function normalizeSignal(signal: unknown, fallback = "SIGTERM"): string | null {
  if (signal === undefined || signal === null) return fallback;
  // Only the number: the string "0" is an unknown signal, as in Node and Bun.
  if (signal === 0) return null;
  if (typeof signal === "number") {
    const name = SIGNAL_NAMES[signal];
    if (name !== undefined) return name;
  } else if (typeof signal === "string") {
    const upper = signal.toUpperCase();
    const name = upper.startsWith("SIG") ? upper : `SIG${upper}`;
    if (SIGNALS[name] !== undefined) return name;
  }
  throw Object.assign(new TypeError(`Unknown signal: ${String(signal)}`), { code: "ERR_UNKNOWN_SIGNAL" });
}

/** The exit status of a process a signal ended (`143` for `SIGTERM`). */
export function signalStatus(signal: string): number {
  return 128 + (SIGNALS[signal] ?? 0);
}
