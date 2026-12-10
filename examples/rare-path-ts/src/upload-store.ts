/**
 * The app: an upload store. Its writes go through an asynchronous "disk", so driving it needs
 * the event loop: the host awaits each operation in its process while tear waits for the reply.
 */

export interface Status {
  committed: number;
  chunks: number;
}

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

export class UploadStore {
  private open: string[] | undefined;
  private committed: string[][] = [];
  private notes: string[] = [];

  /** With `buggy`, aborting an upload with chunks also drops the last committed one. */
  constructor(private readonly buggy: boolean) {}

  begin(): void {
    this.open = [];
  }

  chunk(bytes: string): void {
    this.open?.push(bytes);
  }

  async commit(): Promise<void> {
    if (this.open) {
      const upload = this.open;
      this.open = undefined;
      await flush();
      this.committed.push(upload);
    }
  }

  async abort(): Promise<void> {
    const hadChunks = (this.open?.length ?? 0) > 0;
    this.open = undefined;
    // Planted bug: cleaning up an aborted upload also drops the last committed one.
    if (this.buggy && hadChunks) {
      await flush();
      this.committed.pop();
    }
  }

  note(text: string): void {
    this.notes.push(text);
  }

  isOpen(): boolean {
    return this.open !== undefined;
  }

  status(): Status {
    return { committed: this.committed.length, chunks: this.open?.length ?? 0 };
  }
}
