// Copyright 2026 Hall Boys, Inc.
// SPDX-License-Identifier: Apache-2.0

import type { AppEnv, Env } from "../types/acumatica";
import { resolveRateLimits } from "../lib/config";
import type { RateLimitConfig } from "../lib/rate-limiter";
import { pickAcumaticaTargetEnv } from "../lib/acumatica-target";
import { CloudflareKVStore } from "./cloudflare-kv-store";
import { CloudflareR2BlobStore } from "./cloudflare-r2-blob-store";
import { DOCallLimiter } from "./do-call-limiter";
import { DOTokenProvider } from "./do-token-provider";

/**
 * Build the platform-agnostic AppEnv from the Cloudflare bindings.
 *
 * Returns a fresh object rather than adding to `env`; the CF runtime may share
 * that reference across requests in the same isolate, so hot-patching a `store`
 * field onto it would be a cross-request side effect.
 *
 * Rate limits are resolved here once, not per Acumatica call, which would cost
 * three KV reads on every outbound request. A changed limit therefore applies
 * the next time this runs. Pass `rateLimits` to reuse limits already resolved.
 */
export async function buildAppEnv(env: Env, rateLimits?: RateLimitConfig): Promise<AppEnv> {
  const store = new CloudflareKVStore(env.TOKEN_STORE);
  return {
    // The host/tenant guard's variables, copied as a set so none can be
    // dropped here (a missing ACUMATICA_PRODUCTION_HOST would turn the
    // guard off for every tool call). The explicit fields below win.
    ...pickAcumaticaTargetEnv(env),
    ACUMATICA_URL: env.ACUMATICA_URL,
    ACUMATICA_TENANT: env.ACUMATICA_TENANT,
    ACUMATICA_ENDPOINT_VERSION: env.ACUMATICA_ENDPOINT_VERSION,
    ACUMATICA_ENDPOINT_NAME: env.ACUMATICA_ENDPOINT_NAME,
    ACUMATICA_MAX_RECORDS: env.ACUMATICA_MAX_RECORDS,
    ACUMATICA_CLIENT_ID: env.ACUMATICA_CLIENT_ID,
    ACUMATICA_CLIENT_SECRET: env.ACUMATICA_CLIENT_SECRET,
    COOKIE_ENCRYPTION_KEY: env.COOKIE_ENCRYPTION_KEY,
    ACUMATICA_WRITES_ENABLED: env.ACUMATICA_WRITES_ENABLED,
    REDACT_PATTERNS: env.REDACT_PATTERNS,
    REDACT_SKIP: env.REDACT_SKIP,
    ACUMATICA_MAX_CONCURRENT: env.ACUMATICA_MAX_CONCURRENT,
    ACUMATICA_MAX_PER_MINUTE: env.ACUMATICA_MAX_PER_MINUTE,
    ACUMATICA_RATE_LIMIT_QUEUE_WAIT_MS: env.ACUMATICA_RATE_LIMIT_QUEUE_WAIT_MS,
    ACUMATICA_GI_COUNT: env.ACUMATICA_GI_COUNT,
    ACUMATICA_GI_PARAMETERS: env.ACUMATICA_GI_PARAMETERS,
    rateLimits: rateLimits ?? (await resolveRateLimits(store, env)),
    store,
    tokenProvider: new DOTokenProvider(env.TOKEN_MANAGER),
    callLimiter: new DOCallLimiter(env.TOKEN_MANAGER),
    indexStore: env.INDEX_STORE ? new CloudflareR2BlobStore(env.INDEX_STORE) : undefined,
  };
}
