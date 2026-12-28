import { WebSocketServer } from "ws";

interface ServerSocket {
  on(event: string, listener: () => void): void;
  ping(): void;
  close(): void;
}

let socket: ServerSocket | null = null;
let closed = false;
let pings = 0;
let pongs = 0;

const wss = new WebSocketServer({ port: 9000, path: "/ws" });
wss.on("connection", (s: ServerSocket) => {
  socket = s;
  closed = false;
  s.on("ping", () => {
    pings += 1;
  });
  s.on("pong", () => {
    pongs += 1;
  });
  s.on("close", () => {
    closed = true;
  });
});

export function ping(): void {
  socket?.ping();
}

export function close(): void {
  socket?.close();
}

export function snapshot(): { connected: boolean; pings: number; pongs: number } {
  return { connected: socket !== null && !closed, pings, pongs };
}
