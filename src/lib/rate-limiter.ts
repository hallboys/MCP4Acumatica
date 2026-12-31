// Copyright 2026 Hall Boys, Inc.
// SPDX-License-Identifier: Apache-2.0

// NOTE: keep this module free of *runtime* imports (type-only is fine). It is
// unit-tested via `node --test`, which loads TypeScript in strip-only mode and
// cannot resolve the extensionless specifiers used elsewhere in src/. Config
// resolution therefore lives in config.ts (`resolveRateLimits`), not here.

/**
 * Resolved per-user rate-limit settings. Runtime-configurable from the admin
 * console (`config:rate_limit_*` in KV) — see CONFIG_KEYS in config.ts. They
 * reach AcumaticaClient via `AppEnv.rateLimits`, so there's no extra KV read on
 * the hot path.
 */
export interface RateLimitConfig {
  /** Max simultaneous in-flight Acumatica calls per user. */
  maxConcurrent: number;
  /** Max Acumatica calls per user per calendar minute. */
  maxPerMinute: number;
  /**
   * How long to wait for a busy concurrency slot to free up before rejecting.
   * A model that fires several tool calls at once is the normal case, not
   * abuse, and Acumatica was seen to answer one login's calls one after the
   * other, so the wait must cover a whole burst, not a single round-trip.
   * 0 disables waiting (reject immediately, the pre-0.41.0 behavior).
   */
  queueWaitMs: number;
}

export const DEFAULT_MAX_CONCURRENT = 3;
export const DEFAULT_MAX_PER_MINUTE = 40;
export const DEFAULT_QUEUE_WAIT_MS = 15_000;

/** Used when no resolved config is supplied (self-host adapters, tests). */
export const DEFAULT_RATE_LIMITS: RateLimitConfig = {
  maxConcurrent: DEFAULT_MAX_CONCURRENT,
  maxPerMinute: DEFAULT_MAX_PER_MINUTE,
  queueWaitMs: DEFAULT_QUEUE_WAIT_MS,
};

/** Raw env-var fallbacks for the rate-limit settings (a subset of AppEnv). */
export interface RateLimitEnv {
  ACUMATICA_MAX_CONCURRENT?: string;
  ACUMATICA_MAX_PER_MINUTE?: string;
  ACUMATICA_RATE_LIMIT_QUEUE_WAIT_MS?: string;
}

// A slot held longer is treated as leaked (its caller was cancelled or its
// release got lost), so it cannot eat into the user's cap for good. Must exceed
// MAX_CALL_MS (answer-limits.ts), or slow calls that still run stop counting.
export const STALE_SLOT_MS = 120_000;

const currentMinute = () => Math.floor(Date.now() / 60_000);

/** Seconds until the next calendar minute, when the count starts again. */
function secondsUntilNextMinute(): number {
  return Math.max(1, Math.ceil((60_000 - (Date.now() % 60_000)) / 1000));
}

export type RateLimitKind = "concurrent" | "per_minute";

/**
 * Thrown when a user exceeds a rate limit. Carries structured fields so the
 * caller can render an actionable envelope for the model (and log the hit)
 * rather than surfacing an opaque error string — see `rateLimitEnvelope`.
 */
export class RateLimitError extends Error {
  // Declared as explicit fields rather than constructor parameter properties:
  // the `node --test` harness runs TypeScript in strip-only mode, which
  // rejects parameter properties, and this class is unit-tested.
  readonly limit: RateLimitKind;
  readonly limitValue: number;
  readonly retryAfterSeconds: number;
  /** ms spent queued for a slot before giving up (concurrency limit only). */
  readonly waitedMs?: number;

  constructor(
    message: string,
    limit: RateLimitKind,
    limitValue: number,
    retryAfterSeconds: number,
    waitedMs?: number
  ) {
    super(message);
    this.name = "RateLimitError";
    this.limit = limit;
    this.limitValue = limitValue;
    this.retryAfterSeconds = retryAfterSeconds;
    this.waitedMs = waitedMs;
  }
}

/**
 * Render a rate-limit rejection as a structured payload for the model.
 *
 * The model's default reaction to a bare "limit reached, retry shortly" is to
 * retry immediately, reword the request, or try a different tool — all wrong,
 * and the last two waste the remaining budget. So the envelope states three
 * things explicitly: this is a server-side guardrail (not an Acumatica
 * outage), exactly how long to wait, and that the request itself is fine.
 * Same shape/intent as the pagination-refusal envelope in entity-list.ts.
 */
