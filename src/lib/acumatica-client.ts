// Copyright 2026 Hall Boys, Inc.
// SPDX-License-Identifier: Apache-2.0

import type { AppEnv } from "../types/acumatica";
import { getAcumaticaTokenForUser } from "../auth/acumatica-oauth";
import { SLOT_HELD, withRateLimit } from "./rate-limiter";
import { logHttpCall, logError } from "./logger";
import { untilAborted } from "./answer-limits";
import { parseAcumaticaJson } from "./response-parse";
import { AcumaticaTargetError, acumaticaFetch, checkAcumaticaTarget } from "./acumatica-target";
export { wrapFields, unwrapFields } from "./field-transforms";

const ERROR_BODY_MAX_CHARS = 400;

/**
 * Prepare an Acumatica error body for inclusion in a user-facing error
 * message: normalize whitespace, then truncate to a fixed cap. Keeps the
 * response informative without relaying arbitrary instance-side content
 * back through the tool output channel.
 */
function trimForError(s: string): string {
  const collapsed = s.replace(/\s+/g, " ").trim();
  if (collapsed.length <= ERROR_BODY_MAX_CHARS) return collapsed;
  return collapsed.slice(0, ERROR_BODY_MAX_CHARS) + "… [truncated]";
}

/**
 * What an error reply to a write says went wrong, without the record it may
 * repeat: `message`, and any `error` beside a field (`{ value, error }`).
 */
function writeErrorReasons(body: string): string {
  const found: string[] = [];
  const walk = (node: unknown, path: string) => {
    if (node === null || typeof node !== "object") return;
    for (const [key, value] of Object.entries(node)) {
      const isReason = key === "error" || (path === "" && (key === "message" || key === "exceptionMessage"));
      if (isReason && typeof value === "string") found.push(path ? `${path}: ${value}` : value);
      else walk(value, path ? `${path}.${key}` : key);
    }
  };
  try {
    walk(JSON.parse(body), "");
  } catch {
    // Not JSON: nothing safe to quote.
  }
  return found.join("; ") || "Acumatica gave no reason.";
}

/**
 * Build a URL string from a base URL and a flat query map. Empty-string
 * values are skipped (matches the original `if (value) { ... }` guard, so
 * callers can use `query.foo = args.foo ?? ""` for optional params).
 */
function buildQueryUrl(base: string, query: Record<string, string>): string {
  const url = new URL(base);
  for (const [key, value] of Object.entries(query)) {
    if (value) url.searchParams.set(key, value);
  }
  return url.toString();
}

export class AcumaticaApiError extends Error {
  // Declared explicitly, not as constructor parameter properties, which
  // `node --test` cannot run (strip-only TypeScript).
  statusCode: number;
  body: string;

  constructor(statusCode: number, body: string, message: string) {
    super(message);
    this.name = "AcumaticaApiError";
    this.statusCode = statusCode;
    this.body = body;
  }
}

/**
 * Whether an error reply means "there is no such record". For an unknown key
 * Acumatica answers 500 with this one exception text, not always 404. Any
 * other 500 says nothing about the record.
 */
export function isRecordMissing(statusCode: number, body: string): boolean {
  if (statusCode === 404) return true;
  if (statusCode !== 500) return false;
  try {
    const reason: unknown = JSON.parse(body)?.exceptionMessage;
    return typeof reason === "string" && /^no entity satisfies the condition\.?$/i.test(reason.trim());
  } catch {
    return false;
  }
}

export class AcumaticaClient {
  private env: AppEnv;
  private acumaticaUsername: string;
  private baseUrl: string;

  constructor(env: AppEnv, acumaticaUsername: string) {
    this.env = env;
    this.acumaticaUsername = acumaticaUsername;
    const endpointName = env.ACUMATICA_ENDPOINT_NAME || "Default";
    this.baseUrl = `${env.ACUMATICA_URL}/entity/${endpointName}/${env.ACUMATICA_ENDPOINT_VERSION}`;
  }

