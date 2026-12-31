// Copyright 2026 Hall Boys, Inc.
// SPDX-License-Identifier: Apache-2.0
//
// The MCP 2026-07-28 path, called with real HTTP requests against fake
// Cloudflare bindings and a fake Acumatica.

import "./helpers/resolve-ts.ts";
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { callCounter } from "./helpers/call-counter.ts";

const { handleMcp2026, isMcp2026Enabled, isMcp2026Request, withMcp2026 } = await import("../src/mcp-2026.ts");
const logged: string[] = [];
mock.method(console, "log", (line: string) => { logged.push(line); });
mock.method(console, "error", (line: string) => { logged.push(line); });

type Json = Record<string, any>;
const VERSION = "2026-07-28";
const WRITER = "acumatica_create_or_update_customer";
const META = {
  "io.modelcontextprotocol/protocolVersion": VERSION,
  "io.modelcontextprotocol/clientInfo": { name: "test-client", version: "9" },
  "io.modelcontextprotocol/clientCapabilities": {},
};

function modern(method: string, params: Json = {}): Request {
  return new Request("https://mcp.example/mcp", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": VERSION,
      "Mcp-Method": method,
      ...(params.name ? { "Mcp-Name": params.name } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { ...params, _meta: META } }),
  });
}

function sessionInitialize(): Request {
  return new Request("https://mcp.example/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "initialize",
      params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "old", version: "1" } },
    }),
  });
}

function setup(options: { token?: "ok" | "reauth"; audit?: "ok" | "fails"; r2?: "ok" | "fails"; kv?: Record<string, string>; vars?: Json } = {}) {
  const kv = new Map(Object.entries(options.kv ?? {}));
  const audit: { user: string; entry: Json }[] = [];
  const files: string[] = [];
  const revoked: string[] = [];
  let kvReads = 0;
  const down = { kv: false, index: false };
  const calls = callCounter();
  const env = {
    MCP_2026_ENABLED: "true",
    ACUMATICA_URL: "https://erp.example",
    ACUMATICA_TENANT: "Co",
    ACUMATICA_ENDPOINT_VERSION: "1",
    ...options.vars,
    TOKEN_STORE: {
      get: async (key: string) => {
        if (key.startsWith("config:")) {
          kvReads++;
          if (down.kv) throw new Error("KV down");
        }
        return kv.get(key) ?? null;
      },
      put: async (key: string, value: string) => { kv.set(key, value); },
    },
    TOKEN_MANAGER: {
      idFromName: (name: string) => name,
      get: (user: string) => ({
        ...calls(user),
        getAccessToken: async () =>
          options.token === "reauth" ? { status: "reauth" } : { status: "ok", accessToken: `token-of-${user}` },
      }),
    },
    AUDIT_LOG: {
      idFromName: (name: string) => name,
      get: (user: string) => ({
        append: async (entries: Json[]) => {
          if (options.audit === "fails") throw new Error("down");
          audit.push(...entries.map((entry) => ({ user, entry })));
        },
      }),
    },
    INDEX_STORE: {
      head: async () => { if (down.index) throw new Error("R2 down"); return {}; },
      get: async () => null,
    },
    mcp4acumatica_logs: { put: async (_key: string, body: string) => {
      if (options.r2 === "fails") throw new Error("R2 down");
      files.push(body);
    } },
    OAUTH_PROVIDER: {
      // Two pages, to check that both are read.
      listUserGrants: async (user: string, page?: { cursor?: string }) =>
        page?.cursor ? { items: [{ id: "g2" }] } : { items: [{ id: "g1" }], cursor: "next" },
      revokeGrant: async (id: string, user: string) => { revoked.push(`${user}:${id}`); },
    },
  };
  const send = async (request: Request, username: string | undefined = "jane") => {
    const background: Promise<unknown>[] = [];
    const ctx = {
      props: username ? { acumaticaUsername: username } : {},
      waitUntil: (work: Promise<unknown>) => { background.push(work); },
    };
    const response = await handleMcp2026(request, env as never, ctx as never);
    const text = await response.text();
    await Promise.all(background);
    const data = text.split("\n").filter((line) => line.startsWith("data:")).at(-1)?.slice(5) ?? text;
    return { status: response.status, headers: response.headers, body: JSON.parse(data) as Json, background: background.length };
  };
  return { env, kv, audit, files, revoked, down, send, kvReads: () => kvReads };
}

