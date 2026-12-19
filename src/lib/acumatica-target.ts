// Copyright 2026 Hall Boys, Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * Host + tenant guard for the Acumatica site this deployment talks to.
 *
 * Why: an Acumatica SaaS sandbox is a whole-site copy of the live site. It
 * keeps the live tenant's NAME (typically `Production`), its Connected App
 * client ids and its usernames; only the host differs. So the tenant name
 * cannot tell a sandbox from live, and a sandbox deployment that may use the
 * copied `Production` tenant is only safe if it provably cannot reach the
 * live host. The URL's host can tell them apart, so the guard checks it.
 *
 * Opt-in and backward compatible: with none of the guard variables present
 * the guard is off and ACUMATICA_URL / ACUMATICA_TENANT are used as given, as
 * before. Setting ACUMATICA_PRODUCTION_HOST turns it on; setting any other
 * guard variable without it, or any guard variable to a blank value, is
 * refused as a misconfiguration.
 *
 * When on:
 *  - production deployment (ACUMATICA_ENVIRONMENT `production`, unset, or
 *    any unrecognised value — the strictest reading): ACUMATICA_URL's host
 *    must equal ACUMATICA_PRODUCTION_HOST.
 *  - sandbox deployment (`sandbox` or `non-production`): ACUMATICA_URL's
 *    host must never equal ACUMATICA_PRODUCTION_HOST, whatever the tenant;
 *    a tenant named like the production tenant (ACUMATICA_PRODUCTION_TENANT,
 *    default `Production`, case-insensitive) is allowed only on a host listed
 *    in ACUMATICA_SANDBOX_HOSTS. Other tenants are allowed on any other host.
 *  - ACUMATICA_URL must be an absolute https URL with a host name (not an IP
 *    address) and no user info, query or fragment. Hosts are compared exactly
 *    (case-insensitive, one trailing dot ignored, port ignored): no wildcards,
 *    no subdomain matching. Names are compared, not DNS answers: another name
 *    or alias that resolves to the live site is not recognised.
 *  - A sandbox list naming the production host, or any entry that is not a
 *    bare host name, is refused.
 *  - When ACUMATICA_CLIENT_ID carries a tenant (`<id>@<tenant>`) it must name
 *    ACUMATICA_TENANT, because the login lands in the client id's tenant; a
 *    sandbox deployment's client id must carry one.
 *
 * Every outbound Acumatica request goes through `acumaticaFetch()` (or, for
 * the browser redirect to the authorize endpoint, `assertAcumaticaRequestUrl`),
 * which re-runs the check and also verifies that the request URL's host is
 * the checked host, so a URL built some other way cannot slip past it.
 *
 * Error messages name the rule and the variables, never their values: they
 * can reach MCP clients. Admins see the configured values in the console.
 *
 * Import-free leaf so `node --test` can load it.
 */

/** Generic Acumatica default name of a site's live tenant. */
export const DEFAULT_PRODUCTION_TENANT = "Production";

/** The variables the guard reads. Both `Env` and `AppEnv` satisfy this. */
export interface AcumaticaTargetEnv {
  ACUMATICA_URL?: string;
  ACUMATICA_TENANT?: string;
  ACUMATICA_CLIENT_ID?: string;
  /** `production` (default) or `sandbox` / `non-production`. */
  ACUMATICA_ENVIRONMENT?: string;
  /** The live site's host name. Setting it turns the guard on. */
  ACUMATICA_PRODUCTION_HOST?: string;
  /** Comma-separated exact host names of sandbox copies of the live site. */
  ACUMATICA_SANDBOX_HOSTS?: string;
  /** The live tenant's name, default `Production`. */
  ACUMATICA_PRODUCTION_TENANT?: string;
}

/** The guard-specific variable names (not ACUMATICA_URL / _TENANT / _CLIENT_ID). */
export const GUARD_VARS = [
  "ACUMATICA_ENVIRONMENT",
  "ACUMATICA_PRODUCTION_HOST",
  "ACUMATICA_SANDBOX_HOSTS",
  "ACUMATICA_PRODUCTION_TENANT",
] as const;

/**
 * Copy the guard's variables out of a larger env object. Use this wherever an
 * env is rebuilt field by field (the DO's AppEnv), so no guard variable can be
 * dropped on the way — a dropped ACUMATICA_PRODUCTION_HOST would turn it off.
 */
