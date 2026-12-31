// Copyright 2026 Hall Boys, Inc.
// SPDX-License-Identifier: Apache-2.0

import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { executeTool } from "../src/tools/call-tool.ts";
import { ReauthRequiredError } from "../src/auth/acumatica-oauth.ts";
import { RateLimitError } from "../src/lib/rate-limiter.ts";

type Entry = Record<string, unknown>;
type Run = (args: Entry, ctx: { username: string; audit: (e: Entry) => void }) => Promise<unknown>;
mock.method(console, "log", () => {});
mock.method(console, "error", () => {});

async function call(run: Run, extra: Entry = {}, args: Entry = { id: "1" }, session: Entry = {}) {
  const audit: Entry[] = [];
  const events: string[] = [];
  const reply = await executeTool({ name: "t", run, ...extra } as never, args, {
    env: {} as never,
    username: "jane",
    redactPatterns: undefined,
    redactSkip: undefined,
    client: {},
    recordAudit: async (e) => { audit.push(...e); events.push("audit"); },
    onReauthRequired: async () => { events.push("reauth"); },
    ...session,
  });
  return { reply, texts: reply.content.map((c) => c.text), audit, events };
}

test("a success returns the data and one audit entry naming the user", async () => {
  const r = await call(async (args, ctx) => ({ got: args.id, who: ctx.username }));
  assert.deepEqual(r.texts, [JSON.stringify({ got: "1", who: "jane" }, null, 2)]);
  assert.equal(r.audit.length, 1);
  const { type, tool, acumaticaUsername, status, params } = r.audit[0]!;
  assert.deepEqual({ type, tool, acumaticaUsername, status, params },
    { type: "tool_invocation", tool: "t", acumaticaUsername: "jane", status: "success", params: { id: "1" } });
});

test("sensitive fields are redacted, noted and logged by name only", async () => {
  const r = await call(async () => ({ SSN: "123-45-6789", Name: "A" }));
  assert.equal(JSON.stringify([r.reply, r.audit]).includes("123-45-6789"), false);
  assert.match(r.texts[1]!, /1 sensitive field\(s\) were automatically redacted/);
  assert.deepEqual(r.audit.map((e) => e.type), ["field_redaction", "tool_invocation"]);
});

test("the session's extra redaction patterns and skip list apply", async () => {
  const run: Run = async () => ({ Nickname: "x", BirthDate: "2000-01-01" });
  assert.match((await call(run, {}, {}, { redactPatterns: "Nickname" })).texts[0]!, /"Nickname": "\[REDACTED\]"/);
  assert.match((await call(run, {}, {}, { redactSkip: "BirthDate" })).texts[0]!, /2000-01-01/);
});

test("skipRedaction leaves vendor documentation untouched", async () => {
  const r = await call(async () => ({ SSN: "about the SSN field" }), { skipRedaction: true });
  assert.equal(r.texts.length, 1);
  assert.match(r.texts[0]!, /about the SSN field/);
});

test("logged parameters are scrubbed, and auditParams replaces them", async () => {
  const scrubbed = await call(async () => 1, {}, { filterExpression: "X eq '123-45-6789'" });
  assert.equal(JSON.stringify(scrubbed.audit).includes("123-45-6789"), false);
  const replaced = await call(async () => 1, { auditParams: (a: Entry) => ({ length: String(a.xml).length }) }, { xml: "<a/>" });
  assert.deepEqual(replaced.audit[0]!.params, { length: 4 });
});

test("entries from the tool are stored after success and after failure", async () => {
  const ok = await call(async (_a, ctx) => { ctx.audit({ type: "write_mutation" }); return 1; });
  assert.deepEqual(ok.audit.map((e) => e.type), ["tool_invocation", "write_mutation"]);
  const failed = await call(async (_a, ctx) => { ctx.audit({ type: "write_mutation" }); throw new Error("no"); });
  assert.deepEqual(failed.audit.map((e) => [e.type, e.status]), [["tool_invocation", "error"], ["write_mutation", undefined]]);
});

test("an ordinary error is returned as text and does not sign anyone out", async () => {
  const r = await call(async () => { throw new Error("Record not found"); });
  assert.deepEqual(r.texts, ["Error: Record not found"]);
  assert.deepEqual(r.events, ["audit"]);
  assert.deepEqual((await call(async () => { throw "odd"; })).texts, ["Error: An unexpected error occurred."]);
});

test("a dead login is logged first, then triggers re-authorization", async () => {
  const r = await call(async () => { throw new ReauthRequiredError("expired"); });
  assert.deepEqual(r.events, ["audit", "reauth"]);
  assert.deepEqual(r.texts, ["Error: expired"]);
});

test("a rate limit returns the structured envelope and its own audit entry", async () => {
  const limit = new RateLimitError("slow down", "per_minute", 40, 7);
  const r = await call(async () => { throw limit; });
  const envelope = JSON.parse(r.texts[0]!);
  assert.deepEqual([envelope.error, envelope.limitValue, envelope.retryAfterSeconds], ["rate_limited", 40, 7]);
  assert.deepEqual(r.audit.map((e) => e.type), ["tool_invocation", "rate_limit_hit"]);
  assert.deepEqual(r.events, ["audit"]);
});