async function withAcumatica<T>(run: () => Promise<T>): Promise<T> {
  const fake = mock.method(globalThis, "fetch", async (input: unknown, init?: RequestInit) => {
    const id = new URL(String(input)).pathname.split("/").at(-1);
    if (id === "ECHO") return Response.json({ message: "Bad filter: TaxID eq '123-45-6789'" }, { status: 400 });
    const token = new Headers(init?.headers).get("authorization");
    return Response.json({ CustomerID: { value: id }, Note: { value: token }, SSN: { value: "123-45-6789" } });
  });
  try {
    return await run();
  } finally {
    fake.mock.restore();
  }
}

const getCustomer = (customerID: string) =>
  modern("tools/call", { name: "acumatica_get_customer", arguments: { customerID } });

test("off unless the variable is exactly true", async () => {
  for (const value of [undefined, "", "false", "1", "yes"]) {
    assert.equal(isMcp2026Enabled({ MCP_2026_ENABLED: value }), false, String(value));
    assert.equal(await isMcp2026Request(modern("tools/list"), { MCP_2026_ENABLED: value } as never), false);
  }
  assert.equal(isMcp2026Enabled({ MCP_2026_ENABLED: " True " }), true);
});

test("while off, the request body is not touched", async () => {
  const request = modern("tools/list");
  const clone = mock.method(request, "clone");
  await isMcp2026Request(request, {} as never);
  assert.equal(clone.mock.callCount(), 0);
  assert.equal(request.bodyUsed, false);
});

test("when on, only 2026-07-28 requests to /mcp take this path, and bodies stay readable", async () => {
  const env = { MCP_2026_ENABLED: "true" } as never;
  assert.equal(await isMcp2026Request(modern("tools/list"), env), true);
  const old = sessionInitialize();
  assert.equal(await isMcp2026Request(old, env), false);
  assert.equal(((await old.json()) as Json).method, "initialize");
  assert.equal(await isMcp2026Request(new Request("https://mcp.example/mcp"), env), false);
  assert.equal(await isMcp2026Request(new Request("https://mcp.example/mcp", { method: "DELETE" }), env), false);
  assert.equal(await isMcp2026Request(new Request("https://mcp.example/sse", modern("tools/list")), env), false);
});

test("offers the same tools as the session path; write tools only while writes are on", async () => {
  const snapshot = JSON.parse(readFileSync(new URL("./snapshots/tools-list.json", import.meta.url), "utf8")) as Json[];
  const pick = (t: Json) => ({
    name: t.name, title: t.title, description: t.description, annotations: t.annotations,
    properties: t.inputSchema.properties, required: t.inputSchema.required ?? [],
  });
  for (const writes of ["true", "false"]) {
    const reply = await setup({ kv: { "config:writes_enabled": writes } }).send(modern("tools/list"));
    const expected = snapshot.filter((t) => writes === "true" || t.name !== WRITER);
    assert.equal(expected.length, writes === "true" ? 51 : 50);
    assert.deepEqual(reply.body.result.tools.map(pick), expected.map(pick));
    assert.equal(reply.body.result.ttlMs, 0);
  }
});

test("a write tool cannot be called while writes are off", async () => {
  const { send, audit } = setup();
  const calls = mock.method(globalThis, "fetch", async () => Response.json({}));
  const reply = await send(
    modern("tools/call", {
      name: WRITER,
      arguments: { payload: '{"CustomerName":"X"}' },
    })
  );
  calls.mock.restore();
  assert.ok(reply.body.error, JSON.stringify(reply.body));
  assert.equal(calls.mock.callCount(), 0);
  assert.equal(audit.length, 0);
});