export function pickAcumaticaTargetEnv(env: AcumaticaTargetEnv): AcumaticaTargetEnv {
  return {
    ACUMATICA_URL: env.ACUMATICA_URL,
    ACUMATICA_TENANT: env.ACUMATICA_TENANT,
    ACUMATICA_CLIENT_ID: env.ACUMATICA_CLIENT_ID,
    ACUMATICA_ENVIRONMENT: env.ACUMATICA_ENVIRONMENT,
    ACUMATICA_PRODUCTION_HOST: env.ACUMATICA_PRODUCTION_HOST,
    ACUMATICA_SANDBOX_HOSTS: env.ACUMATICA_SANDBOX_HOSTS,
    ACUMATICA_PRODUCTION_TENANT: env.ACUMATICA_PRODUCTION_TENANT,
  };
}

export type AcumaticaEnvironment = "production" | "sandbox";

/** The configuration fails the guard. Fail closed: make no Acumatica call. */
export class AcumaticaTargetError extends Error {
  constructor(message: string) {
    super(`Acumatica host/tenant guard: ${message}`);
    this.name = "AcumaticaTargetError";
  }
}

export type AcumaticaTargetCheck =
  | { guarded: false }
  | {
      guarded: true;
      environment: AcumaticaEnvironment;
      /** ACUMATICA_URL's host name, lower case, without a trailing dot. */
      host: string;
      /** True when the host is on ACUMATICA_SANDBOX_HOSTS. */
      onSandboxHost: boolean;
    };

// One DNS label: letters, digits, inner hyphens, 1-63 chars.
const LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
const BARE_HOST = new RegExp(`^${LABEL}(?:\\.${LABEL})*$`);

// An IPv4 literal. The guard compares names, so an address would be an
// alias it cannot recognise (the live site's IP is not its host name).
const IPV4 = /^\d+(?:\.\d+){3}$/;

function isSet(v: string | undefined): boolean {
  return typeof v === "string" && v.trim() !== "";
}

function isBareHost(host: string): boolean {
  return host.length > 0 && host.length <= 253 && BARE_HOST.test(host) && !IPV4.test(host);
}

function stripTrailingDot(host: string): string {
  return host.endsWith(".") ? host.slice(0, -1) : host;
}

/**
 * Normalise a configured host name: trim, lower-case, drop one trailing dot.
 * Refuses anything but a bare host name — no scheme, port, path, user info,
 * wildcard or IP-literal brackets.
 */
export function normalizeHostName(raw: string, varName: string): string {
  const host = stripTrailingDot(raw.trim().toLowerCase());
  if (!isBareHost(host)) {
    throw new AcumaticaTargetError(
      `${varName} takes bare host names (for example "example.acumatica.com"), with no scheme, port, path, wildcard or IP address.`
    );
  }
  return host;
}

/** Parse ACUMATICA_SANDBOX_HOSTS. An entry naming the production host is refused. */
export function parseSandboxHosts(raw: string | undefined, productionHost: string): string[] {
  if (!isSet(raw)) return [];
  const hosts: string[] = [];
  for (const part of (raw as string).split(",")) {
    if (part.trim() === "") continue;
    const host = normalizeHostName(part, "ACUMATICA_SANDBOX_HOSTS");
    if (host === productionHost) {
      throw new AcumaticaTargetError(
        "ACUMATICA_SANDBOX_HOSTS must not list the production host (ACUMATICA_PRODUCTION_HOST)."
      );
    }
    hosts.push(host);
  }
  return hosts;
}

/** `sandbox` / `non-production` → sandbox; anything else, unset included → production. */
export function parseEnvironment(raw: string | undefined): AcumaticaEnvironment {
  const v = (raw ?? "").trim().toLowerCase();
  return v === "sandbox" || v === "non-production" ? "sandbox" : "production";
}

/**
 * Parse an absolute Acumatica URL for the guard and return its host name.
 * https only; user info, query and fragment are refused (a base URL never
 * needs them, and user info is the classic `https://expected@actual/` trick).
 */
