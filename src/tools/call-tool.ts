// Copyright 2026 Hall Boys, Inc.
// SPDX-License-Identifier: Apache-2.0
//
// Imports use explicit `.ts` specifiers so this file can be unit-tested
// (see allowImportingTsExtensions in tsconfig.json).

import type { AppEnv } from "../types/acumatica";
import type { ToolDefinition } from "./tool-catalog";
import { ReauthRequiredError } from "../auth/acumatica-oauth.ts";
import { AnswerTooLargeError, CallTimeoutError, MAX_ANSWER_CHARS, MAX_CALL_MS, answerLimitEnvelope, untilAborted } from "../lib/answer-limits.ts";
import { logError, logRateLimit, logRedaction } from "../lib/logger.ts";
import { RateLimitError, rateLimitEnvelope } from "../lib/rate-limiter.ts";
import { ApprovalRequest, type ApprovalChannel } from "./write-approval.ts";
import { redactFields, redactParamsForLog, scrubText } from "../lib/redact.ts";

/** Who is calling, and how this way of serving handles logging and re-auth. */
export interface ToolSession {
  env: AppEnv;
  /** Acumatica username of the caller. */
  username: string;
  /**
   * Admin-configured redaction settings. Required, so a caller that has not
   * loaded them must say so with `undefined` instead of silently losing them.
   */
  redactPatterns: string | undefined;
  redactSkip: string | undefined;
  client: ToolClient;
  /** Set only when this client can ask a person to approve a write. */
  approval?: ApprovalChannel;
  /** Store audit entries durably. Must not throw. */
  recordAudit: (entries: Record<string, unknown>[]) => Promise<void>;
  /** The caller's Acumatica login is dead: make their client sign in again. */
  onReauthRequired: () => Promise<void>;
}

/** The calling MCP client, as it described itself. For the audit trail only. */
export interface ToolClient {
  protocolVersion?: string;
  clientName?: string;
  clientVersion?: string;
}

/** Pick loggable client details out of untrusted values. */
export function describeClient(protocolVersion: unknown, info: unknown): ToolClient {
  const text = (value: unknown) => (typeof value === "string" && value ? value.slice(0, 100) : undefined);
  const { name, version } = (info ?? {}) as { name?: unknown; version?: unknown };
  return { protocolVersion: text(protocolVersion), clientName: text(name), clientVersion: text(version) };
}

export type ToolCallResult = {
  content: Array<{ type: "text"; text: string }>;
  /** Ask the person this instead of sending `content`. Only with `session.approval`. */
  approvalRequest?: ApprovalRequest;
};

/** Shows which clients still use which protocol version. */
function withClient(entries: Record<string, unknown>[], client: ToolClient): Record<string, unknown>[] {
  return entries.map((entry) => ({ ...entry, ...client }));
}

/**
 * Run one tool call: redact sensitive fields, write the audit trail, and turn
 * known errors into MCP text content. Every tool call must go through here.
 */
