// Copyright 2026 Hall Boys, Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * Pure writer-payload validation logic.
 * No imports — kept in a separate module so unit tests can import it without
 * pulling in Cloudflare-specific dependencies.
 */

export type ValidationOk = { ok: true; data: Record<string, unknown> };
export type ValidationErr = { ok: false; error: string };
export type ValidationResult = ValidationOk | ValidationErr;

/** Longer than any field these tools write; keeps the question a person approves readable. */
const VALUE_MAX_CHARS = 255;

/**
 * Validate a raw JSON-string payload for a write tool.
 *
 * Checks (in order):
 * 1. Size cap — rejects payloads over maxChars characters.
 * 2. JSON parse — rejects malformed JSON.
 * 3. Type check — rejects non-object values (arrays, primitives, null).
 * 4. Fields — see checkFields().
 *
 * `nestedAllowedFields` is keyed by path: "MainContact", "MainContact.Address".
 *
 * Returns `{ ok: true, data }` on success or `{ ok: false, error }` on the
 * first failure. The caller is responsible for the writes-enabled kill-switch
 * and the user's approval (both require async context or runtime state).
 */
export function validateWriterPayload(
  payload: string,
  allowedFields: readonly string[],
  maxChars: number,
  nestedAllowedFields: Readonly<Record<string, readonly string[]>> = {}
): ValidationResult {
  if (payload.length > maxChars) {
    return {
      ok: false,
      error: `payload is too long (${payload.length} chars, max ${maxChars}).`,
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    return { ok: false, error: "payload must be valid JSON." };
  }

  if (!isPlainObject(parsed)) {
    return {
      ok: false,
      error: "payload must be a JSON object (not an array or primitive).",
    };
  }

  const error = checkFields(parsed, allowedFields, nestedAllowedFields, "");
  return error ? { ok: false, error } : { ok: true, data: parsed };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Every field must be allowed. A field with its own allowlist must be an object
 * and is checked the same way; any other must be a plain value, because an
 * object there would reach Acumatica unchecked and undescribed.
 */
function checkFields(
  data: Record<string, unknown>,
  allowed: readonly string[],
  nested: Readonly<Record<string, readonly string[]>>,
  parent: string
): string | undefined {
  const disallowed = Object.keys(data).filter((key) => !allowed.includes(key));
  if (disallowed.length > 0) {
    return parent
      ? `Field '${parent}' contains disallowed nested field(s): ${disallowed.join(", ")}. ` +
          `Allowed nested fields for '${parent}': ${allowed.join(", ")}.`
      : `Payload contains disallowed field(s): ${disallowed.join(", ")}. ` +
          `Allowed fields: ${allowed.join(", ")}.`;
  }

  for (const [key, value] of Object.entries(data)) {
    const path = parent ? `${parent}.${key}` : key;
    const inner = nested[path];
    if (inner) {
      if (!isPlainObject(value)) {
        return `Field '${path}' must be a JSON object with nested fields (not an array or primitive).`;
      }
      const error = checkFields(value, inner, nested, path);
      if (error) return error;
    } else if (value !== null && typeof value === "object") {
      return `Field '${path}' must be a plain value (not an object or array).`;
    } else if (typeof value === "string" && value.length > VALUE_MAX_CHARS) {
      return `Field '${path}' is too long (${value.length} chars, max ${VALUE_MAX_CHARS}).`;
    } else if (typeof value === "string" && /\[REDACTED/i.test(value)) {
      // Read from a redacted reply; writing it back would destroy the real value.
      return `Field '${path}' contains a redaction placeholder, not the real value. Leave the field out, or ask the user for the value.`;
    }
  }
  return undefined;
}
