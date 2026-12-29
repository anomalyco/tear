import type { EventEmitter } from "node:events";

export declare class WebSocket extends EventEmitter {
  constructor(address: string | URL, protocols?: string | string[], options?: Record<string, unknown>);
  readonly readyState: number;
  send(data: unknown, cb?: (err?: Error) => void): void;
  send(data: unknown, options: Record<string, unknown>, cb?: (err?: Error) => void): void;
  ping(data?: unknown, mask?: boolean, cb?: (err?: Error) => void): void;
  pong(data?: unknown, mask?: boolean, cb?: (err?: Error) => void): void;
  close(code?: number, data?: string | Buffer): void;
  terminate(): void;
}

export declare class WebSocketServer extends EventEmitter {
  constructor(options?: Record<string, unknown>);
  close(cb?: (err?: Error) => void): void;
}

export default WebSocket;