export async function executeTool(
  tool: Pick<ToolDefinition, "name" | "run" | "isWriter" | "auditParams" | "skipRedaction">,
  args: Record<string, unknown>,
  session: ToolSession
): Promise<ToolCallResult> {
  const start = Date.now();
  const { env, username } = session;
  const entries: Record<string, unknown>[] = [];
  // Entries supplied by the tool itself (e.g. write_mutation from runWriter),
  // so they land in the durable trail and not just `wrangler tail`.
  const toolEntries: Record<string, unknown>[] = [];
  // Scrub any SSN/card-shaped needles the model passed inside filter
  // expressions or other string params. These go into the long-term
  // audit log; the name-based redactor doesn't help here because the
  // param *keys* (filterExpression, topN, etc.) are not PII.
  const params = redactParamsForLog(tool.auditParams ? tool.auditParams(args) : args);

  const timeLimit = new AbortController();
  const timer = setTimeout(() => timeLimit.abort(new CallTimeoutError()), MAX_CALL_MS);

  try {
    const running = tool.run(args, {
      env: { ...env, callSignal: timeLimit.signal },
      username,
      audit: (entry) => { toolEntries.push(entry); },
      client: session.client,
      approval: session.approval,
    });
    // A write must report itself how far it got; AcumaticaClient stops it in time.
    const result = await (tool.isWriter ? running : untilAborted(timeLimit.signal, running));
    // Not redacted: the person has to see exactly what they approve. The tool
    // already redacted the values it read from Acumatica.
    const approvalRequest = result instanceof ApprovalRequest ? result : undefined;

    // Apply sensitive field redaction (uses KV config with env var fallback)
    const { data, redactedFields: redacted } = tool.skipRedaction || approvalRequest
      ? { data: approvalRequest ? { waitingFor: "approval by the user" } : result, redactedFields: [] as string[] }
      : redactFields(result, session.redactPatterns, session.redactSkip);

    if (redacted.length > 0) {
      entries.push(logRedaction(tool.name, username, redacted, session.client));
    }

    const text = JSON.stringify(data, null, 2);
    if (text.length > MAX_ANSWER_CHARS) throw new AnswerTooLargeError(text.length);

    // Log successful tool invocation. Per-HTTP-call logs are emitted
    // separately by AcumaticaClient as `acumatica_http_call`; this is
    // the MCP-level outcome as seen by the model.
    const invocationEntry = {
      entryId: crypto.randomUUID(),
      level: "info",
      type: "tool_invocation",
      timestamp: new Date().toISOString(),
      tool: tool.name,
      acumaticaUsername: username,
      params,
      status: "success",
      durationMs: Date.now() - start,
      ...session.client,
    };
    console.log(JSON.stringify(invocationEntry));
    entries.push(invocationEntry, ...toolEntries);
    await session.recordAudit(withClient(entries, session.client));

    const content: ToolCallResult["content"] = [
      { type: "text", text },
    ];
    if (redacted.length > 0) {
      content.push({
        type: "text",
        text: `[Note: ${redacted.length} sensitive field(s) were automatically redacted. Verify critical data directly in Acumatica.]`,
      });
    }
    return approvalRequest ? { content, approvalRequest } : { content };
  } catch (error) {
    const message = error instanceof Error ? error.message : "An unexpected error occurred.";

    // Log failed tool invocation
    logError(tool.name, error);
    entries.push({
      level: "error",
      type: "tool_invocation",
      timestamp: new Date().toISOString(),
      tool: tool.name,
      acumaticaUsername: username,
      params,
      status: "error",
      durationMs: Date.now() - start,
      error: scrubText(message),
    });

    // Rate-limit rejections get their own durable entry so the admin console
    // can answer "are the limits too tight?" — without this they're
    // indistinguishable from Acumatica failures in the tool_error stream,
    // and there'd be no data to tune the (now configurable) caps against.
    if (error instanceof RateLimitError) {
      entries.push(
        logRateLimit({
          timestamp: new Date().toISOString(),
          tool: tool.name,
          acumaticaUsername: username,
          limit: error.limit,
          limitValue: error.limitValue,
          retryAfterSeconds: error.retryAfterSeconds,
          waitedMs: error.waitedMs,
          ...session.client,
        })
      );
    }

    // Entries the tool added before it failed (e.g. a failed write).
    entries.push(...toolEntries);
    await session.recordAudit(withClient(entries, session.client));

    // Hard auth failure: revoke the MCP grant so the next request 401s and
    // the client re-runs OAuth automatically instead of the user manually
    // disconnecting/reconnecting. This turn still returns the error text;
    // Claude typically retries, at which point the re-auth kicks in.
    if (error instanceof ReauthRequiredError) {
      await session.onReauthRequired();
    }

    // A rate-limit rejection is a server-side guardrail, not a failed query.
    // Return a structured envelope (retryAfterSeconds + explicit "don't
    // reword, don't switch tools, don't loop" guidance) rather than a bare
    // error string, which the model tends to answer by retrying instantly or
    // by trying a different tool. Same pattern as the truncation envelope.
    const text =
      error instanceof RateLimitError
        ? JSON.stringify(rateLimitEnvelope(error), null, 2)
        : error instanceof AnswerTooLargeError || error instanceof CallTimeoutError
          ? JSON.stringify(answerLimitEnvelope(error, tool.isWriter), null, 2)
          : `Error: ${message}`;
    return { content: [{ type: "text", text }] };
  } finally {
    clearTimeout(timer);
    // Requests the tool left behind would otherwise keep their rate-limit slots.
    timeLimit.abort();
  }
}
