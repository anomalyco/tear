interface ClientSocket {
  readyState: number;
  onopen: (() => void) | null;
  close(): void;
}

export interface PingClient {
  connect(): void;
  close(): void;
  snapshot(): { opened: boolean; readyState: number };
}

export function createClient(serverUrl: string): PingClient {
  let socket: ClientSocket | null = null;
  let opened = false;
  return {
    connect() {
      const url = serverUrl.replace(/^http/, "ws") + "/ws";
      const created = new WebSocket(url) as unknown as ClientSocket;
      created.onopen = () => {
        opened = true;
      };
      socket = created;
    },
    close() {
      socket?.close();
    },
    snapshot() {
      return { opened, readyState: socket?.readyState ?? -1 };
    },
  };
}
