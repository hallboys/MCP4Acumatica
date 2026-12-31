// Copyright 2026 Hall Boys, Inc.
// SPDX-License-Identifier: Apache-2.0
//
// The sign-in routes (/authorize, /callback, /consent) against a fake
// Acumatica, mainly for a /callback that the browser opens more than once.

import "./helpers/resolve-ts.ts";
import "./helpers/text-modules.ts";
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";

const { AcumaticaAuthHandler } = await import("../src/auth/acumatica-auth-handler.ts");

const SITE = "https://mcp.test";
const ERP = "https://erp.example.com";
const REQUEST = {
  clientId: "client-1",
  redirectUri: "https://claude.example/cb",
  scope: ["mcp"],
  state: "client-state",
  codeChallenge: "abc",
};

const realFetch = globalThis.fetch;
const realLog = console.log;
const realError = console.error;
let events: Record<string, unknown>[];
let codes: Map<string, "new" | "used">;
let rejectAllCodes: boolean;
let rejection: () => Response;
let exchanges: string[];
let onExchange: (() => Promise<void>) | undefined;

beforeEach(() => {
  events = [];
  codes = new Map();
  exchanges = [];
  rejectAllCodes = false;
  rejection = () => Response.json({ error: "invalid_grant" }, { status: 400 });
  onExchange = undefined;
  console.error = () => {};
  console.log = (line: unknown) => {
    if (typeof line === "string" && line.startsWith("{")) events.push(JSON.parse(line));
  };
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.endsWith("/identity/connect/token")) {
      const code = new URLSearchParams(String(init?.body)).get("code")!;
      exchanges.push(code);
      const fresh = codes.get(code) === "new" && !rejectAllCodes;
      if (codes.has(code)) codes.set(code, "used");
      await onExchange?.();
      return fresh
        ? Response.json({ access_token: `token-for-${code}`, refresh_token: "r", expires_in: 3600 })
        : rejection();
    }
    if (url.endsWith("/identity/connect/userinfo")) {
      return Response.json({ preferred_username: "alice", name: "Alice" });
    }
    if (url.includes("/api/odata/gi")) return Response.json({ value: [] });
    throw new Error(`unexpected request to ${url}`);
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
  console.log = realLog;
  console.error = realError;
});

function makeSite() {
  const kv = new Map<string, string>();
  const ttls = new Map<string, number | undefined>();
  const completed: { request: unknown; userId: string }[] = [];
  const env = {
    ACUMATICA_URL: ERP,
    ACUMATICA_TENANT: "Test",
    ACUMATICA_ENDPOINT_VERSION: "25.200.001",
    ACUMATICA_CLIENT_ID: "app",
    ACUMATICA_CLIENT_SECRET: "secret",
    COOKIE_ENCRYPTION_KEY: "ab".repeat(32),
    TOKEN_STORE: {
      get: async (key: string) => kv.get(key) ?? null,
      put: async (key: string, value: string, options?: { expirationTtl?: number }) => {
        kv.set(key, value);
        ttls.set(key, options?.expirationTtl);
      },
      delete: async (key: string) => void kv.delete(key),
    },
    TOKEN_MANAGER: { idFromName: (n: string) => n, get: () => ({ setToken: async () => {} }) },
    OAUTH_PROVIDER: {
      parseAuthRequest: async () => ({ ...REQUEST }),
      completeAuthorization: async (opts: { request: unknown; userId: string }) => {
        completed.push(opts);
        return { redirectTo: "https://claude.example/cb?code=done" };
      },
    },
  };
  const open = (path: string, cookie?: string, init: RequestInit = {}) =>
    AcumaticaAuthHandler.request(
      `${SITE}${path}`,
      { ...init, headers: { ...(init.headers as object), ...(cookie ? { cookie } : {}) } },
      env as never
    );
  return { kv, ttls, env, completed, open };
}

/** What a browser keeps from a reply: the state cookie, and where it goes next. */
function follow(reply: Response) {
  const setCookies = reply.headers.getSetCookie();
  assert.ok(setCookies.length <= 1, "at most one state cookie per reply");
  for (const c of setCookies) {
    assert.match(c, /^acu_oauth_state=[0-9a-f-]{36}; HttpOnly; Secure; SameSite=Lax; Path=\/; Max-Age=600$/);
  }
  return {
    status: reply.status,
    location: reply.headers.get("location") ?? "",
    cookie: setCookies[0]?.split(";")[0],
  };
}

