// Copyright 2026 Hall Boys, Inc.
// SPDX-License-Identifier: Apache-2.0
//
// A login that Acumatica ends before its token expires, e.g. because access was
// revoked. The real TokenManager and AcumaticaClient against a fake Acumatica.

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
const { DOTokenProvider } = await import("../src/platform/do-token-provider.ts");
const { AcumaticaClient } = await import("../src/lib/acumatica-client.ts");
const { ReauthRequiredError } = await import("../src/auth/acumatica-oauth.ts");
const { encryptString } = await import("../src/lib/crypto.ts");
const { TOOLS } = await import("../src/tools/tool-catalog.ts");
const { executeTool } = await import("../src/tools/call-tool.ts");
const { resetGiRegistryMemo } = await import("../src/lib/gi-registry-build.ts");
const logged: string[] = [];
mock.method(console, "log", (line: string) => { logged.push(line); });
mock.method(console, "error", (line: string) => { logged.push(line); });

const HOUR = 3600_000;
const KEY = "ab".repeat(32);

async function withLogin(run: (t: Awaited<ReturnType<typeof setup>>) => Promise<void>) {
  mock.timers.enable({ apis: ["Date"], now: 1_800_000_000_000 });
  resetGiRegistryMemo();
  logged.length = 0;
  const t = await setup();
  try {
    await run(t);
  } finally {
    t.fake.mock.restore();
    mock.timers.reset();
    resetGiRegistryMemo();
  }
}

async function setup() {
  const kv = new Map<string, string>();
  const storage = new Map<string, unknown>();
  /** What the fake Acumatica accepts, and what it was asked. */
  const erp = {
    valid: new Set(["access-0"]),
    refresh: "refresh-0" as string | null,
    refreshStatus: 400,
    refreshes: 0,
    /** Runs while a refresh is under way. */
    duringRefresh: async () => {},
    sent: [] as string[],
    kvFails: false,
  };
  const fake = mock.method(globalThis, "fetch", async (input: unknown, init?: RequestInit) => {
    const { pathname } = new URL(String(input));
    if (pathname === "/identity/connect/token") {
      erp.refreshes++;
      const given = new URLSearchParams(String(init!.body)).get("refresh_token");
      const known = given === erp.refresh;
      await erp.duringRefresh();
      if (!known) return Response.json({ error: "invalid_grant" }, { status: erp.refreshStatus });
      const access_token = `access-${erp.refreshes}`;
      erp.valid.add(access_token);
      erp.refresh = `refresh-${erp.refreshes}`;
      return Response.json({ access_token, refresh_token: erp.refresh, expires_in: 3600 });
    }
    const token = new Headers(init?.headers).get("authorization")!.replace("Bearer ", "");
    erp.sent.push(`${init?.method} ${token}`);
    return erp.valid.has(token) ? Response.json({ WarehouseID: { value: "W1" } }) : new Response("", { status: 401 });
  });
  const store = {
    get: async (key: string) => kv.get(key) ?? null,
    put: async (key: string, value: string) => { if (erp.kvFails) throw new Error("KV down"); kv.set(key, value); },
    delete: async (key: string) => { kv.delete(key); },
  };
  const settings = {
    ACUMATICA_URL: "https://erp.example", ACUMATICA_TENANT: "Co", ACUMATICA_ENDPOINT_VERSION: "1",
    ACUMATICA_CLIENT_ID: "id", ACUMATICA_CLIENT_SECRET: "secret", COOKIE_ENCRYPTION_KEY: KEY,
  };
  const ctx = {
    storage: {
      get: async (key: string) => storage.get(key),
      put: async (key: string, value: unknown) => { storage.set(key, value); },
      delete: async (key: string) => storage.delete(key),
    },
  };
  const manager = new TokenManager(ctx as never, { ...settings, TOKEN_STORE: store } as never);
  const env = {
    ...settings, store,
    rateLimits: { maxConcurrent: 10, maxPerMinute: 1000, queueWaitMs: 0 },
    tokenProvider: new DOTokenProvider({ idFromName: (name: string) => name, get: () => manager } as never),
  };
  const signIn = async (access_token: string, refresh_token: string) => {
    erp.valid.add(access_token);
    erp.refresh = refresh_token;
    await manager.setToken({
      access_token, refresh_token: await encryptString(refresh_token, KEY), expires_at: Date.now() + HOUR,
    });
  };
  await signIn("access-0", "refresh-0");
  const client = new AcumaticaClient(env as never, "u1");
  return {
    erp, fake, env, kv, manager, signIn,
    read: () => client.get("Warehouse/W1", "t"),
    write: () => client.put("Warehouse", "t", { WarehouseID: { value: "W1" } }),
    revokeAccess: () => erp.valid.clear(),
    revokeAll: () => { erp.valid.clear(); erp.refresh = null; },
  };
}

test("a working token is used as it is", () =>
  withLogin(async ({ erp, read }) => {
    await read();
    assert.deepEqual([erp.sent, erp.refreshes], [["GET access-0"], 0]);
  }));

test("a rejected token is refreshed and the call succeeds", () =>
  withLogin(async ({ erp, read, write, revokeAccess }) => {
    revokeAccess();
    await read();
    assert.deepEqual([erp.sent, erp.refreshes], [["GET access-0", "GET access-1"], 1]);
    await write();
    assert.deepEqual([erp.sent.at(-1), erp.refreshes], ["PUT access-1", 1]);
    assert.ok(logged.some((line) => line.includes("rejected_by_acumatica")));
    assert.doesNotMatch(logged.join("\n"), /access-\d|refresh-\d/);
  }));

