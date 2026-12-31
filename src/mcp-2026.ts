// Copyright 2026 Hall Boys, Inc.
// SPDX-License-Identifier: Apache-2.0

import { McpServer, isLegacyRequest } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";
import type { AuthProps, Env } from "./types/acumatica";
import { revokeUserGrants } from "./auth/revoke-grants";
import { deliverAuditEntries } from "./lib/audit-delivery";
import { getConfig, resolveRateLimits } from "./lib/config";
import { writeLogsToR2 } from "./lib/logger";
import { DEFAULT_RATE_LIMITS, type RateLimitConfig } from "./lib/rate-limiter";
import { SERVER_INFO } from "./lib/server-info";
import { approvalChannel, askForApproval, canShowForm } from "./mcp-2026-approval";
import { buildAppEnv } from "./platform/cloudflare-app-env";
import { describeClient, executeTool, type ToolSession } from "./tools/call-tool";
import { writesEnabled } from "./tools/tool-annotations";
import { TOOLS, availableTools, type ToolDefinition } from "./tools/tool-catalog";

/**
 * Serves MCP protocol 2026-07-28 ("MCP 2.0") beside the session-based path.
 *
 * There is no session and no Durable Object here: each HTTP request gets its
 * own server instance and carries its own protocol version and client details.
 * The user comes from the OAuth props that OAuthProvider put on `ctx` after
 * checking the bearer token. Tools, redaction, audit and re-auth are the ones
 * the session path uses (tool-catalog.ts, call-tool.ts).
 *
 * Off unless MCP_2026_ENABLED is "true". Off, every request takes the session
 * path untouched, and clients that offer 2026-07-28 fall back by themselves.
 */

const ROUTE = "/mcp";

/** How long admin settings and index checks are reused within one isolate. */
const SETTINGS_TTL_MS = 60_000;

export function isMcp2026Enabled(env: Pick<Env, "MCP_2026_ENABLED">): boolean {
  return env.MCP_2026_ENABLED?.trim().toLowerCase() === "true";
}

type FetchHandler = ExportedHandler<Env> & Required<Pick<ExportedHandler<Env>, "fetch">>;

/** Send 2026-07-28 requests to this module while it is on, all others to the session path. */
export function withMcp2026(sessionHandler: FetchHandler): FetchHandler {
  return {
    async fetch(request, env, ctx) {
      return (await isMcp2026Request(request, env))
        ? handleMcp2026(request, env, ctx)
        : sessionHandler.fetch(request, env, ctx);
    },
  };
}

/** True when the switch is on and this request speaks protocol 2026-07-28. */
export async function isMcp2026Request(request: Request, env: Env): Promise<boolean> {
  return (
    isMcp2026Enabled(env) &&
    new URL(request.url).pathname === ROUTE &&
    !(await isLegacyRequest(request))
  );
}

interface Settings {
  redactPatterns: string | undefined;
  redactSkip: string | undefined;
  rateLimits: RateLimitConfig;
  tools: readonly ToolDefinition[];
}

// Finished values only. A pending promise must never be shared here: on
// Workers one request cannot wait for another request's I/O.
const settingsCache = new WeakMap<KVNamespace, { expiresAt: number; settings: Settings }>();

/**
 * The session path reads these once per session. With no session, reading them
 * on every request would cost several KV reads and two R2 checks, so they are
 * reused for a minute. (KV itself can take about another minute to show an
 * admin's change everywhere.)
 *
 * A failed read is never cached, because it would apply to every user of this
 * isolate. In particular, getConfig() answers a KV failure with the environment
 * value, which would silently drop the admin's extra redaction patterns: use
 * the last good settings instead, or refuse if there are none.
 */
async function getSettings(env: Env): Promise<Settings> {
  const cached = settingsCache.get(env.TOKEN_STORE);
  if (cached && cached.expiresAt > Date.now()) return cached.settings;

  // The real limits are read below, where a failure is noticed.
  const appEnv = await buildAppEnv(env, DEFAULT_RATE_LIMITS);
  let configFailed = false;
  let indexFailed = false;
  const store = {
    get: (key: string) =>
      appEnv.store.get(key).catch((error) => {
        configFailed = true;
        throw error;
      }),
  };
  const { indexStore } = appEnv;
  const watchedIndex = indexStore && {
    get: (key: string) => indexStore.get(key),
    has: (key: string) =>
      indexStore.has(key).catch((error) => {
        indexFailed = true;
        throw error;
      }),
  };
  const [writes, redactPatterns, redactSkip, rateLimits, tools] = await Promise.all([
    getConfig(store, "writes_enabled", appEnv.ACUMATICA_WRITES_ENABLED),
    getConfig(store, "redact_patterns", appEnv.REDACT_PATTERNS),
    getConfig(store, "redact_skip", appEnv.REDACT_SKIP),
    resolveRateLimits(store, appEnv),
    availableTools({ ...appEnv, indexStore: watchedIndex }),
  ]);
  const settings: Settings = {
    redactPatterns,
    redactSkip,
    rateLimits,
    // Only decides whether they are listed: runWriter() reads the switch on
    // every call, so turning writes off does not wait for this copy.
    tools: tools.filter((tool) => writesEnabled(writes) || !tool.isWriter),
  };

  if (configFailed || indexFailed) {
    if (cached) return cached.settings;
    if (configFailed) throw new Error("Server settings could not be read.");
    return settings; // only the index-backed tools are missing, this once
  }
  settingsCache.set(env.TOKEN_STORE, { expiresAt: Date.now() + SETTINGS_TTL_MS, settings });
  return settings;
}