export function guardedUrlHost(raw: string, what: string): string {
  const trimmed = raw.trim();
  // The URL parser silently drops tabs and newlines inside a URL; refuse them
  // so the string we check is the string that gets used.
  if (/[\s\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new AcumaticaTargetError(`${what} contains whitespace or control characters.`);
  }
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new AcumaticaTargetError(`${what} is not an absolute URL.`);
  }
  if (url.protocol !== "https:") throw new AcumaticaTargetError(`${what} must use https.`);
  if (url.username || url.password || trimmed.includes("@")) {
    throw new AcumaticaTargetError(`${what} must not contain user info ("@").`);
  }
  if (url.search || url.hash || trimmed.includes("?") || trimmed.includes("#")) {
    throw new AcumaticaTargetError(`${what} must not contain a query or fragment.`);
  }
  const host = stripTrailingDot(url.hostname.toLowerCase());
  if (!host) throw new AcumaticaTargetError(`${what} has no host.`);
  // url.hostname has already turned decimal/hex/short IPv4 forms into dotted quads.
  if (IPV4.test(host) || host.startsWith("[")) {
    throw new AcumaticaTargetError(`${what} must use a host name, not an IP address.`);
  }
  // Every label must be non-empty and valid once the one trailing dot is
  // gone: `live.example.com..` (or `%2e%2e`) would otherwise compare unequal
  // to the production host while still naming it.
  if (!isBareHost(host)) {
    throw new AcumaticaTargetError(`${what} has an invalid host name (empty or malformed label).`);
  }
  return host;
}

