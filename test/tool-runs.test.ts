// Copyright 2026 Hall Boys, Inc.
// SPDX-License-Identifier: Apache-2.0
//
// Real catalog tools, run through executeTool() against a fake Acumatica, so a
// tool that drops an argument, the user or its audit entry is caught.

import "./helpers/resolve-ts.ts";
import { test, mock } from "node:test";
import assert from "node:assert/strict";

const { TOOLS } = await import("../src/tools/tool-catalog.ts");
const { executeTool } = await import("../src/tools/call-tool.ts");
mock.method(console, "log", () => {});
mock.method(console, "error", () => {});

type Entry = Record<string, any>;
const WRITER = "acumatica_create_or_update_customer";
const METADATA = `<edmx:Edmx Version="4.0"><edmx:DataServices><Schema Namespace="PX.Data">
<EntityType Name="Sales"><Key><PropertyRef Name="Id"/></Key><Property Name="Id" Type="Edm.String"/></EntityType>
<EntityContainer Name="Default"><EntitySet Name="Sales" EntityType="PX.Data.Sales"/></EntityContainer>
</Schema></edmx:DataServices></edmx:Edmx>`;

async function runTool(name: string, args: Entry) {
  const requests: { method: string; url: URL; body?: string }[] = [];
  const users: string[] = [];
  const audit: Entry[] = [];
  const kv = new Map<string, string>();
  const fetchMock = mock.method(globalThis, "fetch", async (input: unknown, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname.includes("$metadata")) return new Response(METADATA);
    if (/MCPGI/.test(url.pathname)) return new Response("{}", { status: 404 });
    requests.push({ method: init?.method ?? "GET", url, body: init?.body as string | undefined });
    const record = { CustomerID: { value: "C1" }, SSN: { value: "123-45-6789" } };
    return Response.json(url.pathname.includes("/odata/") ? { value: [{ Id: "1" }] } : record);
  });
  try {
    const env = {
      ACUMATICA_URL: "https://erp.example",
      ACUMATICA_TENANT: "Co",
      ACUMATICA_ENDPOINT_VERSION: "1",
      ACUMATICA_MAX_RECORDS: "100",
      ACUMATICA_WRITES_ENABLED: "true",
      store: {
        get: async (key: string) => kv.get(key) ?? null,
        put: async (key: string, value: string) => { kv.set(key, value); },
        delete: async (key: string) => { kv.delete(key); },
        list: async () => ({ keys: [], list_complete: true }),
      },
      tokenProvider: {
        getAccessToken: async (user: string) => { users.push(user); return { status: "ok", accessToken: "t" }; },
      },
    };
    const reply = await executeTool(TOOLS.find((t) => t.name === name)!, args, {
      env: env as never,
      username: "jane",
      redactPatterns: undefined,
      redactSkip: undefined,
      client: {},
      recordAudit: async (entries) => { audit.push(...entries); },
      onReauthRequired: async () => {},
    });
    return { text: reply.content[0]!.text, requests, users: [...new Set(users)], audit };
  } finally {
    fetchMock.mock.restore();
  }
}

test("a getter asks for the right record as the calling user, and redacts it", async () => {
  const r = await runTool("acumatica_get_customer", { customerID: "C 1" });
  assert.equal(r.requests.length, 1);
  assert.equal(r.requests[0]!.url.pathname, "/entity/Default/1/Customer/C%201");
  assert.deepEqual(r.users, ["jane"]);
  assert.match(r.text, /"SSN": "\[REDACTED\]"/);
});

test("run_inquiry sends the filter, field list and row limit", async () => {
  const r = await runTool("acumatica_run_inquiry", { inquiryName: "Sales", filterExpression: "Id eq '1'", topN: 7, selectFields: "Id" });
  const query = r.requests.at(-1)!.url.searchParams;
  assert.deepEqual([query.get("$filter"), query.get("$top"), query.get("$select")], ["Id eq '1'", "7", "Id"]);
  assert.deepEqual(r.users, ["jane"]);
});

test("list_entities sends every query option", async () => {
  const r = await runTool("acumatica_list_entities", {
    entityName: "Customer", filterExpression: "A eq 1", topN: 7, selectFields: "A", orderBy: "A desc", expand: "Contacts",
  });
  const { searchParams: q, pathname } = r.requests[0]!.url;
  assert.match(pathname, /\/Customer$/);
  assert.deepEqual(["$filter", "$top", "$select", "$orderby", "$expand"].map((k) => q.get(k)), ["A eq 1", "7", "A", "A desc", "Contacts"]);
});

test("a write without confirm changes nothing and is audited as a preview", async () => {
  const r = await runTool(WRITER, { payload: '{"CustomerName":"Acme"}' });
  assert.deepEqual(r.requests, []);
  assert.equal(JSON.parse(r.text).dryRun, true);
  const entry = r.audit.find((e) => e.type === "write_mutation")!;
  assert.deepEqual([entry.dryRun, entry.acumaticaUsername], [true, "jane"]);
});

test("a confirmed write sends one PUT and is audited", async () => {
  const r = await runTool(WRITER, { payload: '{"CustomerName":"Acme"}', confirm: "true" });
  assert.deepEqual(r.requests.map((q) => q.method), ["PUT"]);
  assert.deepEqual(JSON.parse(r.requests[0]!.body!), { CustomerName: { value: "Acme" } });
  assert.equal(r.audit.find((e) => e.type === "write_mutation")!.dryRun, false);
});

test("pasted inquiry XML is not copied into the audit log", async () => {
  const xml = "<GIDesign secret='abc'/>";
  const r = await runTool("acumatica_explain_gi_xml", { xml });
  assert.deepEqual(r.audit[0]!.params, { xmlLength: xml.length });
});