  /**
   * Run an outbound Acumatica call under this user's rate limits. Limits come
   * from `AppEnv.rateLimits` (resolved once when the session starts); when a
   * platform adapter doesn't supply them, withRateLimit applies its built-in
   * defaults.
   */
  private async limited<T>(fn: () => Promise<T>): Promise<T> {
    // Host/tenant guard first: a refused configuration makes no Acumatica
    // call, takes no rate-limit slot and refreshes no token. doFetch/doWrite
    // check again, together with each request URL's host.
    checkAcumaticaTarget(this.env);
    return withRateLimit(this.env.callLimiter, this.acumaticaUsername, fn, this.env.rateLimits);
  }

  /**
   * `limited()` for reads. When the call ran out of time, the error of the cut-off
   * request is replaced by the signal's own: Workers rejects with a copy that has
   * lost its class. Not for writes, whose cut-off request may have been processed.
   */
  private async limitedRead<T>(fn: () => Promise<T>): Promise<T> {
    return this.limited(async () => {
      try {
        return await fn();
      } catch (error) {
        this.env.callSignal?.throwIfAborted();
        throw error;
      }
    });
  }

  /**
   * Run requests that belong together in one slot, so that none of them queues
   * between the others. Use only the client passed to `fn`: another one would
   * wait for a second slot. Counts as one call per minute.
   */
  async inOneSlot<T>(fn: (client: AcumaticaClient) => Promise<T>): Promise<T> {
    return this.limited(() =>
      fn(new AcumaticaClient({ ...this.env, callLimiter: SLOT_HELD }, this.acumaticaUsername))
    );
  }

  /**
   * Make a GET request to the Acumatica contract-based REST API.
   * Uses the per-user token for the authenticated MCP user.
   * Handles token acquisition, rate limiting, retry on 401, and audit logging.
   */
  async get<T>(
    path: string,
    toolName: string,
    params: Record<string, unknown> = {},
    query: Record<string, string> = {}
  ): Promise<T> {
    return this.limitedRead(async () => {
      const start = Date.now();
      const url = this.buildUrl(path, query);

      const response = await this.withToken((token) => this.doFetch(url, token));

      const durationMs = Date.now() - start;
      const endpoint = `GET ${path}`;

      logHttpCall({
        timestamp: new Date().toISOString(),
        tool: toolName,
        acumaticaUsername: this.acumaticaUsername,
        params,
        endpoint,
        statusCode: response.status,
        durationMs,
      });

      if (!response.ok) {
        const body = await response.text();
        const message = this.friendlyError(response.status, body, path);
        logError(toolName, message);
        throw new AcumaticaApiError(response.status, body, message);
      }

      const parsed = parseAcumaticaJson<T>(
        response.status,
        await response.text(),
        endpoint
      );
      if (!parsed.ok) {
        logError(toolName, parsed.message);
        throw new AcumaticaApiError(response.status, "", parsed.message);
      }
      return parsed.data;
    });
  }

  /**
   * Make a GET request to the Acumatica OData GI endpoint.
   * Uses /t/{COMPANY}/api/odata/gi/{path} instead of the contract-based REST path.
   * OAuth 2.0 Bearer tokens are supported per Acumatica documentation.
   * OData responses do NOT use {value: X} wrapping — do not run unwrapFields().
   */
  async getOData<T>(
    path: string,
    toolName: string,
    params: Record<string, unknown> = {},
    query: Record<string, string> = {}
  ): Promise<T> {
    return this.limitedRead(async () => {
      const start = Date.now();
      const odataBase = `${this.env.ACUMATICA_URL}/t/${this.env.ACUMATICA_TENANT}/api/odata/gi`;
      const separator = path ? "/" : "";
      const url = buildQueryUrl(`${odataBase}${separator}${path}`, query);

      const response = await this.withToken((token) => this.doFetch(url, token));

      const durationMs = Date.now() - start;
      const endpoint = `GET odata/gi${separator}${path}`;

      logHttpCall({
        timestamp: new Date().toISOString(),
        tool: toolName,
        acumaticaUsername: this.acumaticaUsername,
        params,
        endpoint,
        statusCode: response.status,
        durationMs,
      });

      if (!response.ok) {
        const body = await response.text();
        const message = this.friendlyError(response.status, body, `odata/gi${separator}${path}`);
        logError(toolName, message);
        throw new AcumaticaApiError(response.status, body, message);
      }

      const parsed = parseAcumaticaJson<T>(
        response.status,
        await response.text(),
        endpoint
      );
      if (!parsed.ok) {
        logError(toolName, parsed.message);
        throw new AcumaticaApiError(response.status, "", parsed.message);
      }
      return parsed.data;
    });
  }

