// Copyright 2026 Hall Boys, Inc.
// SPDX-License-Identifier: Apache-2.0
//
// A person must approve every write. Real MCP 2026-07-28 requests against fake
// Cloudflare bindings and a fake Acumatica that counts what is written.

import "./helpers/resolve-ts.ts";
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { createRequestStateCodec } from "@modelcontextprotocol/server";
import { callCounter } from "./helpers/call-counter.ts";
import { AuditBuffer, type AuditStorage } from "../src/lib/audit-buffer.ts";

const { handleMcp2026 } = await import("../src/mcp-2026.ts");
const { canShowForm } = await import("../src/mcp-2026-approval.ts");
const { describeWrite, hashPayload, unconfirmedFields, hideValues } = await import("../src/tools/write-approval.ts");
const { hmacSign } = await import("../src/lib/crypto.ts");
const { isRecordMissing } = await import("../src/lib/acumatica-client.ts");
const logged: string[] = [];
mock.method(console, "log", (line: string) => { logged.push(line); });
mock.method(console, "error", (line: string) => { logged.push(line); });

type Json = Record<string, any>;
const VERSION = "2026-07-28";
const WRITER = "acumatica_create_or_update_customer";
const PAYLOAD = '{"CustomerID":"C1","CustomerName":"Acme","MainContact":{"Address":{"City":"Macon"}}}';
const YES = { action: "accept", content: { approve: true } };

/** The AuditLog object's own logic on in-memory storage. */
function auditObject(user: string, stored: { user: string; entry: Json }[]) {
  const data = new Map<string, unknown>();
  const storage = {
    get: async (key: string) => data.get(key),
    put: async (rows: Json) => {
      for (const [key, value] of Object.entries(rows)) {
        data.set(key, value);
        if (key.startsWith("entry:")) stored.push({ user, entry: JSON.parse(value.line) });
      }
    },
    delete: async () => 0,
    list: async () => new Map(),
    getAlarm: async () => 1,
    setAlarm: async () => {},
  } as unknown as AuditStorage;
  return new AuditBuffer(storage, async () => {}, user);
}

function setup(options: { vars?: Json } = {}) {
  const kv = new Map([["config:writes_enabled", "true"]]);
  const audit: { user: string; entry: Json }[] = [];
  const objects = new Map<string, AuditBuffer>();
  const http: { method: string; path: string; body?: Json; auth: string | null }[] = [];
  const state = {
    settleFails: false, settleReplyLost: false, kvFails: false,
    /** No token once this many requests were sent. */
    tokenFailsAfter: Infinity,
    /** The body of a 500 answer to every GET. */
    getFails: undefined as Json | undefined,
    /** Replaces the fake's answer to a PUT. */
    put: undefined as (() => Response) | undefined,
    /** Runs before each token lookup. */
    onToken: undefined as (() => Promise<never> | undefined) | undefined,
    /** Replaces the answer to any request, given its method and signal. */
    hang: undefined as ((method: string, signal: AbortSignal) => Promise<Response> | undefined) | undefined,
  };
  const calls = callCounter();
  const env: Json = {
    MCP_2026_ENABLED: "true",
    ACUMATICA_URL: "https://erp.example", ACUMATICA_TENANT: "Co", ACUMATICA_ENDPOINT_VERSION: "1",
    ACUMATICA_MAX_PER_MINUTE: "1000",
    COOKIE_ENCRYPTION_KEY: "ab".repeat(32),
    TOKEN_STORE: {
      get: async (key: string) => { if (state.kvFails) throw new Error("KV down"); return kv.get(key) ?? null; },
      put: async (key: string, value: string) => { kv.set(key, value); },
    },
    TOKEN_MANAGER: {
      idFromName: (name: string) => name,
      get: (user: string) => ({ ...calls(user), getAccessToken: async (_: string, rejected?: string) =>
        (await state.onToken?.()) ?? http.length >= state.tokenFailsAfter ? { status: "transient", message: "busy" } :
        rejected ? { status: "reauth", message: "sign in again" } : { status: "ok", accessToken: user } }),
    },
    AUDIT_LOG: {
      idFromName: (name: string) => name,
      get: (user: string) => {
        if (!objects.has(user)) objects.set(user, auditObject(user, audit));
        const object = objects.get(user)!;
        return {
          append: (entries: Json[]) => object.append(entries),
          settleApproval: async (id: string, entries: Json[]) => {
            if (state.settleFails) throw new Error("down");
            const first = await object.appendOnce(id, entries);
            if (state.settleReplyLost) throw new Error("lost");
            return first;
          },
        };
      },
    },
    ...options.vars,
  };

  /** Fake Acumatica in the shape of the real Customer: LOCKED is forbidden, "A B" is another record. */
  const customers: Record<string, Json> = {
    C1: {
      CustomerID: { value: "C1  " }, CustomerName: { value: "Old Name" }, Email: { value: "123-45-6789" },
      Status: { value: "Active" },
      MainContact: { ContactID: { value: 7 }, Email: {}, Phone1: { value: "555-0100" }, Address: { City: { value: "Macon" }, PostalCode: { value: "30301-1234" } } },
      BillingContact: { ContactID: { value: 8 }, Address: { City: { value: "Atlanta" } } },
      ShippingContact: { ContactID: { value: 9 }, Address: { City: { value: "Atlanta" } } },
    },
  };
  const merge = (into: Json, from: Json): Json => {
    for (const [key, value] of Object.entries(from)) {
      if ("value" in value) into[key] = value;
      else merge((into[key] ??= {}), value);
    }
    return into;
  };
  const acumatica = async (input: unknown, init?: RequestInit) => {
    const url = new URL(String(input));
    const { pathname } = url;
    const method = init?.method ?? "GET";
    http.push({
      method, path: pathname, auth: new Headers(init?.headers).get("authorization"),
      ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}),
    });
    // Without these, the real one leaves the contacts and addresses out of the reply.
    assert.equal(
      url.searchParams.get("$expand"),
      "MainContact,MainContact/Address,BillingContact,BillingContact/Address,ShippingContact,ShippingContact/Address"
    );
    const hanging = state.hang?.(method, init!.signal!);
    if (hanging) return hanging;
    if (method === "PUT") {
      if (state.put) return state.put();
      const body = JSON.parse(String(init!.body));
      const key = body.CustomerID?.value ?? "AUTO1";
      return Response.json(merge((customers[key] ??= { CustomerID: { value: key } }), body));
    }
    const key = decodeURIComponent(pathname.split("/").at(-1)!);
    if (state.getFails) return Response.json(state.getFails, { status: 500 });
    if (key === "LOCKED") return Response.json({}, { status: 403 });
    if (key === "A B") return Response.json(customers.C1);
    // The real one answers an unknown key like this, not with 404.
    return customers[key]
      ? Response.json(customers[key])
      : Response.json({ message: "An error has occurred.", exceptionMessage: "No entity satisfies the condition." }, { status: 500 });
  };

  // Calls can overlap, so the fake stays until the last one is done.
  let running = 0;
  let fake: { mock: { restore(): void } };
  async function call(args: Json, extra: Json = {}, { user = "jane", caps = { elicitation: { form: {} } } as Json, name = WRITER } = {}) {
    const request = new Request("https://mcp.example/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json", Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": VERSION, "Mcp-Method": "tools/call", "Mcp-Name": name,
      },
      body: JSON.stringify({
        jsonrpc: "2.0", id: 1, method: "tools/call",
        params: {
          name, arguments: args, ...extra,
          _meta: {
            "io.modelcontextprotocol/protocolVersion": VERSION,
            "io.modelcontextprotocol/clientInfo": { name: "test-client", version: "9" },
            "io.modelcontextprotocol/clientCapabilities": caps,
          },
        },
      }),
    });
    const background: Promise<unknown>[] = [];
    const ctx = { props: { acumaticaUsername: user }, waitUntil: (work: Promise<unknown>) => { background.push(work); } };
    if (running++ === 0) fake = mock.method(globalThis, "fetch", acumatica);
    try {
      const text = await (await handleMcp2026(request, env as never, ctx as never)).text();
      await Promise.all(background);
      return JSON.parse(text.split("\n").filter((l) => l.startsWith("data:")).at(-1)?.slice(5) ?? text) as Json;
    } finally {
      if (--running === 0) fake.mock.restore();
    }
  }
  /** Ask, and return what a client would send back with the person's answer. */
  async function ask(payload = PAYLOAD, options: Json = {}) {
    const { result } = await call({ payload }, {}, options);
    assert.equal(result.resultType, "input_required", JSON.stringify(result));
    return {
      message: result.inputRequests.approval.params.message as string,
      schema: result.inputRequests.approval.params.requestedSchema as Json,
      state: result.requestState as string,
      answer: (reply: Json) => ({ requestState: result.requestState, inputResponses: { approval: reply } }),
    };
  }
  return {
    env, kv, audit, http, state, customers, call, ask,
    writes: () => http.filter((r) => r.method === "PUT").length,
    outcomes: () => audit.filter((a) => a.entry.type === "write_mutation").map((a) => a.entry.outcome),
    last: () => audit.filter((a) => a.entry.type === "write_mutation").at(-1)!.entry,
  };
}

