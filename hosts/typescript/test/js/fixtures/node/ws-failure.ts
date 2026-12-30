/** Logs what an app can see of a global `WebSocket`'s `open`, `error` and `close` events. Runs on Node with tear and without. */
export function logFailure(what: string, socket: WebSocket, log: unknown[]): void {
  const errName = (fn: () => unknown): string | null => {
    try {
      fn();
      return null;
    } catch (e) {
      return (e as Error).name;
    }
  };
  const at = (ev: Event) => [ev.target === socket, ev.currentTarget === socket, ev.eventPhase];
  // Node shows only an event's first listener where it is, so the other sockets have no handlers.
  if (what === "lost") {
    for (const type of ["open", "error", "close"] as const) socket[`on${type}`] = (ev: Event) => log.push([what, `on${type}`, at(ev)]);
  }
  socket.addEventListener("open", (ev) => log.push([what, "open", at(ev)]));
  socket.addEventListener("error", (ev) => {
    const { message, filename, lineno, colno, error } = ev as ErrorEvent;
    const C = ev.constructor as new (...args: unknown[]) => ErrorEvent;
    const copy = new C("error", null);
    const coerced = new C("error", { lineno: "5", colno: Number.NaN });
    const messageGet = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(ev), "message")?.get;
    log.push([
      what,
      C.name,
      C.length,
      String(ev),
      typeof ErrorEvent === "undefined" ? "no global" : ev instanceof ErrorEvent,
      Object.keys(ev),
      "message" in ev,
      { message, filename, lineno, colno },
      {
        message: copy.message,
        filename: copy.filename,
        lineno: copy.lineno,
        colno: copy.colno,
        error: copy.error === undefined ? "undefined" : copy.error === null ? "null" : copy.error,
      },
      [coerced.lineno, coerced.colno],
      [
        errName(() => new C()),
        errName(() => new C("error", 42)),
        errName(() => messageGet?.call({})),
      ],
      [error instanceof TypeError, String(error), Object.getOwnPropertyNames(error)],
      socket.readyState,
      at(ev),
    ]);
  });
  socket.addEventListener("close", (ev) => log.push([what, ev.code, ev.reason, ev.wasClean, at(ev)]));
}
