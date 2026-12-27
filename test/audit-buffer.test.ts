// Copyright 2026 Hall Boys, Inc.
// SPDX-License-Identifier: Apache-2.0

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  AuditBuffer,
  FLUSH_DELAY_MS,
  MAX_ENTRIES_PER_FILE,
  MAX_ENTRY_CHARS,
  RETRY_DELAY_MS,
  serializeEntry,
  USED_ID_TTL_MS,
  type AuditStorage,
} from "../src/lib/audit-buffer.ts";

const NOON = Date.UTC(2026, 11, 26, 12);

/** In-memory stand-in that enforces the Durable Object limits the code relies on. */
function setup(start = NOON) {
  const data = new Map<string, unknown>();
  const files = new Map<string, string>();
  const state = { now: start, alarm: null as number | null, failWrites: false, failDeletes: false, failAlarm: false, writes: 0, duringWrite: null as null | (() => Promise<void>) };
  const storage: AuditStorage = {
    get: async <T>(key: string) => structuredClone(data.get(key)) as T | undefined,
    put: async (entries) => {
      assert.ok(Object.keys(entries).length <= 128, "put() takes at most 128 keys");
      for (const [k, v] of Object.entries(entries)) data.set(k, structuredClone(v));
    },
    delete: async (keys) => {
      assert.ok(keys.length <= 128, "delete() takes at most 128 keys");
      if (state.failDeletes) throw new Error("storage delete failed");
      return keys.filter((k) => data.delete(k)).length;
    },
    list: async <T>({ prefix, limit }: { prefix: string; limit: number }) =>
      new Map(
        [...data].filter(([k]) => k.startsWith(prefix)).sort(([a], [b]) => (a < b ? -1 : 1)).slice(0, limit)
      ) as Map<string, T>,
    getAlarm: async () => state.alarm,
    setAlarm: async (t) => {
      if (state.failAlarm) throw new Error("setAlarm failed");
      state.alarm = t;
    },
  };
  const buffer = new AuditBuffer(storage, async (key, body) => {
    state.writes++;
    const during = state.duringWrite;
    state.duringWrite = null;
    await during?.();
    if (state.failWrites) throw new Error("R2 unavailable");
    files.set(key, body);
  }, "obj", () => state.now);
  const fire = async () => {
    assert.notEqual(state.alarm, null, "an alarm is set");
    state.now = Math.max(state.now, state.alarm!);
    state.alarm = null; // as in the runtime, while the handler runs
    await buffer.flush();
  };
  const logged = () => [...files.values()].flatMap((b) => b.trim().split("\n")).map((l) => JSON.parse(l).n as number);
  const pending = () => [...data.keys()].filter((k) => k.startsWith("entry:")).length;
  return { buffer, state, files, fire, logged, pending };
}

const entries = (from: number, count: number) => Array.from({ length: count }, (_, i) => ({ n: from + i }));
const range = (n: number) => Array.from({ length: n }, (_, i) => i);

/** Failed flushes log to the console by design; keep test output readable. */
async function quietly(fn: () => Promise<void>) {
  const original = console.error;
  console.error = () => {};
  try { await fn(); } finally { console.error = original; }
}

test("entries are written once, in order, after the flush delay", async () => {
  const t = setup();
  await t.buffer.append(entries(0, 2));
  t.state.now += 1_000;
  await t.buffer.append(entries(2, 1));
  assert.equal(t.state.alarm, NOON + FLUSH_DELAY_MS, "a later append does not postpone the flush");
  assert.equal(t.files.size, 0);
  await t.fire();
  assert.deepEqual(t.logged(), [0, 1, 2]);
  assert.equal(t.pending(), 0);
  assert.match([...t.files.keys()][0], /^do-logs\/2026-12-26\/\d+-obj-\d+\.ndjson$/);
});

test("an R2 outage longer than the runtime's six retries loses nothing", async () => {
  const t = setup();
  await t.buffer.append(entries(0, 3));
  t.state.failWrites = true;
  await quietly(async () => {
    for (let i = 0; i < 10; i++) {
      await t.fire();
      assert.equal(t.state.alarm, t.state.now + RETRY_DELAY_MS, "re-armed after each failure");
    }
  });
  await t.buffer.append(entries(3, 1));
  t.state.failWrites = false;
  await t.fire();
  assert.deepEqual(t.logged(), [0, 1, 2, 3]);
  assert.equal(t.pending(), 0);
});

test("a crash between the write and the delete does not duplicate entries", async () => {
  const t = setup();
  await t.buffer.append(entries(0, 3));
  t.state.failDeletes = true;
  await quietly(t.fire);
  assert.equal(t.pending(), 3);
  await t.buffer.append(entries(3, 2)); // the batch has grown by the retry
  t.state.failDeletes = false;
  await t.fire();
  assert.equal(t.files.size, 1, "the retry overwrote the first file");
  assert.deepEqual(t.logged(), range(5));
});

for (const writeFails of [false, true]) {
  test(`an entry arriving during ${writeFails ? "a failing" : "a successful"} write is kept`, async () => {
    const t = setup();
    await t.buffer.append(entries(0, 2));
    t.state.failWrites = writeFails;
    t.state.duringWrite = () => t.buffer.append(entries(2, 1));
    await quietly(t.fire);
    assert.notEqual(t.state.alarm, null, "another flush is scheduled");
    t.state.failWrites = false;
    await t.fire();
    assert.deepEqual(t.logged(), [0, 1, 2]);
    assert.equal(t.pending(), 0);
  });
}

