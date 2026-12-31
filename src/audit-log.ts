// Copyright 2026 Hall Boys, Inc.
// SPDX-License-Identifier: Apache-2.0

import { DurableObject } from "cloudflare:workers";
import type { Env } from "./types/acumatica";
import { AuditBuffer } from "./lib/audit-buffer";

/**
 * Per-user audit log buffer (binding AUDIT_LOG, keyed by
 * `idFromName(acumaticaUsername)`). Holds entries in its own storage and
 * writes them to R2 in batches.
 *
 * It is separate from the MCP session object so that audit logging does not
 * depend on a session existing (docs/mcp-2-plan.md, stage 1). As a plain
 * DurableObject it owns its alarm; the rule against raw `setAlarm()` applies
 * only to classes extending McpAgent, whose base class owns that slot.
 *
 * It also remembers which write approvals were used, because it is the one
 * place per user that is both strongly consistent and part of the audit trail.
 *
 * Keep this class exported even in a release that does not call it: an older
 * version may have left entries whose alarm still has to fire.
 */
export class AuditLog extends DurableObject<Env> {
  private readonly buffer: AuditBuffer;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.buffer = new AuditBuffer(
      ctx.storage,
      async (key, body) => {
        // No bucket bound means durable logging is not set up; drop the batch
        // rather than keep it forever, as the session buffer does.
        await env.mcp4acumatica_logs?.put(key, body);
      },
      ctx.id.toString()
    );
  }

  /** Resolves once the entries are in durable storage. */
  async append(entries: Record<string, unknown>[]): Promise<void> {
    await this.buffer.append(entries);
  }

  /**
   * Use up a write approval and store its audit entry, together. False means
   * the approval was used before. A write may go ahead only after true.
   */
  async settleApproval(id: string, entries: Record<string, unknown>[]): Promise<boolean> {
    return this.buffer.appendOnce(id, entries);
  }

  async alarm(): Promise<void> {
    await this.buffer.flush();
  }
}