const inputSchemas = new Map(TOOLS.map((tool) => [tool.name, z.object(tool.inputSchema)]));

type SessionWithoutClient = Omit<ToolSession, "client" | "approval">;

function buildServer(
  tools: readonly ToolDefinition[],
  session: SessionWithoutClient,
  bindings: Env,
  ctx: Pick<ExecutionContext, "waitUntil">
): McpServer {
  const { username } = session;
  const { AUDIT_LOG, COOKIE_ENCRYPTION_KEY } = bindings;
  // `listChanged: false`: there is no session to push a changed list to.
  const server = new McpServer(SERVER_INFO, { capabilities: { tools: { listChanged: false } } });
  for (const tool of tools) {
    server.registerTool(
      tool.name,
      {
        title: tool.annotations.title,
        description: tool.description,
        inputSchema: inputSchemas.get(tool.name)!,
        annotations: tool.annotations,
      },
      async (args, call) => {
        const envelope = (call.mcpReq.envelope ?? {}) as Record<string, unknown>;
        // Without AUDIT_LOG an approval can be neither recorded nor limited to
        // one use, so writes stay previews.
        const approval =
          tool.isWriter && AUDIT_LOG && canShowForm(envelope["io.modelcontextprotocol/clientCapabilities"])
            ? approvalChannel({ AUDIT_LOG, COOKIE_ENCRYPTION_KEY }, username, call)
            : undefined;
        const result = executeTool(tool, args as Record<string, unknown>, {
          ...session,
          client: describeClient(
            envelope["io.modelcontextprotocol/protocolVersion"],
            envelope["io.modelcontextprotocol/clientInfo"]
          ),
          approval,
        });
        // If the client disconnects, Workers may cancel the request. Without
        // this, a call that already reached Acumatica could go unlogged.
        ctx.waitUntil(result);
        const { content, approvalRequest } = await result;
        return approvalRequest ? askForApproval(approvalRequest, bindings, username, call) : { content };
      }
    );
  }
  return server;
}

function log(type: string, fields: Record<string, unknown>): void {
  console.error(JSON.stringify({ level: "error", type, timestamp: new Date().toISOString(), ...fields }));
}

function errorResponse(status: number, message: string, headers?: Record<string, string>): Response {
  return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32603, message } }, { status, headers });
}

/** Serve one 2026-07-28 request. Call only when isMcp2026Request() is true. */
export async function handleMcp2026(
  request: Request,
  env: Env,
  ctx: ExecutionContext
): Promise<Response> {
  const username = (ctx.props as Partial<AuthProps> | undefined)?.acumaticaUsername;
  if (!username) {
    log("mcp_2026_no_user", {});
    return errorResponse(401, "No signed-in user. Please reconnect.", {
      "WWW-Authenticate": 'Bearer error="invalid_token", error_description="No signed-in user"',
    });
  }

  try {
    const settings = await getSettings(env);
    const auditLog = env.AUDIT_LOG;
    const session: SessionWithoutClient = {
      env: await buildAppEnv(env, settings.rateLimits),
      username,
      redactPatterns: settings.redactPatterns,
      redactSkip: settings.redactSkip,
      recordAudit: async (entries) => {
        await deliverAuditEntries(
          entries,
          auditLog
            ? async (batch) => { await auditLog.get(auditLog.idFromName(username)).append(batch); }
            : undefined,
          // No session buffer to fall back on, so write one file directly.
          async (batch) => {
            if (!(await writeLogsToR2(env.mcp4acumatica_logs, batch))) throw new Error("R2 write failed");
          }
        );
      },
      onReauthRequired: () => revokeUserGrants(() => env.OAUTH_PROVIDER, username),
    };

    const handler = createMcpHandler(() => buildServer(settings.tools, session, env, ctx), {
      route: ROUTE,
      legacy: "reject",
      // `allowedOriginHostnames` is left out on purpose: web pages on other
      // sites get a 403, as the MCP specification asks. Clients that call from
      // a server or an app send no Origin and are unaffected.
      onerror: (error) => log("mcp_2026_error", { acumaticaUsername: username, error: error.message }),
    });
    const response = await handler(request, env, ctx);
    if (response.status >= 400) {
      log("mcp_2026_rejected", {
        acumaticaUsername: username,
        status: response.status,
        method: request.headers.get("Mcp-Method")?.slice(0, 100),
        hasOrigin: request.headers.has("Origin"),
      });
    }
    return response;
  } catch (error) {
    log("mcp_2026_error", {
      acumaticaUsername: username,
      error: error instanceof Error ? error.message : String(error),
    });
    return errorResponse(500, "Internal server error");
  }
}
