// Copyright 2026 Hall Boys, Inc.
// SPDX-License-Identifier: Apache-2.0

import { Hono } from "hono";
import type { Env } from "../types/acumatica";
import { getConfig, setConfig, deleteConfig, CONFIG_KEYS, validateConfigValue } from "../lib/config";
import { hmacSign, hmacVerify, constantTimeEqual, parseCookies } from "../lib/crypto";
import {
  checkAuditLog, runPreflight,
  runAuthenticatedChecks,
  checkTargetGuard,
  type PreflightCheck,
} from "../lib/preflight";
import { pickAcumaticaTargetEnv } from "../lib/acumatica-target";
import { DOTokenProvider } from "../platform/do-token-provider";
import { logAdminAction } from "../lib/logger";

// ── Session cookie + CSRF helpers ─────────────────────────────────
//
// Sessions are KV-backed (`admin_session:<id>` → `{csrf, createdAt}`). The
// cookie carries only an opaque session id + expiry + HMAC signature;
// nothing authoritative lives in the cookie alone. On logout or "revoke
// all sessions" we simply delete the KV record and every outstanding
// cookie is instantly useless. Signing uses COOKIE_ENCRYPTION_KEY, not
// ADMIN_SECRET, so rotating the admin password never inadvertently
// invalidates a signing key — revocation is explicit.
//
// CSRF protection uses the double-submit cookie pattern. `mcp_admin_csrf`
// is a non-HttpOnly cookie mirroring the token stored on the session
// record; page JS reads it and echoes it back in `X-CSRF-Token` for
// every state-changing request. A cross-site POST cannot set our
// cookie or read it, so the header won't match.

const SESSION_COOKIE = "mcp_admin_session";
const CSRF_COOKIE = "mcp_admin_csrf";
const SESSION_DURATION_MS = 24 * 60 * 60 * 1000; // 24 hours
const SESSION_KV_PREFIX = "admin_session:";

// Admin login throttling. The admin console is the only gate on runtime
// config and audit logs, so a weak or leaked ADMIN_SECRET would otherwise
// be brute-forceable against an unlocked endpoint. Track failures per
// client IP in KV; after LOGIN_FAIL_THRESHOLD consecutive failures within
// the window, reject with 429 until the window elapses. Successful login
// clears the counter.
const LOGIN_FAIL_PREFIX = "admin_login_fail:";
const LOGIN_FAIL_WINDOW_SECONDS = 15 * 60; // 15 minutes
const LOGIN_FAIL_THRESHOLD = 5;
const LOGIN_FAIL_DELAY_MS = 1000; // minimum response time for any failure

function getClientIp(c: { req: { header(name: string): string | undefined } }): string {
  return (
    c.req.header("cf-connecting-ip") ||
    c.req.header("x-forwarded-for")?.split(",")[0]?.trim() ||
    "unknown"
  );
}

async function recordLoginFailure(kv: KVNamespace, ip: string): Promise<number> {
  const key = `${LOGIN_FAIL_PREFIX}${ip}`;
  const raw = await kv.get(key);
  const count = (raw ? parseInt(raw, 10) : 0) + 1;
  await kv.put(key, String(count), { expirationTtl: LOGIN_FAIL_WINDOW_SECONDS });
  return count;
}

async function getLoginFailures(kv: KVNamespace, ip: string): Promise<number> {
  const raw = await kv.get(`${LOGIN_FAIL_PREFIX}${ip}`);
  return raw ? parseInt(raw, 10) : 0;
}

async function clearLoginFailures(kv: KVNamespace, ip: string): Promise<void> {
  await kv.delete(`${LOGIN_FAIL_PREFIX}${ip}`);
}

interface SessionRecord {
  csrf: string;
  createdAt: number;
}

interface ValidatedSession {
  sessionId: string;
  csrf: string;
}

async function createSession(
  kv: KVNamespace,
  signingKey: string
): Promise<{ sessionCookie: string; csrfCookie: string }> {
  const sessionId = crypto.randomUUID();
  const csrf = crypto.randomUUID();
  const exp = Date.now() + SESSION_DURATION_MS;
  const payload = `${sessionId}.${exp}`;
  const sig = await hmacSign(payload, signingKey);
  const maxAge = Math.floor(SESSION_DURATION_MS / 1000);

  const record: SessionRecord = { csrf, createdAt: Date.now() };
  await kv.put(`${SESSION_KV_PREFIX}${sessionId}`, JSON.stringify(record), {
    expirationTtl: maxAge,
  });

  const sessionCookie = `${SESSION_COOKIE}=${payload}.${sig}; HttpOnly; Secure; SameSite=Strict; Path=/docs/admin; Max-Age=${maxAge}`;
  // CSRF cookie is intentionally NOT HttpOnly — the page JS must read it
  // to echo in the X-CSRF-Token header. SameSite=Strict plus same-origin-only
  // reads via document.cookie is the defense.
  const csrfCookie = `${CSRF_COOKIE}=${csrf}; Secure; SameSite=Strict; Path=/docs/admin; Max-Age=${maxAge}`;
  return { sessionCookie, csrfCookie };
}

async function validateSession(
  cookieHeader: string | undefined,
  signingKey: string,
  kv: KVNamespace
): Promise<ValidatedSession | null> {
  const cookies = parseCookies(cookieHeader);
  const session = cookies[SESSION_COOKIE];
  if (!session) return null;

  const parts = session.split(".");
  if (parts.length !== 3) return null;
  const [sessionId, expStr, sig] = parts;

  if (!(await hmacVerify(`${sessionId}.${expStr}`, sig, signingKey))) return null;
  const exp = parseInt(expStr, 10);
  if (isNaN(exp) || Date.now() >= exp) return null;

  const raw = await kv.get(`${SESSION_KV_PREFIX}${sessionId}`);
  if (!raw) return null;
  try {
    const record = JSON.parse(raw) as SessionRecord;
    return { sessionId, csrf: record.csrf };
  } catch {
    return null;
  }
}

async function deleteSession(kv: KVNamespace, sessionId: string): Promise<void> {
  await kv.delete(`${SESSION_KV_PREFIX}${sessionId}`);
}

/** Delete every outstanding admin session (used when rotating admin secret). */
async function revokeAllSessions(kv: KVNamespace): Promise<number> {
  let deleted = 0;
  let cursor: string | undefined;
  do {
    const res = await kv.list({ prefix: SESSION_KV_PREFIX, cursor });
    await Promise.all(res.keys.map((k) => kv.delete(k.name)));
    deleted += res.keys.length;
    cursor = res.list_complete ? undefined : res.cursor;
  } while (cursor);
  return deleted;
}

/**
 * CSRF check for state-changing admin requests. Requires:
 * (1) a valid session, (2) the CSRF cookie is set, (3) the
 * `X-CSRF-Token` header matches both the cookie and the token
 * bound to the session record.
 */
async function requireCsrf(
  cookieHeader: string | undefined,
  headerToken: string | undefined,
  session: ValidatedSession
): Promise<boolean> {
  if (!headerToken) return false;
  const cookies = parseCookies(cookieHeader);
  const cookieToken = cookies[CSRF_COOKIE];
  if (!cookieToken) return false;
  if (!constantTimeEqual(cookieToken, headerToken)) return false;
  if (!constantTimeEqual(cookieToken, session.csrf)) return false;
  return true;
}

// ── Shared layout ────────────────────────────────────────────────

