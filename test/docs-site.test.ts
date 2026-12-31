// Copyright 2026 Hall Boys, Inc.
// SPDX-License-Identifier: Apache-2.0
//
// Every link on the docs site must lead somewhere: to a page, to a section
// that exists on it, or to a file that exists in the repository.

import "./helpers/resolve-ts.ts";
import "./helpers/text-modules.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, statSync } from "node:fs";

const { AcumaticaAuthHandler } = await import("../src/auth/acumatica-auth-handler.ts");
const { headingId, renderMarkdown, resolveDocLink } = await import("../src/docs/render-markdown.ts");

const SITE = "https://mcp.test";
const REPO = "https://github.com/hallboys/MCP4Acumatica";
const get = (path: string) => AcumaticaAuthHandler.request(SITE + path, {}, {} as never);

const pages = new Map<string, string>();
const home = await (await get("/docs")).text();
const nav = home.slice(home.indexOf("<nav>"), home.indexOf("</nav>"));
for (const [, path] of nav.matchAll(/href="(\/docs[^"]*)"/g)) {
  if (path !== "/docs/admin") pages.set(path, await (await get(path)).text());
}
const attributes = (html: string, name: string) =>
  [...html.matchAll(new RegExp(` ${name}="([^"]*)"`, "g"))].map((m) => m[1].replace(/&amp;/g, "&"));

test("the site has all its pages", () => {
  assert.equal(pages.size, 11);
});

test("every link in the page text leads somewhere", () => {
  const broken: string[] = [];
  let checked = 0;
  for (const [path, html] of pages) {
    for (const href of attributes(html.slice(html.indexOf("<main>")), "href")) {
      const url = new URL(href, SITE + path);
      checked++;
      if (url.origin === SITE) {
        const target = pages.get(url.pathname);
        const section = decodeURIComponent(url.hash.slice(1));
        if (url.pathname === "/docs/admin" || url.pathname.startsWith("/docs/admin/")) continue;
        if (!target || (section && !attributes(target, "id").includes(section))) broken.push(`${path}: ${href}`);
      } else if (/^https:\/\/github\.com\/hallboys\/MCP4Acumatica\/(tree|blob)\/main\//.test(url.href)) {
        const [, kind, file] = url.pathname.match(/\/(tree|blob)\/main\/(.*)$/)!;
        const ok = existsSync(file) && statSync(file).isDirectory() === (kind === "tree");
        if (!ok) broken.push(`${path}: ${href}`);
      }
    }
  }
  assert.deepEqual(broken, []);
  assert.ok(checked > 90, `only ${checked} links found`);
});

test("section IDs are unique on each page", () => {
  for (const [path, html] of pages) {
    const ids = attributes(html, "id");
    assert.ok(ids.length > 0, path);
    assert.equal(new Set(ids).size, ids.length, path);
  }
});

test("old and slightly wrong addresses are sent to the right page", async () => {
  for (const [from, to] of [
    ["/docs/", "/docs"],
    ["/docs/tool-reference/", "/docs/tool-reference"],
    ["/docs/tool-reference.md", "/docs/tool-reference"],
  ]) {
    const reply = await get(from);
    assert.equal(reply.status, 301, from);
    assert.equal(new URL(reply.headers.get("location")!, SITE).href, SITE + to);
    assert.match(reply.headers.get("content-security-policy") ?? "", /default-src/, from);
  }
  assert.equal((await get("/docs/nothing-here")).status, 404);
  assert.equal((await get("/docs/nothing-here.md")).status, 404);
});

test("heading IDs follow GitHub", () => {
  assert.equal(headingId("Host/tenant guard for sandbox copies (optional)"), "hosttenant-guard-for-sandbox-copies-optional");
  assert.equal(headingId("$filter -- Filtering Records"), "filter----filtering-records");
  assert.equal(headingId("Acumatica Session & License Model"), "acumatica-session--license-model");
  const html = renderMarkdown("## `Fast` & <safe>\n\n## Twice\n\n## Twice", "README.md", new Map());
  assert.deepEqual(attributes(html, "id"), ["fast--safe", "twice", "twice-1"]);
});

test("links are resolved from the file they are in", () => {
  const urls = new Map([["docs/architecture.md", "/docs/architecture"], ["README.md", "/docs"]]);
  const link = (href: string, from: string) => resolveDocLink(href, from, urls);
  assert.equal(link("docs/architecture.md#rate-limiting", "README.md"), "/docs/architecture#rate-limiting");
  assert.equal(link("architecture.md", "docs/other.md"), "/docs/architecture");
  assert.equal(link("../README.md", "docs/other.md"), "/docs");
  assert.equal(link("docs/", "README.md"), "/docs");
  assert.equal(link("../acumatica/", "docs/other.md"), `${REPO}/tree/main/acumatica/`);
  assert.equal(link("docs/mcp-2-plan.md", "README.md"), `${REPO}/blob/main/docs/mcp-2-plan.md`);
  for (const same of ["#here", "/docs/admin", "https://example.com/a.md", "mailto:a@example.com"]) {
    assert.equal(link(same, "README.md"), same);
  }
});
