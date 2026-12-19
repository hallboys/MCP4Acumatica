// Copyright 2026 Hall Boys, Inc.
// SPDX-License-Identifier: Apache-2.0

// Guards the Acumatica host/tenant guard (src/lib/acumatica-target.ts).
//
// Run with:  node --test --experimental-strip-types test/acumatica-target.test.ts

import { test } from "node:test";
import assert from "node:assert";
import { readFileSync } from "node:fs";
import {
  AcumaticaTargetError,
  acumaticaFetch,
  assertAcumaticaRequestUrl,
  checkAcumaticaTarget,
  pickAcumaticaTargetEnv,
  type AcumaticaTargetEnv,
} from "../src/lib/acumatica-target.ts";
import { runPreflight, runAuthenticatedChecks, checkTargetGuard } from "../src/lib/preflight.ts";
import { refreshAcumaticaToken } from "../src/auth/acumatica-oauth.ts";

// Placeholder hosts (example.com / example.net are reserved for documentation):
// the live site, a sandbox copy of it, and some other non-production site.
const LIVE = "live.example.com";
const SANDBOX = "live-sandbox.example.com";
const OTHER = "dev.example.net";

const PROD: AcumaticaTargetEnv = {
  ACUMATICA_URL: `https://${LIVE}`,
  ACUMATICA_TENANT: "Production",
  ACUMATICA_CLIENT_ID: "11111111-2222-3333-4444-555555555555@Production",
  ACUMATICA_ENVIRONMENT: "production",
  ACUMATICA_PRODUCTION_HOST: LIVE,
};

const SBX: AcumaticaTargetEnv = {
  ACUMATICA_URL: `https://${SANDBOX}`,
  ACUMATICA_TENANT: "Production",
  ACUMATICA_CLIENT_ID: "11111111-2222-3333-4444-555555555555@Production",
  ACUMATICA_ENVIRONMENT: "sandbox",
  ACUMATICA_PRODUCTION_HOST: LIVE,
  ACUMATICA_SANDBOX_HOSTS: SANDBOX,
};

function refused(env: AcumaticaTargetEnv, pattern: RegExp): void {
  assert.throws(
    () => checkAcumaticaTarget(env),
    (err: unknown) => err instanceof AcumaticaTargetError && pattern.test(err.message)
  );
}

function host(env: AcumaticaTargetEnv): string {
  const check = checkAcumaticaTarget(env);
  assert.equal(check.guarded, true);
  return check.guarded ? check.host : "";
}

// ── Off by default (backward compatible) ─────────────────────────

test("guard off: no guard variable set → values used as given, nothing checked", () => {
  for (const env of [
    { ACUMATICA_URL: "https://your-instance.acumatica.com", ACUMATICA_TENANT: "YourTenant" },
    // Things the guard would refuse when on are not looked at when off.
    { ACUMATICA_URL: "http://onprem.local:8080/AcumaticaERP", ACUMATICA_TENANT: "Production" },
    { ACUMATICA_URL: "", ACUMATICA_TENANT: "" },
    // Absent (undefined) guard variables, as pickAcumaticaTargetEnv() copies them.
    pickAcumaticaTargetEnv({ ACUMATICA_URL: `https://${LIVE}`, ACUMATICA_TENANT: "Production" }),
  ]) {
    assert.deepEqual(checkAcumaticaTarget(env), { guarded: false });
    assert.deepEqual(assertAcumaticaRequestUrl(env, "https://anywhere.example.org/x"), { guarded: false });
  }
});

test("a guard variable that is present but blank is refused, never read as 'off'", () => {
  const base = { ACUMATICA_URL: `https://${LIVE}`, ACUMATICA_TENANT: "Production" };
  for (const name of ["ACUMATICA_PRODUCTION_HOST", "ACUMATICA_ENVIRONMENT", "ACUMATICA_SANDBOX_HOSTS", "ACUMATICA_PRODUCTION_TENANT"]) {
    for (const blank of ["", "  ", "\t"]) {
      refused({ ...base, [name]: blank }, new RegExp(`${name} is set but empty`));
      // Also alongside an otherwise valid guarded config.
      refused({ ...PROD, [name]: blank }, new RegExp(`${name} is set but empty`));
    }
  }
  // The preflight row shows it.
  const row = checkTargetGuard({ ...base, ACUMATICA_PRODUCTION_HOST: " " });
  assert.equal(row.status, "fail");
  assert.match(row.detail, /ACUMATICA_PRODUCTION_HOST is set but empty/);
});