let nextCode = 0;
/** Acumatica's login: a signed-in user is sent back with a new code. */
function acumaticaLogin(location: string) {
  const url = new URL(location);
  assert.equal(url.origin + url.pathname, `${ERP}/identity/connect/authorize`);
  const code = `code-${++nextCode}`;
  codes.set(code, "new");
  return { code, callback: `/callback?code=${code}&state=${url.searchParams.get("state")}` };
}

test("a normal sign-in works and passes the client's request on unchanged", async () => {
  const site = makeSite();
  const start = follow(await site.open("/authorize"));
  const login = acumaticaLogin(start.location);
  const back = follow(await site.open(login.callback, start.cookie));
  assert.equal(back.status, 302);
  assert.match(back.location, /^\/consent\?id=/);
  const stateTtls = [...site.ttls].filter(([k]) => k.startsWith("acumatica_state"));
  assert.equal(stateTtls.length, 2);
  for (const [key, ttl] of stateTtls) assert.equal(ttl, 600, key);

  const id = back.location.split("=")[1];
  const done = await site.open("/consent", undefined, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: `consent_id=${id}`,
  });
  assert.equal(done.headers.get("location"), "https://claude.example/cb?code=done");
  assert.equal(site.completed.length, 1);
  assert.deepEqual(site.completed[0].request, REQUEST, "no field of ours is added");
  assert.equal(site.completed[0].userId, "alice");
});

test("a second /callback after a dropped first one starts over and ends signed in", async () => {
  const site = makeSite();
  const start = follow(await site.open("/authorize"));
  const login = acumaticaLogin(start.location);

  // The browser drops the first reply, so its cookie change is lost as well.
  await site.open(login.callback, start.cookie);
  const second = follow(await site.open(login.callback, start.cookie));
  assert.equal(second.status, 302);
  assert.deepEqual(exchanges, [login.code], "the used code is not sent again");

  const again = acumaticaLogin(second.location);
  assert.notEqual(again.callback, login.callback);
  const back = follow(await site.open(again.callback, second.cookie));
  assert.match(back.location, /^\/consent\?id=/);

  const pending = JSON.parse(site.kv.get(`consent:${back.location.split("=")[1]}`)!);
  assert.deepEqual(pending.oauthReqInfo, REQUEST);
  assert.equal(pending.acumaticaTokens.access_token, `token-for-${again.code}`);
  const restart = events.find((e) => e.eventType === "login_restarted");
  assert.equal(restart?.reason, "callback_repeated");
});

test("two /callback requests at the same moment: whichever reply counts leads on", async () => {
  const site = makeSite();
  const start = follow(await site.open("/authorize"));
  const login = acumaticaLogin(start.location);

  const replies = (
    await Promise.all([site.open(login.callback, start.cookie), site.open(login.callback, start.cookie)])
  ).map(follow);
  assert.equal(exchanges.length, 2, "both saw the state before either used it up");
  const consent = replies.filter((r) => r.location.startsWith("/consent"));
  const restarted = replies.filter((r) => r.location.startsWith(ERP));
  assert.equal(consent.length, 1);
  assert.equal(restarted.length, 1);

  const again = acumaticaLogin(restarted[0].location);
  const back = follow(await site.open(again.callback, restarted[0].cookie));
  assert.match(back.location, /^\/consent\?id=/);
});

test("the second /callback arrives while the first one still waits for Acumatica", async () => {
  const site = makeSite();
  const start = follow(await site.open("/authorize"));
  const login = acumaticaLogin(start.location);

  let finish!: () => void;
  const gate = new Promise<void>((r) => (finish = r));
  onExchange = () => gate;
  const first = site.open(login.callback, start.cookie);
  while (exchanges.length === 0) await new Promise((r) => setImmediate(r));

  const second = follow(await site.open(login.callback, start.cookie));
  assert.ok(second.location.startsWith(ERP));
  finish();
  // The browser may still apply the cookies of this late reply.
  const late = follow(await first);
  const again = acumaticaLogin(second.location);
  const back = follow(await site.open(again.callback, late.cookie ?? second.cookie));
  assert.match(back.location, /^\/consent\?id=/);
});

