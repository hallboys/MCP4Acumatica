// Copyright 2026 Hall Boys, Inc.
// SPDX-License-Identifier: Apache-2.0

import type { OAuthHelpers } from "@cloudflare/workers-oauth-provider";

/**
 * Revoke a user's MCP grant(s) so the next `/mcp` request fails bearer
 * validation (401 + WWW-Authenticate) and the client re-runs OAuth. Called
 * when the downstream Acumatica authorization is permanently dead.
 *
 * The grant's `userId` is the Acumatica username (see completeAuthorization in
 * the auth handler), so no grant ID has to be passed around. All of a user's
 * grants share the one per-user Acumatica token — if it's dead it's dead for
 * every client, so revoking all of them is correct; each re-auths on its own
 * next call.
 *
 * Best-effort and never throws: if it fails, the user falls back to
 * reconnecting by hand.
 */
export async function revokeUserGrants(
  getHelpers: () => Pick<OAuthHelpers, "listUserGrants" | "revokeGrant">,
  username: string
): Promise<void> {
  if (!username) return;
  try {
    const api = getHelpers();
    let cursor: string | undefined;
    do {
      const page = await api.listUserGrants(username, cursor ? { cursor } : undefined);
      await Promise.allSettled(page.items.map((g) => api.revokeGrant(g.id, username)));
      cursor = page.cursor;
    } while (cursor);
  } catch (err) {
    console.error("Failed to revoke MCP grant for re-auth:", err instanceof Error ? err.message : err);
  }
}