export function rateLimitEnvelope(error: RateLimitError): Record<string, unknown> {
  const scope =
    error.limit === "per_minute"
      ? `${error.limitValue} Acumatica requests per minute`
      : `${error.limitValue} simultaneous Acumatica requests`;

  return {
    error: "rate_limited",
    limit: error.limit,
    limitValue: error.limitValue,
    retryAfterSeconds: error.retryAfterSeconds,
    cause:
      `This MCP server caps each user at ${scope} to protect the Acumatica ` +
      `instance. This is a guardrail in the MCP server — Acumatica was not ` +
      `contacted, nothing was queried, and there is no problem with the ERP, ` +
      `the network, or your request.`,
    actionRequired:
      `Wait ${error.retryAfterSeconds} second(s), then retry the SAME request ` +
      `unchanged. Do not retry immediately. Do not reword the request, narrow ` +
      `the filter, or substitute a different tool — the cap is on request ` +
      `volume per user, not on this request. If this interrupted a multi-step ` +
      `task, tell the user you hit the ${error.limit === "per_minute" ? "per-minute" : "concurrency"} ` +
      `cap and ask whether to continue after the pause rather than silently retrying in a loop.`,
  };
}

/** Answer to a request for a slot. A plain value, so it survives a Durable Object RPC. */
export type CallPermit =
  | { status: "ok"; id: string }
  | { status: "concurrent"; waitedMs: number }
  | { status: "per_minute"; retryAfterSeconds: number };

/** What a CallLimiter must remember across a restart of its owner. */
export interface CallState {
  /** Calls counted in this calendar minute. */
  minute: number;
  calls: number;
  /** Slots in use: id and start time. */
  slots: [id: string, startedAt: number][];
}

interface Waiter {
  limits: RateLimitConfig;
  settle: (permit: CallPermit) => void;
}

/**
 * Both caps for ONE user. The caps hold only as far as this object is shared:
 * on Cloudflare it lives in the user's TokenManager Durable Object, of which
 * there is one worldwide.
 *
 * Every check and the change that follows it run without an `await` between
 * them, so two callers cannot both take the last slot. Callers that find no free
 * slot queue in order of arrival.
 */
export class CallLimiter {
  private readonly slots: Map<string, number>;
  private readonly waiting: Waiter[] = [];
  private minute: number;
  private calls: number;

  constructor(state: CallState = { minute: 0, calls: 0, slots: [] }) {
    this.slots = new Map(state.slots);
    this.minute = state.minute;
    this.calls = state.calls;
  }

  /** For the owner to save after each grant and release. */
  get state(): CallState {
    return { minute: this.minute, calls: this.calls, slots: [...this.slots] };
  }

  /** True when nothing would be lost by dropping this object. */
  get idle(): boolean {
    return !this.slots.size && !this.waiting.length && !this.callsThisMinute();
  }

  acquire(limits: RateLimitConfig): Promise<CallPermit> {
    this.serveWaiting(); // a leaked slot may have expired since the last look
    const now = this.tryTake(limits);
    if (now) return Promise.resolve(now);
    // Do not queue for a slot that could not be used.
    if (this.callsThisMinute() >= limits.maxPerMinute) return Promise.resolve(this.minuteFull());
    if (limits.queueWaitMs <= 0) return Promise.resolve({ status: "concurrent", waitedMs: 0 });

    return new Promise((resolve) => {
      const started = Date.now();
      const waiter: Waiter = {
        limits,
        settle: (permit) => {
          clearTimeout(timer);
          resolve(permit);
        },
      };
      const timer = setTimeout(() => {
        this.serveWaiting();
        const at = this.waiting.indexOf(waiter);
        if (at < 0) return;
        this.waiting.splice(at, 1);
        waiter.settle({ status: "concurrent", waitedMs: Date.now() - started });
      }, limits.queueWaitMs);
      this.waiting.push(waiter);
    });
  }

  release(id: string): void {
    this.slots.delete(id);
    this.serveWaiting();
  }

