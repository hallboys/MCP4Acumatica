// Copyright 2026 Hall Boys, Inc.
// SPDX-License-Identifier: Apache-2.0

import { redactParamsForLog, scrubText } from "./redact.ts";

// On the sessionless path (src/mcp-2026.ts) console output reaches Logpush, so
// a deployment with a Logpush job stores these lines for good, next to the
// audit trail's own copy. Hence: records that are also audited carry an
// `entryId`, which the log viewer uses to show them once, and params and
// error texts (Acumatica can echo a filter in one) are scrubbed here too.

export interface HttpCallEntry {
  timestamp: string;
  tool: string;
  acumaticaUsername: string;
  params: Record<string, unknown>;
  endpoint: string;
  statusCode: number;
  durationMs: number;
  recordCount?: number;
}

/**
 * Log a single HTTP roundtrip to Acumatica. One tool invocation may
 * produce multiple of these (e.g. a retry after 401). Distinct from
 * `tool_invocation`, which is the MCP-level outcome as seen by the model.
 */
export function logHttpCall(entry: HttpCallEntry): void {
  console.log(JSON.stringify({
    level: "info",
    type: "acumatica_http_call",
    ...entry,
    params: redactParamsForLog(entry.params),
    endpoint: scrubText(entry.endpoint),
  }));
}

export function logError(tool: string, error: unknown): void {
  console.error(JSON.stringify({
    level: "error",
    type: "tool_error",
    timestamp: new Date().toISOString(),
    tool,
    error: scrubText(error instanceof Error ? error.message : String(error)),
  }));
}

export function logAuthEvent(
  eventType:
    | "login_success"
    | "login_denied"
    | "consent_accepted"
    | "callback_state_mismatch"
    | "login_restarted",
  username: string,
  details?: Record<string, unknown>
): void {
  console.log(JSON.stringify({
    level: "info",
    type: "auth_event",
    timestamp: new Date().toISOString(),
    eventType,
    username,
    ...details,
  }));
}

/**
 * Log a privileged action taken from the admin console. Emitted for anything
 * that reaches outside the console itself — notably the authenticated preflight
 * checks, which call Acumatica using a *user's* token, so the call also lands in
 * Acumatica's own audit trail under that user's name. Recording it here makes
 * the "why did my account query Acumatica?" question answerable.
 *
 * The admin handler runs on the Worker request path, where console.log IS
 * captured by Logpush (unlike DO traces — see writeLogsToR2), so no explicit
 * R2 write is needed.
 */
export function logAdminAction(
  action: string,
  details?: Record<string, unknown>
): void {
  console.log(JSON.stringify({
    level: "info",
    type: "admin_action",
    timestamp: new Date().toISOString(),
    action,
    ...details,
  }));
}

export function logRedaction(
  tool: string,
  acumaticaUsername: string,
  redactedFields: string[],
  client: object
): Record<string, unknown> {
  const record = {
    entryId: crypto.randomUUID(),
    level: "info",
    type: "field_redaction",
    timestamp: new Date().toISOString(),
    tool,
    acumaticaUsername,
    redactedFields,
    redactedCount: redactedFields.length,
    ...client,
  };
  console.log(JSON.stringify(record));
  return record;
}

export interface RateLimitEntry {
  timestamp: string;
  tool: string;
  acumaticaUsername: string;
  /** Which cap was hit. */
  limit: "concurrent" | "per_minute";
  /** The configured value of that cap at the time of the hit. */
  limitValue: number;
  retryAfterSeconds: number;
  /** ms spent queued for a concurrency slot before giving up (concurrent only). */
  waitedMs?: number;
}

/**
 * Log a rate-limit rejection. Emitted as its own event type (rather than being
 * folded into `tool_error`) so an operator can see throttling separately from
 * genuine Acumatica failures and tune the configurable caps against real data.
 *
 * Like `logMutation`, returns the record so the DO can also buffer it to R2 —
 * `console.log` alone only reaches `wrangler tail`, not the admin console.
 */
