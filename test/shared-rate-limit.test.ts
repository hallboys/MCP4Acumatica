// Copyright 2026 Hall Boys, Inc.
// SPDX-License-Identifier: Apache-2.0
//
// Both rate limits hold when a user's calls arrive in different isolates: each
// has its own AppEnv and client, and all share the user's TokenManager.

import { registerHooks } from "node:module";
import "./helpers/resolve-ts.ts";
import { test, mock } from "node:test";
import assert from "node:assert/strict";

const WORKERS = "export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }";
registerHooks({
  resolve: (specifier, context, next) =>
    specifier === "cloudflare:workers"
      ? { url: `data:text/javascript,${encodeURIComponent(WORKERS)}`, shortCircuit: true }
      : next(specifier, context),
});

const { TokenManager } = await import("../src/token-manager.ts");
const { buildAppEnv } = await import("../src/platform/cloudflare-app-env.ts");
const { AcumaticaClient } = await import("../src/lib/acumatica-client.ts");
const { RateLimitError } = await import("../src/lib/rate-limiter.ts");
mock.method(console, "log", () => {});
mock.method(console, "error", () => {});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function setup(limits: Record<string, string>) {
  const erp = { active: 0, peak: 0, calls: 0, status: 200, ms: 15 };
  const fake = mock.method(globalThis, "fetch", async () => {
    erp.calls++;
    erp.peak = Math.max(erp.peak, ++erp.active);
    await sleep(erp.ms);
    erp.active--;
    return Response.json({}, { status: erp.status });
  });
  const kv = new Map<string, string>();
  const objects = new Map<string, InstanceType<typeof TokenManager>>();
  const storages = new Map<string, Map<string, unknown>>();
  const bindings = {
    ACUMATICA_URL: "https://erp.example", ACUMATICA_TENANT: "Co", ACUMATICA_ENDPOINT_VERSION: "1",
    ACUMATICA_CLIENT_ID: "id", ACUMATICA_CLIENT_SECRET: "secret", COOKIE_ENCRYPTION_KEY: "ab".repeat(32), ...limits,
    TOKEN_STORE: { get: async (key: string) => kv.get(key) ?? null, put: async (key: string, value: string) => { kv.set(key, value); } },
    TOKEN_MANAGER: {
      idFromName: (name: string) => name,
      get: (name: string) => {
        let object = objects.get(name);
        if (!object) {
          const data = storages.get(name) ?? new Map<string, unknown>();
          storages.set(name, data);
          const storage = {
            get: async (key: string) => structuredClone(data.get(key)),
            put: async (key: string, value: unknown) => { data.set(key, structuredClone(value)); },
            delete: async (key: string) => data.delete(key),
          };
          object = new TokenManager({ storage } as never, bindings as never);
          objects.set(name, object);
        }
        return object;
      },
    },
  };
  const signIn = (user: string) =>
    bindings.TOKEN_MANAGER.get(user).setToken({ access_token: "a", refresh_token: "r", expires_at: Date.now() + 3600_000 });
  await signIn("u1");
  await signIn("u2");
  return {
    /** The next request for a slot fails, as when a deploy resets the object. */
    breakOnce: (user: string) => {
      const object = bindings.TOKEN_MANAGER.get(user);
      object.acquireCall = async () => { delete (object as { acquireCall?: unknown }).acquireCall; throw new Error("reset"); };
    },
    erp, kv, restart: () => objects.clear(), done: () => fake.mock.restore(),
    /** A call as a stateless request makes it: everything built anew. */
    call: async (user = "u1") => new AcumaticaClient(await buildAppEnv(bindings as never), user).get("Warehouse/W1", "t"),
  };
}

async function withServer(limits: Record<string, string>, run: (t: Awaited<ReturnType<typeof setup>>) => Promise<void>) {
  const t = await setup(limits);
  try {
    await run(t);
  } finally {
    t.done();
  }
}

test("eight separate requests at once: three run at a time, none is refused", () =>
  withServer({}, async ({ erp, call }) => {
    await Promise.all(Array.from({ length: 8 }, () => call()));
    assert.deepEqual([erp.peak, erp.calls], [3, 8]);
  }));

test("each user has their own slots", () =>
  withServer({ ACUMATICA_MAX_CONCURRENT: "1" }, async ({ erp, call }) => {
    await Promise.all([call("u1"), call("u2")]);
    assert.equal(erp.peak, 2);
  }));

test("a burst of separate requests uses up the minute, also after the object restarts", async () => {
  mock.timers.enable({ apis: ["Date"], now: 30_000_000 * 60_000 });
  try {
    await withServer({ ACUMATICA_MAX_PER_MINUTE: "5", ACUMATICA_MAX_CONCURRENT: "20" }, async ({ erp, kv, call, restart }) => {
      const results = await Promise.allSettled(Array.from({ length: 8 }, () => call()));
      assert.equal(results.filter((r) => r.status === "fulfilled").length, 5);
      restart();
      await assert.rejects(call(), (e: unknown) => e instanceof RateLimitError && e.limit === "per_minute");
      assert.equal(erp.calls, 5);
      assert.deepEqual([...kv.keys()].filter((key) => key.startsWith("ratelimit")), []);
      mock.timers.tick(60_000);
      await call();
    });
  } finally {
    mock.timers.reset();
  }
});

test("failed calls free their slots", () =>
  withServer({ ACUMATICA_MAX_CONCURRENT: "1" }, async ({ erp, call }) => {
    erp.status = 500;
    for (let i = 0; i < 3; i++) await assert.rejects(call(), (e: unknown) => !(e instanceof RateLimitError));
    erp.status = 200;
    await call();
    assert.equal(erp.calls, 4);
  }));

test("slots still count when the object restarts while calls run", () =>
  withServer({}, async ({ erp, call, restart }) => {
    erp.ms = 60;
    const first = Array.from({ length: 3 }, () => call());
    await sleep(20);
    restart();
    await Promise.all([...first, ...Array.from({ length: 3 }, () => call())]);
    assert.deepEqual([erp.peak, erp.calls], [3, 6]);
  }));

test("a slot given back stays free when the object restarts", () =>
  withServer({ ACUMATICA_MAX_CONCURRENT: "1", ACUMATICA_RATE_LIMIT_QUEUE_WAIT_MS: "0" }, async ({ call, restart }) => {
    await call();
    restart();
    await call();
  }));

test("callers whose queue breaks off queue again instead of all going ahead", () =>
  withServer({ ACUMATICA_MAX_CONCURRENT: "1" }, async ({ erp, call, breakOnce }) => {
    breakOnce("u1");
    await Promise.all(Array.from({ length: 3 }, () => call()));
    assert.deepEqual([erp.peak, erp.calls], [1, 3]);
  }));