test("guard variables without ACUMATICA_PRODUCTION_HOST are refused, not ignored", () => {
  const base = { ACUMATICA_URL: `https://${SANDBOX}`, ACUMATICA_TENANT: "Production" };
  refused({ ...base, ACUMATICA_ENVIRONMENT: "production" }, /ACUMATICA_PRODUCTION_HOST is not set/);
  refused({ ...base, ACUMATICA_ENVIRONMENT: "sandbox" }, /ACUMATICA_PRODUCTION_HOST is not set/);
  refused({ ...base, ACUMATICA_SANDBOX_HOSTS: SANDBOX }, /ACUMATICA_PRODUCTION_HOST is not set/);
  refused({ ...base, ACUMATICA_PRODUCTION_TENANT: "Production" }, /ACUMATICA_PRODUCTION_HOST is not set/);
});

// ── Production deployment ────────────────────────────────────────

test("production on the production host passes", () => {
  assert.deepEqual(checkAcumaticaTarget(PROD), {
    guarded: true,
    environment: "production",
    host: LIVE,
    onSandboxHost: false,
  });
  // Any tenant: the production rule is about the host.
  assert.equal(host({ ...PROD, ACUMATICA_TENANT: "Company2", ACUMATICA_CLIENT_ID: "x@Company2" }), LIVE);
  // A path (on-premises virtual directory) and a trailing slash are fine.
  assert.equal(host({ ...PROD, ACUMATICA_URL: `https://${LIVE}/AcumaticaERP/` }), LIVE);
});

test("unset or unrecognised ACUMATICA_ENVIRONMENT means production (strictest)", () => {
  for (const value of [undefined, "Production", "prod", "prodution", "staging"]) {
    const env = { ...PROD, ACUMATICA_ENVIRONMENT: value };
    assert.equal(host(env), LIVE, `ACUMATICA_ENVIRONMENT=${value}`);
    refused({ ...env, ACUMATICA_URL: `https://${SANDBOX}` }, /production deployment/);
  }
});

test("production pointed at a sandbox or any other host is refused", () => {
  refused({ ...PROD, ACUMATICA_URL: `https://${SANDBOX}` }, /production deployment.*must be ACUMATICA_PRODUCTION_HOST/);
  refused({ ...PROD, ACUMATICA_URL: `https://${SANDBOX}`, ACUMATICA_SANDBOX_HOSTS: SANDBOX }, /production deployment/);
  refused({ ...PROD, ACUMATICA_URL: `https://${OTHER}` }, /production deployment/);
});

test("production with ACUMATICA_URL unset is refused", () => {
  refused({ ...PROD, ACUMATICA_URL: undefined }, /ACUMATICA_URL is not set/);
  refused({ ...PROD, ACUMATICA_URL: "  " }, /ACUMATICA_URL is not set/);
});

// ── Sandbox (non-production) deployment ──────────────────────────

test("sandbox on a listed sandbox host may use the production tenant", () => {
  assert.deepEqual(checkAcumaticaTarget(SBX), {
    guarded: true,
    environment: "sandbox",
    host: SANDBOX,
    onSandboxHost: true,
  });
  assert.equal(host({ ...SBX, ACUMATICA_ENVIRONMENT: "non-production" }), SANDBOX);
  assert.equal(host({ ...SBX, ACUMATICA_ENVIRONMENT: " Sandbox " }), SANDBOX);
  // Tenant name compared case-insensitively, as is the client id's tenant.
  assert.equal(host({ ...SBX, ACUMATICA_TENANT: "production", ACUMATICA_CLIENT_ID: "x@PRODUCTION" }), SANDBOX);
  // Several sandbox hosts, extra spaces and empty entries tolerated.
  assert.equal(host({ ...SBX, ACUMATICA_SANDBOX_HOSTS: ` other-sbx.example.com , ,${SANDBOX.toUpperCase()}. ` }), SANDBOX);
});

