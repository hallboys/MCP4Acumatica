// Copyright 2026 Hall Boys, Inc.
// SPDX-License-Identifier: Apache-2.0
//
// Answers too large to deliver and calls that take too long. Real catalog tools
// through executeTool() against a fake Acumatica that can hang.

import "./helpers/resolve-ts.ts";
import { test, mock } from "node:test";
import assert from "node:assert/strict";

const { TOOLS } = await import("../src/tools/tool-catalog.ts");
const { executeTool } = await import("../src/tools/call-tool.ts");
const { MAX_ANSWER_CHARS, MAX_CALL_MS, answerLimitEnvelope, AnswerTooLargeError, CallTimeoutError } = await import("../src/lib/answer-limits.ts");
const { STALE_SLOT_MS } = await import("../src/lib/rate-limiter.ts");
const { resetGiRegistryMemo } = await import("../src/lib/gi-registry-build.ts");
mock.method(console, "log", () => {});
mock.method(console, "error", () => {});

type Json = Record<string, any>;
const METADATA = `<edmx:Edmx Version="4.0"><edmx:DataServices><Schema Namespace="PX.Data">
<EntityType Name="Sales"><Key><PropertyRef Name="Id"/></Key><Property Name="Id" Type="Edm.String"/></EntityType>
<Function Name="ByDay" IsBound="false"><Parameter Name="Day" Type="Edm.String"/><ReturnType Type="Collection(PX.Data.Sales)"/></Function>
<EntityContainer Name="Default"><EntitySet Name="Sales" EntityType="PX.Data.Sales"/>
<FunctionImport Name="ByDay_WithParameters" Function="PX.Data.ByDay"/></EntityContainer>
</Schema></edmx:DataServices></edmx:Edmx>`;

/** Workers rejects an aborted request with a plain copy of the abort reason. */
const aborted = (signal: AbortSignal) => new Error(String(signal.reason));

/** No answer until the request is aborted. */
const hang = (init?: RequestInit) =>
  new Promise<Response>((_, reject) => {
    const signal = init!.signal!;
    if (signal.aborted) return reject(aborted(signal));
    signal.addEventListener("abort", () => reject(aborted(signal)));
  });

/** Starts the reply, then never finishes it. */
const hangingBody = (init?: RequestInit) =>
  new Response(new ReadableStream({
    start(c) {
      c.enqueue(new TextEncoder().encode("["));
      init!.signal!.addEventListener("abort", () => c.error(aborted(init!.signal!)));
    },
  }));

type Reply = (url: URL, init?: RequestInit) => Response | Promise<Response>;

interface Options {
  kv?: Map<string, string>;
  /** Check that the call waits for the whole time limit, and let it run out. */
  expire?: boolean;
  /** Keep what this isolate remembers from the call before. */
  sameIsolate?: boolean;
  /** Replaces parts of the environment. */
  env?: Json;
}

async function run(name: string, args: Json, reply: Reply, { kv = new Map(), expire = false, sameIsolate = false, env = {} }: Options = {}) {
  const audit: Json[] = [];
  const released: string[] = [];
  let requests = 0;
  if (!sameIsolate) resetGiRegistryMemo();
  mock.timers.enable({ apis: ["setTimeout"] });
  const fake = mock.method(globalThis, "fetch", async (input: unknown, init?: RequestInit) => {
    requests++;
    return reply(new URL(String(input)), init);
  });
  try {
    const call = executeTool(TOOLS.find((t) => t.name === name)!, args, {
      env: {
        ACUMATICA_URL: "https://erp.example", ACUMATICA_TENANT: "Co", ACUMATICA_ENDPOINT_VERSION: "1", ACUMATICA_MAX_RECORDS: "100",
        store: {
          get: async (key: string) => kv.get(key) ?? null,
          put: async (key: string, value: string) => { kv.set(key, value); },
        },
        tokenProvider: { getAccessToken: async () => ({ status: "ok", accessToken: "t" }) },
        callLimiter: { acquire: async () => ({ status: "ok", id: "1" }), release: async (_: string, id: string) => { released.push(id); } },
        ...env,
      } as never,
      username: "jane", redactPatterns: undefined, redactSkip: undefined, client: {},
      recordAudit: async (entries) => { audit.push(...entries); },
      onReauthRequired: async () => {},
    });
    if (expire) {
      const early = await Promise.race([call.then(() => "answered"), settled().then(() => "waiting")]);
      assert.equal(early, "waiting");
      mock.timers.tick(MAX_CALL_MS - 1);
      assert.equal(await Promise.race([call.then(() => "answered"), settled().then(() => "waiting")]), "waiting");
      mock.timers.tick(1);
    }
    const answer = JSON.parse((await call).content[0]!.text);
    await settled(); // whatever the tool still does after it was given up on
    return { answer, audit, requests, released, kv };
  } finally {
    fake.mock.restore();
    mock.timers.reset();
  }
}

