// Copyright 2026 Hall Boys, Inc.
// SPDX-License-Identifier: Apache-2.0

import {
  createRequestStateCodec,
  inputRequired,
  inputResponse,
  type InputRequiredResult,
  type ServerContext,
} from "@modelcontextprotocol/server";
import type { Env } from "./types/acumatica";
import { hmacSign } from "./lib/crypto";
import type { ApprovalChannel, ApprovalRequest, ApprovalState } from "./tools/write-approval";

/**
 * Asking a person to approve a write, over protocol 2026-07-28.
 *
 * The server answers the call with a question and a signed state; the client
 * asks the person and repeats the call with both the answer and the state.
 * Nothing is remembered in between except which ids were already used.
 *
 * Signing stops changed, copied, expired and repeated approvals. It cannot
 * prove that the client really asked someone: that part is trusted.
 */

const ANSWER_KEY = "approval";
const TTL_SECONDS = 5 * 60;

/** Same rule as the SDK: naming no mode at all means forms are supported. */
export function canShowForm(clientCapabilities: unknown): boolean {
  const elicitation = (clientCapabilities as { elicitation?: Record<string, unknown> } | undefined)?.elicitation;
  if (!elicitation || typeof elicitation !== "object") return false;
  return elicitation.form !== undefined || elicitation.url === undefined;
}

function secret(env: Pick<Env, "COOKIE_ENCRYPTION_KEY">): string {
  if (!env.COOKIE_ENCRYPTION_KEY) throw new Error("COOKIE_ENCRYPTION_KEY is not set.");
  return env.COOKIE_ENCRYPTION_KEY;
}

async function stateCodec(env: Pick<Env, "COOKIE_ENCRYPTION_KEY">, username: string) {
  return createRequestStateCodec<ApprovalState>({
    // Its own key, so a signature made here is useless anywhere else.
    key: await hmacSign("mcp4acumatica/write-approval/v1", secret(env)),
    ttlSeconds: TTL_SECONDS,
    bind: () => username,
  });
}

export function approvalChannel(
  env: Pick<Env, "COOKIE_ENCRYPTION_KEY"> & { AUDIT_LOG: NonNullable<Env["AUDIT_LOG"]> },
  username: string,
  call: ServerContext
): ApprovalChannel {
  return {
    async answer() {
      const raw = call.mcpReq.requestState<unknown>();
      if (raw === undefined) return { kind: "none" };
      // Checked here, not in the SDK's `requestState.verify` hook: the hook
      // answers with a bare protocol error, and the attempt would go unaudited.
      let state: ApprovalState;
      try {
        state = await (await stateCodec(env, username)).verify(String(raw), call);
      } catch (error) {
        return { kind: "invalid", reason: error instanceof Error ? error.message : "malformed" };
      }
      const reply = inputResponse(call.mcpReq.inputResponses, ANSWER_KEY);
      const approved = reply.kind === "elicit" && reply.action === "accept" && reply.content?.approve === true;
      return { kind: "answered", state, approved };
    },
    // Its own key again: this hash and the state's signature must not be interchangeable.
    fingerprint: async (text) =>
      hmacSign(text, await hmacSign("mcp4acumatica/write-approval/record/v1", secret(env))),
    settle: (id, entry) =>
      env.AUDIT_LOG.get(env.AUDIT_LOG.idFromName(username)).settleApproval(id, [entry]),
  };
}

/** The reply that makes the client ask. */
export async function askForApproval(
  request: ApprovalRequest,
  env: Pick<Env, "COOKIE_ENCRYPTION_KEY">,
  username: string,
  call: ServerContext
): Promise<InputRequiredResult> {
  return inputRequired({
    requestState: await (await stateCodec(env, username)).mint(request.state, call),
    inputRequests: {
      [ANSWER_KEY]: inputRequired.elicit({
        message: request.message,
        requestedSchema: {
          type: "object",
          properties: {
            approve: { type: "boolean", title: "Yes, write this to Acumatica", default: false },
          },
          required: ["approve"],
        },
      }),
    },
  });
}