test("sandbox on the production host is refused for every tenant", () => {
  for (const tenant of ["Production", "TEST260606", "Company2"]) {
    refused(
      { ...SBX, ACUMATICA_URL: `https://${LIVE}`, ACUMATICA_TENANT: tenant, ACUMATICA_CLIENT_ID: `x@${tenant}` },
      /sandbox deployment.*must never use the production host/
    );
  }
});

test("sandbox with the production tenant on an unlisted host is refused", () => {
  const env = { ...SBX, ACUMATICA_URL: `https://${OTHER}` };
  refused(env, /production tenant name.*only on a host listed in ACUMATICA_SANDBOX_HOSTS/);
  refused({ ...env, ACUMATICA_TENANT: "PRODUCTION", ACUMATICA_CLIENT_ID: "x@PRODUCTION" }, /only on a host listed/);
  refused({ ...env, ACUMATICA_SANDBOX_HOSTS: undefined }, /only on a host listed/);
  // ACUMATICA_PRODUCTION_TENANT renames the protected tenant.
  const renamed = { ...env, ACUMATICA_PRODUCTION_TENANT: "Live" };
  refused({ ...renamed, ACUMATICA_TENANT: "LIVE", ACUMATICA_CLIENT_ID: "x@LIVE" }, /only on a host listed/);
  assert.equal(host(renamed), OTHER); // "Production" is just another tenant now
});

test("sandbox with a TEST (or any non-production) tenant is allowed off the production host", () => {
  const test = { ...SBX, ACUMATICA_TENANT: "TEST260606", ACUMATICA_CLIENT_ID: "x@TEST260606" };
  assert.equal(host(test), SANDBOX);
  assert.equal(host({ ...test, ACUMATICA_URL: `https://${OTHER}` }), OTHER);
  assert.equal(host({ ...test, ACUMATICA_URL: `https://${OTHER}`, ACUMATICA_SANDBOX_HOSTS: undefined }), OTHER);
});

// ── Exact host matching: lookalikes, subdomains, ports, userinfo ─

test("lookalike and subdomain hosts are not the sandbox host", () => {
  for (const h of [
    `x.${SANDBOX}`,
    `${SANDBOX}.attacker.example`,
    `${SANDBOX.replace(".example.com", "")}-2.example.com`,
    `live-sandbox1.example.com`,
    `live-sandbox.example.co`,
  ]) {
    refused({ ...SBX, ACUMATICA_URL: `https://${h}` }, /only on a host listed/);
  }
});

test("lookalike and subdomain hosts are not the production host", () => {
  for (const h of [`x.${LIVE}`, `${LIVE}.attacker.example`, `live2.example.com`]) {
    refused({ ...PROD, ACUMATICA_URL: `https://${h}` }, /production deployment/);
  }
});

test("case, a trailing dot, a port and surrounding spaces do not disguise the production host", () => {
  for (const url of [
    `https://LIVE.Example.COM`,
    `https://${LIVE}.`,
    `https://${LIVE}./`,
    `https://${LIVE}:8443`,
    `https://${LIVE}:443/AcumaticaERP`,
    `  https://${LIVE}  `,
  ]) {
    assert.equal(host({ ...PROD, ACUMATICA_URL: url }), LIVE, url);
    refused(
      { ...SBX, ACUMATICA_URL: url, ACUMATICA_TENANT: "TEST1", ACUMATICA_CLIENT_ID: "x@TEST1" },
      /must never use the production host/
    );
  }
});