/** Lets everything that needs no timer finish. */
const settled = () => new Promise<void>((resolve) => { let n = 50; const next = () => (n-- ? setImmediate(next) : resolve()); next(); });

const customerOf = (nameLength: number) => () => Response.json({ CustomerName: { value: "™".repeat(nameLength) } });
const overhead = JSON.stringify({ CustomerName: "" }, null, 2).length;
const getCustomer = ["acumatica_get_customer", { customerID: "C1" }] as const;

test("an answer at the size limit is delivered, one character more is replaced by advice", async () => {
  const fits = await run(...getCustomer, customerOf(MAX_ANSWER_CHARS - overhead));
  assert.equal(fits.answer.CustomerName.length, MAX_ANSWER_CHARS - overhead);
  assert.equal(fits.audit[0]!.status, "success");

  const { answer, audit } = await run(...getCustomer, customerOf(MAX_ANSWER_CHARS - overhead + 1));
  assert.deepEqual([answer.error, answer.characters, answer.maxCharacters], ["answer_too_large", MAX_ANSWER_CHARS + 1, MAX_ANSWER_CHARS]);
  assert.match(answer.cause, /does not mean that no records were found/);
  assert.match(answer.actionRequired, /Do not repeat the same request.*shorter date range/s);
  assert.deepEqual(audit.map((e) => [e.type, e.status]), [["tool_invocation", "error"]]);
  assert.match(audit[0]!.error, /4000001 characters/);
});

test("the size limit leaves room below what one stored value may hold", () => {
  // 8 MB per value, two bytes per character, plus the message around the text.
  assert.ok(MAX_ANSWER_CHARS * 2 + 100_000 <= 8 * 1024 * 1024);
});

test("a request Acumatica does not answer is stopped at the time limit", async () => {
  const { answer, audit, requests, released } = await run(...getCustomer, (_url, init) => hang(init), { expire: true });
  assert.deepEqual([answer.error, answer.timeLimitSeconds], ["acumatica_too_slow", 100]);
  assert.match(answer.cause, /changed nothing.*does not mean that no records were found/s);
  assert.match(answer.actionRequired, /Do not repeat the same request/);
  assert.equal(requests, 1);
  assert.deepEqual(released, ["1"]);
  assert.deepEqual([audit[0]!.status, audit[0]!.error], ["error", "Acumatica did not answer within 100 seconds, so the request was stopped."]);
});

test("so is a reply that starts but does not finish", async () => {
  const { answer } = await run("acumatica_list_entities", { entityName: "Customer" }, (_url, init) => hangingBody(init), { expire: true });
  assert.equal(answer.error, "acumatica_too_slow");
});

test("so is a call that hangs before anything is sent", async () => {
  const never = () => new Promise<never>(() => {});
  const token = await run(...getCustomer, customerOf(1), { expire: true, env: { tokenProvider: { getAccessToken: never } } });
  assert.deepEqual([token.answer.error, token.requests, token.released], ["acumatica_too_slow", 0, ["1"]]);
  const storage = await run("acumatica_run_inquiry", { inquiryName: "Sales" }, giReply(/none/), { expire: true, env: { store: { get: never } } });
  assert.equal(storage.answer.error, "acumatica_too_slow");
});