export function logRateLimit(entry: RateLimitEntry): Record<string, unknown> {
  const record = {
    entryId: crypto.randomUUID(),
    level: "warn",
    type: "rate_limit_hit",
    ...entry,
  };
  console.log(JSON.stringify(record));
  return record;
}

export interface MutationEntry {
  timestamp: string;
  tool: string;
  acumaticaUsername: string;
  entity: string;
  /** Key of the created/updated record (e.g. CustomerID), if available. */
  recordKey?: string;
  /**
   * Payload field names + (redacted) values that were sent to Acumatica.
   * Values have already been run through name-based redaction before logging
   * so sensitive fields (SSN, salary, etc.) do not appear in the audit trail.
   */
  fields: Record<string, unknown>;
  /** True when no write was sent to Acumatica. */
  dryRun: boolean;
  /**
   * preview: the client cannot ask a person, so nothing was written.
   * asked / approved / declined: what the person was asked and answered.
   * rejected: the approval was altered, expired, used before or not for this write.
   * written / failed: the request to Acumatica; see `reason`.
   */
  outcome: "preview" | "asked" | "approved" | "declined" | "rejected" | "written" | "failed";
  /** Links the entries of one approval. */
  approvalId?: string;
  /**
   * rejected: why (`record_not_read` also when the rate limit refused the call).
   * failed: `not_sent` (also: refused
   * with 401 because the login had ended), `refused` by Acumatica, or `unknown`
   * (the record may have been saved, e.g. when the connection broke).
   * written: `not_confirmed: <fields>` if the reply did not show those values.
   */
  reason?: string;
  // The calling client, so the live log line is as complete as the stored entry.
  protocolVersion?: string;
  clientName?: string;
  clientVersion?: string;
}

/**
 * Log one step of a write tool call. Emitted for every step (see `outcome`),
 * so every attempt is in the trail.
 * Field values are redacted by the caller before being passed here.
 *
 * `console.log` only reaches `wrangler tail`; Logpush does not capture DO
 * traces (that's why `writeLogsToR2` exists). So this returns the log record
 * it emitted, letting the DO also buffer it to R2 for the durable audit trail
 * / admin console — the same split used for `tool_invocation` in call-tool.ts.
 */
export function mutationRecord(entry: MutationEntry): Record<string, unknown> {
  return {
    entryId: crypto.randomUUID(),
    level: "info",
    type: "write_mutation",
    ...entry,
  };
}

/** The live log line for a record that is also stored in the audit trail. */
export function logMutation(record: Record<string, unknown>): void {
  console.log(JSON.stringify(record));
}

/**
 * Write structured log entries directly to R2 as NDJSON.
 * Used by the Durable Object to persist tool logs that Logpush
 * (Worker-level only) does not capture.
 *
 * Returns true on success (or no-op for missing bucket / empty batch),
 * false if the R2 put failed. Callers that buffer should re-enqueue on
 * false so entries aren't lost.
 */
export async function writeLogsToR2(
  bucket: R2Bucket | undefined,
  entries: Record<string, unknown>[]
): Promise<boolean> {
  if (!bucket || entries.length === 0) return true;
  try {
    const ndjson = entries.map((e) => JSON.stringify(e)).join("\n") + "\n";
    const now = new Date();
    const date = now.toISOString().split("T")[0];
    const ts = now.getTime();
    // Use the full UUID rather than an 8-char slice — two flushes in the
    // same millisecond across many DO instances can collide on a short
    // suffix and silently overwrite one of the log files.
    const rand = crypto.randomUUID();
    const key = `do-logs/${date}/${ts}-${rand}.ndjson`;
    await bucket.put(key, ndjson);
    return true;
  } catch (err) {
    console.error(JSON.stringify({
      level: "error",
      type: "log_persist_error",
      timestamp: new Date().toISOString(),
      error: err instanceof Error ? err.message : String(err),
    }));
    return false;
  }
}
