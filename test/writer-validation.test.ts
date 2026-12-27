// Copyright 2026 Hall Boys, Inc.
// SPDX-License-Identifier: Apache-2.0

// Tests for validateWriterPayload in src/tools/writer-validation.ts.
// Pure function with no imports, runs cleanly under
// `node --test --experimental-strip-types`.
//
// Run with:  node --test --experimental-strip-types test/writer-validation.test.ts

import { test } from "node:test";
import assert from "node:assert";
import { validateWriterPayload } from "../src/tools/writer-validation.ts";

const ALLOWED: readonly string[] = ["CustomerName", "CustomerClass", "Status", "Email", "Phone1", "MainContact"];
const NESTED: Readonly<Record<string, readonly string[]>> = {
  MainContact: ["Email", "Phone1", "City", "Address"],
  "MainContact.Address": ["City", "State"],
};
const MAX = 8_000;

// ── Happy path ────────────────────────────────────────────────────────────────

test("valid payload with a subset of allowed fields returns ok", () => {
  const result = validateWriterPayload(
    JSON.stringify({ CustomerName: "Acme", Status: "Active" }),
    ALLOWED,
    MAX
  );
  assert.ok(result.ok);
  if (result.ok) {
    assert.strictEqual(result.data.CustomerName, "Acme");
    assert.strictEqual(result.data.Status, "Active");
  }
});

test("valid payload with all allowed fields returns ok", () => {
  const payload = { CustomerName: "X", CustomerClass: "DEFAULT", Status: "Active", Email: "a@b.com", Phone1: "555", MainContact: {} };
  const result = validateWriterPayload(JSON.stringify(payload), ALLOWED, MAX, NESTED);
  assert.ok(result.ok);
});

test("empty object payload is valid (no required fields at this layer)", () => {
  const result = validateWriterPayload("{}", ALLOWED, MAX);
  assert.ok(result.ok);
  if (result.ok) assert.deepStrictEqual(result.data, {});
});

// ── Size cap ──────────────────────────────────────────────────────────────────

test("payload at exactly maxChars is accepted, one more is rejected", () => {
  const payload = '{"CustomerName":"A"' + " ".repeat(MAX - 20) + "}";
  assert.strictEqual(payload.length, MAX);
  assert.ok(validateWriterPayload(payload, ALLOWED, MAX).ok);
  const result = validateWriterPayload(payload + " ", ALLOWED, MAX);
  assert.ok(!result.ok);
  if (!result.ok) assert.match(result.error, /too long/);
});

// ── JSON parse errors ─────────────────────────────────────────────────────────

test("malformed JSON is rejected with a clear error", () => {
  const result = validateWriterPayload("{not valid json}", ALLOWED, MAX);
  assert.ok(!result.ok);
  if (!result.ok) assert.match(result.error, /valid JSON/);
});

test("empty string is rejected (not valid JSON)", () => {
  const result = validateWriterPayload("", ALLOWED, MAX);
  assert.ok(!result.ok);
  if (!result.ok) assert.match(result.error, /valid JSON/);
});

// ── Type check ────────────────────────────────────────────────────────────────

test("JSON array is rejected", () => {
  const result = validateWriterPayload('[{"CustomerName":"Acme"}]', ALLOWED, MAX);
  assert.ok(!result.ok);
  if (!result.ok) assert.match(result.error, /JSON object/);
});

test("JSON string primitive is rejected", () => {
  const result = validateWriterPayload('"hello"', ALLOWED, MAX);
  assert.ok(!result.ok);
  if (!result.ok) assert.match(result.error, /JSON object/);
});

test("JSON number is rejected", () => {
  const result = validateWriterPayload("42", ALLOWED, MAX);
  assert.ok(!result.ok);
  if (!result.ok) assert.match(result.error, /JSON object/);
});

test("JSON null is rejected", () => {
  const result = validateWriterPayload("null", ALLOWED, MAX);
  assert.ok(!result.ok);
  if (!result.ok) assert.match(result.error, /JSON object/);
});

// ── Field allowlist ───────────────────────────────────────────────────────────

test("unknown field is rejected", () => {
  const result = validateWriterPayload(
    JSON.stringify({ CustomerName: "Acme", Salary: 999999 }),
    ALLOWED,
    MAX
  );
  assert.ok(!result.ok);
  if (!result.ok) {
    assert.match(result.error, /disallowed/);
    assert.match(result.error, /Salary/);
  }
});

test("multiple unknown fields are all named in the error", () => {
  const result = validateWriterPayload(
    JSON.stringify({ CustomerName: "Acme", Salary: 1, SSN: "123" }),
    ALLOWED,
    MAX
  );
  assert.ok(!result.ok);
  if (!result.ok) {
    assert.match(result.error, /Salary/);
    assert.match(result.error, /SSN/);
  }
});