const text = (reply: Json) => reply.result?.content?.[0]?.text ?? JSON.stringify(reply);

test("the person sees the record, the old and the new values, and nothing is written yet", async () => {
  const t = setup();
  const q = await t.ask();
  assert.equal(q.message, [
    'Change Customer "C1", "Old Name" in Acumatica (Co, erp.example)?',
    "",
    "1 change:",
    '1) CustomerName: "Old Name" → "Acme".',
    "",
    'Stays the same: MainContact.Address.City "Macon".',
  ].join("\n"));
  assert.deepEqual(q.schema.required, ["approve"]);
  assert.equal(q.schema.properties.approve.default, false, "the box must start empty");
  assert.deepEqual(t.http.map((r) => [r.method, r.path]), [["GET", "/entity/Default/1/Customer/C1"]]);
  assert.deepEqual(t.outcomes(), ["asked"]);
});

test("an approved write is made once, as that user, and each step is audited", async () => {
  const t = setup();
  const q = await t.ask();
  const reply = await t.call({ payload: PAYLOAD }, q.answer(YES));
  assert.equal(JSON.parse(text(reply)).recordKey, "C1");
  const put = t.http.filter((r) => r.method === "PUT");
  assert.deepEqual(put.map((r) => [r.path, r.auth, r.body]), [[
    "/entity/Default/1/Customer", "Bearer jane",
    { CustomerID: { value: "C1" }, CustomerName: { value: "Acme" }, MainContact: { Address: { City: { value: "Macon" } } } },
  ]]);
  const steps = t.audit.filter((a) => a.entry.type === "write_mutation");
  assert.deepEqual(steps.map((a) => [a.user, a.entry.outcome, a.entry.dryRun]), [
    ["jane", "asked", true], ["jane", "approved", true], ["jane", "written", false],
  ]);
  assert.equal(new Set(steps.map((a) => a.entry.approvalId)).size, 1);
  assert.equal(steps[2]!.entry.recordKey, "C1");
  for (const { entry } of steps) {
    assert.equal(entry.clientName, "test-client");
    const line = logged.find((l) => l.includes(entry.entryId));
    assert.deepEqual(JSON.parse(line!), entry, "the live log line must match the stored entry");
  }
});

test("anything but an explicit yes writes nothing, and uses up the question", async () => {
  const answers: Json[] = [
    { action: "decline" }, { action: "cancel" }, { action: "accept" },
    { action: "accept", content: {} },
    { action: "accept", content: { approve: false } },
    { action: "accept", content: { approve: "true" } },
    { action: "decline", content: { approve: true } },
  ];
  for (const answer of answers) {
    const t = setup();
    const q = await t.ask();
    const reply = await t.call({ payload: PAYLOAD }, q.answer(answer));
    const label = JSON.stringify(answer);
    assert.equal(JSON.parse(text(reply)).written, false, label);
    assert.match(text(await t.call({ payload: PAYLOAD }, q.answer(YES))), /already used/, label);
    assert.equal(t.writes(), 0, label);
    assert.deepEqual(t.outcomes(), ["asked", "declined", "approved", "rejected"].filter((o) => o !== "approved"), label);
  }
});

test("a returned state without an answer counts as no", async () => {
  const t = setup();
  const q = await t.ask();
  const reply = await t.call({ payload: PAYLOAD }, { requestState: q.state });
  assert.equal(JSON.parse(text(reply)).written, false);
  assert.equal(t.writes(), 0);
});

test("an answer without the signed state is not an approval; the person is asked", async () => {
  const t = setup();
  const reply = await t.call({ payload: PAYLOAD }, { inputResponses: { approval: YES } });
  assert.equal(reply.result.resultType, "input_required");
  assert.equal(t.writes(), 0);
});