test("a write that was refused is sent once more with the fresh token", () =>
  withLogin(async ({ erp, write, revokeAccess }) => {
    revokeAccess();
    await write();
    assert.deepEqual(erp.sent, ["PUT access-0", "PUT access-1"]);
  }));

test("a login that is fully revoked asks for a new sign-in at once", () =>
  withLogin(async ({ erp, read, write, revokeAll, signIn }) => {
    revokeAll();
    await assert.rejects(read(), ReauthRequiredError);
    await assert.rejects(write(), ReauthRequiredError);
    assert.deepEqual(erp.sent, ["GET access-0", "PUT access-0"]);
    await signIn("access-new", "refresh-new");
    await read();
    assert.equal(erp.sent.at(-1), "GET access-new");
  }));

test("a refresh that fails for the moment does not end the login", () =>
  withLogin(async ({ erp, read, revokeAll }) => {
    revokeAll();
    erp.refreshStatus = 503;
    await assert.rejects(read(), (error: Error) => !(error instanceof ReauthRequiredError) && /try again/.test(error.message));
  }));

test("calls rejected at the same time share one refresh", () =>
  withLogin(async ({ erp, read, revokeAccess }) => {
    revokeAccess();
    await Promise.all(Array.from({ length: 6 }, read));
    assert.equal(erp.refreshes, 1);
  }));

test("a 401 that a fresh token does not cure is not refreshed again and again", () =>
  withLogin(async ({ erp, read, revokeAccess, signIn }) => {
    const refused = () => {
      revokeAccess();
      return assert.rejects(read(), /Authentication failed/);
    };
    revokeAccess();
    await read();
    for (let i = 0; i < 5; i++) await refused();
    assert.equal(erp.refreshes, 1);
    // Refused without a second, pointless request.
    assert.equal(erp.sent.length, 2 + 5);

    mock.timers.tick(30 * 60_000);
    revokeAccess();
    await read();
    assert.equal(erp.refreshes, 2);

    // A new sign-in starts afresh.
    await signIn("access-new", "refresh-new");
    revokeAccess();
    await read();
    assert.equal(erp.refreshes, 3);
  }));

test("a sign-in during the refresh of the old login wins", async () => {
  for (const oldLogin of ["dead", "refreshable"]) {
    await withLogin(async ({ erp, read, manager, revokeAll, revokeAccess, signIn }) => {
      if (oldLogin === "dead") revokeAll();
      else revokeAccess();
      erp.duringRefresh = () => signIn("access-new", "refresh-new");
      await read();
      assert.equal(erp.sent.at(-1), "GET access-new", oldLogin);
      assert.deepEqual(await manager.getAccessToken("u1"), { status: "ok", accessToken: "access-new" });
    });
  }
});

test("a rejected call that joins a plain lookup still gets a fresh token", () =>
  withLogin(async ({ manager, revokeAccess }) => {
    revokeAccess();
    const [plain, rejected] = await Promise.all([
      manager.getAccessToken("u1"), manager.getAccessToken("u1", "access-0"),
    ]);
    assert.deepEqual([plain, rejected], [
      { status: "ok", accessToken: "access-0" }, { status: "ok", accessToken: "access-1" },
    ]);
  }));

test("a failing backup copy neither fails the call nor lifts the refresh limit", () =>
  withLogin(async ({ erp, manager, revokeAccess }) => {
    erp.kvFails = true;
    revokeAccess();
    let token = "access-0";
    for (let i = 0; i < 5; i++) {
      const result = await manager.getAccessToken("u1", token);
      assert.equal(result.status, "ok");
      token = (result as { accessToken: string }).accessToken;
    }
    assert.equal(erp.refreshes, 1);
  }));

test("an expired token is still refreshed before it is used", () =>
  withLogin(async ({ erp, read }) => {
    mock.timers.tick(HOUR);
    await read();
    assert.deepEqual([erp.sent, erp.refreshes], [["GET access-1"], 1]);
  }));

// These tools read inquiry details first, and used to report a dead login as
// "details unavailable".
for (const [name, args] of [
  ["acumatica_run_inquiry", { inquiryName: "One" }],
  ["acumatica_describe_inquiry", { inquiryName: "One" }],
  ["acumatica_list_generic_inquiries", {}],
  ["acumatica_get_warehouse", { warehouseID: "W1" }],
  ["acumatica_list_entities", { entityName: "Warehouse", filterExpression: "WarehouseID eq 'W1'" }],
] as const) {
  for (const [when, end] of [["revoked", 0], ["expired", HOUR]] as const) {
    for (const registry of ["cached", "missing"]) {
      test(`${name} asks for a new sign-in when the login is ${when} (GI registry ${registry})`, () =>
        withLogin(async ({ env, kv, revokeAll }) => {
          revokeAll();
          mock.timers.tick(end);
          if (registry === "cached") {
            const gis = [{ giName: "One", fields: [] }];
            kv.set("cache:gi_registry", JSON.stringify({ builtAt: new Date().toISOString(), gis }));
          }
          let askedToSignIn = 0;
          const reply = await executeTool(TOOLS.find((tool) => tool.name === name)!, args, {
            env, username: "u1", client: {},
            recordAudit: async () => {},
            onReauthRequired: async () => { askedToSignIn++; },
          } as never);
          assert.equal(askedToSignIn, 1, reply.content[0].text);
        }));
    }
  }
}