test("field name that is a prefix of an allowed name is still rejected", () => {
  // "Customer" is not in the allowlist even though "CustomerName" is
  const result = validateWriterPayload(
    JSON.stringify({ Customer: "Acme" }),
    ALLOWED,
    MAX
  );
  assert.ok(!result.ok);
  if (!result.ok) assert.match(result.error, /Customer/);
});

test("mixed allowed + disallowed fields: disallowed fields are rejected", () => {
  const result = validateWriterPayload(
    JSON.stringify({ CustomerName: "Acme", __proto__: "bad", constructor: "bad" }),
    ALLOWED,
    MAX
  );
  assert.ok(!result.ok);
  if (!result.ok) assert.match(result.error, /disallowed/);
});

// ── Nested allowlist ────────────────────────────────────────────────────────────

test("nested object with only allowed inner fields returns ok", () => {
  const result = validateWriterPayload(
    JSON.stringify({ CustomerName: "Acme", MainContact: { Email: "a@b.com", City: "Austin" } }),
    ALLOWED,
    MAX,
    NESTED
  );
  assert.ok(result.ok);
});

test("nested object with a disallowed inner field is rejected", () => {
  const result = validateWriterPayload(
    JSON.stringify({ MainContact: { Email: "a@b.com", SSN: "123-45-6789" } }),
    ALLOWED,
    MAX,
    NESTED
  );
  assert.ok(!result.ok);
  if (!result.ok) {
    assert.match(result.error, /MainContact/);
    assert.match(result.error, /SSN/);
  }
});

test("nested key present but not an object is rejected", () => {
  const result = validateWriterPayload(
    JSON.stringify({ MainContact: "not-an-object" }),
    ALLOWED,
    MAX,
    NESTED
  );
  assert.ok(!result.ok);
  if (!result.ok) assert.match(result.error, /must be a JSON object/);
});

test("nested key as an array is rejected", () => {
  const result = validateWriterPayload(
    JSON.stringify({ MainContact: [{ Email: "a@b.com" }] }),
    ALLOWED,
    MAX,
    NESTED
  );
  assert.ok(!result.ok);
  if (!result.ok) assert.match(result.error, /must be a JSON object/);
});

test("nested allowlist is only checked when the sub-entity is supplied", () => {
  const result = validateWriterPayload(
    JSON.stringify({ CustomerName: "Acme" }),
    ALLOWED,
    MAX,
    NESTED
  );
  assert.ok(result.ok);
});

test("an object or array where a plain value belongs is rejected", () => {
  // {"value": ...} is Acumatica's own wire format and would pass through unchecked.
  for (const payload of [
    { MainContact: { Email: { value: "a@b.com" } } },
    { Status: { value: "Active" } },
    { Status: ["Active"] },
  ]) {
    const result = validateWriterPayload(JSON.stringify(payload), ALLOWED, MAX, NESTED);
    assert.ok(!result.ok, JSON.stringify(payload));
    if (!result.ok) assert.match(result.error, /must be a plain value/);
  }
  assert.ok(!validateWriterPayload('{"MainContact":{"any":"thing"}}', ALLOWED, MAX).ok);
});

test("null, numbers and booleans are plain values", () => {
  const payload = { CustomerName: null, Status: true, Phone1: 5, MainContact: { Email: null } };
  assert.ok(validateWriterPayload(JSON.stringify(payload), ALLOWED, MAX, NESTED).ok);
});

test("a deeper object is checked against its own list", () => {
  const check = (address: unknown) =>
    validateWriterPayload(JSON.stringify({ MainContact: { Address: address } }), ALLOWED, MAX, NESTED);
  assert.ok(check({ City: "Macon" }).ok);
  for (const [address, message] of [
    [{ Zip: "1" }, /'MainContact\.Address' contains disallowed nested field\(s\): Zip/],
    ["Macon", /'MainContact\.Address' must be a JSON object/],
    [{ City: { value: "Macon" } }, /'MainContact\.Address\.City' must be a plain value/],
  ] as const) {
    const result = check(address);
    assert.ok(!result.ok);
    if (!result.ok) assert.match(result.error, message);
  }
});

test("overlong values and redaction placeholders are rejected at any depth", () => {
  const long = { MainContact: { Address: { City: "x".repeat(256) } } };
  const hidden = { MainContact: { Email: "[REDACTED]" } };
  for (const [payload, message] of [[long, /City' is too long/], [hidden, /Email' contains a redaction placeholder/]] as const) {
    const result = validateWriterPayload(JSON.stringify(payload), ALLOWED, MAX, NESTED);
    assert.ok(!result.ok);
    if (!result.ok) assert.match(result.error, message);
  }
  assert.ok(validateWriterPayload(JSON.stringify({ CustomerName: "x".repeat(255) }), ALLOWED, MAX).ok);
});
