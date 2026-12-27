// Copyright 2026 Hall Boys, Inc.
// SPDX-License-Identifier: Apache-2.0

import { OAuthProvider, getOAuthApi } from "@cloudflare/workers-oauth-provider";
import { McpAgent } from "agents/mcp";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Env, AppEnv, AuthProps } from "./types/acumatica";
import { availableTools } from "./tools/tool-catalog";
import { executeTool, type ToolSession } from "./tools/call-tool";
import { registerTools } from "./tools/register-tools";
import { writesEnabled } from "./tools/tool-annotations";
import { writeLogsToR2 } from "./lib/logger";
import { deliverAuditEntries } from "./lib/audit-delivery";
import { getConfig } from "./lib/config";
import { buildAppEnv } from "./platform/cloudflare-app-env";
import { AcumaticaAuthHandler } from "./auth/acumatica-auth-handler";

// Re-exported so the Cloudflare runtime can find the DO classes named in
// wrangler.jsonc's durable_objects bindings / migrations.
export { TokenManager } from "./token-manager";
export { AuditLog } from "./audit-log";

export class AcumaticaMcpServer extends McpAgent<Env, Record<string, unknown>, AuthProps> {
  server = new McpServer({
    name: "mcp4acumatica",
    version: "0.57.1",
  });

  // agents 0.21.0 types `props` as optional (`props?: Props`), but on this
  // server every /mcp request passes OAuthProvider bearer validation first,
  // which injects the auth props before the DO ever runs a tool. Re-narrow
  // to the 0.0.98-era non-optional type; `declare` emits no field, so the
  // base class keeps ownership of the actual value.
  declare props: AuthProps;

  private redactPatterns?: string;
  private redactSkip?: string;
  // Constructed in init(); never mutate `this.env` (which the CF runtime
  // hands us) because that object is shared across the isolate.
  private appEnv!: AppEnv;

  // ── Session log buffer (fallback) ──────────────────────────────
  // Audit entries normally go to the per-user AuditLog object (see
  // bufferLogs). This buffer takes over when that object is not configured
  // or cannot be reached, and still drains entries saved by older versions.
  //
  // Buffer entries and flush to R2 when the buffer hits a size
  // threshold OR a scheduled flush fires. The buffer is persisted to
  // `ctx.storage` on every append, so eviction between the tool call
  // and the scheduled flush can't drop the batch — the schedule runs
  // on a fresh DO instance with empty memory and hydrates the buffer
  // from storage before flushing.
  //
  // Scheduling goes through the Agent `schedule()` API, NOT a raw
  // `ctx.storage.setAlarm()` + `alarm()` override: since agents 0.21.0
  // the base Agent owns the DO's single alarm slot (its scheduler
  // re-arms and even deletes the alarm as it sees fit), so a raw
  // setAlarm would be silently cancelled and an alarm() override would
  // shadow the base dispatcher.
  private logBuffer: Record<string, unknown>[] = [];
  private bufferHydrated = false;
  private flushScheduled = false;
  private flushing = false;
  private static readonly LOG_FLUSH_THRESHOLD = 25;  // entries
  private static readonly LOG_FLUSH_DELAY_MS = 15_000;
  private static readonly LOG_RETRY_DELAY_MS = 30_000;
  private static readonly LOG_BUFFER_KEY = "log_buffer";

  async init() {
    this.appEnv = await buildAppEnv(this.env);

    // Read runtime config from KV with env var fallback
    this.redactPatterns = await getConfig(this.appEnv.store, "redact_patterns", this.appEnv.REDACT_PATTERNS);
    this.redactSkip = await getConfig(this.appEnv.store, "redact_skip", this.appEnv.REDACT_SKIP);

    // Like the settings above, a change applies on the next DO instance.
    const writes = writesEnabled(
      await getConfig(this.appEnv.store, "writes_enabled", this.appEnv.ACUMATICA_WRITES_ENABLED)
    );
    registerTools(this.server, await availableTools(this.appEnv), {
      writesEnabled: writes,
      run: (tool, args) => executeTool(tool, args, this.toolSession()),
    });
  }

