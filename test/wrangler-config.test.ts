// Copyright 2026 Hall Boys, Inc.
// SPDX-License-Identifier: Apache-2.0

import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";

// agents 0.38+ uses WeakRef. Workers enables it by default only from this
// compatibility date; before it, a config without the flag deploys cleanly and
// then answers every /mcp request with a 500.
const WEAK_REF_DEFAULT_DATE = "2025-05-05";

// Like the guard test in acumatica-target.test.ts, this reads the working tree,
// so in an operator's checkout it also covers their real deploy configs.
const root = new URL("../", import.meta.url);
const configs = readdirSync(root).filter((f) => /^wrangler.*\.jsonc$/.test(f));

test("wrangler.jsonc is among the checked configs", () => {
  assert.ok(configs.includes("wrangler.jsonc"));
});

for (const file of configs) {
  test(`${file} enables WeakRef`, () => {
    // Whole-line comments only, so a commented-out flag does not count.
    const text = readFileSync(new URL(file, root), "utf8").replace(/^\s*\/\/.*$/gm, "");
    const date = /"compatibility_date"\s*:\s*"([^"]+)"/.exec(text)?.[1] ?? "";
    const flags = /"compatibility_flags"\s*:\s*\[([^\]]*)\]/.exec(text)?.[1] ?? "";
    assert.ok(!flags.includes('"disable_weak_ref"'), `${file} disables WeakRef`);
    assert.ok(
      flags.includes('"enable_weak_ref"') || date >= WEAK_REF_DEFAULT_DATE,
      `${file}: add "enable_weak_ref" to compatibility_flags (compatibility_date is ${date || "missing"})`,
    );
  });
}

for (const file of configs) {
  test(`${file} configures the AuditLog object completely or not at all`, () => {
    // Without the binding, logging falls back to the session object. A binding
    // without its migration entry (or the reverse) is an incomplete setup.
    const text = readFileSync(new URL(file, root), "utf8").replace(/^\s*\/\/.*$/gm, "");
    const bound = /"name"\s*:\s*"AUDIT_LOG"\s*,\s*"class_name"\s*:\s*"AuditLog"/.test(text);
    const migrated = /"new_sqlite_classes"\s*:\s*\[[^\]]*"AuditLog"[^\]]*\]/.test(text);
    assert.equal(bound, migrated, `${file}: AUDIT_LOG binding and AuditLog migration must go together`);
  });
}