test("a rejected code starts over also when Acumatica's 400 does not name the error", async () => {
  for (const reply of [
    () => new Response("<html>Bad Request</html>", { status: 400 }),
    () => new Response("", { status: 400 }),
  ]) {
    const site = makeSite();
    rejection = reply;
    const start = follow(await site.open("/authorize"));
    const login = acumaticaLogin(start.location);
    codes.set(login.code, "used");
    assert.ok(follow(await site.open(login.callback, start.cookie)).location.startsWith(ERP));
  }
});

test("other token errors go straight to their error page", async () => {
  for (const reply of [
    () => Response.json({ error: "invalid_client" }, { status: 400 }),
    () => new Response("down", { status: 503 }),
  ]) {
    const site = makeSite();
    rejectAllCodes = true;
    rejection = reply;
    const start = follow(await site.open("/authorize"));
    assert.equal((await site.open(acumaticaLogin(start.location).callback, start.cookie)).status, 502);
    assert.ok(!events.some((e) => e.eventType === "login_restarted"));
  }
});

test("a code that Acumatica keeps rejecting ends in the error page, not in a loop", async () => {
  const site = makeSite();
  rejectAllCodes = true;
  let step = follow(await site.open("/authorize"));
  let rounds = 0;
  while (step.location.startsWith(ERP)) {
    assert.ok(++rounds <= 10, "endless redirect");
    step = follow(await site.open(acumaticaLogin(step.location).callback, step.cookie));
  }
  assert.equal(step.status, 502);
  assert.equal(rounds, 3, "the first try and two restarts");
});

test("repeated /callback requests cannot restart one sign-in without end", async () => {
  const site = makeSite();
  let step = follow(await site.open("/authorize"));
  let rounds = 0;
  while (step.location.startsWith(ERP)) {
    assert.ok(++rounds <= 10, "endless redirect");
    const login = acumaticaLogin(step.location);
    await site.open(login.callback, step.cookie);
    step = follow(await site.open(login.callback, step.cookie));
  }
  assert.equal(step.status, 400);
  assert.equal(rounds, 3);
});

test("another browser cannot use a state, neither a new nor a used one", async () => {
  for (const useItFirst of [false, true]) {
    for (const cookie of [undefined, "acu_oauth_state=something-else"]) {
      const site = makeSite();
      const start = follow(await site.open("/authorize"));
      const login = acumaticaLogin(start.location);
      if (useItFirst) await site.open(login.callback, start.cookie);
      const before = exchanges.length;

      assert.equal((await site.open(login.callback, cookie)).status, 400);
      assert.equal(exchanges.length, before, "the code is not sent");
      // Both records are gone, so the right cookie does not help afterwards.
      assert.equal((await site.open(login.callback, start.cookie)).status, 400);
      assert.deepEqual([...site.kv.keys()].filter((k) => k.startsWith("acumatica_state")), []);
    }
  }
});

test("an unknown or expired state is still refused", async () => {
  const site = makeSite();
  const reply = await site.open("/callback?code=x&state=gone", "acu_oauth_state=gone");
  assert.equal(reply.status, 400);
  assert.match(await reply.text(), /Invalid or expired state/);
  assert.deepEqual(exchanges, []);
});

test("a state saved by the version before this one still works", async () => {
  const site = makeSite();
  codes.set("old", "new");
  site.kv.set("acumatica_state:s1", JSON.stringify(REQUEST));
  const back = follow(await site.open("/callback?code=old&state=s1", "acu_oauth_state=s1"));
  assert.match(back.location, /^\/consent\?id=/);
});

test("a KV failure while deleting a used state does not break the sign-in", async (t) => {
  t.mock.method(console, "warn", () => {});
  const site = makeSite();
  const start = follow(await site.open("/authorize"));
  site.env.TOKEN_STORE.delete = async () => { throw new Error("KV DELETE failed: 429 Too Many Requests"); };
  const back = follow(await site.open(acumaticaLogin(start.location).callback, start.cookie));
  assert.match(back.location, /^\/consent\?id=/);
});

test("a KV failure while saving the copy of a used state does not break the sign-in", async () => {
  const site = makeSite();
  const start = follow(await site.open("/authorize"));
  const login = acumaticaLogin(start.location);
  const put = site.env.TOKEN_STORE.put;
  site.env.TOKEN_STORE.put = async (key, value) => {
    if (key.startsWith("acumatica_state_used:")) throw new Error("KV down");
    return put(key, value);
  };
  const back = follow(await site.open(login.callback, start.cookie));
  assert.match(back.location, /^\/consent\?id=/);
});
