// Copyright 2026 Hall Boys, Inc.
// SPDX-License-Identifier: Apache-2.0
//
// Durable buffer for audit entries on their way to R2. Platform-neutral and
// free of runtime imports so it can be unit-tested; the AuditLog Durable
// Object (src/audit-log.ts) supplies the storage, the alarm and the bucket.
//
// Guarantees:
// - append() resolves only after the entries are in durable storage.
// - An entry is deleted only after the R2 write that contains it succeeded.
// - A repeated flush of the same entries reuses the same R2 key, so a crash
//   between the write and the delete overwrites the file, not duplicates it.

/** The subset of DurableObjectStorage this module uses. */
export interface AuditStorage {
  get<T>(key: string): Promise<T | undefined>;
  put(entries: Record<string, unknown>): Promise<void>;
  delete(keys: string[]): Promise<number>;
  list<T>(options: { prefix: string; limit: number }): Promise<Map<string, T>>;
  getAlarm(): Promise<number | null>;
  setAlarm(scheduledTime: number): Promise<void>;
}

/** Writes one NDJSON file. Must reject if the write did not succeed. */
export type AuditFileWriter = (key: string, body: string) => Promise<void>;

interface StoredEntry {
  /** Append time (ms); decides which day's folder the entry is filed under. */
  at: number;
  /** The entry, already serialized. */
  line: string;
}

export const FLUSH_DELAY_MS = 15_000;
export const RETRY_DELAY_MS = 30_000;
export const MAX_ENTRIES_PER_FILE = 100;
/**
 * Longest serialized entry kept whole. Bounds both the stored value and, with
 * MAX_ENTRIES_PER_FILE, the memory one flush needs. Well above a write tool's
 * payload limit (8,000 characters), so a mutation record is never cut.
 */
export const MAX_ENTRY_CHARS = 32_000;

const ENTRY_PREFIX = "entry:";
const SEQ_KEY = "next_seq";
const USED_PREFIX = "used:";
/** How long a used approval id is remembered; must exceed an approval's lifetime (5 minutes). */
export const USED_ID_TTL_MS = 60 * 60_000;
/** Durable Object storage accepts at most 128 keys per put/delete call. */
const MAX_KEYS_PER_CALL = 128;

function entryKey(seq: number): string {
  // Zero-padded so storage's lexicographic order is append order.
  return ENTRY_PREFIX + String(seq).padStart(15, "0");
}

