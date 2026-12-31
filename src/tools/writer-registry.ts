// Copyright 2026 Hall Boys, Inc.
// SPDX-License-Identifier: Apache-2.0

import { z } from "zod";
import { AcumaticaApiError, AcumaticaClient, isRecordMissing, wrapFields, unwrapFields } from "../lib/acumatica-client";
import { logMutation, mutationRecord, type MutationEntry } from "../lib/logger";
import { redactFields } from "../lib/redact";
import { writesEnabled } from "./tool-annotations";
import type { ToolContext } from "./tool-catalog";
import {
  ApprovalRequest, describeWrite, hashPayload, hideValues, unconfirmedFields, type SharedContacts,
} from "./write-approval";
import { validateWriterPayload } from "./writer-validation";

const PAYLOAD_MAX_CHARS = 8_000;

// ── Spec types ────────────────────────────────────────────────────────────────

export interface WriterToolSpec {
  /** MCP tool name (e.g. "acumatica_create_or_update_customer"). */
  name: string;
  /** MCP tool description shown to the model. */
  description: string;
  /** Acumatica entity name used as the first URL path segment. */
  entity: string;
  /**
   * Field name holding the record key in the PUT response (e.g. "CustomerID",
   * "OrderNbr", "ReferenceNbr"). Used only to surface `recordKey` in the result
   * + audit log. Defaults to `${entity}ID` when omitted — correct for Customer
   * but wrong for entities keyed differently, so set it explicitly per entity.
   */
  keyField?: string;
  /** Field shown beside the key when a person is asked to approve a change. */
  nameField?: string;
  /** Optional $expand value (comma-separated sub-entity names to include in the response). */
  expand?: string;
  /**
   * Allowed top-level field names for this entity. Any field name NOT in this
   * list is rejected before the payload ever reaches Acumatica. This is the
   * primary safety gate: write tools should be conservative in what they accept
   * rather than passing arbitrary model-generated JSON to a live ERP.
   */
  allowedFields: readonly string[];
  /**
   * Allowed inner field names of nested objects, keyed by path ("MainContact",
   * "MainContact.Address"). A field that is not listed here may not be an
   * object, so no unchecked inner field reaches Acumatica.
   */
  nestedAllowedFields?: Readonly<Record<string, readonly string[]>>;
  /**
   * Contacts that can be the same record as one this tool changes. The person
   * is told when they change too. Each needs its address in `expand`.
   */
  sharedContacts?: SharedContacts;
}

// ── Registry ──────────────────────────────────────────────────────────────────

/**
 * Registry of write tools (one entry = one MCP tool).
 * Adding a new entity: add one spec here; tool-catalog.ts picks it up
 * automatically.
 */
export const WRITER_TOOLS: readonly WriterToolSpec[] = [
  {
    name: "acumatica_create_or_update_customer",
    description:
      "Create a new Customer or update an existing one in Acumatica. " +
      "Uses PUT-as-upsert: if CustomerID is provided the existing record is updated; if omitted Acumatica assigns an auto-number ID and creates a new record. " +
      "Pass a JSON object via the `payload` parameter with any of the allowed fields. " +
      "Write tools are disabled by default — an admin must enable them at /docs/admin/settings before this tool will apply changes. " +
      "Nothing is written until the user approves it: their client shows them the exact change and asks. If the client cannot ask, this tool only returns a preview. If the user declines, do not call it again unless they ask you to. " +
      "Allowed top-level fields: CustomerID, CustomerName, CustomerClass, Status, Email, MainContact (nested: Email, Phone1, Address (nested: AddressLine1, AddressLine2, City, State, PostalCode, Country)).",
    entity: "Customer",
    keyField: "CustomerID",
    nameField: "CustomerName",
    expand:
      "MainContact,MainContact/Address,BillingContact,BillingContact/Address,ShippingContact,ShippingContact/Address",
    allowedFields: ["CustomerID", "CustomerName", "CustomerClass", "Status", "Email", "MainContact"],
    nestedAllowedFields: {
      MainContact: ["Email", "Phone1", "Address"],
      "MainContact.Address": ["AddressLine1", "AddressLine2", "City", "State", "PostalCode", "Country"],
    },
    sharedContacts: {
      contact: "MainContact",
      others: { BillingContact: "billing", ShippingContact: "shipping" },
      emailField: "Email",
      unchecked:
        "Not checked: if this customer is also a vendor, or has other locations that use these details, they may change there too.",
    },
  },
] as const;