test("empty or malformed labels are refused (a second trailing dot is not a different host)", () => {
  for (const url of [
    `https://${LIVE}..`,
    `https://${LIVE}..:8443/`,
    `https://${LIVE}%2e%2e`,
    `https://${LIVE}%2E%2E/x`,
    `https://live..example.com`,
    `https://.${LIVE}`,
    `https://live-.example.com`,
  ]) {
    refused(
      { ...SBX, ACUMATICA_URL: url, ACUMATICA_TENANT: "TEST1", ACUMATICA_CLIENT_ID: "x@TEST1" },
      /invalid host name/
    );
    refused({ ...PROD, ACUMATICA_URL: url }, /invalid host name/);
  }
  // The same holds for every request URL, not just ACUMATICA_URL.
  for (const url of [`https://${SANDBOX}../x`, `https://${SANDBOX}%2e%2e/x`]) {
    assert.throws(() => assertAcumaticaRequestUrl(SBX, url), AcumaticaTargetError, url);
  }
});

test("user info in ACUMATICA_URL is refused (https://expected@actual/)", () => {
  for (const url of [
    `https://${SANDBOX}@${LIVE}/`,
    `https://${LIVE}@${SANDBOX}/`,
    `https://user:pass@${SANDBOX}/`,
    `https://${SANDBOX}\\@${LIVE}/`,
    `https://${SANDBOX}/@${LIVE}`,
  ]) {
    refused({ ...SBX, ACUMATICA_URL: url }, /user info/);
  }
});

test("ACUMATICA_URL must be an absolute https URL without query, fragment or embedded whitespace", () => {
  refused({ ...SBX, ACUMATICA_URL: `http://${SANDBOX}` }, /must use https/);
  refused({ ...SBX, ACUMATICA_URL: SANDBOX }, /not an absolute URL/);
  refused({ ...SBX, ACUMATICA_URL: `https://${SANDBOX}?x=1` }, /query or fragment/);
  refused({ ...SBX, ACUMATICA_URL: `https://${SANDBOX}#frag` }, /query or fragment/);
  refused({ ...SBX, ACUMATICA_URL: `https://${SANDBOX}?` }, /query or fragment/);
  // The URL parser drops a tab/newline inside a URL; we refuse it instead.
  refused({ ...SBX, ACUMATICA_URL: `https://live-sand\tbox.example.com` }, /whitespace or control/);
  refused({ ...SBX, ACUMATICA_URL: `https://li\nve.example.com` }, /whitespace or control/);
  // IP literals, in any spelling the URL parser normalises, are refused.
  for (const url of ["https://203.0.113.7", "https://3405803783", "https://0xcb.0.113.7", "https://[2001:db8::1]"]) {
    refused({ ...SBX, ACUMATICA_URL: url, ACUMATICA_TENANT: "TEST1", ACUMATICA_CLIENT_ID: "x@TEST1" }, /not an IP address/);
  }
});

// ── Misconfigured guard variables ────────────────────────────────

test("a sandbox list naming the production host is refused, however it is written", () => {
  for (const list of [LIVE, `${SANDBOX},${LIVE}`, ` ${LIVE.toUpperCase()} `, `${LIVE}.`]) {
    refused({ ...SBX, ACUMATICA_SANDBOX_HOSTS: list }, /must not list the production host/);
    // Refused for a production deployment too: the list is wrong either way.
    refused({ ...PROD, ACUMATICA_SANDBOX_HOSTS: list }, /must not list the production host/);
  }
});

test("sandbox list entries must be bare host names", () => {
  for (const entry of [
    `https://${SANDBOX}`,
    `${SANDBOX}:443`,
    `${SANDBOX}/path`,
    `*.example.com`,
    `user@${SANDBOX}`,
    `[::1]`,
    `-bad.example.com`,
    `two words.example.com`,
    `203.0.113.7`,
  ]) {
    refused({ ...SBX, ACUMATICA_SANDBOX_HOSTS: entry }, /ACUMATICA_SANDBOX_HOSTS takes bare host names/);
  }
});

test("ACUMATICA_PRODUCTION_HOST must be a bare host name", () => {
  for (const value of [`https://${LIVE}`, `${LIVE}:443`, `${LIVE}/`, `*.example.com`]) {
    refused({ ...PROD, ACUMATICA_PRODUCTION_HOST: value }, /ACUMATICA_PRODUCTION_HOST takes bare host names/);
  }
  // Case and a trailing dot are normalised.
  assert.equal(host({ ...PROD, ACUMATICA_PRODUCTION_HOST: ` ${LIVE.toUpperCase()}. ` }), LIVE);
});