// Characters that would change the URL path or authority if spliced into
// `/t/{tenant}/...`, or that no tenant name needs.
const UNSAFE_TENANT = /[/\\?#%@:\s\u0000-\u001f\u007f]/;

/**
 * Check the configuration (call it before any Acumatica work). Returns
 * `{ guarded: false }` when no guard variable is set (behaviour unchanged);
 * otherwise returns the checked host or throws `AcumaticaTargetError`.
 */
export function checkAcumaticaTarget(env: AcumaticaTargetEnv): AcumaticaTargetCheck {
  if (GUARD_VARS.every((name) => env[name] === undefined)) return { guarded: false };

  // A guard variable that is present but blank is a mistake (an emptied
  // dashboard value, a botched substitution), not a way to turn it off: an
  // empty ACUMATICA_PRODUCTION_HOST must not silently disable the guard.
  for (const name of GUARD_VARS) {
    const value = env[name];
    if (value !== undefined && !isSet(value)) {
      throw new AcumaticaTargetError(
        `${name} is set but empty. Give it a value, or remove it (remove all four guard variables to turn the guard off).`
      );
    }
  }

  if (!isSet(env.ACUMATICA_PRODUCTION_HOST)) {
    throw new AcumaticaTargetError(
      "ACUMATICA_PRODUCTION_HOST is not set, but other guard variables are. Set it to the live site's host name to turn the guard on, or remove the other guard variables."
    );
  }
  const productionHost = normalizeHostName(
    env.ACUMATICA_PRODUCTION_HOST as string,
    "ACUMATICA_PRODUCTION_HOST"
  );
  const sandboxHosts = parseSandboxHosts(env.ACUMATICA_SANDBOX_HOSTS, productionHost);
  const productionTenant = isSet(env.ACUMATICA_PRODUCTION_TENANT)
    ? (env.ACUMATICA_PRODUCTION_TENANT as string).trim()
    : DEFAULT_PRODUCTION_TENANT;
  const environment = parseEnvironment(env.ACUMATICA_ENVIRONMENT);

  if (!isSet(env.ACUMATICA_URL)) throw new AcumaticaTargetError("ACUMATICA_URL is not set.");
  const host = guardedUrlHost(env.ACUMATICA_URL as string, "ACUMATICA_URL");

  if (!isSet(env.ACUMATICA_TENANT)) throw new AcumaticaTargetError("ACUMATICA_TENANT is not set.");
  const tenant = (env.ACUMATICA_TENANT as string).trim();
  if (tenant !== env.ACUMATICA_TENANT || UNSAFE_TENANT.test(tenant) || tenant === "." || tenant === "..") {
    throw new AcumaticaTargetError(
      "ACUMATICA_TENANT must be a plain tenant name: no surrounding spaces and none of / \\ ? # % @ : or whitespace."
    );
  }

  const onSandboxHost = sandboxHosts.includes(host);

  if (environment === "production") {
    if (host !== productionHost) {
      throw new AcumaticaTargetError(
        "this is a production deployment (ACUMATICA_ENVIRONMENT), so ACUMATICA_URL's host must be ACUMATICA_PRODUCTION_HOST."
      );
    }
  } else {
    if (host === productionHost) {
      throw new AcumaticaTargetError(
        "this is a sandbox deployment (ACUMATICA_ENVIRONMENT), so ACUMATICA_URL must never use the production host (ACUMATICA_PRODUCTION_HOST), whatever the tenant."
      );
    }
    if (tenant.toLowerCase() === productionTenant.toLowerCase() && !onSandboxHost) {
      throw new AcumaticaTargetError(
        "a sandbox deployment may use the production tenant name (ACUMATICA_PRODUCTION_TENANT) only on a host listed in ACUMATICA_SANDBOX_HOSTS."
      );
    }
  }

  // The OAuth login lands in the tenant named by the Connected App's client
  // id (`<id>@<tenant>`), not in ACUMATICA_TENANT, so the two must agree or
  // the tenant rule above could be side-stepped.
  const clientId = (env.ACUMATICA_CLIENT_ID ?? "").trim();
  const at = clientId.lastIndexOf("@");
  const clientTenant = at >= 0 ? clientId.slice(at + 1).trim() : "";
  if (clientTenant && clientTenant.toLowerCase() !== tenant.toLowerCase()) {
    throw new AcumaticaTargetError(
      "ACUMATICA_CLIENT_ID is registered for a different tenant than ACUMATICA_TENANT (the part after '@' must match)."
    );
  }
  if (environment === "sandbox" && !clientTenant) {
    throw new AcumaticaTargetError(
      "a sandbox deployment's ACUMATICA_CLIENT_ID must name its tenant (<id>@<ACUMATICA_TENANT>)."
    );
  }

  return { guarded: true, environment, host, onSandboxHost };
}

/**
 * Check the configuration AND that `requestUrl` is on the checked host. Call
 * this for every URL handed to Acumatica (fetches and browser redirects).
 */
export function assertAcumaticaRequestUrl(env: AcumaticaTargetEnv, requestUrl: string): AcumaticaTargetCheck {
  const check = checkAcumaticaTarget(env);
  if (!check.guarded) return check;
  let url: URL;
  try {
    url = new URL(requestUrl);
  } catch {
    throw new AcumaticaTargetError("refused a request URL that is not an absolute URL.");
  }
  const host = stripTrailingDot(url.hostname.toLowerCase());
  if (url.protocol !== "https:" || url.username || url.password || !isBareHost(host) || host !== check.host) {
    throw new AcumaticaTargetError("refused a request to a host other than ACUMATICA_URL's.");
  }
  return check;
}

const MAX_REDIRECTS = 5;

/**
 * `fetch()` for Acumatica URLs. Checks the guard and the request URL first.
 * With the guard on, redirects are not followed blindly: a redirect of a
 * GET/HEAD to the same host and ACUMATICA_URL's port is followed (up to 5), a
 * redirect to any other host or port is refused, and any other redirect is
 * returned to the caller as is. A caller's
 * own `redirect: "manual"` or `"error"` is honoured unchanged.
 * With the guard off this is plain `fetch()`, as before.
 */
export async function acumaticaFetch(
  env: AcumaticaTargetEnv,
  requestUrl: string,
  init: RequestInit = {}
): Promise<Response> {
  const check = assertAcumaticaRequestUrl(env, requestUrl);
  // Guard off: plain fetch, as before. A caller that asked for "manual" or
  // "error" redirects is never taken anywhere it did not ask for.
  if (!check.guarded || init.redirect === "manual" || init.redirect === "error") {
    return fetch(requestUrl, init);
  }

  const method = (init.method ?? "GET").toUpperCase();
  // Strict origin for followed redirects: same host AND ACUMATICA_URL's port.
  const pinnedPort = new URL((env.ACUMATICA_URL ?? "").trim()).port;
  let url = requestUrl;
  for (let hop = 0; ; hop++) {
    const response = await fetch(url, { ...init, redirect: "manual" });
    const location = response.headers.get("location");
    if (response.status < 300 || response.status > 399 || !location) return response;

    let next: string;
    try {
      next = new URL(location, url).toString();
    } catch {
      return response;
    }
    try {
      // Throws when the redirect leaves the checked host.
      assertAcumaticaRequestUrl(env, next);
      if (new URL(next).port !== pinnedPort) {
        throw new AcumaticaTargetError("refused a redirect to a port other than ACUMATICA_URL's.");
      }
    } catch (e) {
      await response.body?.cancel();
      throw e;
    }
    if ((method !== "GET" && method !== "HEAD") || hop >= MAX_REDIRECTS) return response;
    await response.body?.cancel();
    url = next;
  }
}