// ── Shared param shape ────────────────────────────────────────────────────────

/**
 * Build the Zod parameter shape for a writer tool. Typed as
 * `ZodType<string | undefined>` (not `ZodTypeAny`) for the same
 * zod-4 handler-arg inference reason as `paramsShape()`.
 */
export function writerParamsShape(_spec: WriterToolSpec): Record<string, z.ZodType<string | undefined>> {
  return {
    payload: z
      .string()
      .describe(
        "JSON object with fields to create or update. " +
        "Only the fields listed in the tool description are accepted — any others are rejected before anything is sent to Acumatica. " +
        "Example: '{\"CustomerName\": \"Acme Corp\", \"CustomerClass\": \"DEFAULT\", \"Email\": \"accounts@acme.com\"}'"
      ),
  };
}

// ── runWriter ─────────────────────────────────────────────────────────────────

/**
 * Shared handler for all write tools.
 *
 * Safety layers (in order):
 * 1. Writes-enabled kill-switch, read live on every call.
 * 2. Payload checks: size, JSON object, field allowlist (top-level + nested).
 * 3. A person's approval. The first call returns the question; the client then
 *    repeats the call with the answer. A client that cannot ask gets a preview.
 * 4. The approval must be for this tool, this payload and this user, recent,
 *    and not used before, and the record must still be as the person saw it.
 *    It is used up and logged before the write, so a write that then fails has
 *    to be approved again: a second question is better than a duplicate record.
 *
 * Every step is logged with values redacted by the same configured
 * REDACT_PATTERNS/REDACT_SKIP as reads.
 */
