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
  feed: { gi: string; requests: number; metadata: string; diesAt: string };
  env: Record<string, unknown>;
}) => Promise<void>) {
  mock.timers.enable({ apis: ["Date"], now: 1_800_000_000_000 });
  resetGiRegistryMemo();
  const kv = new Map<string, string>();
  const feed = { gi: "One", requests: 0, metadata: METADATA, diesAt: "" };
  const fake = mock.method(globalThis, "fetch", async (input: unknown, init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    if (path.includes("$metadata")) return new Response(feed.metadata);
    feed.requests++;
    if (feed.diesAt && String(input).includes(feed.diesAt)) return new Response("", { status: 401 });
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
    tokenProvider: {
      getAccessToken: async (user: string, rejected?: string) =>
        rejected ? { status: "reauth", message: "sign in again" } : { status: "ok", accessToken: user },
    },
  };
  try {
    await run({
      kv, feed, env,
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

test("a login that dies late in the build asks for a new sign-in", async () => {
  const parameterized = METADATA.replace(
    '<EntityContainer Name="Default"/>',
    `<Function Name="One"><Parameter Name="P" Type="Edm.String"/><ReturnType Type="Edm.String"/></Function>
<EntityContainer Name="Default"><FunctionImport Name="One_WithParameters" Function="PX.Data.One"/></EntityContainer>`
  );
  for (const diesAt of ["MCPGIParams", "skip="]) {
    await withRegistry(async ({ names, feed, env }) => {
      feed.metadata = parameterized;
      if (diesAt === "skip=") env.ACUMATICA_MAX_RECORDS = "1"; // so the feed has a second page
      feed.diesAt = diesAt;
      await assert.rejects(names("admin"), { name: "ReauthRequiredError" }, diesAt);
      // Not remembered as a failed build: after the sign-in it works at once.
      feed.diesAt = "";
      delete env.ACUMATICA_MAX_RECORDS;
      assert.deepEqual(await names("admin"), ["One"]);
    });
  }
});