test("tenant must be set and plain", () => {
  refused({ ...SBX, ACUMATICA_TENANT: undefined }, /ACUMATICA_TENANT is not set/);
  for (const tenant of ["TEST/../Production", "TEST\\x", "TEST?x", "TEST#x", "TEST%2F", " Production", "Prod uction", ".."]) {
    refused({ ...SBX, ACUMATICA_URL: `https://${OTHER}`, ACUMATICA_TENANT: tenant }, /plain tenant name/);
  }
});

test("the client id's tenant must match ACUMATICA_TENANT; a sandbox client id must name one", () => {
  // Production tenant smuggled in through the client id on an unlisted host.
  refused(
    { ...SBX, ACUMATICA_URL: `https://${OTHER}`, ACUMATICA_TENANT: "TEST1", ACUMATICA_CLIENT_ID: "x@Production" },
    /registered for a different tenant/
  );
  refused({ ...PROD, ACUMATICA_CLIENT_ID: "x@TEST1" }, /registered for a different tenant/);
  refused({ ...SBX, ACUMATICA_CLIENT_ID: "11111111-2222" }, /must name its tenant/);
  refused({ ...SBX, ACUMATICA_CLIENT_ID: undefined }, /must name its tenant/);
  // Production does not require the suffix.
  assert.equal(host({ ...PROD, ACUMATICA_CLIENT_ID: "11111111-2222" }), LIVE);
  assert.equal(host({ ...PROD, ACUMATICA_CLIENT_ID: undefined }), LIVE);
});

test("error messages name the rule and variables, never the configured values", () => {
  for (const env of [
    { ...PROD, ACUMATICA_URL: `https://${SANDBOX}` },
    { ...SBX, ACUMATICA_URL: `https://${LIVE}` },
    { ...SBX, ACUMATICA_URL: `https://${OTHER}` },
    { ...SBX, ACUMATICA_SANDBOX_HOSTS: LIVE },
    { ...SBX, ACUMATICA_SANDBOX_HOSTS: `https://${SANDBOX}` },
  ]) {
    try {
      checkAcumaticaTarget(env);
      assert.fail("expected a refusal");
    } catch (err) {
      const msg = (err as Error).message;
      for (const value of [LIVE, SANDBOX, OTHER]) assert.ok(!msg.includes(value), msg);
    }
  }
});

// ── Request URLs and the guarded fetch ───────────────────────────

test("assertAcumaticaRequestUrl allows only the checked host", () => {
  assertAcumaticaRequestUrl(SBX, `https://${SANDBOX}/entity/Default/25.200.001/Customer`);
  // OData parameter aliases put "@" in the query: that is not user info.
  assertAcumaticaRequestUrl(SBX, `https://${SANDBOX}/t/Production/api/odata/gi/X_WithParameters(P=@p1)?@p1='a'`);
  assertAcumaticaRequestUrl(SBX, `https://${SANDBOX.toUpperCase()}./identity/connect/token`);
  for (const url of [
    `https://${LIVE}/identity/connect/token`,
    `https://${OTHER}/x`,
    `http://${SANDBOX}/x`,
    `https://u@${SANDBOX}/x`,
    `https://${SANDBOX}.attacker.example/x`,
  ]) {
    assert.throws(() => assertAcumaticaRequestUrl(SBX, url), AcumaticaTargetError, url);
  }
  assert.throws(() => assertAcumaticaRequestUrl(SBX, "/relative"), AcumaticaTargetError);
});

type Call = { url: string; init?: RequestInit };

async function withFetch(
  responder: (call: Call, n: number) => Response,
  fn: (calls: Call[]) => Promise<void>
): Promise<void> {
  const original = globalThis.fetch;
  const calls: Call[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const call = { url: String(input), init };
    calls.push(call);
    return responder(call, calls.length);
  }) as typeof fetch;
  try {
    await fn(calls);
  } finally {
    globalThis.fetch = original;
  }
}

