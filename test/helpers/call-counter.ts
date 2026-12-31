// Copyright 2026 Hall Boys, Inc.
// SPDX-License-Identifier: Apache-2.0

import { CallLimiter, type RateLimitConfig } from "../../src/lib/rate-limiter.ts";

/** The call-counting half of a stand-in for the TokenManager binding, per user. */
export function callCounter() {
  const users = new Map<string, CallLimiter>();
  return (user: string) => {
    const limiter = users.get(user) ?? new CallLimiter();
    users.set(user, limiter);
    return {
      acquireCall: (limits: RateLimitConfig) => limiter.acquire(limits),
      releaseCall: async (id: string) => limiter.release(id),
    };
  };
}