  /** A decision, or null when all slots are busy. */
  private tryTake(limits: RateLimitConfig): CallPermit | null {
    const cutoff = Date.now() - STALE_SLOT_MS;
    for (const [id, startedAt] of this.slots) if (startedAt < cutoff) this.slots.delete(id);
    // Slot first, so a caller turned away for concurrency costs no minute token.
    if (this.slots.size >= limits.maxConcurrent) return null;
    const calls = this.callsThisMinute();
    if (calls >= limits.maxPerMinute) return this.minuteFull();
    this.minute = currentMinute();
    this.calls = calls + 1;
    const id = crypto.randomUUID();
    this.slots.set(id, Date.now());
    return { status: "ok", id };
  }

  /** In order of arrival. Sessions can carry different caps after an admin changed them. */
  private serveWaiting(): void {
    for (const waiter of [...this.waiting]) {
      const permit = this.tryTake(waiter.limits);
      if (!permit) continue;
      this.waiting.splice(this.waiting.indexOf(waiter), 1);
      waiter.settle(permit);
    }
  }

  private callsThisMinute(): number {
    return this.minute === currentMinute() ? this.calls : 0;
  }

  private minuteFull(): CallPermit {
    return { status: "per_minute", retryAfterSeconds: secondsUntilNextMinute() };
  }
}

/** Where a user's calls are counted. Must be shared by everything that calls for that user. */
export interface ICallLimiter {
  acquire(userKey: string, limits: RateLimitConfig): Promise<CallPermit>;
  release(userKey: string, id: string): Promise<void>;
}

/**
 * Counts within this process only. The default when the platform supplies none:
 * right for a single self-hosted process, not for several.
 */
export function createLocalCallLimiter(): ICallLimiter {
  const users = new Map<string, CallLimiter>();
  return {
    acquire(userKey, limits) {
      for (const [key, limiter] of users) if (limiter.idle) users.delete(key);
      let limiter = users.get(userKey);
      if (!limiter) users.set(userKey, (limiter = new CallLimiter()));
      return limiter.acquire(limits);
    },
    async release(userKey, id) {
      users.get(userKey)?.release(id);
    },
  };
}

const localCallLimiter = createLocalCallLimiter();

/** For work that already runs in a slot; see `AcumaticaClient.inOneSlot()`. */
export const SLOT_HELD: ICallLimiter = {
  acquire: async () => ({ status: "ok", id: "" }),
  release: async () => {},
};

/**
 * How long to wait for the limiter to answer, beyond the queue itself. When the
 * slot is given back, a write may already be committed: a client that gives up
 * waiting for the reply could repeat it.
 */
const LIMITER_TIMEOUT_MS = 2_500;

/**
 * Run `fn` under a user's caps, or throw RateLimitError.
 *
 * A call that reaches Acumatica and then fails has spent its minute token:
 * limiting retry storms is what that cap is for. If the limiter itself fails or
 * does not answer, the call goes ahead, because the caps protect Acumatica from
 * bursts and must not become an outage of their own.
 */
export async function withRateLimit<T>(
  limiter: ICallLimiter = localCallLimiter,
  userKey: string,
  fn: () => Promise<T>,
  limits: RateLimitConfig = DEFAULT_RATE_LIMITS
): Promise<T> {
  const asked = limiter.acquire(userKey, limits);
  const permit = await within(limits.queueWaitMs + LIMITER_TIMEOUT_MS, asked).catch((error) => {
    limiterFailed(error);
    // Give back a slot that is granted too late.
    asked.then(async (late) => {
      if (late.status === "ok") await limiter.release(userKey, late.id);
    }).catch(() => {});
    return undefined;
  });

  if (permit?.status === "concurrent") {
    throw new RateLimitError(
      `Concurrent request limit reached (${limits.maxConcurrent}).`,
      "concurrent",
      limits.maxConcurrent,
      2,
      permit.waitedMs
    );
  }
  if (permit?.status === "per_minute") {
    throw new RateLimitError(
      `Per-minute request limit reached (${limits.maxPerMinute}).`,
      "per_minute",
      limits.maxPerMinute,
      permit.retryAfterSeconds
    );
  }

  try {
    return await fn();
  } finally {
    if (permit) await within(LIMITER_TIMEOUT_MS, limiter.release(userKey, permit.id)).catch(limiterFailed);
  }
}

async function within<T>(ms: number, work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no reply within ${ms} ms`)), ms);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function limiterFailed(error: unknown): void {
  console.warn(
    JSON.stringify({
      level: "warn",
      type: "rate_limiter_failed",
      timestamp: new Date().toISOString(),
      error: error instanceof Error ? error.message : String(error),
    })
  );
}