function redirect(location: string, status = 302): Response {
  return new Response(null, { status, headers: { Location: location } });
}

test("acumaticaFetch: a refused configuration makes no request", async () => {
  await withFetch(
    () => new Response("ok"),
    async (calls) => {
      await assert.rejects(
        acumaticaFetch({ ...SBX, ACUMATICA_URL: `https://${LIVE}` }, `https://${LIVE}/identity/connect/token`),
        AcumaticaTargetError
      );
      await assert.rejects(acumaticaFetch(SBX, `https://${LIVE}/identity/connect/token`), AcumaticaTargetError);
      assert.equal(calls.length, 0);
    }
  );
});

test("acumaticaFetch: guard off is a plain fetch", async () => {
  await withFetch(
    () => redirect("https://elsewhere.example.org/"),
    async (calls) => {
      const env = { ACUMATICA_URL: "https://your-instance.acumatica.com", ACUMATICA_TENANT: "T" };
      const res = await acumaticaFetch(env, "https://your-instance.acumatica.com/x", { method: "GET" });
      assert.equal(res.status, 302);
      assert.equal(calls.length, 1);
      assert.equal(calls[0].init?.redirect, undefined); // fetch's own default, unchanged
    }
  );
});

test("acumaticaFetch: same-host redirects are followed, cross-host redirects refused", async () => {
  await withFetch(
    (_call, n) => (n === 1 ? redirect("/Main") : new Response("done")),
    async (calls) => {
      const res = await acumaticaFetch(SBX, `https://${SANDBOX}/`);
      assert.equal(await res.text(), "done");
      assert.deepEqual(calls.map((c) => c.url), [`https://${SANDBOX}/`, `https://${SANDBOX}/Main`]);
      assert.ok(calls.every((c) => c.init?.redirect === "manual"));
    }
  );
  for (const location of [`https://${LIVE}/identity/connect/token`, `//${LIVE}/x`, `https://${SANDBOX}@${LIVE}/`]) {
    await withFetch(
      () => redirect(location, 307),
      async (calls) => {
        await assert.rejects(acumaticaFetch(SBX, `https://${SANDBOX}/x`), AcumaticaTargetError, location);
        assert.equal(calls.length, 1);
      }
    );
  }
});

test("acumaticaFetch: a followed redirect keeps ACUMATICA_URL's port (strict origin)", async () => {
  for (const [base, location] of [
    [`https://${SANDBOX}`, `https://${SANDBOX}:8443/Main`],
    [`https://${SANDBOX}:8443`, `https://${SANDBOX}/Main`],
    [`https://${SANDBOX}:8443`, `https://${SANDBOX}:9443/Main`],
  ]) {
    await withFetch(
      () => redirect(location),
      async (calls) => {
        await assert.rejects(
          acumaticaFetch({ ...SBX, ACUMATICA_URL: base }, `${base}/`),
          (e: unknown) => e instanceof AcumaticaTargetError && /port other than/.test(e.message),
          location
        );
        assert.equal(calls.length, 1);
      }
    );
  }
  // Same port (explicit default port normalises away) is followed.
  await withFetch(
    (_c, n) => (n === 1 ? redirect(`https://${SANDBOX}:443/Main`) : new Response("ok")),
    async (calls) => {
      const res = await acumaticaFetch(SBX, `https://${SANDBOX}/`);
      assert.equal(res.status, 200);
      assert.equal(calls.length, 2);
    }
  );
  await withFetch(
    (_c, n) => (n === 1 ? redirect(`/Main`) : new Response("ok")),
    async (calls) => {
      const env = { ...SBX, ACUMATICA_URL: `https://${SANDBOX}:8443` };
      await acumaticaFetch(env, `https://${SANDBOX}:8443/`);
      assert.deepEqual(calls.map((c) => c.url), [`https://${SANDBOX}:8443/`, `https://${SANDBOX}:8443/Main`]);
    }
  );
});

