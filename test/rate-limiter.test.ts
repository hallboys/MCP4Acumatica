// Copyright 2026 Hall Boys, Inc.
// SPDX-License-Identifier: Apache-2.0

// The configurable rate limits: where the settings come from, the queue for a
// concurrency slot, the per-minute count, and the envelope handed to the model.
// That both caps hold across isolates is in shared-rate-limit.test.ts.
//
// Run with:  node --test --experimental-strip-types test/rate-limiter.test.ts

import { test, mock } from "node:test";
import assert from "node:assert";
import {
  CallLimiter,
  createLocalCallLimiter,
  withRateLimit,
  rateLimitEnvelope,
  RateLimitError,
  DEFAULT_MAX_CONCURRENT,
  DEFAULT_MAX_PER_MINUTE,
  DEFAULT_QUEUE_WAIT_MS,
  type CallPermit,
  type RateLimitConfig,
} from "../src/lib/rate-limiter.ts";
import { resolveRateLimits } from "../src/lib/config.ts";
import type { IKeyValueStore } from "../src/lib/kv-store.ts";

/** Minimal in-memory IKeyValueStore with call counters. */
function makeStore(seed: Record<string, string> = {}) {
  const data = new Map<string, string>(Object.entries(seed));
  const puts: Array<[string, string]> = [];
  const store: IKeyValueStore = {
    async get(key) {
      return data.get(key) ?? null;
    },
    async put(key, value) {
      puts.push([key, value]);
      data.set(key, value);
    },
    async delete(key) {
      data.delete(key);
    },
    async list(opts) {
      const prefix = opts?.prefix ?? "";
      return { keys: [...data.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })) };
    },
  };
  return { store, data, puts };
}