test("a call is redacted, and audited under the signed-in user with the client's details", async () => {
  const { send, audit, files } = setup();
  const reply = await withAcumatica(() => send(getCustomer("C1")));
  assert.match(reply.body.result.content[0].text, /"SSN": "\[REDACTED\]"/);
  assert.equal(reply.headers.get("mcp-session-id"), null);
  assert.deepEqual(audit.map((a) => [a.user, a.entry.type]), [["jane", "field_redaction"], ["jane", "tool_invocation"]]);
  for (const { entry } of audit) {
    assert.equal(entry.acumaticaUsername, "jane");
    assert.equal(entry.protocolVersion, VERSION);
    assert.equal(entry.clientName, "test-client");
    assert.equal(entry.clientVersion, "9");
  }
  assert.equal(files.length, 0);
  assert.equal(reply.background, 1, "the call must outlive a client that disconnects");
});

test("the live log line and the stored entry share an id, so the log viewer shows one", async () => {
  const { send, audit } = setup();
  logged.length = 0;
  await withAcumatica(() => send(getCustomer("C1")));
  for (const { entry } of audit) {
    const line = logged.find((l) => l.includes(entry.entryId));
    assert.ok(line, entry.type);
    assert.deepEqual(JSON.parse(line), JSON.parse(JSON.stringify(entry)), "either copy must be complete");
  }
});

test("logs do not carry an SSN from a filter, or from an error that repeats it", async () => {
  const { send, audit } = setup();
  logged.length = 0;
  await withAcumatica(() =>
    send(modern("tools/call", {
      name: "acumatica_list_entities",
      arguments: { entityName: "Customer", filterExpression: "TaxID eq '123-45-6789'" },
    }))
  );
  await withAcumatica(() => send(getCustomer("ECHO")));
  assert.ok(logged.some((line) => line.includes("acumatica_http_call")));
  assert.ok(logged.some((line) => line.includes("tool_error") && line.includes("Bad filter")));
  assert.match(JSON.stringify(audit), /Bad filter/);
  assert.ok(!JSON.stringify(audit).includes("123-45-6789"));
  assert.ok(!logged.some((line) => line.includes("123-45-6789")));
});

test("overlapping calls by different users keep their own user and reply", async () => {
  const { send, audit } = setup();
  const users = ["ann", "bob", "cy"];
  const replies = await withAcumatica(() =>
    Promise.all(users.map((user) => send(getCustomer(`of-${user}`), user)))
  );
  replies.forEach((reply, i) => {
    const text = reply.body.result.content[0].text;
    assert.match(text, new RegExp(`"CustomerID": "of-${users[i]}"`));
    assert.match(text, new RegExp(`"Bearer token-of-${users[i]}"`), "used another user's Acumatica login");
  });
  assert.equal(audit.length, users.length * 2);
  for (const { user, entry } of audit) {
    assert.equal(entry.acumaticaUsername, user);
    if (entry.params) assert.equal(entry.params.customerID, `of-${user}`);
  }
});

test("without a signed-in user the request is refused", async () => {
  const { send, audit } = setup();
  for (const request of [modern("tools/list"), getCustomer("C1")]) {
    const reply = await send(request, "");
    assert.equal(reply.status, 401);
    assert.match(reply.headers.get("WWW-Authenticate") ?? "", /invalid_token/);
  }
  assert.equal(audit.length, 0);
});

test("a dead Acumatica login revokes that user's grants", async () => {
  const { send, revoked } = setup({ token: "reauth" });
  const reply = await withAcumatica(() => send(getCustomer("C1")));
  assert.match(reply.body.result.content[0].text, /^Error:/);
  assert.deepEqual(revoked, ["jane:g1", "jane:g2"]);
});

test("if grants cannot be revoked, the call still answers", async () => {
  const { send, env } = setup({ token: "reauth" });
  env.OAUTH_PROVIDER.listUserGrants = async () => { throw new Error("KV down"); };
  const reply = await withAcumatica(() => send(getCustomer("C1")));
  assert.match(reply.body.result.content[0].text, /^Error:/);
});

test("if the audit object is down, entries go straight to R2 and the call still works", async () => {
  const { send, files } = setup({ audit: "fails" });
  const reply = await withAcumatica(() => send(getCustomer("C1")));
  assert.ok(reply.body.result);
  assert.equal(files.length, 1);
  assert.match(files[0]!, /"type":"tool_invocation".*"clientName":"test-client"/);
});