function utcDate(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/** `[12].Contact.SSN` → `Contact.SSN`: which fields, without one item per row. */
function distinctFields(paths: unknown[]): string[] {
  return [...new Set(paths.map((p) => String(p).replace(/\[\d+\]\.?/g, "")))];
}

/**
 * Serialize an entry, shortening one that is too large: first the redaction
 * list is reduced to distinct field names, then arguments are dropped.
 */
export function serializeEntry(entry: Record<string, unknown>): string {
  const line = JSON.stringify(entry);
  if (line.length <= MAX_ENTRY_CHARS) return line;
  const slim: Record<string, unknown> = { ...entry, truncated: true, originalChars: line.length };
  if (Array.isArray(slim.redactedFields)) {
    slim.redactedFields = distinctFields(slim.redactedFields);
    const distinctLine = JSON.stringify(slim);
    if (distinctLine.length <= MAX_ENTRY_CHARS) return distinctLine;
  }
  for (const key of ["params", "fields"]) {
    if (key in slim) slim[key] = "[omitted: entry too large]";
  }
  const slimLine = JSON.stringify(slim);
  if (slimLine.length <= MAX_ENTRY_CHARS) return slimLine;
  // Something else is oversized; keep only the short fields that identify the call.
  const minimal: Record<string, unknown> = { truncated: true, originalChars: line.length };
  for (const [key, value] of Object.entries(entry)) {
    if (typeof value === "number" || typeof value === "boolean") minimal[key] = value;
    else if (typeof value === "string") minimal[key] = value.slice(0, 1_000);
  }
  return JSON.stringify(minimal);
}

export class AuditBuffer {
  private readonly storage: AuditStorage;
  private readonly writeFile: AuditFileWriter;
  /** Makes file names unique across buffers; the Durable Object's id. */
  private readonly id: string;
  private readonly now: () => number;
  /** Ids that appendOnce() is storing right now. */
  private readonly settling = new Set<string>();

  constructor(
    storage: AuditStorage,
    writeFile: AuditFileWriter,
    id: string,
    now: () => number = Date.now
  ) {
    this.storage = storage;
    this.writeFile = writeFile;
    this.id = id;
    this.now = now;
  }

  /**
   * Store entries durably and make sure a flush is scheduled.
   *
   * Reading the sequence and then writing is safe without a lock: a Durable
   * Object delivers no other event while it waits on its own storage.
   */
  async append(entries: Record<string, unknown>[]): Promise<void> {
    if (entries.length === 0) return;
    const at = this.now();
    let seq = (await this.storage.get<number>(SEQ_KEY)) ?? 0;
    // One key per call is reserved for the sequence, so entries and the
    // sequence that covers them are always saved together.
    for (let i = 0; i < entries.length; i += MAX_KEYS_PER_CALL - 1) {
      const rows: Record<string, unknown> = {};
      for (const entry of entries.slice(i, i + MAX_KEYS_PER_CALL - 1)) {
        rows[entryKey(seq++)] = { at, line: serializeEntry(entry) } satisfies StoredEntry;
      }
      rows[SEQ_KEY] = seq;
      await this.storage.put(rows);
    }
    if ((await this.storage.getAlarm()) === null) {
      await this.storage.setAlarm(at + FLUSH_DELAY_MS);
    }
  }

  /**
   * Store entries once per id: true the first time, false (and nothing stored)
   * if the id was used before. The id is marked first, so if storing the
   * entries fails the id stays used and the caller must not go ahead.
   *
   * Two calls with the same id cannot both get true: the second is turned away
   * while the first is still running, and by the stored mark after that.
   */
  async appendOnce(id: string, entries: Record<string, unknown>[]): Promise<boolean> {
    if (this.settling.has(id)) return false;
    this.settling.add(id);
    try {
      const key = USED_PREFIX + id;
      if ((await this.storage.get(key)) !== undefined) return false;
      await this.storage.put({ [key]: this.now() });
      await this.append(entries);
    } finally {
      this.settling.delete(id);
    }
    await this.forgetOldIds().catch((err) => {
      // Everything is stored; the next call cleans up.
      console.error(JSON.stringify({ level: "error", type: "used_id_cleanup_failed", error: String(err) }));
    });
    return true;
  }

  private async forgetOldIds(): Promise<void> {
    const used = await this.storage.list<number>({ prefix: USED_PREFIX, limit: MAX_KEYS_PER_CALL });
    const expired = [...used].filter(([, at]) => at < this.now() - USED_ID_TTL_MS).map(([k]) => k);
    if (expired.length > 0) await this.storage.delete(expired);
  }

  /**
   * Write everything pending. Called from the alarm.
   *
   * Never throws for a failed write: the runtime retries a throwing alarm only
   * six times, after which entries would wait for the user's next tool call.
   * Re-arming keeps trying for as long as an outage lasts.
   */
  async flush(): Promise<void> {
    try {
      for (;;) {
        const pending = await this.storage.list<StoredEntry>({
          prefix: ENTRY_PREFIX,
          limit: MAX_ENTRIES_PER_FILE,
        });
        const rows = [...pending];
        if (rows.length === 0) return;

        // One file per UTC day: the log viewer finds files by date folder.
        const [firstKey, first] = rows[0];
        const date = utcDate(first.at);
        const end = rows.findIndex(([, row]) => utcDate(row.at) !== date);
        const batch = end === -1 ? rows : rows.slice(0, end);

        const file = `do-logs/${date}/${first.at}-${this.id}-${firstKey.slice(ENTRY_PREFIX.length)}.ndjson`;
        await this.writeFile(file, batch.map(([, row]) => row.line).join("\n") + "\n");

        const keys = batch.map(([key]) => key);
        for (let i = 0; i < keys.length; i += MAX_KEYS_PER_CALL) {
          await this.storage.delete(keys.slice(i, i + MAX_KEYS_PER_CALL));
        }
      }
    } catch (err) {
      console.error(JSON.stringify({
        level: "error",
        type: "log_persist_error",
        timestamp: new Date(this.now()).toISOString(),
        error: err instanceof Error ? err.message : String(err),
      }));
      await this.storage.setAlarm(this.now() + RETRY_DELAY_MS);
    }
  }
}