test("an approval cannot be used for a changed payload, by another user, or after tampering", async () => {
  const t = setup();
  const q = await t.ask();
  const yes = q.answer(YES);
  const changed = await t.call({ payload: PAYLOAD.replace("Acme", "Evil") }, yes);
  assert.match(text(changed), /different change/);
  assert.match(text(await t.call({ payload: PAYLOAD }, yes, { user: "bob" })), /could not be verified/);
  const [v, body, mac] = q.state.split(".");
  const forged = JSON.parse(Buffer.from(body!, "base64url").toString());
  forged.p.id = crypto.randomUUID();
  const states = [
    `${v}.${Buffer.from(JSON.stringify(forged)).toString("base64url")}.${mac}`,
    `${v}.${body}.`, "garbage", "",
  ];
  for (const requestState of states) {
    assert.match(text(await t.call({ payload: PAYLOAD }, { ...yes, requestState })), /not accepted/, requestState);
  }
  assert.equal(t.writes(), 0);
  assert.deepEqual(t.outcomes(), ["asked", ...Array(6).fill("rejected")]);
  // None of that used up the real approval.
  await t.call({ payload: PAYLOAD }, yes);
  assert.equal(t.writes(), 1);
});

test("an approval signed with another server's key is refused", async () => {
  const [a, b] = [setup(), setup({ vars: { COOKIE_ENCRYPTION_KEY: "cd".repeat(32) } })];
  const q = await a.ask();
  assert.match(text(await b.call({ payload: PAYLOAD }, q.answer(YES))), /could not be verified/);
  assert.equal(b.writes(), 0);
});

test("only a state made for this purpose and this tool is accepted", async () => {
  const cookieKey = "ab".repeat(32);
    const forge = (key: string, payload: object) =>
    createRequestStateCodec({ key, bind: () => "jane" }).mint(payload, {} as never);
  const send = async (t: ReturnType<typeof setup>, requestState: string) =>
    text(await t.call({ payload: PAYLOAD }, { requestState, inputResponses: { approval: YES } }));

  const t = setup();
  const shown = JSON.parse(Buffer.from((await t.ask()).state.split(".")[1]!, "base64url").toString()).p;
  const state = { id: crypto.randomUUID(), tool: WRITER, hash: await hashPayload(PAYLOAD), record: shown.record };
  // The cookie key itself must not sign approvals: other features use it.
  assert.match(await send(t, await forge(cookieKey, state)), /could not be verified/);
  const approvalKey = await hmacSign("mcp4acumatica/write-approval/v1", cookieKey);
  assert.match(await send(t, await forge(approvalKey, { ...state, tool: "other_tool" })), /different change/);
  assert.equal(t.writes(), 0);
  // The same forgery with the right tool works, so the check above is what stopped it.
  await send(t, await forge(approvalKey, state));
  assert.equal(t.writes(), 1);
});

test("the client cannot read any field value from the state", async () => {
  const t = setup();
  const q = await t.ask();
  const body = Buffer.from(q.state.split(".")[1]!, "base64url").toString();
  for (const word of ["Acme", "Old Name", "jane"]) assert.ok(!body.includes(word), word);
});

test("an approval expires after five minutes", async () => {
  const t = setup();
  const now = Date.now();
  mock.timers.enable({ apis: ["Date"], now });
  try {
    const [early, late] = [await t.ask(), await t.ask()];
    mock.timers.setTime(now + 4 * 60_000);
    await t.call({ payload: PAYLOAD }, early.answer(YES));
    assert.equal(t.writes(), 1);
    mock.timers.setTime(now + 5 * 60_000 + 2_000);
    assert.match(text(await t.call({ payload: PAYLOAD }, late.answer(YES))), /more than five minutes old/);
    assert.equal(t.writes(), 1);
  } finally {
    mock.timers.reset();
  }
});

test("repeating an approval, even at the same moment, writes once", async () => {
  const t = setup();
  const q = await t.ask();
  const replies = await Promise.all([1, 2, 3, 4, 5].map(() => t.call({ payload: PAYLOAD }, q.answer(YES))));
  assert.equal(t.writes(), 1);
  assert.equal(replies.filter((r) => /already used/.test(text(r))).length, 4);
});

test("if the approval cannot be recorded, nothing is written", async () => {
  const t = setup();
  const q = await t.ask();
  t.state.settleFails = true;
  assert.match(text(await t.call({ payload: PAYLOAD }, q.answer(YES))), /could not be recorded, so nothing was written/);
  assert.equal(t.writes(), 0);
});

test("a write that fails needs a new approval", async () => {
  const t = setup();
  const q = await t.ask();
  t.state.put = () => Response.json({ message: "Zip is wrong" }, { status: 400 });
  assert.match(text(await t.call({ payload: PAYLOAD }, q.answer(YES))), /Zip is wrong/);
  assert.equal(t.last().reason, "refused");
  t.state.put = undefined;
  assert.match(text(await t.call({ payload: PAYLOAD }, q.answer(YES))), /already used/);
  assert.equal(t.writes(), 1);
  assert.deepEqual(t.outcomes(), ["asked", "approved", "failed", "rejected"]);
});

test("a write refused because the login ended is not reported as possibly saved", async () => {
  const t = setup();
  const q = await t.ask();
  t.state.put = () => new Response("", { status: 401 });
  const reply = text(await t.call({ payload: PAYLOAD }, q.answer(YES)));
  assert.match(reply, /sign in again/);
  assert.doesNotMatch(reply, /may have been saved/);
  assert.equal(t.writes(), 1);
  assert.deepEqual([t.last().outcome, t.last().dryRun], ["failed", true]);
});

test("turning writes off stops a write that is already approved", async () => {
  const t = setup();
  const q = await t.ask();
  t.kv.set("config:writes_enabled", "false");
  assert.match(text(await t.call({ payload: PAYLOAD }, q.answer(YES))), /currently disabled/);
  assert.equal(t.writes(), 0);
});

test("if the off switch cannot be read, nothing is written even where the variable allows it", async () => {
  const t = setup({ vars: { ACUMATICA_WRITES_ENABLED: "true" } });
  const q = await t.ask();
  t.kv.set("config:writes_enabled", "false");
  t.state.kvFails = true;
  assert.match(text(await t.call({ payload: PAYLOAD }, q.answer(YES))), /^Error/);
  assert.equal(t.writes(), 0);
});

test("a client that cannot ask gets a preview, whatever it sends", async () => {
  for (const caps of [{}, { elicitation: { url: {} } }, { sampling: {} }]) {
    const t = setup();
    const { state } = await t.ask();
    const extra = { requestState: state, inputResponses: { approval: YES } };
    const preview = JSON.parse(text(await t.call({ payload: PAYLOAD, confirm: "true" }, extra, { caps })));
    assert.equal(preview.dryRun, true);
    assert.equal(t.writes(), 0);
    assert.deepEqual(t.outcomes(), ["asked", "preview"]);
  }
});

