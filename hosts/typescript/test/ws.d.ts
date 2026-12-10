import type { EventEmitter } from "node:events";

export declare class WebSocket extends EventEmitter {
  constructor(address: string | URL, protocols?: string | string[], options?: Record<string, unknown>);
  send(data: unknown): void;
  close(code?: number, data?: string | Buffer): void;
}

export declare class WebSocketServer extends EventEmitter {
  constructor(options?: Record<string, unknown>);
  close(cb?: (err?: Error) => void): void;
}

export default WebSocket;