test("acumaticaFetch: a refused redirect's body is cancelled before the error", async () => {
  let cancelled = false;
  await withFetch(
    () => {
      const body = new ReadableStream({ cancel() { cancelled = true; } });
      return new Response(body, { status: 302, headers: { Location: `https://${LIVE}/` } });
    },
    async () => {
      await assert.rejects(acumaticaFetch(SBX, `https://${SANDBOX}/`), AcumaticaTargetError);
      assert.equal(cancelled, true);
    }
  );
});

test("acumaticaFetch: a POST redirect is returned, not replayed; redirect loops stop", async () => {
  await withFetch(
    () => redirect(`https://${SANDBOX}/elsewhere`, 307),
    async (calls) => {
      const res = await acumaticaFetch(SBX, `https://${SANDBOX}/identity/connect/token`, { method: "POST", body: "a=b" });
      assert.equal(res.status, 307);
      assert.equal(calls.length, 1);
    }
  );
  await withFetch(
    () => redirect(`https://${SANDBOX}/loop`),
    async (calls) => {
      const res = await acumaticaFetch(SBX, `https://${SANDBOX}/loop`);
      assert.equal(res.status, 302);
      assert.equal(calls.length, 6); // first request + 5 followed hops
    }
  );
});

test("acumaticaFetch: a caller's redirect: 'manual' is honoured", async () => {
  await withFetch(
    () => redirect(`https://${LIVE}/`),
    async (calls) => {
      const res = await acumaticaFetch(SBX, `https://${SANDBOX}/`, { method: "HEAD", redirect: "manual" });
      assert.equal(res.status, 302);
      assert.equal(calls.length, 1); // not followed anywhere
    }
  );
});

test("pickAcumaticaTargetEnv copies every guard variable", () => {
  const env = { ...SBX, ACUMATICA_PRODUCTION_TENANT: "Live", UNRELATED: "x" };
  assert.deepEqual(pickAcumaticaTargetEnv(env), {
    ACUMATICA_URL: SBX.ACUMATICA_URL,
    ACUMATICA_TENANT: SBX.ACUMATICA_TENANT,
    ACUMATICA_CLIENT_ID: SBX.ACUMATICA_CLIENT_ID,
    ACUMATICA_ENVIRONMENT: "sandbox",
    ACUMATICA_PRODUCTION_HOST: LIVE,
    ACUMATICA_SANDBOX_HOSTS: SANDBOX,
    ACUMATICA_PRODUCTION_TENANT: "Live",
  });
});

// ── The deploy config ────────────────────────────────────────────

/** Strip // and /* *\/ comments (outside strings) and trailing commas from JSONC. */
function parseJsonc(text: string): unknown {
  let out = "";
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      out += ch;
      if (ch === "\\") out += text[++i] ?? "";
      else if (ch === '"') inString = false;
    } else if (ch === '"') {
      inString = true;
      out += ch;
    } else if (ch === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
    } else if (ch === "/" && text[i + 1] === "*") {
      i = text.indexOf("*/", i + 2) + 1;
      if (i === 0) throw new Error("unterminated block comment");
    } else {
      out += ch;
    }
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, "$1"));
}

// Reads the working-tree wrangler.jsonc: the tracked template in a clone or
// CI, and an operator's real (skip-worktree) deploy config in their checkout,
// so running the tests there also checks the next production deploy.
test("wrangler.jsonc vars pass the guard", () => {
  const config = parseJsonc(readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8")) as {
    vars?: Record<string, string>;
  };
  assert.ok(config.vars?.ACUMATICA_URL, "wrangler.jsonc has vars.ACUMATICA_URL");
  // Secrets are not in the file; give the client id the tenant it needs.
  const vars = { ACUMATICA_CLIENT_ID: `client@${config.vars.ACUMATICA_TENANT}`, ...config.vars };
  assert.doesNotThrow(() => checkAcumaticaTarget(vars));

  // The same config with the guard turned on for production (its own host as
  // the production host) passes too: turning it on needs no other change.
  const liveHost = new URL(config.vars.ACUMATICA_URL).hostname;
  const guarded = checkAcumaticaTarget({
    ...vars,
    ACUMATICA_ENVIRONMENT: vars.ACUMATICA_ENVIRONMENT ?? "production",
    ACUMATICA_PRODUCTION_HOST: vars.ACUMATICA_PRODUCTION_HOST ?? liveHost,
  });
  assert.equal(guarded.guarded, true);
});