export async function runWriter(spec: WriterToolSpec, payload: string, context: ToolContext): Promise<unknown> {
  const { env, username, audit, approval } = context;

  // Not getConfig(), which answers a storage failure with the environment value:
  // that could override an admin who turned writes off. Here a failure throws.
  const setting = async (key: string, fallback: string | undefined) =>
    (await env.store.get(`config:${key}`)) ?? fallback;

  if (!writesEnabled(await setting("writes_enabled", env.ACUMATICA_WRITES_ENABLED))) {
    return {
      error:
        "Write tools are currently disabled. An admin must set 'Enable Write Tools' to 'true' at /docs/admin/settings before mutations are permitted.",
    };
  }

  const validation = validateWriterPayload(payload, spec.allowedFields, PAYLOAD_MAX_CHARS, spec.nestedAllowedFields);
  if (!validation.ok) return { error: validation.error };
  const fields = validation.data;

  const redactPatterns = await setting("redact_patterns", env.REDACT_PATTERNS);
  const redactSkip = await setting("redact_skip", env.REDACT_SKIP);
  const redact = (data: unknown) =>
    redactFields(data, redactPatterns, redactSkip).data as Record<string, unknown>;
  const redactedFields = redact(fields);
  const mutation = (
    outcome: MutationEntry["outcome"],
    extra: Pick<MutationEntry, "approvalId" | "reason" | "recordKey"> = {}
  ) =>
    mutationRecord({
      timestamp: new Date().toISOString(),
      tool: spec.name,
      acumaticaUsername: username,
      entity: spec.entity,
      fields: redactedFields,
      dryRun: outcome !== "written" && (outcome !== "failed" || extra.reason === "not_sent"),
      outcome,
      ...extra,
      ...context.client,
    });
  const log = (...args: Parameters<typeof mutation>) => {
    const record = mutation(...args);
    logMutation(record);
    audit(record);
  };

  const keyField = spec.keyField ?? `${spec.entity}ID`;
  const key = fields[keyField] as string | undefined;
  if (key !== undefined && !isUsableKey(key)) {
    return {
      error:
        `${keyField} must be text without surrounding spaces or any of / \\ ? # %. ` +
        `Leave it out to create a record with an automatic number.`,
    };
  }

  if (!approval) {
    log("preview");
    return {
      dryRun: true,
      willWrite: wrapFields(fields),
      target: `PUT ${spec.entity}`,
      note:
        "Preview only: no data has been changed. Every write needs the user's approval, and this connection cannot ask for it. " +
        "Calling again will not write either. Tell the user, who can make the change in Acumatica.",
    };
  }

  const acumatica = new AcumaticaClient(env, username);
  const query: Record<string, string> = spec.expand ? { $expand: spec.expand } : {};
  type AcumaticaRecord = Record<string, unknown> | null;

  /** The record this write would change, or null when it would create one. */
  const readCurrent = async (client: AcumaticaClient): Promise<AcumaticaRecord> => {
    if (key === undefined) return null;
    let current: AcumaticaRecord;
    try {
      const path = `${spec.entity}/${encodeURIComponent(key)}`;
      current = unwrapFields(await client.get(path, spec.name, redact({ [keyField]: key }), query)) as AcumaticaRecord;
    } catch (error) {
      if (error instanceof AcumaticaApiError && isRecordMissing(error.statusCode, error.body)) return null;
      throw error;
    }
    if (!sameKey(current?.[keyField], key)) {
      throw new Error(`Acumatica did not return the requested ${spec.entity}, so nothing was written.`);
    }
    return current;
  };
  const describe = (current: AcumaticaRecord, shown: AcumaticaRecord) =>
    describeWrite({
      entity: spec.entity,
      target: `${env.ACUMATICA_TENANT}, ${new URL(env.ACUMATICA_URL).host}`,
      key,
      keyField,
      nameField: spec.nameField,
      fields,
      current,
      shown,
      sharedContacts: spec.sharedContacts,
    });
  // The question with nothing hidden: covers everything the person's answer depends on.
  const fingerprint = (current: AcumaticaRecord) => approval.fingerprint(describe(current, current));

  const hash = await hashPayload(payload);
  const answer = await approval.answer();

  if (answer.kind === "none") {
    // If the record cannot be read, the error is returned and nobody is asked.
    const current = await readCurrent(acumatica);
    const state = { id: crypto.randomUUID(), tool: spec.name, hash, record: await fingerprint(current) };
    log("asked", { approvalId: state.id });
    return new ApprovalRequest(describe(current, current && redact(current)), state);
  }

  const reject = (reason: string, explanation: string, approvalId?: string) => {
    log("rejected", { reason, approvalId });
    return { error: explanation };
  };
  const ASK_AGAIN = "Nothing was written. Call this tool again to ask the user afresh.";
  // For replies that a repeat of a successful write can also get.
  const CHECK_FIRST =
    "This call wrote nothing, but an earlier one may have made the change. " +
    "Do not call this tool again on your own: check the record in Acumatica first, or ask the user.";
  if (answer.kind === "invalid") {
    return answer.reason === "expired"
      ? reject("expired", `The approval is more than five minutes old. ${CHECK_FIRST}`)
      : reject(answer.reason, `The approval was not accepted: it could not be verified. ${ASK_AGAIN}`);
  }
  const { id } = answer.state;
  if (answer.state.tool !== spec.name || answer.state.hash !== hash) {
    return reject("different_change", `The approval was not accepted: it was given for a different change. ${ASK_AGAIN}`, id);
  }

  // Goes straight to the audit trail, not through audit(): a write whose
  // approval could not be recorded must not happen.
  const settle = async (...args: Parameters<typeof mutation>): Promise<"stored" | "used before" | "failed"> => {
    const record = mutation(...args);
    try {
      if (!(await approval.settle(id, record))) return "used before";
      logMutation(record);
      return "stored";
    } catch {
      // It may have been stored although the reply was lost, so say how it ended.
      log("rejected", { approvalId: id, reason: "not_recorded" });
      return "failed";
    }
  };
  const alreadyUsed = () => reject("already_used", `This approval was already used. ${CHECK_FIRST}`, id);

  if (!answer.approved) {
    // Whether or not it could be recorded, the answer was no.
    if ((await settle("declined", { approvalId: id })) === "used before") return alreadyUsed();
    return {
      written: false,
      note: "The user did not approve this change. Nothing was written. Do not try again unless the user asks for it.",
    };
  }

  let started = false;
  const checkAndWrite = async (client: AcumaticaClient): Promise<unknown> => {
    started = true;
    // Someone may have changed or created the record since the person was asked.
    let current: AcumaticaRecord;
    try {
      current = await readCurrent(client);
    } catch (error) {
      log("rejected", { approvalId: id, reason: "record_not_read" });
      throw error;
    }
    if ((await fingerprint(current)) !== answer.state.record) {
      // A repeat of a successful write also ends here, so check for that first.
      if ((await settle("rejected", { approvalId: id, reason: "record_changed" })) === "used before") return alreadyUsed();
      return { error: `The record in Acumatica changed after the user was asked. ${ASK_AGAIN}` };
    }
    const recorded = await settle("approved", { approvalId: id });
    if (recorded === "used before") return alreadyUsed();
    if (recorded !== "stored") {
      throw new Error("The approval could not be recorded, so nothing was written. Try again later.");
    }

    let response: Record<string, unknown>;
    try {
      // The http-call log gets the redacted payload; the real one goes only in the body.
      response = await client.put<Record<string, unknown>>(
        spec.entity,
        spec.name,
        wrapFields(fields) as Record<string, unknown>,
        redactedFields,
        query,
        hideValues([
          { raw: fields, redacted: redactedFields },
          { raw: current, redacted: current && redact(current) },
        ])
      );
    } catch (error) {
      // Only an answer from Acumatica, or a broken connection, has a status.
      const status = error instanceof AcumaticaApiError ? error.statusCode : undefined;
      const reason = status === undefined ? "not_sent" : status >= 400 && status < 500 ? "refused" : "unknown";
      log("failed", { approvalId: id, reason });
      if (reason !== "unknown") throw error;
      throw new Error(
        `${(error as Error).message} The record may have been saved. ` +
          "Do not call this tool again on your own: check the record in Acumatica first, or ask the user."
      );
    }

    const result = unwrapFields(response) as Record<string, unknown>;
    const recordKey = (result?.[keyField] as string) ?? undefined;
    const unconfirmed = unconfirmedFields(fields, result).filter(
      (field) => !(field === keyField && sameKey(recordKey, key))
    );
    log("written", {
      approvalId: id,
      recordKey: redact({ [keyField]: recordKey })[keyField] as string | undefined,
      ...(unconfirmed.length > 0 ? { reason: `not_confirmed: ${unconfirmed.join(", ")}` } : {}),
    });
    return {
      action: "upsert",
      entity: spec.entity,
      recordKey,
      ...(unconfirmed.length > 0
        ? {
            warning:
              `Acumatica accepted the write, but its reply does not show the approved value for: ${unconfirmed.join(", ")}. ` +
              "Tell the user to check these fields in Acumatica.",
          }
        : {}),
      result,
    };
  };

  try {
    // One slot for both: a write that queued after the check could overwrite a
    // change made meanwhile, and one that was refused would waste the approval.
    return await acumatica.inOneSlot(checkAndWrite);
  } catch (error) {
    if (!started) log("rejected", { approvalId: id, reason: "record_not_read" });
    throw error;
  }
}

/** Safe as one URL path segment: "." would address the whole list. */
function isUsableKey(key: unknown): boolean {
  return (
    typeof key === "string" && key !== "" && key === key.trim() &&
    key !== "." && key !== ".." && !/[/\\?#%\p{C}]/u.test(key)
  );
}

/** Acumatica pads keys with spaces and ignores their case. */
function sameKey(a: unknown, b: unknown): boolean {
  return String(a ?? "").trim().toUpperCase() === String(b ?? "").trim().toUpperCase();
}
