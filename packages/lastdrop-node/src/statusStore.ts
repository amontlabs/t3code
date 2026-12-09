/**
 * The fork's copy of each Claude account's latest reading, rate-limit block and sign-in state, in
 * `~/.t3/lastdrop/usage.json` (the standalone lastdrop's `usage.json` format). One server process writes it;
 * updates are serialized in process and written atomically.
 */
import * as NodePath from "node:path";

import { type AccountStatus, decodeStatusFile, encodeStatusFile } from "@t3tools/lastdrop-core";

import { readText, writeAtomic } from "./files.ts";

/** Serialize updates across instances pointing at the same file (monitor and router). */
const queuesByFile = new Map<string, Promise<unknown>>();

export class StatusStore {
  readonly file: string;
  private readonly fileKey: string;
  constructor(file: string) {
    this.file = file;
    this.fileKey = NodePath.resolve(file);
  }

  async read(): Promise<Record<string, AccountStatus>> {
    const text = await readText(this.file);
    if (text === undefined) return {};
    try {
      return decodeStatusFile(text);
    } catch {
      return {};
    }
  }

  /** Read, change and write, one change at a time per file. */
  update<T>(change: (statuses: Record<string, AccountStatus>) => T): Promise<T> {
    const previous = queuesByFile.get(this.fileKey) ?? Promise.resolve();
    const next = previous.then(async () => {
      const statuses = await this.read();
      const result = change(statuses);
      await writeAtomic(this.file, encodeStatusFile(statuses));
      return result;
    });
    const settled = next.catch(() => {});
    queuesByFile.set(this.fileKey, settled);
    void settled.then(() => {
      if (queuesByFile.get(this.fileKey) === settled) queuesByFile.delete(this.fileKey);
    });
    return next;
  }
}