// ── Call paths fail closed (no request when refused) ─────────────

const BAD: AcumaticaTargetEnv = { ...SBX, ACUMATICA_URL: `https://${LIVE}` };

test("token refresh: a refused configuration is transient (never reauth) and makes no request", async () => {
  await withFetch(
    () => new Response("{}"),
    async (calls) => {
      const outcome = await refreshAcumaticaToken(
        { target: BAD, clientId: "x@Production", clientSecret: "s" },
        "refresh-token",
        "user"
      );
      assert.equal(outcome.status, "transient");
      assert.match(outcome.status === "transient" ? outcome.detail : "", /host\/tenant guard/);
      assert.equal(calls.length, 0);
    }
  );
});

test("token refresh: an allowed configuration posts to the checked host's token endpoint", async () => {
  await withFetch(
    () => Response.json({ access_token: "a", refresh_token: "r", expires_in: 3600 }),
    async (calls) => {
      const outcome = await refreshAcumaticaToken({ target: SBX, clientId: "x@Production", clientSecret: "s" }, "rt", "u");
      assert.equal(outcome.status, "ok");
      assert.deepEqual(calls.map((c) => c.url), [`https://${SANDBOX}/identity/connect/token`]);
    }
  );
});

test("token refresh: a redirect (returned unfollowed for a guarded POST) is transient, never reauth", async () => {
  for (const status of [301, 302, 303, 307, 308]) {
    await withFetch(
      () => redirect(`https://${SANDBOX}/identity/connect/token2`, status),
      async (calls) => {
        const outcome = await refreshAcumaticaToken({ target: SBX, clientId: "x@Production", clientSecret: "s" }, "rt", "u");
        assert.equal(outcome.status, "transient", String(status));
        assert.equal(calls.length, 1);
      }
    );
  }
  // A real 4xx still means the refresh token is dead.
  await withFetch(
    () => Response.json({ error: "invalid_grant" }, { status: 400 }),
    async () => {
      const outcome = await refreshAcumaticaToken({ target: SBX, clientId: "x@Production", clientSecret: "s" }, "rt", "u");
      assert.equal(outcome.status, "reauth");
    }
  );
});

test("preflight: a refused configuration fails the guard row and probes nothing", async () => {
  await withFetch(
    () => new Response(null, { status: 401 }),
    async (calls) => {
      const checks = await runPreflight({
        acumaticaUrl: BAD.ACUMATICA_URL,
        acumaticaTenant: BAD.ACUMATICA_TENANT,
        acumaticaEndpointVersion: "25.200.001",
        acumaticaClientId: BAD.ACUMATICA_CLIENT_ID,
        acumaticaClientSecret: "s",
        expectedCallbackUrl: "https://worker.example/callback",
        target: BAD,
      });
      const guard = checks.find((c) => c.name === "Acumatica host/tenant guard");
      assert.equal(guard?.status, "fail");
      assert.ok(checks.filter((c) => /^Acumatica (URL|OIDC|Connected|tenant|contract)/.test(c.name)).every((c) => c.status === "skip"));
      const authed = await runAuthenticatedChecks(BAD, BAD.ACUMATICA_URL!, "Production", "25.200.001", "Default", "token");
      assert.equal(authed.length, 1);
      assert.equal(authed[0].status, "fail");
      assert.equal(calls.length, 0);
    }
  );
});

test("preflight: guard row reports off / on", () => {
  assert.equal(checkTargetGuard({ ACUMATICA_URL: "https://x.example", ACUMATICA_TENANT: "T" }).status, "skip");
  const on = checkTargetGuard(SBX);
  assert.equal(on.status, "pass");
  assert.match(on.detail, /sandbox deployment.*listed sandbox host/);
});