test("if the audit object and R2 are both down, the call still works and the live log has the entries", async () => {
  const { send } = setup({ audit: "fails", r2: "fails" });
  logged.length = 0;
  const reply = await withAcumatica(() => send(getCustomer("C1")));
  assert.match(reply.body.result.content[0].text, /"CustomerID": "C1"/);
  assert.ok(logged.some((line) => line.includes("audit_entries_not_stored") && line.includes("tool_invocation")));
});

test("every tool on this path is audited, so none bypasses the shared wrapper", async () => {
  const { send, audit } = setup({ vars: { ACUMATICA_MAX_PER_MINUTE: "1000" }, kv: { "config:writes_enabled": "true" } });
  const tools = (await send(modern("tools/list"))).body.result.tools as Json[];
  await withAcumatica(async () => {
    for (const tool of tools) {
      const args = Object.fromEntries((tool.inputSchema.required ?? []).map((name: string) => [name, "x"]));
      audit.length = 0;
      await send(modern("tools/call", { name: tool.name, arguments: args }));
      assert.ok(audit.some((a) => a.entry.type === "tool_invocation" && a.entry.tool === tool.name), tool.name);
    }
  });
});

test("the admin's redaction exceptions apply", async () => {
  const { send } = setup({ kv: { "config:redact_skip": "SSN" } });
  const reply = await withAcumatica(() => send(getCustomer("C1")));
  assert.doesNotMatch(reply.body.result.content[0].text, /"SSN": "\[REDACTED\]"/);
});

test("the router sends each request to the right path", async () => {
  const { env } = setup();
  const sessionHandler = { fetch: async (request: Request) => new Response(`session, body used: ${request.bodyUsed}`) };
  const router = withMcp2026(sessionHandler as never);
  const ctx = { props: { acumaticaUsername: "jane" }, waitUntil: () => {} };
  const route = async (request: Request, enabled: string | undefined) =>
    (await router.fetch(request as never, { ...env, MCP_2026_ENABLED: enabled } as never, ctx as never)).text();
  assert.equal(await route(modern("tools/list"), undefined), "session, body used: false");
  assert.equal(await route(sessionInitialize(), undefined), "session, body used: false");
  assert.equal(await route(sessionInitialize(), "true"), "session, body used: false");
  assert.match(await route(modern("tools/list"), "true"), /acumatica_get_customer/);
});

test("a web page on another site is refused", async () => {
  const { send } = setup();
  const request = modern("tools/list");
  request.headers.set("Origin", "https://other.example");
  assert.equal((await send(request)).status, 403);
});

test("a KV failure never drops the admin's redaction patterns", async () => {
  mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  try {
    const { send, down } = setup({ kv: { "config:redact_patterns": "Note" } });
    const note = async () => (await withAcumatica(() => send(getCustomer("C1"), "bob"))).body;
    down.kv = true;
    assert.ok((await note()).error, "no known settings yet, so the request must be refused");
    down.kv = false;
    assert.match((await note()).result.content[0].text, /"Note": "\[REDACTED\]"/, "the failure was cached");
    down.kv = true;
    mock.timers.tick(61_000);
    assert.match((await note()).result.content[0].text, /"Note": "\[REDACTED\]"/, "last good settings not used");
  } finally {
    mock.timers.reset();
  }
});

test("an R2 failure hides the index tools for that request only", async () => {
  const { send, down } = setup();
  const count = async () => (await send(modern("tools/list"))).body.result.tools.length;
  down.index = true;
  assert.equal(await count(), 45);
  down.index = false;
  assert.equal(await count(), 50);
});

test("admin settings are reused for a minute, then read again", async () => {
  mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  try {
    const { send, kv, kvReads } = setup();
    const text = async () =>
      (await withAcumatica(() => send(getCustomer("C1")))).body.result.content[0].text as string;
    assert.match(await text(), /"CustomerID": "C1"/);
    const reads = kvReads();
    kv.set("config:redact_patterns", "CustomerID");
    mock.timers.tick(59_000);
    assert.match(await text(), /"CustomerID": "C1"/);
    assert.equal(kvReads(), reads, "settings were read again too early");
    mock.timers.tick(2_000);
    assert.match(await text(), /"CustomerID": "\[REDACTED\]"/);
  } finally {
    mock.timers.reset();
  }
});
