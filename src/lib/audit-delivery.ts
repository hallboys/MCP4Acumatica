// Copyright 2026 Hall Boys, Inc.
// SPDX-License-Identifier: Apache-2.0
//
// Decides where a tool call's audit entries go. Free of runtime imports so it
// can be unit-tested.

type Entries = Record<string, unknown>[];
export type AuditSink = (entries: Entries) => Promise<void>;

/**
 * How long a tool call waits for the AuditLog object. The runtime can spend
 * about 10 s retrying an unreachable object, and by then a write may already
 * be committed in Acumatica: a client that gives up waiting could repeat it.
 */
export const PRIMARY_TIMEOUT_MS = 2_500;

function report(type: string, err: unknown, extra: Record<string, unknown> = {}): void {
  console.error(JSON.stringify({
    level: "error",
    type,
    timestamp: new Date().toISOString(),
    error: err instanceof Error ? err.message : String(err),
    ...extra,
  }));
}

/**
 * Store entries through `primary`, or `fallback` if that is absent, fails or
 * takes too long. Never throws: a logging failure must not turn a completed
 * tool call into an error. The return value says where the entries went, for
 * callers that need to know they were saved.
 *
 * Every entry gets an `entryId` first. A primary that saved the entries but
 * replied too late leaves two copies, and the id is what identifies them.
 */
export async function deliverAuditEntries(
  entries: Entries,
  primary: AuditSink | undefined,
  fallback: AuditSink,
  timeoutMs: number = PRIMARY_TIMEOUT_MS
): Promise<"primary" | "fallback" | "failed"> {
  if (entries.length === 0) return "primary";
  const identified = entries.map((entry) => ({ entryId: crypto.randomUUID(), ...entry }));

  if (primary) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`no reply within ${timeoutMs} ms`)), timeoutMs);
      });
      await Promise.race([primary(identified), timeout]);
      return "primary";
    } catch (err) {
      report("audit_log_unavailable", err);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  try {
    await fallback(identified);
    return "fallback";
  } catch (err) {
    // Last resort: the live log is the only place left to record them.
    report("audit_entries_not_stored", err, { entries: identified });
    return "failed";
  }
}