test("if the alarm cannot be set the caller is told, and the entries stay stored", async () => {
  const t = setup();
  t.state.failAlarm = true;
  await assert.rejects(t.buffer.append(entries(0, 1)), /setAlarm failed/);
  assert.equal(t.pending(), 1);
  t.state.failWrites = true;
  await quietly(async () => {
    await assert.rejects(t.buffer.flush(), /setAlarm failed/, "so the runtime's own retries apply");
  });
  t.state.failAlarm = t.state.failWrites = false;
  await t.buffer.append(entries(1, 1)); // the next tool call schedules a flush for both
  await t.fire();
  assert.deepEqual(t.logged(), [0, 1]);
});

test("large backlogs and large appends stay within storage limits", async () => {
  const t = setup();
  const total = MAX_ENTRIES_PER_FILE * 3 + 7;
  await t.buffer.append(entries(0, total));
  await t.fire();
  assert.equal(t.files.size, 4);
  assert.deepEqual(t.logged(), range(total));
  assert.equal(t.pending(), 0);
});

test("entries from either side of midnight UTC are filed under their own day", async () => {
  const t = setup(Date.UTC(2026, 11, 26, 23, 59, 55));
  await t.buffer.append(entries(0, 1));
  t.state.now += 10_000;
  await t.buffer.append(entries(1, 1));
  await t.fire();
  assert.deepEqual([...t.files.keys()].map((k) => k.split("/")[1]), ["2026-12-26", "2026-12-27"]);
});

test("later batches never reuse an earlier file name", async () => {
  const t = setup();
  await t.buffer.append(entries(0, 1));
  await t.fire();
  t.state.now = NOON; // same clock reading as the first batch
  await t.buffer.append(entries(1, 1));
  await t.fire();
  assert.equal(t.files.size, 2);
});

test("empty appends do nothing; an empty flush writes nothing", async () => {
  const t = setup();
  await t.buffer.append([]);
  assert.equal(t.state.alarm, null);
  await t.buffer.flush();
  assert.equal(t.state.writes, 0);
});

test("oversized entries are cut down but still identify the call", () => {
  const big = "x".repeat(MAX_ENTRY_CHARS + 1);
  const base = { type: "tool_invocation", tool: "t", acumaticaUsername: "u", durationMs: 5 };
  assert.deepEqual(JSON.parse(serializeEntry(base)), base, "normal entries are unchanged");
  const viaParams = JSON.parse(serializeEntry({ ...base, params: { q: big } }));
  assert.equal(viaParams.acumaticaUsername, "u");
  assert.equal(viaParams.truncated, true);
  const paths = Array.from({ length: 1_000 }, (_, i) => [`[${i}].Contact.SSN`, `[${i}].BankAccount`]).flat();
  const redaction = JSON.parse(serializeEntry({ ...base, redactedFields: paths, redactedCount: paths.length }));
  assert.deepEqual(redaction.redactedFields, ["Contact.SSN", "BankAccount"]);
  assert.equal(redaction.redactedCount, 2_000);
  const viaError = serializeEntry({ ...base, error: big });
  assert.ok(viaError.length <= MAX_ENTRY_CHARS);
  assert.equal(JSON.parse(viaError).tool, "t");
});

test("appendOnce stores entries only the first time an id is used", async () => {
  const t = setup();
  assert.equal(await t.buffer.appendOnce("a", entries(0, 1)), true);
  assert.equal(await t.buffer.appendOnce("b", entries(1, 1)), true);
  assert.equal(await t.buffer.appendOnce("a", entries(9, 1)), false);
  await t.fire();
  assert.equal(await t.buffer.appendOnce("a", entries(9, 1)), false, "still used after a flush");
  assert.deepEqual(t.logged(), [0, 1]);
});

test("of several appendOnce calls at the same moment with one id, one wins", async () => {
  const t = setup();
  const results = await Promise.all([0, 1, 2].map((n) => t.buffer.appendOnce("a", entries(n, 1))));
  assert.deepEqual(results, [true, false, false]);
  await t.fire();
  assert.deepEqual(t.logged(), [0]);
});

test("if appendOnce cannot store the entries, the id stays used", async () => {
  const t = setup();
  t.state.failAlarm = true;
  await assert.rejects(t.buffer.appendOnce("a", entries(0, 1)));
  t.state.failAlarm = false;
  assert.equal(await t.buffer.appendOnce("a", entries(0, 1)), false);
});

test("used ids are forgotten only long after an approval has expired", async () => {
  const t = setup();
  await t.buffer.appendOnce("a", entries(0, 1));
  t.state.now += USED_ID_TTL_MS;
  await t.buffer.appendOnce("b", entries(1, 1));
  assert.equal(await t.buffer.appendOnce("a", entries(2, 1)), false);
  t.state.now += 1;
  await t.buffer.appendOnce("c", entries(3, 1));
  assert.equal(await t.buffer.appendOnce("a", entries(4, 1)), true);
});
