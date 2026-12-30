// Copyright 2026 Hall Boys, Inc.
// SPDX-License-Identifier: Apache-2.0

import { test } from "node:test";
import assert from "node:assert/strict";
import { deliverAuditEntries } from "../src/lib/audit-delivery.ts";

type Entry = Record<string, unknown>;

/** Runs `fn` with console.error captured, returning what was logged. */
async function captured<T>(fn: () => Promise<T>): Promise<{ result: T; logs: Entry[] }> {
  const original = console.error;
  const logs: Entry[] = [];
  console.error = (line: unknown) => {
    // Node prints its own warnings here too; keep only our structured lines.
    if (typeof line === "string" && line.startsWith("{")) logs.push(JSON.parse(line));
  };
  try { return { result: await fn(), logs }; } finally { console.error = original; }
}

function sink() {
  const got: Entry[] = [];
  return { got, store: async (e: Entry[]) => { got.push(...e); } };
}
const fail = async () => { throw new Error("down"); };

test("a healthy primary gets the entries and the fallback is not used", async () => {
  const [a, b] = [sink(), sink()];
  assert.equal(await deliverAuditEntries([{ n: 1 }, { n: 2 }], a.store, b.store), "primary");
  assert.deepEqual(a.got.map((e) => e.n), [1, 2]);
  assert.equal(b.got.length, 0);
  assert.equal(new Set(a.got.map((e) => e.entryId)).size, 2, "each entry has its own id");
});

test("no primary configured: the fallback is used without an error", async () => {
  const b = sink();
  const { result, logs } = await captured(() => deliverAuditEntries([{ n: 1 }], undefined, b.store));
  assert.equal(result, "fallback");
  assert.equal(b.got.length, 1);
  assert.equal(logs.length, 0);
});

test("a failing primary falls back", async () => {
  const b = sink();
  const { result, logs } = await captured(() => deliverAuditEntries([{ n: 1 }], fail, b.store));
  assert.equal(result, "fallback");
  assert.equal(b.got.length, 1);
  assert.equal(logs[0].type, "audit_log_unavailable");
});

test("a stuck primary is abandoned; a late save is recognisable as the same entry", async () => {
  const [a, b] = [sink(), sink()];
  let finish = () => {};
  const stuck = (e: Entry[]) => new Promise<void>((resolve) => { finish = () => { a.got.push(...e); resolve(); }; });
  const started = Date.now();
  const { result } = await captured(() => deliverAuditEntries([{ n: 1 }], stuck, b.store, 30));
  assert.equal(result, "fallback");
  assert.ok(Date.now() - started < 1_000);
  finish();
  assert.equal(a.got[0].entryId, b.got[0].entryId);
});

test("when nothing can store the entries it reports them and does not throw", async () => {
  const { result, logs } = await captured(() => deliverAuditEntries([{ n: 7 }], fail, fail));
  assert.equal(result, "failed");
  const last = logs.at(-1)!;
  assert.equal(last.type, "audit_entries_not_stored");
  assert.equal((last.entries as Entry[])[0].n, 7);
});
