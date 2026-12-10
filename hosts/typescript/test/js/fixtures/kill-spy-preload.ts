// Loaded before tear's preloads, so tear's raw `process.kill` is this: it records the call on
// stderr and never signals anything.
process.kill = ((pid: number, signal?: string | number) => {
  process.stderr.write(`os kill ${pid} ${String(signal)}\n`);
  return true;
}) as typeof process.kill;