function renderAdminPage(title: string, activeTab: string, bodyHtml: string): string {
  const tabs = [
    { slug: "logs", label: "Logs" },
    { slug: "settings", label: "Settings" },
    { slug: "preflight", label: "Preflight" },
    { slug: "gi-alignment", label: "GI Alignment" },
  ];

  const navLinks = tabs
    .map((t) => {
      const active = t.slug === activeTab ? ' class="active"' : "";
      return `<a href="/docs/admin/${t.slug}"${active}>${t.label}</a>`;
    })
    .join("\n        ");

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${title} - MCP4Acumatica Admin</title>
  <style>
    :root {
      --bg: #fafafa;
      --surface: #ffffff;
      --text: #1a1a2e;
      --text-muted: #555;
      --accent: #2563eb;
      --accent-hover: #1d4ed8;
      --border: #e2e8f0;
      --code-bg: #f1f5f9;
      --nav-bg: #1e293b;
      --nav-text: #cbd5e1;
      --nav-active: #ffffff;
      --table-stripe: #f8fafc;
      --danger: #dc2626;
      --success: #16a34a;
      --warning: #ca8a04;
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
      color: var(--text);
      background: var(--bg);
      line-height: 1.6;
    }
    .layout { display: flex; min-height: 100vh; }
    nav {
      width: 260px;
      background: var(--nav-bg);
      padding: 24px 0;
      flex-shrink: 0;
      position: sticky;
      top: 0;
      height: 100vh;
      overflow-y: auto;
    }
    nav .brand {
      padding: 0 24px 20px;
      border-bottom: 1px solid rgba(255,255,255,0.1);
      margin-bottom: 16px;
    }
    nav .brand h1 { color: #fff; font-size: 16px; font-weight: 600; line-height: 1.3; }
    nav .brand span { color: var(--nav-text); font-size: 12px; }
    nav .section-label {
      padding: 8px 24px 4px;
      color: var(--nav-text);
      font-size: 11px;
      text-transform: uppercase;
      letter-spacing: 0.05em;
      font-weight: 600;
    }
    nav a {
      display: block;
      padding: 10px 24px;
      color: var(--nav-text);
      text-decoration: none;
      font-size: 14px;
      transition: background 0.15s, color 0.15s;
    }
    nav a:hover { background: rgba(255,255,255,0.05); color: #fff; }
    nav a.active {
      color: var(--nav-active);
      background: rgba(255,255,255,0.1);
      font-weight: 600;
      border-left: 3px solid var(--accent);
      padding-left: 21px;
    }
    nav .links {
      padding: 16px 24px 0;
      border-top: 1px solid rgba(255,255,255,0.1);
      margin-top: 16px;
    }
    nav .links a { padding: 6px 0; font-size: 12px; color: var(--nav-text); }
    main { flex: 1; max-width: 1100px; padding: 40px 48px; }
    h1 { font-size: 28px; margin-bottom: 16px; color: var(--text); }
    h2 { font-size: 22px; margin-top: 36px; margin-bottom: 12px; padding-bottom: 6px; border-bottom: 1px solid var(--border); }
    p { margin-bottom: 12px; }
    a { color: var(--accent); text-decoration: none; }
    a:hover { text-decoration: underline; }

    /* Form styles */
    .form-group { margin-bottom: 20px; }
    .form-group label { display: block; font-weight: 600; font-size: 14px; margin-bottom: 4px; }
    .form-group .description { font-size: 12px; color: var(--text-muted); margin-bottom: 6px; }
    .form-group input[type="text"], .form-group input[type="password"], .form-group input[type="date"], .form-group select {
      width: 100%;
      max-width: 600px;
      padding: 8px 12px;
      border: 1px solid var(--border);
      border-radius: 6px;
      font-size: 14px;
      font-family: inherit;
    }
    .form-group textarea {
      width: 100%;
      max-width: 600px;
      padding: 8px 12px;
      border: 1px solid var(--border);
      border-radius: 6px;
      font-size: 13px;
      font-family: "SF Mono", "Fira Code", Menlo, monospace;
      min-height: 60px;
      resize: vertical;
    }
    .source-badge {
      display: inline-block;
      font-size: 11px;
      padding: 2px 8px;
      border-radius: 9999px;
      font-weight: 600;
      margin-left: 8px;
      vertical-align: middle;
    }
    .source-kv { background: #dbeafe; color: #1e40af; }
    .source-env { background: #dcfce7; color: #166534; }
    .source-default { background: #f1f5f9; color: #555; }

    /* Button styles */
    .btn {
      display: inline-block;
      padding: 8px 16px;
      border: none;
      border-radius: 6px;
      font-size: 14px;
      font-weight: 500;
      cursor: pointer;
      text-decoration: none;
      transition: background 0.15s;
    }
    .btn-primary { background: var(--accent); color: #fff; }
    .btn-primary:hover { background: var(--accent-hover); text-decoration: none; }
    .btn-danger { background: var(--danger); color: #fff; }
    .btn-danger:hover { background: #b91c1c; }
    .btn-secondary { background: var(--code-bg); color: var(--text); border: 1px solid var(--border); }
    .btn-secondary:hover { background: #e2e8f0; }
    .btn-sm { padding: 4px 10px; font-size: 12px; }

    /* Table styles */
    table { width: 100%; border-collapse: collapse; margin-bottom: 16px; font-size: 13px; }
    th { text-align: left; padding: 10px 12px; background: var(--code-bg); border: 1px solid var(--border); font-weight: 600; font-size: 12px; }
    td { padding: 8px 12px; border: 1px solid var(--border); }
    tr:nth-child(even) { background: var(--table-stripe); }

    /* Log-specific */
    .log-type { font-size: 11px; padding: 2px 6px; border-radius: 4px; font-weight: 600; }
    .log-type-tool_invocation { background: #dbeafe; color: #1e40af; }
    .log-type-acumatica_http_call { background: #e0e7ff; color: #3730a3; }
    .log-type-tool_error { background: #fecaca; color: #991b1b; }
    .log-type-auth_event { background: #dcfce7; color: #166534; }
    .log-type-field_redaction { background: #fef3c7; color: #92400e; }
    .log-type-rate_limit_hit { background: #ffedd5; color: #9a3412; }
    .log-type-write_mutation { background: #f3e8ff; color: #6b21a8; }
    .log-details { font-family: "SF Mono", Menlo, monospace; font-size: 12px; white-space: pre-wrap; word-break: break-all; max-height: 200px; overflow-y: auto; background: var(--code-bg); padding: 8px; border-radius: 4px; }
    .filters { display: flex; gap: 12px; flex-wrap: wrap; margin-bottom: 20px; align-items: end; }
    .filters .form-group { margin-bottom: 0; }
    .alert { padding: 12px 16px; border-radius: 6px; margin-bottom: 16px; font-size: 14px; }
    .alert-success { background: #dcfce7; color: #166534; border: 1px solid #bbf7d0; }
    .alert-error { background: #fecaca; color: #991b1b; border: 1px solid #fca5a5; }
    .alert-info { background: #dbeafe; color: #1e40af; border: 1px solid #bfdbfe; }
    .login-box { max-width: 400px; margin: 60px auto; padding: 32px; background: var(--surface); border-radius: 12px; border: 1px solid var(--border); }
    .login-box h1 { text-align: center; font-size: 22px; }
    .login-box .form-group input { max-width: 100%; }
    .empty-state { text-align: center; padding: 40px; color: var(--text-muted); }

    @media (max-width: 768px) {
      .layout { flex-direction: column; }
      nav { width: 100%; height: auto; position: relative; display: flex; flex-wrap: wrap; padding: 12px; gap: 4px; }
      nav .brand { padding: 0 12px 8px; width: 100%; border-bottom: 1px solid rgba(255,255,255,0.1); margin-bottom: 8px; }
      nav a { padding: 8px 12px; font-size: 13px; }
      nav .section-label { display: none; }
      nav .links { display: none; }
      main { padding: 24px 20px; }
      .filters { flex-direction: column; }
    }
  </style>
</head>
<body>
  <div class="layout">
    <nav>
      <div class="brand">
        <h1>MCP4Acumatica</h1>
        <span>Admin Console</span>
      </div>
      <div class="section-label">Admin</div>
      ${navLinks}
      <div class="links">
        <a href="/docs">Documentation</a>
        <a href="/health">API Health</a>
        <form method="POST" action="/docs/admin/logout" style="margin:0">
          <a href="#" onclick="this.parentElement.submit();return false" style="color:#f87171">Logout</a>
        </form>
      </div>
    </nav>
    <main>
      ${bodyHtml}
    </main>
  </div>
</body>
</html>`;
}

// ── Login page (no layout — standalone) ──────────────────────────

function renderLoginPage(error?: string): string {
  const errorHtml = error ? `<div class="alert alert-error">${error}</div>` : "";
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Admin Login - MCP4Acumatica</title>
  <style>
    :root { --accent: #2563eb; --accent-hover: #1d4ed8; --border: #e2e8f0; --bg: #fafafa; --surface: #ffffff; --text: #1a1a2e; }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: var(--bg); color: var(--text); line-height: 1.6; }
    .login-box { max-width: 400px; margin: 80px auto; padding: 32px; background: var(--surface); border-radius: 12px; border: 1px solid var(--border); }
    .login-box h1 { text-align: center; font-size: 22px; margin-bottom: 8px; }
    .login-box p { text-align: center; font-size: 14px; color: #555; margin-bottom: 20px; }
    label { display: block; font-weight: 600; font-size: 14px; margin-bottom: 6px; }
    input[type="password"] { width: 100%; padding: 10px 12px; border: 1px solid var(--border); border-radius: 6px; font-size: 14px; margin-bottom: 16px; }
    .btn-primary { display: block; width: 100%; padding: 10px; background: var(--accent); color: #fff; border: none; border-radius: 6px; font-size: 14px; font-weight: 500; cursor: pointer; }
    .btn-primary:hover { background: var(--accent-hover); }
    .alert-error { padding: 10px 14px; background: #fecaca; color: #991b1b; border: 1px solid #fca5a5; border-radius: 6px; margin-bottom: 16px; font-size: 14px; }
  </style>
</head>
<body>
  <div class="login-box">
    <h1>MCP4Acumatica</h1>
    <p>Admin Console</p>
    ${errorHtml}
    <form method="POST" action="/docs/admin/login">
      <label for="secret">Admin Secret</label>
      <input type="password" id="secret" name="secret" placeholder="Enter admin secret" required autofocus>
      <button type="submit" class="btn-primary">Sign In</button>
    </form>
  </div>
</body>
</html>`;
}

// ── Admin Hono app ───────────────────────────────────────────────

const adminApp = new Hono<{
  Bindings: Env;
  Variables: { session: ValidatedSession };
}>();

// Login page
adminApp.get("/login", (c) => {
  return c.html(renderLoginPage());
});

// Login handler
adminApp.post("/login", async (c) => {
  const secret = c.env.ADMIN_SECRET;
  if (!secret) {
    return c.html(renderLoginPage("Admin access is not configured. Set ADMIN_SECRET via wrangler secret put."), 503);
  }

  const kv = c.env.TOKEN_STORE;
  const ip = getClientIp(c);

  // Throttle gate — before reading the password. Once the threshold is hit,
  // every attempt from this IP 429s until the window elapses in KV.
  const prior = await getLoginFailures(kv, ip);
  if (prior >= LOGIN_FAIL_THRESHOLD) {
    return c.html(
      renderLoginPage(
        `Too many failed login attempts. Please wait up to ${LOGIN_FAIL_WINDOW_SECONDS / 60} minutes and try again.`
      ),
      429
    );
  }

  const body = await c.req.parseBody();
  const submitted = typeof body.secret === "string" ? body.secret : "";

  // Timing-safe comparison
  const enc = new TextEncoder();
  const a = enc.encode(submitted);
  const b = enc.encode(secret);
  let match = a.length === b.length;
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i++) {
    if ((a[i] ?? 0) !== (b[i] ?? 0)) match = false;
  }

  if (!match) {
    // Constant-ish floor on failure time so attackers can't distinguish
    // early-reject (throttle) from late-reject (mismatch) timings.
    const [count] = await Promise.all([
      recordLoginFailure(kv, ip),
      new Promise((r) => setTimeout(r, LOGIN_FAIL_DELAY_MS)),
    ]);
    const remaining = Math.max(0, LOGIN_FAIL_THRESHOLD - count);
    const msg =
      remaining === 0
        ? `Invalid secret. Too many failed attempts — try again in up to ${LOGIN_FAIL_WINDOW_SECONDS / 60} minutes.`
        : `Invalid secret. ${remaining} attempt${remaining === 1 ? "" : "s"} remaining.`;
    return c.html(renderLoginPage(msg), 401);
  }

  // Success — clear the failure counter for this IP.
  await clearLoginFailures(kv, ip);

  const signingKey = c.env.COOKIE_ENCRYPTION_KEY;
  if (!signingKey) {
    return c.html(renderLoginPage("Server misconfigured: COOKIE_ENCRYPTION_KEY not set."), 500);
  }
  const { sessionCookie, csrfCookie } = await createSession(c.env.TOKEN_STORE, signingKey);
  const headers = new Headers();
  headers.append("Set-Cookie", sessionCookie);
  headers.append("Set-Cookie", csrfCookie);
  headers.set("Location", "/docs/admin/logs");
  return new Response(null, { status: 302, headers });
});

// Logout handler — deletes the session record in KV so a stolen cookie
// is instantly useless even before its expiry.
adminApp.post("/logout", async (c) => {
  const signingKey = c.env.COOKIE_ENCRYPTION_KEY;
  if (signingKey) {
    const session = await validateSession(c.req.header("cookie"), signingKey, c.env.TOKEN_STORE);
    if (session) await deleteSession(c.env.TOKEN_STORE, session.sessionId);
  }
  const headers = new Headers();
  headers.append("Set-Cookie", `${SESSION_COOKIE}=; HttpOnly; Secure; SameSite=Strict; Path=/docs/admin; Max-Age=0`);
  headers.append("Set-Cookie", `${CSRF_COOKIE}=; Secure; SameSite=Strict; Path=/docs/admin; Max-Age=0`);
  headers.set("Location", "/docs/admin/login");
  return new Response(null, { status: 302, headers });
});

// Auth middleware — protect everything except /login and /logout.
// The validated session is stashed on the context so downstream
// handlers can enforce CSRF without re-reading the cookie.
adminApp.use("/*", async (c, next) => {
  const path = new URL(c.req.url).pathname;
  if (path === "/docs/admin/login" || path === "/docs/admin/logout") {
    return next();
  }

  const secret = c.env.ADMIN_SECRET;
  const signingKey = c.env.COOKIE_ENCRYPTION_KEY;
  if (!secret || !signingKey) {
    return c.redirect("/docs/admin/login");
  }

  const session = await validateSession(c.req.header("cookie"), signingKey, c.env.TOKEN_STORE);
  if (!session) {
    return c.redirect("/docs/admin/login");
  }
  c.set("session", session);

  await next();
});

// ── Admin root redirect ──────────────────────────────────────────

adminApp.get("/", (c) => c.redirect("/docs/admin/logs"));

// ── Settings page ────────────────────────────────────────────────

/** Escape a string for interpolation into a double-quoted HTML attribute. */
function attrEscape(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

adminApp.get("/settings", async (c) => {
  const kv = c.env.TOKEN_STORE;
  const envLookup: Record<string, string | undefined> = {
    REDACT_PATTERNS: c.env.REDACT_PATTERNS,
    REDACT_SKIP: c.env.REDACT_SKIP,
    ACUMATICA_MAX_RECORDS: c.env.ACUMATICA_MAX_RECORDS,
    ACUMATICA_WRITES_ENABLED: c.env.ACUMATICA_WRITES_ENABLED,
    ACUMATICA_MAX_CONCURRENT: c.env.ACUMATICA_MAX_CONCURRENT,
    ACUMATICA_MAX_PER_MINUTE: c.env.ACUMATICA_MAX_PER_MINUTE,
    ACUMATICA_RATE_LIMIT_QUEUE_WAIT_MS: c.env.ACUMATICA_RATE_LIMIT_QUEUE_WAIT_MS,
  };

  let rows = "";
  for (const cfg of CONFIG_KEYS) {
    const kvValue = await kv.get(`config:${cfg.key}`);
    const envValue = envLookup[cfg.envVar];
    const effectiveValue = kvValue ?? envValue ?? "";
    const source = kvValue !== null ? "kv" : envValue ? "env" : "default";
    const badge = `<span class="source-badge source-${source}">${source.toUpperCase()}</span>`;
    // With no KV override and no env var the box is empty, which reads as
    // "unset/zero" rather than "the built-in default applies" — show the
    // built-in as a placeholder so the effective value is always visible.
    const placeholder =
      cfg.defaultValue && effectiveValue === ""
        ? ` placeholder="${attrEscape(cfg.defaultValue)} (built-in default)"`
        : "";

    rows += `
      <div class="form-group" id="cfg-${cfg.key}">
        <label>${cfg.label} ${badge}</label>
        <div class="description">${cfg.description}</div>
        <div style="display:flex;gap:8px;align-items:start">
          <textarea name="${cfg.key}" id="input-${cfg.key}"${placeholder}>${effectiveValue}</textarea>
          <button class="btn btn-primary btn-sm" onclick="saveSetting('${cfg.key}')">Save</button>
          ${kvValue !== null ? `<button class="btn btn-secondary btn-sm" onclick="resetSetting('${cfg.key}')">Reset</button>` : ""}
        </div>
      </div>`;
  }

  const html = `
    <h1>Settings</h1>
    <p>Runtime configuration stored in KV. Changes take effect when the next MCP session starts (DOs recycle within minutes on idle).</p>
    <div id="settings-alert"></div>
    ${rows}
    <hr style="margin:32px 0;border:0;border-top:1px solid var(--border, #e2e8f0)">
    <h2>Session management</h2>
    <p>Rotated <code>ADMIN_SECRET</code>? Click below to invalidate every other admin cookie. Your current session is re-created in place.</p>
    <button class="btn btn-secondary" onclick="revokeAllSessions()">Revoke all other sessions</button>
    <script>
      function getCsrfToken() {
        const m = document.cookie.match(/(?:^|; )mcp_admin_csrf=([^;]+)/);
        return m ? m[1] : '';
      }
      async function saveSetting(key) {
        const value = document.getElementById('input-' + key).value;
        const res = await fetch('/docs/admin/settings/api', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': getCsrfToken() },
          body: JSON.stringify({ key, value })
        });
        const data = await res.json();
        showAlert(data.ok ? 'Setting saved. Changes apply on next MCP session.' : 'Error: ' + data.error, data.ok ? 'success' : 'error');
        if (data.ok) setTimeout(() => location.reload(), 800);
      }
      async function resetSetting(key) {
        const res = await fetch('/docs/admin/settings/api', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': getCsrfToken() },
          body: JSON.stringify({ key, value: null })
        });
        const data = await res.json();
        showAlert(data.ok ? 'Setting reset to env default.' : 'Error: ' + data.error, data.ok ? 'success' : 'error');
        if (data.ok) setTimeout(() => location.reload(), 800);
      }
      async function revokeAllSessions() {
        if (!confirm('Invalidate every other admin cookie? Other users and browsers will have to log in again.')) return;
        const res = await fetch('/docs/admin/sessions/revoke-all', {
          method: 'POST',
          headers: { 'X-CSRF-Token': getCsrfToken() }
        });
        const data = await res.json();
        showAlert(data.ok ? ('Revoked ' + data.deleted + ' session(s). Your session was re-created.') : 'Error: ' + data.error, data.ok ? 'success' : 'error');
      }
      function showAlert(msg, type) {
        document.getElementById('settings-alert').innerHTML = '<div class="alert alert-' + type + '">' + msg + '</div>';
      }
    </script>`;

  return c.html(renderAdminPage("Settings", "settings", html));
});

// Settings API
adminApp.get("/settings/api", async (c) => {
  const kv = c.env.TOKEN_STORE;
  const envLookup: Record<string, string | undefined> = {
    REDACT_PATTERNS: c.env.REDACT_PATTERNS,
    REDACT_SKIP: c.env.REDACT_SKIP,
    ACUMATICA_MAX_RECORDS: c.env.ACUMATICA_MAX_RECORDS,
    ACUMATICA_WRITES_ENABLED: c.env.ACUMATICA_WRITES_ENABLED,
    ACUMATICA_MAX_CONCURRENT: c.env.ACUMATICA_MAX_CONCURRENT,
    ACUMATICA_MAX_PER_MINUTE: c.env.ACUMATICA_MAX_PER_MINUTE,
    ACUMATICA_RATE_LIMIT_QUEUE_WAIT_MS: c.env.ACUMATICA_RATE_LIMIT_QUEUE_WAIT_MS,
  };

  const result: Record<string, { value: string; source: string }> = {};
  for (const cfg of CONFIG_KEYS) {
    const kvValue = await kv.get(`config:${cfg.key}`);
    const envValue = envLookup[cfg.envVar];
    result[cfg.key] = {
      value: kvValue ?? envValue ?? "",
      source: kvValue !== null ? "kv" : envValue ? "env" : "default",
    };
  }

  return c.json(result);
});

adminApp.post("/settings/api", async (c) => {
  try {
    const session = c.get("session");
    const csrfOk = await requireCsrf(
      c.req.header("cookie"),
      c.req.header("x-csrf-token") ?? undefined,
      session
    );
    if (!csrfOk) {
      return c.json({ ok: false, error: "CSRF validation failed" }, 403);
    }

    const body = await c.req.json<{ key: string; value: string | null }>();
    const kv = c.env.TOKEN_STORE;

    // Validate key is a known config key
    const valid = CONFIG_KEYS.find((cfg) => cfg.key === body.key);
    if (!valid) {
      return c.json({ ok: false, error: "Unknown config key" }, 400);
    }

    if (body.value === null || body.value === "") {
      await deleteConfig(kv, body.key);
    } else {
      const validationError = validateConfigValue(body.key, body.value);
      if (validationError) {
        return c.json({ ok: false, error: validationError }, 400);
      }
      await setConfig(kv, body.key, body.value);
    }

    return c.json({ ok: true });
  } catch (err) {
    return c.json({ ok: false, error: err instanceof Error ? err.message : "Invalid request" }, 400);
  }
});

// Revoke every outstanding admin session. Expected admin workflow when
// ADMIN_SECRET is rotated: log in with the new secret, click "Revoke
// all other sessions" on the settings page, every pre-rotation cookie
// is immediately dead.
adminApp.post("/sessions/revoke-all", async (c) => {
  const session = c.get("session");
  const csrfOk = await requireCsrf(
    c.req.header("cookie"),
    c.req.header("x-csrf-token") ?? undefined,
    session
  );
  if (!csrfOk) {
    return c.json({ ok: false, error: "CSRF validation failed" }, 403);
  }
  // Keep the current session alive so the admin stays logged in after
  // the sweep; re-create it with a fresh id after revoke-all completes.
  const signingKey = c.env.COOKIE_ENCRYPTION_KEY;
  if (!signingKey) {
    return c.json({ ok: false, error: "Server misconfigured" }, 500);
  }
  const deleted = await revokeAllSessions(c.env.TOKEN_STORE);
  const { sessionCookie, csrfCookie } = await createSession(c.env.TOKEN_STORE, signingKey);
  const headers = new Headers({ "Content-Type": "application/json" });
  headers.append("Set-Cookie", sessionCookie);
  headers.append("Set-Cookie", csrfCookie);
  return new Response(JSON.stringify({ ok: true, deleted }), { status: 200, headers });
});

// ── GI alignment page ────────────────────────────────────────────
//
// Why it exists: resolveFields() refuses a GI's curated column annotations
// WHOLESALE when the design-row -> OData-property mapping is not provably
// unique, because a shifted mapping attributes each description to the wrong
// column and nothing downstream can detect that. The cost of the refusal is
// invisible to an operator — describe_inquiry simply returns bare names, and
// the descriptions are still sitting correctly in Acumatica. This page is the
// missing signal: which GIs were refused, why, and what it cost.
//
// Reads the CACHED registry from KV only. No Acumatica request, no borrowed
// user token, nothing in Acumatica's audit trail.

adminApp.get("/gi-alignment", (c) => {
  const html = `
    <h1>GI Alignment</h1>
    <p>Curated column descriptions are attached to OData properties <strong>positionally</strong> &mdash; Acumatica exposes no field that maps a Results Grid row to the property it becomes (<code>GIResult.fieldName</code> is a virtual field and returns null). When that inference is not provably unique the whole GI's annotation is <strong>refused</strong> rather than risk shifting every later column. This page reports those refusals.</p>
    <div id="gia-alert"></div>
    <button class="btn btn-primary" onclick="loadAlignment()">Load report</button>
    <div id="gia-results" style="margin-top:20px">
      <div class="empty-state">Click "Load report" to read the cached registry.</div>
    </div>
    <script>
      var REASONS = {
        aligned: ["OK", "Descriptions attached."],
        alignmentAmbiguous: ["Caption the ambiguous columns", "More than one row-to-property assignment scores equally, so nothing in the data picks. Fix: on SM208000, set <b>Caption</b> on this GI's hoisted key columns to exactly the property name $metadata already reports. It is a no-op rename that pins the mapping permanently."],
        feedMissingActiveFlag: ["Re-import MCPGIFields.xml", "The feed emits no IsActive flag, so inactive rows cannot be told from active ones. Re-import the feed GI (it gained SortOrder + IsActive in 0.48.0), then clear the GI cache."],
        feedRowsExceedProperties: ["Stale feed or cache", "The feed reports more active design rows than $metadata has properties &mdash; the two disagree about this GI (renamed, truncated feed, or a stale cache). Clear the GI cache; if it persists, re-check the GI is still exposed via OData."],
        noMetadata: ["Not in $metadata", "No $metadata entity for this GI &mdash; names come from the feed and types from runtime inference. Check the GI is still exposed via OData."],
        noFieldRows: ["No column rows", "The feed returned no column rows for this GI. Descriptions cannot be attached; harmless if you never described it."]
      };
      async function loadAlignment() {
        var box = document.getElementById('gia-results');
        box.innerHTML = '<div class="empty-state">Loading…</div>';
        try {
          var res = await fetch('/docs/admin/gi-alignment/api');
          var data = await res.json();
          if (!res.ok) { box.innerHTML = '<div class="alert alert-error">' + (data.error || 'Failed') + '</div>'; return; }
          if (!data.builtAt) {
            box.innerHTML = '<div class="alert alert-error">No GI registry is cached yet. It builds lazily on the next Generic-Inquiry tool call.</div>';
            return;
          }
          if (!data.alignment) {
            box.innerHTML = '<div class="alert alert-error">The cached registry predates this diagnostic (built ' + data.builtAt + ').<br>Run <code>acumatica_clear_cache</code> with <code>target=gi</code>, then make any GI tool call to force a rebuild.</div>';
            return;
          }
          var rows = data.alignment.slice().sort(function (a, b) {
            if ((a.status === 'aligned') !== (b.status === 'aligned')) return a.status === 'aligned' ? 1 : -1;
            return b.described - a.described;
          });
          var refused = rows.filter(function (r) { return r.status !== 'aligned'; });
          var lost = refused.reduce(function (n, r) { return n + r.described; }, 0);
          var h = '<div class="alert ' + (refused.length ? 'alert-error' : 'alert-success') + '">' +
            (refused.length
              ? '<b>' + refused.length + ' of ' + rows.length + ' GIs refused</b>, hiding ' + lost + ' curated column description' + (lost === 1 ? '' : 's') + '.'
              : '<b>All ' + rows.length + ' GIs aligned.</b>') +
            ' Registry built ' + data.builtAt + '.</div>';
          h += '<table><thead><tr><th>GI</th><th>Status</th><th style="text-align:right">Cols</th><th style="text-align:right">Props</th><th style="text-align:right">Capt</th><th style="text-align:right">Desc</th><th style="text-align:right">Hoist</th><th>What to do</th></tr></thead><tbody>';
          rows.forEach(function (r) {
            var meta = REASONS[r.status] || [r.status, ''];
            var ok = r.status === 'aligned';
            h += '<tr' + (ok ? '' : ' style="background:rgba(220,38,38,.04)"') + '>' +
              '<td><code>' + r.giName + '</code></td>' +
              '<td>' + (ok ? '<span style="color:#16a34a">&#10003; aligned</span>' : '<b style="color:#dc2626">' + meta[0] + '</b>') + '</td>' +
              '<td style="text-align:right">' + r.activeRows + '</td>' +
              '<td style="text-align:right">' + r.properties + '</td>' +
              '<td style="text-align:right">' + r.captioned + '</td>' +
              '<td style="text-align:right">' + (r.described || '') + '</td>' +
              '<td style="text-align:right">' + r.hoisted + '</td>' +
              '<td style="font-size:12px;color:var(--muted,#64748b)">' + (ok ? '' : meta[1]) + '</td>' +
              '</tr>';
          });
          h += '</tbody></table>';
          h += '<p style="font-size:12px;color:var(--muted,#64748b);margin-top:12px"><b>Cols</b> active design rows &middot; <b>Props</b> $metadata properties &middot; <b>Capt</b> rows with a Caption (the aligner\'s hard constraints) &middot; <b>Desc</b> rows with a curated description (what a refusal costs) &middot; <b>Hoist</b> leading properties that are entity keys. After fixing anything in Acumatica, clear the GI cache so the registry rebuilds.</p>';
          box.innerHTML = h;
        } catch (e) {
          box.innerHTML = '<div class="alert alert-error">' + e.message + '</div>';
        }
      }
    </script>
  `;
  return c.html(renderAdminPage("GI Alignment", "gi-alignment", html));
});

adminApp.get("/gi-alignment/api", async (c) => {
  const raw = await c.env.TOKEN_STORE.get("cache:gi_registry");
  if (!raw) return c.json({ builtAt: null });
  try {
    const wrapper = JSON.parse(raw) as { value?: unknown } | unknown;
    // getCached stores {value, expiresAt}; tolerate a bare registry too.
    const reg = (wrapper as { value?: unknown })?.value ?? wrapper;
    const r = reg as { builtAt?: string; alignment?: unknown[] };
    return c.json({ builtAt: r.builtAt ?? null, alignment: r.alignment ?? null });
  } catch {
    return c.json({ error: "Cached registry is not valid JSON." }, 500);
  }
});

// ── Preflight page ───────────────────────────────────────────────
//
// On-demand diagnostic that exercises every Acumatica touch-point the
// worker needs at runtime (reachability, OIDC discovery, Connected App
// credentials, tenant path, endpoint version). Purely admin-facing — does
// not send data anywhere, just issues probes and reports pass/fail.

adminApp.get("/preflight", (c) => {
  const html = `
    <h1>Preflight</h1>
    <p>Exercises the Acumatica + deployment wiring and reports any misconfigured values. Run this after changes to <code>wrangler.jsonc</code>, Connected App settings, or Acumatica roles.</p>
    <div id="preflight-alert"></div>
    <button class="btn btn-primary" onclick="runPreflight()">Run checks</button>
    <div id="preflight-results" style="margin-top:20px">
      <div class="empty-state">Click "Run checks" to probe Acumatica.</div>
    </div>

    <hr style="margin:32px 0;border:0;border-top:1px solid var(--border, #e2e8f0)">
    <h2>Authenticated checks</h2>
    <p>Acumatica returns 401 for <em>every</em> path when unauthenticated &mdash; including tenants and endpoint versions that do not exist &mdash; so the <strong>tenant</strong> and <strong>contract endpoint version</strong> checks above cannot confirm their values on their own. These re-run them with a connected user's stored token, where a 404 finally means what it should. Run this after any change to <code>ACUMATICA_TENANT</code> or <code>ACUMATICA_ENDPOINT_VERSION</code>.</p>
    <p><strong>Note:</strong> the request is made <em>as that user</em>, so it appears in Acumatica's audit trail under their name. Every run is logged here as an <code>admin_action</code>. Only HTTP status codes are read &mdash; no record data is returned or stored.</p>
    <div class="filters">
      <div class="form-group">
        <label>Acumatica username</label>
        <input type="text" id="authedUsername" placeholder="the Acumatica login, case-sensitive">
      </div>
      <div class="form-group">
        <button class="btn btn-primary" onclick="runAuthedChecks()">Run authenticated checks</button>
      </div>
    </div>
    <div id="authed-results"></div>
    <script>
      async function runPreflight() {
        document.getElementById('preflight-results').innerHTML = '<div class="empty-state">Running checks… this can take up to 30 seconds.</div>';
        try {
          const res = await fetch('/docs/admin/preflight/api');
          const data = await res.json();
          if (data.error) {
            document.getElementById('preflight-results').innerHTML = '<div class="alert alert-error">' + esc(data.error) + '</div>';
            return;
          }
          renderResults(data.checks || []);
        } catch (err) {
          document.getElementById('preflight-results').innerHTML = '<div class="alert alert-error">Failed to run preflight: ' + esc(err && err.message) + '</div>';
        }
      }
      function esc(s) {
        return String(s == null ? '' : s)
          .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
          .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
      }
      function renderResults(checks) {
        const passCount = checks.filter(c => c.status === 'pass').length;
        const failCount = checks.filter(c => c.status === 'fail').length;
        const warnCount = checks.filter(c => c.status === 'warn').length;
        const summary = failCount > 0
          ? '<div class="alert alert-error">' + failCount + ' check(s) failed. Fix the items below.</div>'
          : warnCount > 0
            ? '<div class="alert alert-info">' + passCount + ' passed, ' + warnCount + ' warning(s).</div>'
            : '<div class="alert alert-success">All ' + passCount + ' check(s) passed.</div>';

        let html = summary + '<table><thead><tr><th style="width:160px">Check</th><th style="width:80px">Status</th><th>Detail</th></tr></thead><tbody>';
        for (const check of checks) {
          const color = check.status === 'pass' ? 'success'
            : check.status === 'fail' ? 'error'
            : check.status === 'warn' ? 'info'
            : 'info';
          html += '<tr>';
          html += '<td><strong>' + esc(check.name) + '</strong></td>';
          html += '<td><span class="alert alert-' + color + '" style="padding:2px 8px;font-size:11px;font-weight:600;text-transform:uppercase">' + esc(check.status) + '</span></td>';
          html += '<td>' + esc(check.detail);
          if (check.remediation) {
            html += '<div style="margin-top:6px;padding:8px;background:var(--code-bg);border-radius:4px;font-size:12px">' + esc(check.remediation) + '</div>';
          }
          html += '</td></tr>';
        }
        html += '</tbody></table>';
        document.getElementById('preflight-results').innerHTML = html;
      }
      function authedCsrf() {
        const m = document.cookie.match(/(?:^|; )mcp_admin_csrf=([^;]+)/);
        return m ? m[1] : '';
      }
      async function runAuthedChecks() {
        const username = document.getElementById('authedUsername').value.trim();
        const out = document.getElementById('authed-results');
        if (!username) {
          out.innerHTML = '<div class="alert alert-error">Enter an Acumatica username first.</div>';
          return;
        }
        out.innerHTML = '<div class="empty-state">Probing as ' + esc(username) + '…</div>';
        try {
          const res = await fetch('/docs/admin/preflight/authed-checks', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': authedCsrf() },
            body: JSON.stringify({ username: username })
          });
          const data = await res.json();
          if (!data.ok) {
            out.innerHTML = '<div class="alert alert-error">' + esc(data.error) + '</div>';
            return;
          }
          let h = '';
          for (const r of (data.results || [])) {
            const color = r.status === 'pass' ? 'success' : r.status === 'fail' ? 'error' : 'info';
            h += '<div style="margin-bottom:18px">';
            h += '<div class="alert alert-' + color + '"><strong>' + esc(r.name) + ':</strong> ' + esc(r.headline) + '</div>';
            h += '<div style="padding:12px;background:var(--code-bg);border-radius:4px;font-size:13px;line-height:1.6">' +
                 esc(r.detail) + '</div>';
            h += '</div>';
          }
          out.innerHTML = h || '<div class="alert alert-info">No results returned.</div>';
        } catch (err) {
          out.innerHTML = '<div class="alert alert-error">Probe failed: ' + esc(err && err.message) + '</div>';
        }
      }
    </script>`;
  return c.html(renderAdminPage("Preflight", "preflight", html));
});

adminApp.get("/preflight/api", async (c) => {
  const origin = new URL(c.req.url).origin;
  const checks: PreflightCheck[] = await runPreflight({
    acumaticaUrl: c.env.ACUMATICA_URL,
    acumaticaTenant: c.env.ACUMATICA_TENANT,
    acumaticaEndpointVersion: c.env.ACUMATICA_ENDPOINT_VERSION,
    acumaticaEndpointName: c.env.ACUMATICA_ENDPOINT_NAME,
    acumaticaClientId: c.env.ACUMATICA_CLIENT_ID,
    acumaticaClientSecret: c.env.ACUMATICA_CLIENT_SECRET,
    adminSecret: c.env.ADMIN_SECRET,
    cookieEncryptionKey: c.env.COOKIE_ENCRYPTION_KEY,
    expectedCallbackUrl: `${origin}/callback`,
    target: pickAcumaticaTargetEnv(c.env),
  });
  checks.push(checkAuditLog(Boolean(c.env.AUDIT_LOG)));
  return c.json({ checks });
});

/**
 * Authenticated preflight checks.
 *
 * The unauthenticated tenant / endpoint-version rows cannot confirm their values:
 * Acumatica authenticates before routing, so every path returns 401 whether or
 * not it exists — a typo'd tenant or version looked identical to a correct one
 * and was reported as `pass`. Preflight has no token of its own (no user by
 * design, and client_credentials is disabled on the Connected App), so this route
 * borrows a *user's* stored token via the same TokenManager DO the MCP tools use.
 *
 * That is a real capability, so it is deliberately constrained: POST + CSRF (not
 * a GET that could be triggered by a link), admin session required by the
 * middleware above, and every invocation is logged as an `admin_action` with the
 * target username — the call appears in Acumatica's own audit trail under that
 * user, so it must be attributable on our side too.
 *
 * Only status codes cross this boundary; no Acumatica record data is returned.
 */
adminApp.post("/preflight/authed-checks", async (c) => {
  try {
    const session = c.get("session");
    const csrfOk = await requireCsrf(
      c.req.header("cookie"),
      c.req.header("x-csrf-token") ?? undefined,
      session
    );
    if (!csrfOk) {
      return c.json({ ok: false, error: "CSRF validation failed. Reload the page and retry." }, 403);
    }

    const body = (await c.req.json().catch(() => ({}))) as { username?: unknown };
    const username = typeof body.username === "string" ? body.username.trim() : "";
    if (!username) {
      return c.json({ ok: false, error: "Enter the Acumatica username whose stored token should be used." }, 400);
    }
    if (username.length > 256) {
      return c.json({ ok: false, error: "Username is too long." }, 400);
    }
    if (!c.env.ACUMATICA_URL || !c.env.ACUMATICA_TENANT) {
      return c.json({ ok: false, error: "ACUMATICA_URL / ACUMATICA_TENANT are not configured." }, 400);
    }
    // Host/tenant guard before the token lookup, which may refresh the
    // user's token against Acumatica (that path is guarded too).
    const guard = checkTargetGuard(pickAcumaticaTargetEnv(c.env));
    if (guard.status === "fail") {
      return c.json({ ok: false, error: `${guard.detail} No request was made.` }, 400);
    }

    const tokenResult = await new DOTokenProvider(c.env.TOKEN_MANAGER).getAccessToken(username);
    if (tokenResult.status !== "ok") {
      // Don't leak the provider's message verbatim; map to the two cases an
      // admin can act on.
      const reason =
        tokenResult.status === "reauth"
          ? `No usable token for "${username}". They must sign in to the MCP server again (or the username is wrong — it is the Acumatica login, case-sensitive).`
          : `Token lookup for "${username}" failed transiently. Retry in a moment.`;
      logAdminAction("authenticated_checks", { targetUsername: username, outcome: tokenResult.status });
      return c.json({ ok: false, error: reason });
    }

    const results = await runAuthenticatedChecks(
      pickAcumaticaTargetEnv(c.env),
      c.env.ACUMATICA_URL,
      c.env.ACUMATICA_TENANT,
      c.env.ACUMATICA_ENDPOINT_VERSION,
      c.env.ACUMATICA_ENDPOINT_NAME,
      tokenResult.accessToken
    );
    logAdminAction("authenticated_checks", {
      targetUsername: username,
      outcomes: results.map((r) => `${r.name}=${r.status}`),
    });
    return c.json({ ok: true, results });
  } catch (err) {
    return c.json(
      { ok: false, error: err instanceof Error ? err.message : "Probe failed." },
      500
    );
  }
});

// ── Logs page ────────────────────────────────────────────────────

adminApp.get("/logs", (c) => {
  const today = new Date().toISOString().split("T")[0];

  const html = `
    <h1>Logs</h1>
    <p>View logs from R2 (Logpush) with long-term retention.</p>
    <div class="filters">
      <div class="form-group">
        <label>Start Date</label>
        <input type="date" id="startDate" value="${today}">
      </div>
      <div class="form-group">
        <label>End Date</label>
        <input type="date" id="endDate" value="${today}">
      </div>
      <div class="form-group">
        <label>Type</label>
        <select id="filterType">
          <option value="">All</option>
          <option value="tool_invocation">Tool Invocation (MCP-level)</option>
          <option value="acumatica_http_call">Acumatica HTTP Call</option>
          <option value="tool_error">Tool Error</option>
          <option value="auth_event">Auth Event</option>
          <option value="field_redaction">Field Redaction</option>
          <option value="rate_limit_hit">Rate Limit Hit</option>
          <option value="write_mutation">Write Mutation</option>
        </select>
      </div>
      <div class="form-group">
        <label>Username</label>
        <input type="text" id="filterUsername" placeholder="Filter by username...">
      </div>
      <div class="form-group">
        <label>Tool</label>
        <input type="text" id="filterTool" placeholder="Filter by tool name...">
      </div>
      <div class="form-group">
        <label>&nbsp;</label>
        <button class="btn btn-primary" onclick="loadLogs()">Search</button>
      </div>
    </div>
    <div id="logs-alert"></div>
    <div id="logs-table">
      <div class="empty-state">Select a date range and click Search to load logs.</div>
    </div>
    <div id="logs-pagination" style="margin-top:12px"></div>
    <script>
      let currentPage = 0;
      const pageSize = 25;

      async function loadLogs(page) {
        if (page !== undefined) currentPage = page;
        else currentPage = 0;

        const params = new URLSearchParams({
          startDate: document.getElementById('startDate').value,
          endDate: document.getElementById('endDate').value,
          page: String(currentPage),
          pageSize: String(pageSize),
        });
        const type = document.getElementById('filterType').value;
        const username = document.getElementById('filterUsername').value;
        const tool = document.getElementById('filterTool').value;
        if (type) params.set('type', type);
        if (username) params.set('username', username);
        if (tool) params.set('tool', tool);

        document.getElementById('logs-table').innerHTML = '<div class="empty-state">Loading...</div>';

        try {
          const res = await fetch('/docs/admin/logs/api?' + params);
          const data = await res.json();

          if (data.error) {
            document.getElementById('logs-table').innerHTML = '<div class="alert alert-error">' + data.error + '</div>';
            return;
          }

          if (!data.logs || data.logs.length === 0) {
            document.getElementById('logs-table').innerHTML = '<div class="empty-state">No log entries found for the selected criteria.</div>';
            document.getElementById('logs-pagination').innerHTML = '';
            return;
          }

          // Escape every log-derived value before inlining into HTML.
          // User/tool names can be influenced upstream (Acumatica display
          // name, crafted filter params) so a missed escape here is a
          // stored-XSS vector inside the admin origin.
          const esc = (s) => String(s == null ? '' : s)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
          let html = '<table><thead><tr><th>Timestamp</th><th>Type</th><th>Tool</th><th>User</th><th>Status</th><th>Duration</th></tr></thead><tbody>';
          for (const log of data.logs) {
            const ts = log.timestamp ? new Date(log.timestamp).toLocaleString() : '';
            const type = log.type || '';
            const typeClass = 'log-type log-type-' + type.replace(/[^a-zA-Z0-9_-]/g, '');
            const tool = log.tool || log.eventType || '';
            const user = log.acumaticaUsername || log.username || '';
            const status = log.statusCode || '';
            const duration = log.durationMs ? log.durationMs + 'ms' : '';
            const details = JSON.stringify(log, null, 2);

            html += '<tr onclick="this.nextElementSibling.style.display=this.nextElementSibling.style.display===\\'none\\'?\\'table-row\\':\\'none\\'" style="cursor:pointer">';
            html += '<td>' + esc(ts) + '</td>';
            html += '<td><span class="' + typeClass + '">' + esc(type) + '</span></td>';
            html += '<td>' + esc(tool) + '</td>';
            html += '<td>' + esc(user) + '</td>';
            html += '<td>' + esc(status) + '</td>';
            html += '<td>' + esc(duration) + '</td>';
            html += '</tr>';
            html += '<tr style="display:none"><td colspan="6"><div class="log-details">' + esc(details) + '</div></td></tr>';
          }
          html += '</tbody></table>';

          document.getElementById('logs-table').innerHTML = html;

          // Pagination
          let pag = '';
          if (currentPage > 0) pag += '<button class="btn btn-secondary btn-sm" onclick="loadLogs(' + (currentPage - 1) + ')">Previous</button> ';
          pag += 'Page ' + (currentPage + 1);
          if (data.hasMore) pag += ' <button class="btn btn-secondary btn-sm" onclick="loadLogs(' + (currentPage + 1) + ')">Next</button>';
          pag += ' <span style="color:var(--text-muted);font-size:12px;margin-left:12px">' + data.totalEntries + ' entries from ' + data.filesRead + ' log file(s)</span>';
          document.getElementById('logs-pagination').innerHTML = pag;

          if (data.timedOut) {
            document.getElementById('logs-alert').innerHTML = '<div class="alert alert-info">' + esc(data.note || 'Search time budget exceeded; results may be incomplete.') + '</div>';
          } else {
            document.getElementById('logs-alert').innerHTML = '';
          }

        } catch (err) {
          const esc = (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
          document.getElementById('logs-table').innerHTML = '<div class="alert alert-error">Failed to load logs: ' + esc(err && err.message) + '</div>';
        }
      }
    </script>`;

  return c.html(renderAdminPage("Logs", "logs", html));
});

// ── Log reading helpers ──────────────────────────────────────────

/** List R2 objects matching date-scoped prefixes, with a hard cap. */
async function listObjectsByDateRange(
  bucket: R2Bucket,
  prefixes: string[],
  maxObjects: number
): Promise<R2Object[]> {
  const objects: R2Object[] = [];
  for (const prefix of prefixes) {
    if (objects.length >= maxObjects) break;
    let cursor: string | undefined;
    do {
      const listed = await bucket.list({
        prefix,
        cursor,
        limit: Math.min(1000, maxObjects - objects.length),
      });
      for (const obj of listed.objects) {
        objects.push(obj);
      }
      cursor = listed.truncated ? listed.cursor : undefined;
    } while (cursor && objects.length < maxObjects);
  }
  return objects;
}

/** Generate date strings YYYY-MM-DD from start to end inclusive. */
function dateRange(startDate: string, endDate: string): string[] {
  const dates: string[] = [];
  const d = new Date(startDate + "T00:00:00Z");
  const end = new Date(endDate + "T00:00:00Z");
  while (d <= end && dates.length < 31) {
    dates.push(d.toISOString().split("T")[0]);
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return dates;
}

/**
 * Read an R2 object and parse NDJSON lines into structured log entries.
 * Detects gzip via either the object's HTTP content-encoding header or a
 * filename suffix — filename alone is fragile because Logpush can be
 * configured to upload gzipped content without a `.gz` suffix.
 */
async function parseLogObject(r2Obj: R2ObjectBody, key: string): Promise<Record<string, unknown>[]> {
  const encoding = r2Obj.httpMetadata?.contentEncoding?.toLowerCase() ?? "";
  const suffixGzip = key.endsWith(".gz") || key.endsWith(".json.gz") || key.endsWith(".log.gz");
  const isGzip = encoding === "gzip" || suffixGzip;

  let text: string;
  if (isGzip) {
    const ds = new DecompressionStream("gzip");
    const decompressed = r2Obj.body.pipeThrough(ds);
    text = await new Response(decompressed).text();
  } else {
    text = await r2Obj.text();
  }

  const entries: Record<string, unknown>[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line);
      // Logpush wraps events — extract our structured logs from the Logs array
      if (entry.Logs && Array.isArray(entry.Logs)) {
        for (const logGroup of entry.Logs) {
          if (logGroup.Message && Array.isArray(logGroup.Message)) {
            for (const msg of logGroup.Message) {
              try {
                const parsed = JSON.parse(msg);
                if (parsed.type) entries.push(parsed);
              } catch {
                // Not JSON — skip
              }
            }
          }
        }
      } else if (entry.type) {
        // Direct structured log entry (DO-written logs)
        entries.push(entry);
      }
    } catch {
      // Skip malformed lines
    }
  }
  return entries;
}

/** Check if a log entry matches the active filters. */
function matchesFilters(
  entry: Record<string, unknown>,
  filterType: string,
  filterUsername: string,
  filterTool: string
): boolean {
  if (filterType && entry.type !== filterType) return false;
  if (filterUsername) {
    const user = ((entry.acumaticaUsername as string) || (entry.username as string) || "").toLowerCase();
    if (!user.includes(filterUsername)) return false;
  }
  if (filterTool) {
    const tool = ((entry.tool as string) || (entry.eventType as string) || "").toLowerCase();
    if (!tool.includes(filterTool)) return false;
  }
  return true;
}

// Logs API — reads NDJSON files from R2 (Logpush + DO-written)
// Uses streaming server-side pagination: reads only enough files to
// fill one page of filtered results, then stops. Prevents timeouts.
adminApp.get("/logs/api", async (c) => {
  const bucket = c.env.mcp4acumatica_logs;
  if (!bucket) {
    return c.json({ error: "Log bucket not configured. Add R2 binding to wrangler.jsonc." }, 500);
  }

  const startDate = c.req.query("startDate") || new Date().toISOString().split("T")[0];
  const endDate = c.req.query("endDate") || startDate;
  const filterType = c.req.query("type") || "";
  const filterUsername = (c.req.query("username") || "").toLowerCase();
  const filterTool = (c.req.query("tool") || "").toLowerCase();
  const page = parseInt(c.req.query("page") || "0", 10);
  const pageSize = Math.min(parseInt(c.req.query("pageSize") || "25", 10), 200);

  try {
    const dates = dateRange(startDate, endDate);
    const maxObjects = 1000;

    // Build date-scoped prefixes for both DO logs and Logpush logs
    const prefixes: string[] = [];
    for (const d of dates) {
      prefixes.push(`do-logs/${d}/`);           // DO-written tool logs
      prefixes.push(`${d.replace(/-/g, "")}/`); // Logpush YYYYMMDD/ format
    }

    // List objects using prefix-scoped queries
    const scopedObjects = await listObjectsByDateRange(bucket, prefixes, maxObjects);

    // Sort by upload time descending (newest first)
    scopedObjects.sort((a, b) => (b.uploaded?.getTime() || 0) - (a.uploaded?.getTime() || 0));

    // Streaming pagination: read files in parallel batches, filter
    // incrementally, and stop once we have enough entries to fill the
    // requested page plus one extra (to detect hasMore). A wall-clock
    // budget bounds the work on rare filters (a specific username that
    // matches nothing would otherwise scan the full 1000-object cap
    // sequentially and blow past the CPU time limit).
    const filtered: Record<string, unknown>[] = [];
    const seenIds = new Set<string>();
    let filesRead = 0;
    let timedOut = false;
    const batchSize = 25;
    const needEntries = (page + 1) * pageSize + 1;
    const startedAt = Date.now();
    const TIME_BUDGET_MS = 20_000;

    for (let i = 0; i < scopedObjects.length; i += batchSize) {
      if (Date.now() - startedAt > TIME_BUDGET_MS) {
        timedOut = true;
        break;
      }
      const batch = scopedObjects.slice(i, i + batchSize);
      const results = await Promise.all(
        batch.map(async (obj) => {
          const r2Obj = await bucket.get(obj.key);
          if (!r2Obj) return [];
          return parseLogObject(r2Obj, obj.key);
        })
      );
      for (const entries of results) {
        for (const entry of entries) {
          // The same entry can be stored twice when AuditLog saved it but
          // replied too late (src/lib/audit-delivery.ts). Show it once.
          if (typeof entry.entryId === "string") {
            if (seenIds.has(entry.entryId)) continue;
            seenIds.add(entry.entryId);
          }
          if (matchesFilters(entry, filterType, filterUsername, filterTool)) {
            filtered.push(entry);
          }
        }
      }
      filesRead += batch.length;

      if (filtered.length >= needEntries) break;
    }

    // Sort by timestamp descending
    filtered.sort((a, b) => {
      const ta = new Date((a.timestamp as string) || 0).getTime();
      const tb = new Date((b.timestamp as string) || 0).getTime();
      return tb - ta;
    });

    // Paginate
    const start = page * pageSize;
    const pageEntries = filtered.slice(start, start + pageSize);
    const hasMore = filtered.length > start + pageSize;

    return c.json({
      logs: pageEntries,
      hasMore,
      totalEntries: filtered.length,
      filesRead,
      page,
      pageSize,
      timedOut,
      ...(timedOut
        ? { note: `Search time budget exceeded after ${filesRead} files; results may be incomplete. Narrow the date range or add a filter to drill in.` }
        : {}),
    });
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : "Failed to read logs" }, 500);
  }
});

export { adminApp };
