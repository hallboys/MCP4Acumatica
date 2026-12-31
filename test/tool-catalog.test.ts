// Copyright 2026 Hall Boys, Inc.
// SPDX-License-Identifier: Apache-2.0
//
// The exact tools/list reply clients get, compared with a saved copy. After an
// intended change to a tool's name, text, arguments or annotations:
//   UPDATE_SNAPSHOTS=1 npm test
// and review the diff of test/snapshots/tools-list.json.

import "./helpers/resolve-ts.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

const { TOOLS, availableTools } = await import("../src/tools/tool-catalog.ts");
const { registerTools } = await import("../src/tools/register-tools.ts");
const SNAPSHOT = new URL("./snapshots/tools-list.json", import.meta.url);

async function connect(writesEnabled: boolean, calls: unknown[] = []) {
  const server = new McpServer({ name: "test", version: "0" });
  registerTools(server, TOOLS, {
    writesEnabled,
    run: async (tool, args) => {
      calls.push({ tool: tool.name, args });
      return { content: [{ type: "text", text: "ok" }] };
    },
  });
  const client = new Client({ name: "test", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}

const envWith = (...keys: string[]) =>
  ({ indexStore: { has: async (key: string) => keys.includes(key), get: async () => null } }) as never;

test("tools/list matches the saved snapshot", async () => {
  const reply = await (await connect(true)).listTools();
  // The in-memory transport skips JSON, so drop what would not reach a client.
  const tools = JSON.parse(JSON.stringify(reply.tools));
  if (process.env.UPDATE_SNAPSHOTS) writeFileSync(SNAPSHOT, JSON.stringify(tools, null, 2) + "\n");
  assert.deepEqual(tools, JSON.parse(readFileSync(SNAPSHOT, "utf8")));
});

test("names are unique and every tool is annotated", () => {
  assert.equal(new Set(TOOLS.map((t) => t.name)).size, TOOLS.length);
  for (const t of TOOLS) {
    assert.equal(typeof t.annotations.readOnlyHint, "boolean", t.name);
    assert.equal(t.annotations.readOnlyHint && t.isWriter, false, t.name);
  }
});

test("writers are hidden and refused while writes are off", async () => {
  const calls: unknown[] = [];
  const client = await connect(false, calls);
  const listed = new Set((await client.listTools()).tools.map((t) => t.name));
  const writers = TOOLS.filter((t) => t.isWriter).map((t) => t.name);
  assert.ok(writers.length > 0);
  for (const name of writers) {
    assert.equal(listed.has(name), false);
    const reply = await client.callTool({ name, arguments: { payload: "{}" } });
    assert.equal(reply.isError, true);
  }
  assert.equal(listed.size, TOOLS.length - writers.length);
  assert.deepEqual(calls, []);
});

test("a call reaches run() with defaults filled in and unknown arguments dropped", async () => {
  const calls: unknown[] = [];
  const client = await connect(true, calls);
  await client.callTool({ name: "acumatica_list_entities", arguments: { entityName: "Customer", bogus: 1 } });
  assert.deepEqual(calls, [{ tool: "acumatica_list_entities", args: { entityName: "Customer", topN: 100 } }]);
});

test("index-backed tools are offered only when their index exists", async () => {
  const names = async (...keys: string[]) => (await availableTools(envWith(...keys))).map((t) => t.name);
  const indexed = (kind: string) => TOOLS.filter((t) => t.requiresIndex === kind).map((t) => t.name);
  const [none, schema, docs] = await Promise.all([names(), names("schema-index.json"), names("docs-index.json")]);
  assert.equal(none.length, TOOLS.length - 5);
  assert.deepEqual(schema.filter((n) => !none.includes(n)), indexed("schema"));
  assert.deepEqual(docs.filter((n) => !none.includes(n)), indexed("docs"));
});

test("only the documentation tools skip redaction", () => {
  assert.deepEqual(
    TOOLS.filter((t) => t.skipRedaction).map((t) => t.name),
    ["acumatica_search_docs", "acumatica_get_doc_section"]
  );
});