test("a write is never told that nothing was saved, because it may repeat one that was", () => {
  for (const error of [new AnswerTooLargeError(5_000_000), new CallTimeoutError()]) {
    assert.match(String(answerLimitEnvelope(error, true).actionRequired), /may already have been saved.*check the record/s);
    assert.match(String(answerLimitEnvelope(error, false).actionRequired), /shorter date range/);
  }
});

test("a call that may still be running keeps its rate-limit slot", () => {
  assert.ok(STALE_SLOT_MS >= MAX_CALL_MS + 10_000);
});

const giReply = (slow: RegExp): Reply => (url, init) => {
  if (slow.test(url.pathname + url.search)) return hang(init);
  if (url.pathname.includes("$metadata")) return new Response(METADATA);
  return Response.json({ value: url.pathname.endsWith("/MCPGIs") ? [{ Name: "Sales", DesignID: "1" }] : [] });
};

test("a slow inquiry is reported as slow", async () => {
  const { answer } = await run("acumatica_run_inquiry", { inquiryName: "Sales" }, giReply(/\/Sales\?/), { expire: true });
  assert.equal(answer.error, "acumatica_too_slow");
});

test("running out of time on the metadata is not reported as missing metadata, and no partial registry is kept", async () => {
  const { answer, kv } = await run("acumatica_run_inquiry", { inquiryName: "Sales" }, giReply(/metadata/), { expire: true });
  assert.equal(answer.error, "acumatica_too_slow");
  assert.deepEqual([...kv.keys()], []);
});

test("nothing more is sent once the time is up", async () => {
  // The registry build uses up the time; the inquiry itself must not start.
  const sent: string[] = [];
  const reply = giReply(/MCPGIFields/);
  const { answer } = await run("acumatica_run_inquiry", { inquiryName: "Sales" }, (url, init) => {
    sent.push(url.pathname);
    return reply(url, init);
  }, { expire: true });
  assert.equal(answer.error, "acumatica_too_slow");
  assert.equal(sent.some((path) => path.endsWith("/Sales")), false);
});

test("a feed that runs out of time later on does not leave a partial registry for everyone", async () => {
  const fullPage = Array.from({ length: 100 }, (_, i) => ({ Name: `GI${i}`, DesignID: String(i) }));
  const paged: Reply = (url, init) =>
    url.pathname.endsWith("/MCPGIs") && !url.searchParams.has("$skip") ? Response.json({ value: fullPage }) : giReply(/skip=/)(url, init);
  for (const reply of [paged, giReply(/MCPGIParams/)]) {
    const { answer, kv } = await run("acumatica_run_inquiry", { inquiryName: "Sales" }, reply, { expire: true });
    assert.equal(answer.error, "acumatica_too_slow");
    assert.equal(kv.has("cache:gi_registry"), false);
  }
});

test("running out of time does not look like having no inquiries, then or on the next call", async () => {
  const list = ["acumatica_list_generic_inquiries", {}] as const;
  assert.equal((await run(...list, giReply(/MCPGIs/), { expire: true })).answer.error, "acumatica_too_slow");
  const healthy: Reply = (url, init) =>
    /\/gi\/?$/.test(url.pathname) ? Response.json({ value: [{ name: "Sales", url: "Sales" }] }) : giReply(/none/)(url, init);
  assert.deepEqual((await run(...list, healthy, { sameIsolate: true })).answer.map((gi: Json) => gi.inquiryName), ["Sales"]);
});

test("requests a finished call left behind are stopped", async () => {
  let left: AbortSignal | undefined;
  const reply = giReply(/MCPGIFields/);
  await run("acumatica_run_inquiry", { inquiryName: "Sales" }, (url, init) => {
    if (url.pathname.endsWith("/MCPGIFields")) left = init!.signal!;
    return url.pathname.endsWith("/MCPGIs") ? new Response("{}", { status: 403 }) : reply(url, init);
  });
  assert.equal(left!.aborted, true);
});
