// Copyright 2026 Hall Boys, Inc.
// SPDX-License-Identifier: Apache-2.0
//
// Markdown → HTML for the docs site. The files are written for GitHub, so two
// things have to be added here: heading IDs (for `#section` links), and links
// between files, which must become site pages or, for files the site does not
// serve, GitHub URLs. No src/ imports, so it can be unit-tested.

import { Marked } from "marked";

const REPO_URL = "https://github.com/hallboys/MCP4Acumatica";
/** Stand-in origin: relative links are resolved against it, then recognized by it. */
const REPO_ROOT = "https://repo.invalid/";

/** GitHub's heading ID: lower case, no punctuation, spaces become hyphens. */
export function headingId(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\p{Pc}\- ]/gu, "")
    .replace(/ /g, "-");
}

/**
 * Where a link in `sourcePath` (relative to the repo root) leads on the site.
 * `pageUrls` maps the repo path of each served file to its URL.
 */
export function resolveDocLink(
  href: string,
  sourcePath: string,
  pageUrls: ReadonlyMap<string, string>
): string {
  // Other sites, mail addresses, sections of this page and site paths stay.
  if (/^([a-z][a-z0-9+.-]*:|\/|#)/i.test(href)) return href;

  const target = new URL(href, REPO_ROOT + sourcePath);
  const path = decodeURIComponent(target.pathname.slice(1));
  if (path === "docs/" || path === "docs") return `/docs${target.hash}`;
  const page = pageUrls.get(path);
  if (page) return page + target.hash;
  const isFile = /\.[a-z0-9]+$/i.test(path);
  return `${REPO_URL}/${isFile ? "blob" : "tree"}/main${target.pathname}${target.hash}`;
}

function unescapeHtml(text: string): string {
  return text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");
}

export function renderMarkdown(
  markdown: string,
  sourcePath: string,
  pageUrls: ReadonlyMap<string, string>
): string {
  const used = new Map<string, number>();
  const marked = new Marked({
    walkTokens(token) {
      if (token.type === "link") token.href = resolveDocLink(token.href, sourcePath, pageUrls);
    },
    renderer: {
      heading({ tokens, depth }) {
        const text = unescapeHtml(this.parser.parseInline(tokens, this.parser.textRenderer));
        const base = headingId(text);
        const count = used.get(base) ?? 0;
        used.set(base, count + 1);
        const id = count === 0 ? base : `${base}-${count}`;
        return `<h${depth} id="${id}">${this.parser.parseInline(tokens)}</h${depth}>\n`;
      },
    },
  });
  return marked.parse(markdown, { async: false });
}