  /** The caller and this session's logging and re-auth, for executeTool(). */
  private toolSession(): ToolSession {
    return {
      env: this.appEnv,
      username: this.props.acumaticaUsername,
      redactPatterns: this.redactPatterns,
      redactSkip: this.redactSkip,
      recordAudit: (entries) => this.bufferLogs(entries),
      onReauthRequired: () => this.revokeUserGrantsForReauth(),
    };
  }

  /**
   * Hydrate the in-memory buffer from persistent storage. Runs once per
   * DO instance lifetime. This is the piece that lets the scheduled
   * flush survive DO eviction: when the runtime spins up a fresh
   * instance to run the schedule callback, `this.logBuffer` starts
   * empty, and without hydration the flush would be a no-op.
   */
  private async hydrateBuffer(): Promise<void> {
    if (this.bufferHydrated) return;
    const persisted = await this.ctx.storage.get<Record<string, unknown>[]>(
      AcumaticaMcpServer.LOG_BUFFER_KEY
    );
    if (persisted && persisted.length > 0) {
      // Persisted entries are older than anything already pushed in this
      // instance — keep them first so R2 files stay chronologically ordered.
      this.logBuffer = [...persisted, ...this.logBuffer];
    }
    this.bufferHydrated = true;
  }

  /** Mirror the in-memory buffer to DO storage (or clear it when empty). */
  private async persistBuffer(): Promise<void> {
    if (this.logBuffer.length === 0) {
      await this.ctx.storage.delete(AcumaticaMcpServer.LOG_BUFFER_KEY);
    } else {
      await this.ctx.storage.put(AcumaticaMcpServer.LOG_BUFFER_KEY, this.logBuffer);
    }
  }

  /**
   * Flush buffered log entries to R2. Serialized via `flushing` so the
   * threshold path and scheduled path can't race. On R2 failure the
   * snapshot is re-enqueued at the head of the buffer and a retry
   * flush is scheduled — previously this silently dropped the batch.
   */
  private async flushLogs(): Promise<void> {
    if (this.flushing) return;
    this.flushing = true;
    try {
      await this.hydrateBuffer();
      if (this.logBuffer.length === 0) return;
      const entries = this.logBuffer.slice();
      this.logBuffer = [];
      await this.persistBuffer();
      const ok = await writeLogsToR2(this.env.mcp4acumatica_logs, entries);
      if (!ok) {
        // Re-enqueue at the head so ordering is preserved, and schedule
        // a retry flush. Any entries buffered during the await go after.
        this.logBuffer = [...entries, ...this.logBuffer];
        await this.persistBuffer();
        await this.scheduleFlush(AcumaticaMcpServer.LOG_RETRY_DELAY_MS);
      }
    } finally {
      this.flushing = false;
    }
  }

  /**
   * Hand audit entries to the per-user AuditLog object, or to this session's
   * own buffer when that object is not configured or does not answer in time.
   * Never throws (see src/lib/audit-delivery.ts).
   */
  private async bufferLogs(entries: Record<string, unknown>[]): Promise<void> {
    const namespace = this.env.AUDIT_LOG;
    const username = this.props.acumaticaUsername;
    await deliverAuditEntries(
      entries,
      namespace && username
        ? async (batch) => { await namespace.get(namespace.idFromName(username)).append(batch); }
        : undefined,
      (batch) => this.bufferLogsInSession(batch)
    );
  }

  /**
   * Add log entries to this session's own buffer. Flush immediately if the
   * size threshold is reached; otherwise ensure a flush is scheduled so an
   * idle buffer still lands in R2. The buffer is mirrored to DO
   * storage so eviction before the schedule fires can't drop it.
   */
  private async bufferLogsInSession(entries: Record<string, unknown>[]): Promise<void> {
    await this.hydrateBuffer();
    this.logBuffer.push(...entries);
    await this.persistBuffer();
    if (this.logBuffer.length >= AcumaticaMcpServer.LOG_FLUSH_THRESHOLD && !this.flushing) {
      await this.flushLogs();
      return;
    }
    await this.scheduleFlush(AcumaticaMcpServer.LOG_FLUSH_DELAY_MS);
  }