const limits = (over: Partial<RateLimitConfig> = {}): RateLimitConfig => ({
  maxConcurrent: 3,
  maxPerMinute: 40,
  queueWaitMs: 0,
  ...over,
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ── resolveRateLimits: precedence ────────────────────────────────

test("resolveRateLimits: built-in defaults when nothing is set", async () => {
  const { store } = makeStore();
  const cfg = await resolveRateLimits(store, {});
  assert.deepEqual(cfg, {
    maxConcurrent: DEFAULT_MAX_CONCURRENT,
    maxPerMinute: DEFAULT_MAX_PER_MINUTE,
    queueWaitMs: DEFAULT_QUEUE_WAIT_MS,
  });
});

test("resolveRateLimits: env vars override built-ins", async () => {
  const { store } = makeStore();
  const cfg = await resolveRateLimits(store, {
    ACUMATICA_MAX_CONCURRENT: "7",
    ACUMATICA_MAX_PER_MINUTE: "120",
    ACUMATICA_RATE_LIMIT_QUEUE_WAIT_MS: "500",
  });
  assert.deepEqual(cfg, { maxConcurrent: 7, maxPerMinute: 120, queueWaitMs: 500 });
});

test("resolveRateLimits: KV overrides env", async () => {
  const { store } = makeStore({
    "config:rate_limit_max_concurrent": "9",
    "config:rate_limit_max_per_minute": "200",
    "config:rate_limit_queue_wait_ms": "1500",
  });
  const cfg = await resolveRateLimits(store, {
    ACUMATICA_MAX_CONCURRENT: "7",
    ACUMATICA_MAX_PER_MINUTE: "120",
    ACUMATICA_RATE_LIMIT_QUEUE_WAIT_MS: "500",
  });
  assert.deepEqual(cfg, { maxConcurrent: 9, maxPerMinute: 200, queueWaitMs: 1500 });
});

test("resolveRateLimits: queue wait honors an explicit 0 (reject immediately)", async () => {
  const { store } = makeStore({ "config:rate_limit_queue_wait_ms": "0" });
  const cfg = await resolveRateLimits(store, {});
  assert.equal(cfg.queueWaitMs, 0);
});

test("resolveRateLimits: a zero/garbage cap falls back rather than locking everyone out", async () => {
  const { store } = makeStore({
    "config:rate_limit_max_concurrent": "0",
    "config:rate_limit_max_per_minute": "not-a-number",
  });
  const cfg = await resolveRateLimits(store, {});
  assert.equal(cfg.maxConcurrent, DEFAULT_MAX_CONCURRENT);
  assert.equal(cfg.maxPerMinute, DEFAULT_MAX_PER_MINUTE);
});

// ── Concurrency ──────────────────────────────────────────────────

/** Calls of `ms` each through one limiter, recording how many overlapped. */
function caller(cfg: RateLimitConfig, ms = 20) {
  const limiter = createLocalCallLimiter();
  const seen = { active: 0, peak: 0, ran: 0 };
  const call = (user = "u", limit = cfg) =>
    withRateLimit(limiter, user, async () => {
      seen.ran++;
      seen.peak = Math.max(seen.peak, ++seen.active);
      await sleep(ms);
      seen.active--;
      return "ok";
    }, limit);
  return { limiter, seen, call };
}

const refusedAs = (limit: string) => (err: unknown) => {
  assert.ok(err instanceof RateLimitError);
  assert.equal(err.limit, limit);
  return true;
};

test("concurrency: a burst queues, never exceeds the cap, and all of it runs", async () => {
  const { seen, call } = caller(limits({ queueWaitMs: 5_000 }));
  await Promise.all(Array.from({ length: 12 }, () => call()));
  assert.deepEqual([seen.peak, seen.ran], [3, 12]);
});

test("concurrency: with no wait, the overflow is refused and never runs", async () => {
  const { seen, call } = caller(limits({ maxConcurrent: 2 }));
  const results = await Promise.allSettled([call(), call(), call()]);
  assert.deepEqual(results.map((r) => r.status), ["fulfilled", "fulfilled", "rejected"]);
  refusedAs("concurrent")((results[2] as PromiseRejectedResult).reason);
  assert.equal(seen.ran, 2);
});

test("concurrency: the wait is bounded, and the refused caller leaves the queue", async () => {
  const cfg = limits({ maxConcurrent: 1, queueWaitMs: 60 });
  const { seen, call } = caller(cfg, 200);
  const held = call();
  await assert.rejects(call(), (err: unknown) => {
    refusedAs("concurrent")(err);
    const waited = (err as RateLimitError).waitedMs!;
    assert.ok(waited >= 55 && waited < 190, `waited ${waited}`);
    return true;
  });
  await held;
  // The freed slot must not have gone to the caller that gave up.
  assert.equal(await call(), "ok");
  assert.equal(seen.ran, 2);
});

test("concurrency: waiting callers are served in order of arrival", async () => {
  const limiter = new CallLimiter();
  const cfg = limits({ maxConcurrent: 1, queueWaitMs: 5_000 });
  const first = await limiter.acquire(cfg);
  assert.equal(first.status, "ok");
  const order: number[] = [];
  const queued = [1, 2, 3].map((n) =>
    limiter.acquire(cfg).then((permit) => {
      order.push(n);
      limiter.release((permit as { id: string }).id);
    })
  );
  limiter.release((first as { id: string }).id);
  await Promise.all(queued);
  assert.deepEqual(order, [1, 2, 3]);
});

test("concurrency: a failed call frees its slot", async () => {
  const { limiter, call } = caller(limits({ maxConcurrent: 1 }));
  const failing = withRateLimit(limiter, "u", async () => { throw new Error("acumatica 500"); }, limits());
  await assert.rejects(failing, /acumatica 500/);
  assert.equal(await call(), "ok");
});

test("concurrency: users do not block each other", async () => {
  const { call } = caller(limits({ maxConcurrent: 1 }));
  assert.deepEqual(await Promise.all([call("a"), call("b")]), ["ok", "ok"]);
});

test("concurrency: a slot that is never released comes back after two minutes", async () => {
  mock.timers.enable({ apis: ["Date"], now: 1_800_000_000_000 });
  try {
    const limiter = new CallLimiter();
    const cfg = limits({ maxConcurrent: 1 });
    await limiter.acquire(cfg);
    mock.timers.tick(119_000);
    assert.equal((await limiter.acquire(cfg)).status, "concurrent");
    mock.timers.tick(2_000);
    assert.equal((await limiter.acquire(cfg)).status, "ok");
  } finally {
    mock.timers.reset();
  }
});

// ── Per minute ───────────────────────────────────────────────────

test("per-minute: a burst counts call by call, and the count starts again each minute", async () => {
  // 20 seconds before the next calendar minute.
  mock.timers.enable({ apis: ["Date"], now: 30_000_000 * 60_000 + 40_000 });
  try {
    const { seen, call } = caller(limits({ maxConcurrent: 50, maxPerMinute: 5 }), 1);
    const results = await Promise.allSettled(Array.from({ length: 8 }, () => call()));
    assert.equal(seen.ran, 5);
    const { reason } = results[7] as PromiseRejectedResult;
    refusedAs("per_minute")(reason);
    assert.deepEqual([reason.limitValue, reason.retryAfterSeconds], [5, 20]);
    mock.timers.tick(20_000);
    assert.equal(await call(), "ok");
  } finally {
    mock.timers.reset();
  }
});

test("per-minute: a caller is told at once instead of queuing for a slot it cannot use", async () => {
  const { call } = caller(limits({ maxConcurrent: 1, maxPerMinute: 1, queueWaitMs: 5_000 }), 100);
  const held = call();
  const started = Date.now();
  await assert.rejects(call(), refusedAs("per_minute"));
  assert.ok(Date.now() - started < 80);
  await held;
});

test("per-minute: the last token goes to one waiting caller, the others are told", async () => {
  const { seen, call } = caller(limits({ maxConcurrent: 1, maxPerMinute: 2, queueWaitMs: 5_000 }));
  const results = await Promise.allSettled([call(), call(), call(), call()]);
  assert.equal(seen.ran, 2);
  for (const r of results.slice(2)) refusedAs("per_minute")((r as PromiseRejectedResult).reason);
});

test("per-minute: a refusal for concurrency is not counted", async () => {
  const limiter = new CallLimiter();
  const cfg = limits({ maxConcurrent: 1 });
  await limiter.acquire(cfg);
  assert.equal((await limiter.acquire(cfg)).status, "concurrent");
  assert.equal(limiter.state.calls, 1);
});

test("a limiter that fails does not stop the call", async () => {
  const warn = mock.method(console, "warn", () => {});
  const down = async () => { throw new Error("object unavailable"); };
  try {
    assert.equal(await withRateLimit({ acquire: down, release: down }, "u", async () => "ok", limits()), "ok");
    // Also when only the release fails: the call has already happened.
    const releaseDown = { acquire: async () => ({ status: "ok" as const, id: "1" }), release: down };
    assert.equal(await withRateLimit(releaseDown, "u", async () => "saved", limits()), "saved");
    assert.equal(warn.mock.callCount(), 2);
    assert.match(String(warn.mock.calls[0]!.arguments[0]), /rate_limiter_failed/);
  } finally {
    warn.mock.restore();
  }
});

test("a limiter that never answers holds up a call only briefly", async () => {
  const warn = mock.method(console, "warn", () => {});
  mock.timers.enable({ apis: ["setTimeout"] });
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  const never = () => new Promise<never>(() => {});
  try {
    let grant!: (permit: CallPermit) => void;
    const released: string[] = [];
    const late = {
      acquire: () => new Promise<CallPermit>((resolve) => { grant = resolve; }),
      release: async (_: string, id: string) => { released.push(id); },
    };
    const first = withRateLimit(late, "u", async () => "ok", limits({ queueWaitMs: 1_000 }));
    mock.timers.tick(3_600);
    assert.equal(await first, "ok");
    grant({ status: "ok", id: "late" });
    await settle();
    assert.deepEqual(released, ["late"], "a slot granted too late is given back");

    // The write is done; only giving back the slot hangs.
    const stuck = { acquire: async () => ({ status: "ok" as const, id: "1" }), release: never };
    const second = withRateLimit(stuck, "u", async () => "saved", limits());
    await settle();
    mock.timers.tick(2_600);
    assert.equal(await second, "saved");
  } finally {
    mock.timers.reset();
    warn.mock.restore();
  }
});

test("concurrency: a caller with a lower cap does not block the ones behind it", async () => {
  const limiter = new CallLimiter();
  const ok = async (permit: Promise<CallPermit>) => (await permit).status;
  const three = limits({ queueWaitMs: 5_000 });
  const held = await Promise.all([1, 2, 3].map(() => limiter.acquire(three)));
  const low = limiter.acquire(limits({ maxConcurrent: 1, queueWaitMs: 40 }));
  const normal = limiter.acquire(three);
  limiter.release((held[0] as { id: string }).id);
  assert.equal(await Promise.race([ok(normal), ok(low)]), "ok", "served at once, not after the other gave up");
  assert.equal(await ok(low), "concurrent");
});

test("concurrency: a newcomer does not overtake the queue when a lost slot comes back", async () => {
  mock.timers.enable({ apis: ["Date"], now: 1_800_000_000_000 });
  try {
    const limiter = new CallLimiter();
    const cfg = limits({ maxConcurrent: 1, queueWaitMs: 30 });
    await limiter.acquire(cfg);
    const waiting = limiter.acquire(cfg);
    mock.timers.tick(121_000);
    const newcomer = limiter.acquire(cfg);
    assert.deepEqual([(await waiting).status, (await newcomer).status], ["ok", "concurrent"]);
  } finally {
    mock.timers.reset();
  }
});

// ── Envelope handed to the model ─────────────────────────────────

test("envelope: per-minute rejection tells the model to wait and not to reword", () => {
  const env = rateLimitEnvelope(
    new RateLimitError("Per-minute request limit reached (40).", "per_minute", 40, 17)
  );

  assert.equal(env.error, "rate_limited");
  assert.equal(env.limit, "per_minute");
  assert.equal(env.limitValue, 40);
  assert.equal(env.retryAfterSeconds, 17);
  // The three things the model gets wrong without explicit instruction.
  assert.match(String(env.actionRequired), /17 second/);
  assert.match(String(env.actionRequired), /[Dd]o not retry immediately/);
  assert.match(String(env.actionRequired), /different tool/);
  // Must not be mistaken for an ERP/network outage.
  assert.match(String(env.cause), /guardrail in the MCP server/);
  assert.match(String(env.cause), /Acumatica was not contacted/);
});

test("envelope: concurrency rejection is labelled as such", () => {
  const env = rateLimitEnvelope(
    new RateLimitError("Concurrent request limit reached (3).", "concurrent", 3, 2, 2_000)
  );
  assert.equal(env.limit, "concurrent");
  assert.equal(env.limitValue, 3);
  assert.match(String(env.cause), /simultaneous Acumatica requests/);
  assert.match(String(env.actionRequired), /concurrency\s+cap/);
});
