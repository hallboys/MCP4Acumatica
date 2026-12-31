// Copyright 2026 Hall Boys, Inc.
// SPDX-License-Identifier: Apache-2.0
//
// The in-memory copy of the GI registry is shared by every user of an isolate.

import "./helpers/resolve-ts.ts";
import { test, mock } from "node:test";
import assert from "node:assert/strict";

const { getGiRegistry, resetGiRegistryMemo } = await import("../src/lib/gi-registry-build.ts");
mock.method(console, "log", () => {});
mock.method(console, "error", () => {});

const METADATA = `<edmx:Edmx Version="4.0"><edmx:DataServices><Schema Namespace="PX.Data">
<EntityContainer Name="Default"/></Schema></edmx:DataServices></edmx:Edmx>`;

/** Only "admin" may read the feed GIs. `gi` is the one GI they list. */
async function withRegistry(run: (t: {
  names: (user: string) => Promise<string[] | null>;
  kv: Map<string, string>;
  feed: { gi: string; requests: number };
}) => Promise<void>) {
  mock.timers.enable({ apis: ["Date"], now: 1_800_000_000_000 });
  resetGiRegistryMemo();
  const kv = new Map<string, string>();
  const feed = { gi: "One", requests: 0 };
  const fake = mock.method(globalThis, "fetch", async (input: unknown, init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    if (path.includes("$metadata")) return new Response(METADATA);
    feed.requests++;
    if (new Headers(init?.headers).get("authorization") !== "Bearer admin") return new Response("{}", { status: 403 });
    return Response.json({ value: path.endsWith("/MCPGIs") ? [{ Name: feed.gi, DesignID: "1" }] : [] });
  });
  const env = {
    ACUMATICA_URL: "https://erp.example", ACUMATICA_TENANT: "Co", ACUMATICA_ENDPOINT_VERSION: "1",
    rateLimits: { maxConcurrent: 10, maxPerMinute: 1000, queueWaitMs: 0 },
    store: {
      get: async (key: string) => kv.get(key) ?? null,
      put: async (key: string, value: string) => { kv.set(key, value); },
    },
    tokenProvider: { getAccessToken: async (user: string) => ({ status: "ok", accessToken: user }) },
  };
  try {
    await run({
      kv, feed,
      names: async (user) => (await getGiRegistry(env as never, user))?.gis.map((g) => g.giName) ?? null,
    });
  } finally {
    fake.mock.restore();
    mock.timers.reset();
    resetGiRegistryMemo();
  }
}

test("one user without access to the feeds does not switch the gate off for others", () =>
  withRegistry(async ({ names }) => {
    assert.equal(await names("clerk"), null);
    assert.deepEqual(await names("admin"), ["One"]);
    assert.deepEqual(await names("clerk"), ["One"]);
  }));

test("a failed build is not repeated on every call, but is tried again later", () =>
  withRegistry(async ({ names, feed }) => {
    await names("clerk");
    const requests = feed.requests;
    await names("clerk");
    assert.equal(feed.requests, requests);
    mock.timers.tick(5 * 60_000);
    await names("clerk");
    assert.ok(feed.requests > requests);
  }));

test("a cache cleared in another isolate is noticed within a minute", () =>
  withRegistry(async ({ names, kv, feed }) => {
    assert.deepEqual(await names("admin"), ["One"]);
    feed.gi = "Two";
    kv.clear(); // what acumatica_clear_cache does, without this isolate's memo
    mock.timers.tick(61_000);
    assert.deepEqual(await names("admin"), ["Two"]);
  }));

test("a stale registry stays in force when it cannot be rebuilt", () =>
  withRegistry(async ({ names }) => {
    await names("admin");
    mock.timers.tick(2 * 3600_000);
    assert.deepEqual(await names("clerk"), ["One"]);
  }));
