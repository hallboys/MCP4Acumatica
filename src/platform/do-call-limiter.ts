// Copyright 2026 Hall Boys, Inc.
// SPDX-License-Identifier: Apache-2.0

import type { CallPermit, ICallLimiter, RateLimitConfig } from "../lib/rate-limiter";
import type { TokenManager } from "../token-manager";

/**
 * Cloudflare ICallLimiter: counts in the user's TokenManager Durable Object, so
 * the caps hold across all sessions, stateless requests and isolates.
 */
export class DOCallLimiter implements ICallLimiter {
  private readonly namespace: DurableObjectNamespace<TokenManager>;

  constructor(namespace: DurableObjectNamespace<TokenManager>) {
    this.namespace = namespace;
  }

  async acquire(username: string, limits: RateLimitConfig): Promise<CallPermit> {
    try {
      return await this.stub(username).acquireCall(limits);
    } catch {
      // A deploy resets the object and breaks off everyone in its queue. Queue
      // again rather than let them all through at once.
      return this.stub(username).acquireCall(limits);
    }
  }

  async release(username: string, id: string): Promise<void> {
    await this.stub(username).releaseCall(id);
  }

  private stub(username: string) {
    return this.namespace.get(this.namespace.idFromName(username));
  }
}