  /**
   * Fetch the OData GI $metadata document as raw XML text.
   */
  async getODataMetadata(toolName: string): Promise<string> {
    return this.limitedRead(async () => {
      const start = Date.now();
      const url = `${this.env.ACUMATICA_URL}/t/${this.env.ACUMATICA_TENANT}/api/odata/gi/$metadata`;

      const response = await this.withToken((token) => this.doFetch(url, token));

      const durationMs = Date.now() - start;
      logHttpCall({
        timestamp: new Date().toISOString(),
        tool: toolName,
        acumaticaUsername: this.acumaticaUsername,
        params: {},
        endpoint: "GET odata/gi/$metadata",
        statusCode: response.status,
        durationMs,
      });

      if (!response.ok) {
        const body = await response.text();
        const message = this.friendlyError(response.status, body, "odata/gi/$metadata");
        logError(toolName, message);
        throw new AcumaticaApiError(response.status, body, message);
      }

      return response.text();
    });
  }

  /**
   * Make a PUT request to the Acumatica contract-based REST API.
   * Acumatica uses PUT as an upsert: if a key is present in the body the
   * record is updated, otherwise a new record is created and the system
   * assigns an auto-number key.
   *
   * The request body must already be wrapped in Acumatica's {value: X}
   * field format — use wrapFields() before calling this method.
   *
   * The 401-retry re-sends the body. This is safe even for keyless create
   * (auto-number) because a 401 means the request was rejected at auth before
   * any write occurred — so the retry cannot double-create a record. (A retry
   * would only be unsafe after a request that Acumatica had already processed,
   * which a 401 is not.)
   */
  async put<T>(
    path: string,
    toolName: string,
    requestBody: Record<string, unknown>,
    params: Record<string, unknown> = {},
    query: Record<string, string> = {},
    /** Removes sensitive values from an error text before it is logged or returned. */
    hide: (text: string) => string = (text) => text
  ): Promise<T> {
    return this.limited(async () => {
      const start = Date.now();
      const url = this.buildUrl(path, query);

      const response = await this.withToken((token) =>
        this.doWrite(toolName, url, token, "PUT", requestBody)
      );

      const durationMs = Date.now() - start;
      const endpoint = `PUT ${path}`;

      logHttpCall({
        timestamp: new Date().toISOString(),
        tool: toolName,
        acumaticaUsername: this.acumaticaUsername,
        params,
        endpoint,
        statusCode: response.status,
        durationMs,
      });

      if (!response.ok) {
        const errorBody = await this.sent(toolName, () => response.text());
        const message = [401, 403, 404, 429].includes(response.status)
          ? this.friendlyError(response.status, errorBody, path)
          : `${response.status >= 500 ? "Acumatica internal error" : "Validation error"}: ` +
            trimForError(hide(writeErrorReasons(errorBody)));
        logError(toolName, message);
        throw new AcumaticaApiError(response.status, errorBody, message);
      }

      const parsed = parseAcumaticaJson<T>(
        response.status,
        await this.sent(toolName, () => response.text()),
        endpoint,
        "write"
      );
      if (!parsed.ok) {
        logError(toolName, parsed.message);
        throw new AcumaticaApiError(response.status, "", parsed.message);
      }
      return parsed.data;
    });
  }

