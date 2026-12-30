/** Logs what an app can see of a global `WebSocket`'s `open`, `error` and `close` events. Runs on Node with tear and without. */
export function logFailure(what: string, socket: WebSocket, log: unknown[]): void {
  socket.addEventListener("open", () => log.push([what, "open"]));
  socket.addEventListener("error", (ev) => {
    const { message, filename, lineno, colno, error } = ev as ErrorEvent;
    const copy = new (ev.constructor as new (t: string) => ErrorEvent)("error");
    const messageGet = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(ev), "message")?.get;
    let badReceiver = false;
    try {
      messageGet?.call({});
    } catch (e) {
      badReceiver = e instanceof TypeError;
    }
    log.push([
      what,
      ev.constructor.name,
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
      badReceiver,
      [error instanceof TypeError, String(error), Object.getOwnPropertyNames(error)],
      socket.readyState,
    ]);
  });
  socket.addEventListener("close", (ev) => log.push([what, ev.code, ev.reason, ev.wasClean]));
}
