/**
 * A stand-in for a tracer's preload: it runs before the host app's own module, and leaves a
 * marker the app can see, so a test can tell whether the child Bun ever loaded it.
 */
process.env["TEAR_PRELOAD_MARKER"] = "tear-preload-ran";