  /**
   * Send a request with the user's token. If time runs out before it is sent,
   * this throws `CallTimeoutError`, so a write counts as not sent. If Acumatica
   * answers 401, have the token refreshed and send once more; a login that cannot
   * be refreshed throws `ReauthRequiredError`, so the user is asked to sign in
   * again. Resending is safe for writes too, because a 401 is refused before
   * anything is processed.
   */
  private async withToken(send: (token: string) => Promise<Response>): Promise<Response> {
    const { callSignal } = this.env;
    const token = await untilAborted(callSignal, getAcumaticaTokenForUser(this.env, this.acumaticaUsername));
    const response = await send(token);
    if (response.status !== 401) return response;
    const refresh = getAcumaticaTokenForUser(this.env, this.acumaticaUsername, token);
    const fresh = await untilAborted(callSignal, refresh).catch(async (error) => {
      await response.body?.cancel();
      throw error;
    });
    if (fresh === token) return response;
    await response.body?.cancel();
    return send(fresh);
  }

  private buildUrl(path: string, query: Record<string, string>): string {
    return buildQueryUrl(`${this.baseUrl}/${path}`, query);
  }

  private async doFetch(url: string, token: string): Promise<Response> {
    return acumaticaFetch(this.env, url, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
      },
      signal: this.env.callSignal,
    });
  }

  /**
   * A connection that breaks, or runs out of time, during a write leaves its
   * result unknown. Reported as status 0, to tell it from an error raised before
   * anything was sent.
   */
  private async sent<T>(toolName: string, step: () => Promise<T>): Promise<T> {
    try {
      return await step();
    } catch (error) {
      if (error instanceof AcumaticaTargetError) throw error;
      logError(toolName, error);
      throw new AcumaticaApiError(
        0,
        "",
        this.env.callSignal?.aborted
          ? "Acumatica did not confirm the write in time."
          : "The connection to Acumatica broke during the write."
      );
    }
  }

  private async doWrite(
    toolName: string,
    url: string,
    token: string,
    method: "PUT" | "POST",
    body: unknown
  ): Promise<Response> {
    return this.sent(toolName, () => acumaticaFetch(this.env, url, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
      signal: this.env.callSignal,
    }));
  }

  private friendlyError(status: number, body: string, path: string): string {
    // Acumatica error responses sometimes echo the submitted query back,
    // which can include the caller's filter expression and any needles in
    // it (customer IDs, SSN-shaped strings, etc.). We surface just enough
    // of the response to be useful without piping arbitrary user-supplied
    // content back to the model through the error channel.
    const safe = (s: string) => trimForError(s);
    if (isRecordMissing(status, body)) status = 404;
    switch (status) {
      case 400: {
        try {
          const parsed = JSON.parse(body);
          const msg = parsed.message || parsed.exceptionMessage;
          return `Validation error: ${safe(msg || body)}`;
        } catch {
          return `Bad request: ${safe(body)}`;
        }
      }
      case 401:
        return "Authentication failed. The Acumatica token may be invalid or the API user lacks permissions.";
      case 403:
        return "Insufficient permissions. Check the API user's role configuration in Acumatica.";
      case 404:
        return `Record not found at ${path}. Verify the ID or reference number is correct.`;
      case 429:
        return "Acumatica rate limit exceeded. Please wait a moment and try again.";
      case 500: {
        try {
          const parsed = JSON.parse(body);
          const msg = parsed.message || parsed.exceptionMessage;
          return `Acumatica internal error: ${safe(msg || body)}`;
        } catch {
          return `Acumatica internal error: ${body ? safe(body) : "No details available. Check instance status."}`;
        }
      }
      default:
        return `Acumatica API error (${status}): ${safe(body)}`;
    }
  }
}

// wrapFields and unwrapFields are defined in ./field-transforms and re-exported
// from the top of this file via `export { wrapFields, unwrapFields } from "./field-transforms"`.