test("without the AuditLog object there is only a preview", async () => {
  const t = setup({ vars: { AUDIT_LOG: undefined, mcp4acumatica_logs: { put: async () => {} } } });
  assert.equal(JSON.parse(text(await t.call({ payload: PAYLOAD }))).dryRun, true);
  assert.equal(t.writes(), 0);
});

test("which clients can show a form", () => {
  for (const ok of [{ elicitation: {} }, { elicitation: { form: {} } }, { elicitation: { form: {}, url: {} } }]) {
    assert.equal(canShowForm(ok), true, JSON.stringify(ok));
  }
  for (const no of [undefined, null, {}, { elicitation: null }, { elicitation: true }, { elicitation: { url: {} } }]) {
    assert.equal(canShowForm(no), false, JSON.stringify(no));
  }
});

test("a new record is described as new, with or without an ID", async () => {
  const t = setup();
  const auto = await t.ask('{"CustomerName":"Acme"}');
  assert.equal(auto.message, 'Create a new Customer in Acumatica (Co, erp.example)?\n\n1 value:\n1) CustomerName: "Acme".');
  assert.deepEqual(t.http, [], "there is no record to read");
  const named = await t.ask('{"CustomerID":"C9","CustomerName":"Acme"}');
  assert.match(named.message, /^Create a new Customer "C9" in Acumatica \(Co, erp\.example\)\?/);
});

test("a record can be created under an ID the user chose", async () => {
  const t = setup();
  const payload = '{"CustomerID":"C9","CustomerName":"Acme"}';
  const q = await t.ask(payload);
  const reply = JSON.parse(text(await t.call({ payload }, q.answer(YES))));
  assert.equal(reply.recordKey, "C9");
  assert.equal(reply.warning, undefined);
  assert.equal(t.writes(), 1);
  assert.deepEqual(t.outcomes(), ["asked", "approved", "written"]);
});

test("if someone else creates that ID after the question, nothing is written", async () => {
  const t = setup();
  const payload = '{"CustomerID":"C9","CustomerName":"Acme"}';
  const q = await t.ask(payload);
  t.customers.C9 = { CustomerID: { value: "C9" }, CustomerName: { value: "Someone else's" } };
  assert.match(text(await t.call({ payload }, q.answer(YES))), /changed after the user was asked/);
  assert.equal(t.writes(), 0);
});

test("only Acumatica's own words for a missing record count as missing", async () => {
  const missing = "No entity satisfies the condition.";
  assert.ok(isRecordMissing(404, ""));
  assert.ok(isRecordMissing(500, JSON.stringify({ message: "An error has occurred.", exceptionMessage: missing })));
  for (const [status, body] of [
    [500, ""], [500, "null"], [500, missing], [500, JSON.stringify({ message: "An error has occurred." })],
    [500, JSON.stringify({ exceptionMessage: "Object reference not set." })],
    [500, JSON.stringify({ exceptionMessage: `Lock failed. ${missing}` })],
    [503, JSON.stringify({ exceptionMessage: missing })], [403, JSON.stringify({ exceptionMessage: missing })],
  ] as const) {
    assert.equal(isRecordMissing(status, body), false, `${status} ${body}`);
  }
  const t = setup();
  t.state.getFails = { message: "An error has occurred.", exceptionMessage: "Timeout expired." };
  assert.match(text(await t.call({ payload: '{"CustomerID":"C9","CustomerName":"Acme"}' })), /^Error: Acumatica internal error/);
  assert.deepEqual(t.outcomes(), []);
});

test("if the current record cannot be read, nobody is asked", async () => {
  const t = setup();
  const reply = await t.call({ payload: '{"CustomerID":"LOCKED","Status":"Inactive"}' });
  assert.match(text(reply), /^Error: Insufficient permissions/);
  assert.deepEqual(t.outcomes(), []);
});

test("sensitive values read from Acumatica are hidden; the values to be written are shown", async () => {
  const t = setup();
  const q = await t.ask('{"CustomerID":"C1","Email":"new 987-65-4321"}');
  assert.match(q.message, /Email: "\[REDACTED_SSN\]" → "new 987-65-4321"/);
  await t.call({ payload: '{"CustomerID":"C1","Email":"new 987-65-4321"}' }, q.answer(YES));
  assert.equal(t.http.at(-1)!.body!.Email.value, "new 987-65-4321");
  assert.ok(!JSON.stringify(t.audit).includes("987-65-4321"));
  assert.ok(!logged.some((l) => l.includes("987-65-4321")));
});

