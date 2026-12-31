// Copyright 2026 Hall Boys, Inc.
// SPDX-License-Identifier: Apache-2.0

import "./helpers/resolve-ts.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const { buildAppEnv } = await import("../src/platform/cloudflare-app-env.ts");

// Every string setting declared on AppEnv, read from the source so that a
// setting added later is checked too.
const source = readFileSync(new URL("../src/types/acumatica.ts", import.meta.url), "utf8");
const appEnvBlock = source.slice(source.indexOf("export interface AppEnv {")).split("\n}\n")[0]!;
const SETTINGS = [...appEnvBlock.matchAll(/^ {2}([A-Z][A-Z0-9_]+)\??: string;/gm)].map((m) => m[1]!);

const bindings = (kv: Record<string, string> = {}, extra: Record<string, unknown> = {}) =>
  ({
    ...Object.fromEntries(SETTINGS.map((name) => [name, `value of ${name}`])),
    TOKEN_STORE: { get: async (key: string) => kv[key] ?? null },
    TOKEN_MANAGER: {},
    ...extra,
  }) as never;

test("every setting reaches the tools, including the host/tenant guard's", async () => {
  assert.ok(SETTINGS.length >= 20, "settings were not parsed");
  assert.ok(SETTINGS.includes("ACUMATICA_PRODUCTION_HOST"));
  const env = (await buildAppEnv(bindings())) as unknown as Record<string, unknown>;
  for (const name of SETTINGS) assert.equal(env[name], `value of ${name}`, name);
});

test("rate limits are resolved, with the admin override winning", async () => {
  const env = await buildAppEnv(
    bindings({ "config:rate_limit_max_concurrent": "7" }, { ACUMATICA_MAX_CONCURRENT: "5", ACUMATICA_MAX_PER_MINUTE: "90" })
  );
  assert.equal(env.rateLimits?.maxConcurrent, 7);
  assert.equal(env.rateLimits?.maxPerMinute, 90);
});

test("the index store is present only when its bucket is bound", async () => {
  assert.equal((await buildAppEnv(bindings())).indexStore, undefined);
  assert.ok((await buildAppEnv(bindings({}, { INDEX_STORE: {} }))).indexStore);
});
