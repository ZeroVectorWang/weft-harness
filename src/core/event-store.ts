import { appendFile, mkdir, readFile } from "node:fs/promises";
import path from "node:path";

export interface StoredEvent {
  seq: number;
  at: string;
  runId: string;
  type: string;
  data: Record<string, unknown>;
}

export class EventStore {
  private seq = 0;
  readonly file: string;

  constructor(readonly runId: string, readonly dir: string) {
    this.file = path.join(dir, "events.jsonl");
  }

  async init(): Promise<void> {
    await mkdir(this.dir, { recursive: true });
  }

  async append(type: string, data: Record<string, unknown> = {}): Promise<StoredEvent> {
    this.seq += 1;
    const event: StoredEvent = {
      seq: this.seq,
      at: new Date().toISOString(),
      runId: this.runId,
      type,
      data,
    };
    await appendFile(this.file, `${JSON.stringify(event)}\n`, "utf8");
    return event;
  }

  static async readAll(file: string): Promise<StoredEvent[]> {
    try {
      const text = await readFile(file, "utf8");
      return text
        .split(/\r?\n/)
        .filter(Boolean)
        .map((line) => JSON.parse(line) as StoredEvent);
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  }
}