  /**
   * Arm a one-shot scheduled flush via the Agent scheduler. The
   * in-memory dedup flag resets on eviction while the schedule row
   * persists; a duplicate row is harmless (flushLogs is mutex'd and
   * no-ops on an empty buffer), so per-instance dedup is enough.
   */
  private async scheduleFlush(delayMs: number): Promise<void> {
    if (this.flushScheduled) return;
    this.flushScheduled = true;
    await this.schedule(Math.ceil(delayMs / 1000), "flushLogsScheduled");
  }

  /**
   * Scheduled-flush callback — fires after LOG_FLUSH_DELAY_MS of idle
   * to drain the buffer. May run on a fresh DO instance after
   * eviction, so `flushLogs()` hydrates from storage before flushing
   * to R2. Public because the Agent scheduler dispatches to it by
   * method name.
   */
  async flushLogsScheduled(): Promise<void> {
    this.flushScheduled = false;
    await this.flushLogs();
  }

  /**
   * Revoke this user's MCP grant(s) so the next `/mcp` request fails bearer
   * validation (401 + WWW-Authenticate) and the client silently re-runs OAuth.
   * Called when the downstream Acumatica authorization is permanently dead.
   *
   * The grant's `userId` is the Acumatica username (see completeAuthorization
   * in the auth handler), so we can find this user's grants without threading a
   * grant ID through props. All of the user's grants share the one per-user
   * Acumatica token — if it's dead it's dead for every client, so revoking all
   * of them is correct; each re-auths independently on its next call.
   *
   * `env.OAUTH_PROVIDER` is injected only on the Worker request path, not on the
   * DO's env, so we reconstruct the helpers from the shared provider options.
   */
  private async revokeUserGrantsForReauth(): Promise<void> {
    const username = this.props.acumaticaUsername;
    if (!username) return;
    try {
      const api = getOAuthApi(oauthProviderOptions, this.env);
      let cursor: string | undefined;
      do {
        const page = await api.listUserGrants(username, cursor ? { cursor } : undefined);
        await Promise.allSettled(page.items.map((g) => api.revokeGrant(g.id, username)));
        cursor = page.cursor;
      } while (cursor);
    } catch (err) {
      // Revocation is best-effort — if it fails the user falls back to the
      // existing "please reconnect" behavior rather than silent re-auth.
      console.error("Failed to revoke MCP grant for re-auth:", err instanceof Error ? err.message : err);
    }
  }
}

// The OAuthProvider wraps the entire worker.
// - apiRoute requests (/mcp, /sse) require a valid bearer token
// - All other requests are passed to the AcumaticaAuthHandler (login flow, health, etc.)
//
// The cast on `apiHandler` is narrow on purpose: `McpAgent.serve(path)`
// returns `{ fetch<E>(...) }` with a generic method, while OAuthProvider
// expects `ExportedHandler<Env>`. The shapes match but TS can't unify the
// generic, so we cast to the interface OAuthProvider wants. Replacing the
// previous `as any` keeps the rest of the type-check honest.
type ExportedHandlerWithFetch<E> = ExportedHandler<E> & Required<Pick<ExportedHandler<E>, "fetch">>;
const mcpApiHandler = AcumaticaMcpServer.serve("/mcp") as unknown as ExportedHandlerWithFetch<Env>;

// Shared between the live provider and the DO's grant-revocation path
// (getOAuthApi reconstructs the helpers from these same options).
export const oauthProviderOptions = {
  apiRoute: ["/mcp", "/sse"],
  apiHandler: mcpApiHandler,
  defaultHandler: AcumaticaAuthHandler,
  authorizeEndpoint: "/authorize",
  tokenEndpoint: "/token",
  clientRegistrationEndpoint: "/register",
  clientIdMetadataDocumentEnabled: true,
  scopesSupported: ["api"],
};

export default new OAuthProvider(oauthProviderOptions);