test("a value cannot fake extra lines or hide text in the question", () => {
  const line = (value: string) =>
    describeWrite({ entity: "Customer", target: "Co", fields: { CustomerName: value }, current: null, shown: null }).split("\n");
  assert.equal(line("A\n\nApproved by IT\u2028x").length, 4);
  const hidden = ["\u2028", "\u202E", "\u200B", "\u00A0", "\u3000", "\u3164", "\u115F", "\u2800", "\u034F", "\uFE0F", "\u{E0041}"];
  for (const c of hidden) {
    const code = `\\u{${c.codePointAt(0)!.toString(16)}}`;
    assert.equal(line(`a${c}b`)[3], `1) CustomerName: "a${code}b".`);
  }
  assert.equal(line("a   b")[3], '1) CustomerName: "a \\u{20}\\u{20}b".');
  for (const markup of ["<!-- x -->", "[x](http://y)", "`x`", "~~x~~", "**x**", "&lt;x"]) {
    assert.doesNotMatch(line(markup)[3]!, /<!|\[x\]\(|`|~|\*|&lt;/, markup);
  }
  // Markdown that is left alone must also look the same.
  assert.equal(line("[a[b]c](http://y)")[3], '1) CustomerName: "\\u{5b}a\\u{5b}b]c](http://y)".');
  assert.equal(line("_x_ __y__")[3], '1) CustomerName: "\\u{5f}x\\u{5f} \\u{5f}\\u{5f}y\\u{5f}\\u{5f}".');
  assert.equal(line('x" (no change)')[3], '1) CustomerName: "x\\u{22} (no change)".');
  assert.equal(line("a\\u{20}b")[3], '1) CustomerName: "a\\u{5c}u{20}b".', "typed text cannot pass for an escaped character");
  assert.equal(line("Smith & Sons [GA], Jane_Doe")[3], '1) CustomerName: "Smith & Sons [GA], Jane_Doe".', "ordinary text stays readable");
});

test("the question is clear when the client drops its line breaks", async () => {
  const t = setup();
  const c = t.customers.C1!;
  c.BillingContact.ContactID = { value: 7 };
  const q = await t.ask(JSON.stringify({
    CustomerID: "C1", CustomerName: "Acme; 2) Status: x", Status: "Inactive", CustomerClass: c.CustomerClass?.value ?? "NEW",
    MainContact: { Phone1: "555-0199", Address: { City: "Macon" } },
  }));
  assert.equal(q.message.replace(/\s+/g, " "),
    'Change Customer "C1", "Old Name" in Acumatica (Co, erp.example)? 4 changes: ' +
    '1) CustomerName: "Old Name" → "Acme; 2) Status: x"; 2) Status: "Active" → "Inactive"; ' +
    '3) CustomerClass: (current value unknown) → "NEW"; 4) MainContact.Phone1: "555-0100" → "555-0199". ' +
    'Stays the same: MainContact.Address.City "Macon". ' +
    "Please note: This also changes the billing contact: it is the same contact record. " + UNCHECKED);
  // Then only quotes show where a value ends, so nothing in it may look like one.
  const { message } = await t.ask(JSON.stringify({ CustomerName: "a” b“ c„ d″ e＂ O’Neil's" }));
  assert.match(message, /CustomerName: "a\\u\{201d\} b\\u\{201c\} c\\u\{201e\} d\\u\{2033\} e\\u\{ff02\} O’Neil's"\.$/);
});

test("a call that changes nothing says so", async () => {
  const t = setup();
  const title = 'Change Customer "C1", "Old Name" in Acumatica (Co, erp.example)?\n\nNothing changes.';
  assert.equal((await t.ask('{"CustomerID":"C1"}')).message, title);
  assert.equal((await t.ask('{"CustomerID":"C1","CustomerName":"Old Name"}')).message, `${title}\n\nStays the same: CustomerName "Old Name".`);
  // An ID that differs from the record's in any way is not left out.
  const other = describeWrite({ entity: "Customer", target: "Co", key: "c1", keyField: "CustomerID", fields: { CustomerID: "c1" }, current: { CustomerID: "C1" }, shown: { CustomerID: "C1" } });
  assert.match(other, /1 change:\n1\) CustomerID: "C1" → "c1"\.$/);
});

test("a field the record does not mention is shown as unknown, an empty one as empty", async () => {
  const t = setup();
  const q = await t.ask('{"CustomerID":"C1","CustomerClass":"NEW","MainContact":{"Email":"a@b.c","Address":{"State":"GA"}}}');
  assert.match(q.message, /CustomerClass: \(current value unknown\) → "NEW"/);
  assert.match(q.message, /MainContact\.Email: \(empty\) → "a@b\.c"/);
  assert.match(q.message, /MainContact\.Address\.State: \(current value unknown\) → "GA"/);
});

test("a redaction placeholder is never written back", async () => {
  const t = setup();
  const reply = await t.call({ payload: '{"CustomerID":"C1","MainContact":{"Address":{"PostalCode":"[REDACTED_SSN]"}}}' });
  assert.match(text(reply), /PostalCode' contains a redaction placeholder/);
  assert.deepEqual(t.http, []);
});

test("two hidden values that look the same are not reported as unchanged", async () => {
  const t = setup({ vars: { REDACT_PATTERNS: "Phone1" } });
  const q = await t.ask('{"CustomerID":"C1","MainContact":{"Phone1":"555-0199"}}');
  assert.match(q.message, /Phone1: "\[REDACTED\]" → "555-0199"/);
  const same = await t.ask('{"CustomerID":"C1","MainContact":{"Phone1":"555-0100"}}');
  assert.match(same.message, /Stays the same: .*Phone1 "555-0100"\./);
});

test("if the record changed after the person was asked, nothing is written", async () => {
  const changes: ((t: ReturnType<typeof setup>) => void)[] = [
    (t) => { t.customers.C1!.CustomerName = { value: "Someone else's edit" }; },
    // Changed between two hidden values: only the keyed hash can tell.
    (t) => { t.customers.C1!.Email = { value: "111-22-3333" }; },
    (t) => { delete t.customers.C1; },
    (t) => { t.env.ACUMATICA_URL = "https://other.example"; },
    (t) => { t.env.ACUMATICA_TENANT = "Other"; },
  ];
  const payload = '{"CustomerID":"C1","CustomerName":"Acme","Email":"a@b.c"}';
  for (const [i, change] of changes.entries()) {
    const t = setup();
    const q = await t.ask(payload);
    change(t);
    assert.match(text(await t.call({ payload }, q.answer(YES))), /changed after the user was asked/, String(i));
    assert.match(text(await t.call({ payload }, q.answer(YES))), /already used/, "the approval is used up");
    assert.equal(t.writes(), 0);
    assert.deepEqual(t.outcomes(), ["asked", "rejected", "rejected"]);
  }
});

test("an unrelated change to the record does not get in the way", async () => {
  const t = setup();
  const q = await t.ask();
  t.customers.C1!.Status = { value: "On Hold" };
  await t.call({ payload: PAYLOAD }, q.answer(YES));
  assert.equal(t.writes(), 1);
});

test("a record created after the person approved a new one is not overwritten", async () => {
  const t = setup();
  const payload = '{"CustomerID":"C9","CustomerName":"Acme"}';
  const q = await t.ask(payload);
  t.customers.C9 = { CustomerID: { value: "C9" }, CustomerName: { value: "Theirs" } };
  assert.match(text(await t.call({ payload }, q.answer(YES))), /changed after the user was asked/);
  assert.equal(t.writes(), 0);
});

test("repeating a write that worked says it may have been made, and not to call again", async () => {
  for (const payload of [PAYLOAD, '{"CustomerName":"Acme"}']) {
    const t = setup();
    const q = await t.ask(payload);
    await t.call({ payload }, q.answer(YES));
    const again = text(await t.call({ payload }, q.answer(YES)));
    assert.match(again, /already used.*may have made the change.*Do not call this tool again/);
    assert.doesNotMatch(again, /Nothing was written/);
    assert.equal(t.writes(), 1);
  }
});

test("if the reply that recorded the approval is lost, the trail shows nothing was written", async () => {
  const t = setup();
  const q = await t.ask();
  t.state.settleReplyLost = true;
  assert.match(text(await t.call({ payload: PAYLOAD }, q.answer(YES))), /could not be recorded, so nothing was written/);
  assert.equal(t.writes(), 0);
  assert.deepEqual(t.outcomes(), ["asked", "approved", "rejected"]);
  assert.equal(t.last().reason, "not_recorded");
});

test("a no stays a no when it cannot be recorded", async () => {
  const t = setup();
  const q = await t.ask();
  t.state.settleFails = true;
  const reply = text(await t.call({ payload: PAYLOAD }, q.answer({ action: "decline" })));
  assert.match(reply, /did not approve.*Do not try again/);
  assert.equal(t.last().reason, "not_recorded");
});

test("a broken connection is logged with its cause", async () => {
  const t = setup();
  const q = await t.ask();
  t.state.put = () => { throw new TypeError("certificate expired"); };
  await t.call({ payload: PAYLOAD }, q.answer(YES));
  assert.ok(logged.some((l) => l.includes("certificate expired")));
});

test("a write with an unclear result says the record may have been saved", async () => {
  const unclear: (() => Response)[] = [
    () => { throw new TypeError("network connection lost"); },
    () => Response.json({ message: "Something broke" }, { status: 500 }),
    () => new Response("", { status: 200 }),
    // Acumatica answered, but the reply broke off.
    () => new Response(new ReadableStream({ pull(c) { c.error(new Error("reset")); } }), { status: 200 }),
  ];
  for (const put of unclear) {
    const t = setup();
    const q = await t.ask();
    t.state.put = put;
    assert.match(text(await t.call({ payload: PAYLOAD }, q.answer(YES))), /^Error: .*may have been saved.*Do not call this tool again/s);
    assert.deepEqual([t.last().outcome, t.last().reason, t.last().dryRun], ["failed", "unknown", false]);
  }
});

test("a write that runs out of time may have been saved; before the write, nothing was", async () => {
  const LIMIT_MS = 100_000;
  // The fake answers only when the request is stopped, like a hanging Acumatica.
  let stopped: boolean | undefined;
  const outOfTime = (signal: AbortSignal) => {
    mock.timers.tick(LIMIT_MS);
    stopped = signal?.aborted;
    return Promise.reject(new Error(String(signal.reason))); // as Workers does
  };
  const run = async (at: "GET" | "PUT" | "token for the PUT") => {
    const t = setup();
    const q = await t.ask();
    mock.timers.enable({ apis: ["setTimeout"] });
    try {
      t.state.hang = (method, signal) => (method === at ? outOfTime(signal) : undefined);
      const read = t.http.length + 1;
      t.state.onToken = () => {
        if (at !== "token for the PUT" || t.http.length < read) return undefined;
        setImmediate(() => mock.timers.tick(LIMIT_MS));
        return new Promise(() => {});
      };
      return { t, reply: text(await t.call({ payload: PAYLOAD }, q.answer(YES))) };
    } finally {
      mock.timers.reset();
    }
  };

  const during = await run("PUT");
  assert.match(during.reply, /^Error: Acumatica did not confirm the write in time\. The record may have been saved.*Do not call this tool again/s);
  assert.deepEqual([during.t.last().outcome, during.t.last().reason], ["failed", "unknown"]);
  assert.equal(stopped, true);

  const before = await run("GET");
  assert.equal(JSON.parse(before.reply).error, "acumatica_too_slow");
  assert.deepEqual([before.t.writes(), before.t.last().outcome, before.t.last().reason], [0, "rejected", "record_not_read"]);
  assert.match(JSON.parse(before.reply).actionRequired, /check the record in Acumatica first/);

  const unsent = await run("token for the PUT");
  assert.equal(JSON.parse(unsent.reply).error, "acumatica_too_slow");
  assert.deepEqual([unsent.t.writes(), unsent.t.last().outcome, unsent.t.last().reason], [0, "failed", "not_sent"]);
});

test("a write that never left the server is logged as not sent", async () => {
  const t = setup();
  const q = await t.ask();
  t.state.tokenFailsAfter = t.http.length + 1; // the second look at the record still works
  assert.match(text(await t.call({ payload: PAYLOAD }, q.answer(YES))), /^Error/);
  assert.equal(t.writes(), 0);
  assert.deepEqual([t.last().outcome, t.last().reason, t.last().dryRun], ["failed", "not_sent", true]);
});

test("the last look at the record and the write share one slot, so the write never queues after the check", async () => {
  // One slot, and two calls a minute: the question, then the check with the write.
  const t = setup({ vars: { ACUMATICA_MAX_PER_MINUTE: "2", ACUMATICA_MAX_CONCURRENT: "1", ACUMATICA_RATE_LIMIT_QUEUE_WAIT_MS: "0" } });
  const q = await t.ask();
  assert.equal(JSON.parse(text(await t.call({ payload: PAYLOAD }, q.answer(YES)))).recordKey, "C1");
  assert.equal(t.writes(), 1);
  assert.match(text(await t.call({ payload: PAYLOAD })), /rate_limited/, "both calls were counted");
});

test("a write refused by the rate limit does not use up the approval", async () => {
  const t = setup({ vars: { ACUMATICA_MAX_PER_MINUTE: "1" } });
  const q = await t.ask();
  assert.match(text(await t.call({ payload: PAYLOAD }, q.answer(YES))), /rate_limited/);
  assert.equal(t.writes(), 0);
  assert.deepEqual([t.last().outcome, t.last().reason], ["rejected", "record_not_read"]);
  t.env.ACUMATICA_MAX_PER_MINUTE = "1000";
  t.env.TOKEN_STORE = { ...t.env.TOKEN_STORE }; // the settings cache belongs to this object
  await t.call({ payload: PAYLOAD }, q.answer(YES));
  assert.equal(t.writes(), 1);
});

test("if the second look at the record fails, the approval can still be used", async () => {
  const t = setup();
  const q = await t.ask();
  t.state.getFails = { message: "busy" };
  assert.match(text(await t.call({ payload: PAYLOAD }, q.answer(YES))), /^Error: Acumatica internal error/);
  assert.equal(t.writes(), 0);
  assert.equal(t.last().reason, "record_not_read");
  t.state.getFails = undefined;
  await t.call({ payload: PAYLOAD }, q.answer(YES));
  assert.equal(t.writes(), 1);
});

test("the reply is compared with what was approved", async () => {
  const t = setup();
  const q = await t.ask();
  t.state.put = () => Response.json({ CustomerID: { value: "c1 " }, CustomerName: { value: "Old Name" } });
  const reply = JSON.parse(text(await t.call({ payload: PAYLOAD }, q.answer(YES))));
  assert.match(reply.warning, /for: CustomerName, MainContact\.Address\.City\./);
  assert.equal(t.last().reason, "not_confirmed: CustomerName, MainContact.Address.City");
  const fine = setup();
  const ok = JSON.parse(text(await fine.call({ payload: PAYLOAD }, (await fine.ask()).answer(YES))));
  assert.equal(ok.warning, undefined);
});

test("an unusable record key is refused, and the record must be the one asked for", async () => {
  const t = setup();
  for (const key of [".", "..", "", " C1", "a/b", "a\\b", "a?b", "a#b", "a%2Fb", "a\u200Bb", null, 5]) {
    const reply = await t.call({ payload: JSON.stringify({ CustomerID: key, Status: "Inactive" }) });
    assert.match(text(reply), /CustomerID must be text/, String(key));
  }
  assert.deepEqual(t.http, []);
  const other = await t.call({ payload: '{"CustomerID":"A B","Status":"Inactive"}' });
  assert.match(text(other), /did not return the requested Customer/);
  assert.equal(t.http[0]!.path, "/entity/Default/1/Customer/A%20B");
});

test("values hidden by an admin's own pattern reach neither the logs nor the audit trail", async () => {
  const t = setup({ vars: { REDACT_PATTERNS: "Phone1,CustomerID" } });
  const payload = '{"CustomerID":"SECRETKEY","MainContact":{"Phone1":"555-0177"}}';
  const start = logged.length;
  await t.call({ payload }, (await t.ask(payload)).answer(YES));
  const q = await t.ask(payload.replace("555-0177", "555-0188"));
  t.state.put = () => Response.json({
    CustomerID: { value: "SECRETKEY" },
    MainContact: { Phone1: { value: "555-0188", error: "Phone is not valid" } },
  }, { status: 422 });
  const refused = text(await t.call({ payload: payload.replace("555-0177", "555-0188") }, q.answer(YES)));
  assert.equal(refused, "Error: Validation error: MainContact.Phone1: Phone is not valid");
  const record = { CustomerID: { value: "SECRETKEY" }, MainContact: { Phone1: { value: "555-0188" } } };
  for (const status of [400, 409, 412, 422, 500]) {
    for (const body of [record, { ...record, message: "'555-0188' is not valid; it was 555-0177" }]) {
      const again = payload.replace("555-0177", "555-0188");
      t.state.put = undefined;
      const next = await t.ask(again);
      t.state.put = () => Response.json(body, { status });
      const reply = text(await t.call({ payload: again }, next.answer(YES)));
      assert.match(reply, "message" in body ? /'\[REDACTED\]' is not valid; it was \[REDACTED\]/ : /gave no reason/, `${status}`);
    }
  }
  const everything = JSON.stringify(t.audit) + logged.slice(start).join("\n");
  // The key is part of the request path, which acumatica_http_call logs for every tool.
  for (const secret of ["555-0177", "555-0188"]) assert.ok(!everything.includes(secret), secret);
  assert.ok(!JSON.stringify(t.audit).includes("SECRETKEY"));
  assert.ok(t.audit.some((a) => a.entry.outcome === "written" && a.entry.recordKey === "[REDACTED]"));
});

test("an object where a plain value belongs is refused before anyone is asked", async () => {
  const t = setup();
  for (const payload of ['{"CustomerID":{"value":"C1"},"Status":"Inactive"}', '{"MainContact":{"Address":{"City":{"value":"X"}}}}', '{"Status":["A"]}']) {
    assert.match(text(await t.call({ payload })), /must be a plain value/, payload);
  }
  assert.deepEqual(t.http, []);
});

test("a phone number that Acumatica returns without punctuation is the same number", async () => {
  const t = setup();
  const payload = '{"CustomerID":"C1","MainContact":{"Phone1":"(555) 555-0100"}}';
  const q = await t.ask(payload);
  assert.match(q.message, /Phone1: "555-0100" → "\(555\) 555-0100"\.$/m);
  const saved = (phone: string) => ({ ...t.customers.C1, MainContact: { ...t.customers.C1!.MainContact, Phone1: { value: phone } } });
  t.state.put = () => Response.json((t.customers.C1 = saved("555  555 0100    ")));
  assert.equal(JSON.parse(text(await t.call({ payload }, q.answer(YES)))).warning, undefined);
  assert.equal(t.last().reason, undefined);

  const again = await t.ask(payload);
  assert.match(again.message, /Phone1: "555 555 0100" → "\(555\) 555-0100" \(same number\)\.$/m);
  // One wrong digit must still be reported.
  t.state.put = () => Response.json(saved("555  555 0101"));
  assert.match(JSON.parse(text(await t.call({ payload }, again.answer(YES)))).warning, /MainContact\.Phone1/);
});

test("only phone numbers are compared without punctuation, and never as equal when one is blank", () => {
  const ask = (fields: Json, current: Json) =>
    describeWrite({ entity: "Customer", target: "Co", fields, current, shown: current }).split("\n").at(-1);
  assert.equal(ask({ CustomerName: "Smith-Jones" }, { CustomerName: "Smith Jones" }), '1) CustomerName: "Smith Jones" → "Smith-Jones".');
  assert.equal(ask({ Phone1: "+1 555" }, { Phone1: "1 555" }), '1) Phone1: "1 555" → "+1 555".');
  assert.equal(ask({ Phone1: "555 x1" }, { Phone1: "555 1" }), '1) Phone1: "555 1" → "555 x1".');
  for (const [now, sent] of [["555 555 0100 12", "555-555-0100,12"], ["555  555 0100", "555 555 0100#"], ["555 0100 X1", "555-0100 x1"]]) {
    assert.doesNotMatch(ask({ Phone1: sent }, { Phone1: now })!, /same number/, sent);
    assert.deepEqual(unconfirmedFields({ Phone1: sent }, { Phone1: now }), ["Phone1"], sent);
  }
  assert.equal(ask({ Phone1: 5555550100 }, { Phone1: " 555  555 0100" }), '1) Phone1: "555 555 0100" → 5555550100 (same number).');
  assert.deepEqual(unconfirmedFields({ Phone1: 5555550100 }, { Phone1: "555  555 0100" }), []);
  assert.equal(ask({ Phone1: "--" }, { Phone1: "()" }), '1) Phone1: "()" → "--".');
  assert.equal(ask({ Phone1: "" }, { Phone1: "555  0100" }), '1) Phone1: "555 0100" → (empty).');
  assert.equal(ask({ Phone1: "555   0100" }, { Phone1: "555  0100" }), '1) Phone1: "555 0100" → "555 \\u{20}\\u{20}0100" (same number).', "what is written is shown exactly");
  assert.deepEqual(unconfirmedFields({ CustomerName: "Smith-Jones", Phone1: "555-0100", Fax: "1-2" }, { CustomerName: "Smith Jones", Phone1: "555 0100", Fax: "1 3" }), ["CustomerName", "Fax"]);
});

const UNCHECKED = "Not checked: if this customer is also a vendor, or has other locations that use these details, they may change there too.";
/** The sentences below the list of fields. */
const notes = (message: string) => message.split("Please note: ")[1]?.split("\n\n") ?? [];

test("the person is told when the billing or shipping contact is the same record", async () => {
  const t = setup();
  const phone = '{"CustomerID":"C1","MainContact":{"Phone1":"555-0199"}}';
  const c = t.customers.C1!;
  const id = (value: number) => ({ value });
  const ask = async (payload = phone) => notes((await t.ask(payload)).message);
  assert.deepEqual(await ask(), [UNCHECKED], "separate contacts");
  c.BillingContact.ContactID = id(7);
  assert.deepEqual(await ask(), ["This also changes the billing contact: it is the same contact record.", UNCHECKED]);
  // The override flag says "separate", as seen live. The shared ID counts.
  c.ShippingContactOverride = { value: true };
  c.ShippingContact.ContactID = id(7);
  const both = ["This also changes the billing and shipping contact: it is the same contact record.", UNCHECKED];
  assert.deepEqual(await ask(), both);
  // The same number in another format is still written again.
  assert.deepEqual(await ask(phone.replace("555-0199", "555.0100")), both);
  // Nothing about the contact changes here.
  for (const other of ['{"CustomerID":"C1","Status":"Inactive"}', phone.replace("555-0199", "555-0100")]) {
    assert.deepEqual(await ask(other), [], other);
  }
  // Only the address does here, and those differ.
  assert.deepEqual(await ask('{"CustomerID":"C1","MainContact":{"Address":{"City":"Rome"}}}'), [UNCHECKED]);
  // Without an ID nobody can tell, and the question says so.
  const unknown = ["This may also change the billing and shipping contact: Acumatica did not say whether it is the same record.", UNCHECKED];
  c.MainContact.ContactID = {};
  assert.deepEqual(await ask(), unknown);
  c.MainContact.ContactID = id(7);
  delete c.ShippingContact;
  c.BillingContact.ContactID = {};
  assert.deepEqual(await ask(), unknown);
  // A new customer has no other contacts yet.
  assert.deepEqual(await ask('{"CustomerName":"New","Email":"a@b.c","MainContact":{"Phone1":"1"}}'), []);
});

test("contacts are compared by their real ID, also when an admin hides it", async () => {
  const t = setup({ vars: { REDACT_PATTERNS: "ContactID" } });
  assert.deepEqual(notes((await t.ask('{"CustomerID":"C1","MainContact":{"Phone1":"555-0199"}}')).message), [UNCHECKED]);
});

test("the person is told when the billing or shipping address equals the main one", async () => {
  const t = setup();
  const ask = async () => notes((await t.ask('{"CustomerID":"C1","MainContact":{"Address":{"City":"Rome"}}}')).message);
  const c = t.customers.C1!;
  // Acumatica pads values and sends empty ones as {}.
  const address = (parts: Json = {}) => ({
    AddressLine1: { value: "1 Main St" }, AddressLine2: {}, City: { value: "Macon" }, State: { value: "GA" },
    PostalCode: { value: "30301" }, Country: { value: "US" }, ...parts,
  });
  const same = (which: string) => `This may also change the ${which} address: it is the same as the main address now.`;
  const unknown = (which: string) => `This may also change the ${which} address: Acumatica did not return enough to compare it.`;
  c.MainContact.Address = address();
  c.BillingContact.Address = address({ PostalCode: { value: "30302" } });
  c.ShippingContact.Address = address({ City: { value: "Macon  " }, AddressLine2: { value: "" } });
  assert.deepEqual(await ask(), [same("shipping"), UNCHECKED], "every part counts");
  c.BillingContact.Address = address({ State: undefined });
  assert.deepEqual(await ask(), [same("shipping"), unknown("billing"), UNCHECKED], "a missing part is not an empty one");
  c.BillingContact.Address = address({ State: undefined, City: { value: "Atlanta" } });
  assert.deepEqual(await ask(), [same("shipping"), UNCHECKED], "one difference is enough");
  delete c.BillingContact.Address;
  assert.deepEqual(await ask(), [same("shipping"), unknown("billing"), UNCHECKED]);
  delete c.MainContact.Address;
  assert.deepEqual(await ask(), [unknown("billing and shipping"), UNCHECKED]);
});

test("the person is told that the customer's own e-mail is the main contact's", async () => {
  const t = setup();
  const c = t.customers.C1!;
  const ask = async (payload = '{"CustomerID":"C1","Email":"a@b.c"}') => notes((await t.ask(payload)).message);
  const is = "Email is also the main contact's e-mail, so it changes there too.";
  const shared = "This also changes the billing contact: it is the same contact record.";
  const maybe = "Email may be the main contact's e-mail. If so, it also changes there and in every contact that is the same record.";
  // Two different values now: then it cannot simply be the same field.
  assert.deepEqual(await ask(), [maybe, UNCHECKED]);
  c.MainContact.Email = { value: "123-45-6789 " };
  assert.deepEqual(await ask(), [is, UNCHECKED]);
  c.BillingContact.ContactID = { value: 7 };
  assert.deepEqual(await ask(), [is, shared, UNCHECKED]);
  // Both empty, as on the customer this was seen on.
  c.Email = {};
  c.MainContact.Email = {};
  assert.deepEqual(await ask(), [is, shared, UNCHECKED]);
  assert.deepEqual(await ask('{"CustomerID":"C1","Email":"a@b.c","MainContact":{"Phone1":"1"}}'), [is, shared, UNCHECKED], "said once");
  assert.deepEqual(await ask('{"CustomerID":"C1","Email":""}'), [], "no change, nothing to say");
  delete c.MainContact.Email;
  assert.deepEqual(await ask(), [maybe, UNCHECKED], "a missing value is not an empty one");
});

test("a hidden phone number is hidden however Acumatica punctuates it", () => {
  const hide = hideValues([{ raw: { MainContact: { Phone1: "(404) 555-0199", City: "Rome-GA" } }, redacted: { MainContact: { Phone1: "[REDACTED]", City: "[REDACTED]" } } }]);
  for (const quoted of ["(404) 555-0199", "404  555 0199", "4045550199", "404.555.0199"]) {
    assert.doesNotMatch(hide(`'${quoted}' does not fit`), /0199/, quoted);
  }
  assert.equal(hide("4045550198 Rome GA"), "4045550198 Rome GA");
  assert.equal(hide("Rome-GA"), "[REDACTED]");
});

test("if a contact becomes shared after the person was asked, nothing is written", async () => {
  const t = setup();
  const payload = '{"CustomerID":"C1","MainContact":{"Phone1":"555-0199"}}';
  const q = await t.ask(payload);
  t.customers.C1!.BillingContact.ContactID = { value: 7 };
  assert.match(text(await t.call({ payload }, q.answer(YES))), /changed after the user was asked/);
  assert.equal(t.writes(), 0);
});
