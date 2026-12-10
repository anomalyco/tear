// The chat page: plain browser JavaScript, no tear imports. It follows the room over an
// EventSource, posts with fetch, shows a message as pending until the server confirms it, and
// flashes "sent" for a moment with setTimeout. Each post carries a random nonce (Math.random).
//
// A message reaches the page two ways, both carrying the id the server gave it: in the response to
// its own POST, and as the room's server-sent event. Planted bug "sse-duplicate": the POST response
// handler adds the message without checking whether its event already arrived, so when the event
// is delivered first the message shows twice.
(function () {
  const params = new URLSearchParams(location.search);
  const SERVER = params.get("server") || "http://server.tear.test";
  const BUG = params.get("bug");

  const log = document.getElementById("log");
  const status = document.getElementById("status");
  const text = document.getElementById("text");
  const flash = document.getElementById("flash");

  /** Confirmed messages, in arrival order, and posts still pending, by nonce. */
  const shown = [];
  const pending = new Map();
  let flashTimer = null;

  function render() {
    log.textContent = "";
    const rows = [...shown].sort((a, b) => a.id - b.id);
    for (const m of rows) {
      const li = document.createElement("li");
      li.dataset.id = String(m.id);
      const id = document.createElement("span");
      id.className = "id";
      id.textContent = "#" + m.id;
      li.append(id, document.createTextNode(m.text));
      log.append(li);
    }
    for (const p of pending.values()) {
      const li = document.createElement("li");
      li.className = "pending";
      li.textContent = p.text;
      log.append(li);
    }
  }

  function add(m) {
    if (shown.some((s) => s.id === m.id)) return;
    shown.push(m);
  }

  const events = new EventSource(SERVER + "/events");
  events.onopen = () => {
    status.dataset.connected = "true";
    status.textContent = "connected";
  };
  events.onerror = () => {
    status.dataset.connected = "false";
    status.textContent = "reconnecting…";
  };
  events.onmessage = (e) => {
    const m = JSON.parse(e.data);
    pending.delete(m.nonce);
    add(m);
    render();
  };

  async function send(value) {
    const nonce = Math.random().toString(36).slice(2, 10);
    pending.set(nonce, { text: value });
    render();
    const res = await fetch(SERVER + "/messages", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: value, nonce }),
    });
    const m = await res.json();
    pending.delete(nonce);
    if (BUG === "sse-duplicate") shown.push(m);
    else add(m);
    render();
    flash.textContent = "sent ✓";
    clearTimeout(flashTimer);
    flashTimer = setTimeout(() => {
      flash.textContent = "";
    }, 800);
  }

  document.getElementById("composer").addEventListener("submit", (e) => {
    e.preventDefault();
    const value = text.value.trim();
    if (value === "") return;
    text.value = "";
    void send(value);
  });
})();
