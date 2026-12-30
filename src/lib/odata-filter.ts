// Copyright 2026 Hall Boys, Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * Two normalizers, one per OData dialect. They do OPPOSITE things, so never use
 * one on the other's path:
 *   - normalizeODataFilter()  contract REST (v3), acumatica_list_entities:
 *                             REMOVES `eq true` from text functions.
 *   - normalizeGiFilter()     Generic Inquiries (v4), acumatica_run_inquiry:
 *                             ADDS `eq true` to text functions.
 */

/**
 * Acumatica's contract-REST `$filter` parser silently returns an EMPTY result
 * set (HTTP 200, no error) when a boolean string function is compared to a
 * literal — `substringof('LENNAR', CustomerName) eq true`. The *bare* function
 * form, `substringof('LENNAR', CustomerName)`, works correctly and returns the
 * matching rows. (Verified live against StockItem/Vendor master entities: the
 * `eq true` form → `[]`; the bare form → the expected rows.)
 *
 * Models habitually append `eq true` because `substringof` returns an
 * Edm.Boolean and `f(...) eq true` is textbook-correct OData v3 — so the tool
 * descriptions alone aren't enough to prevent it. We normalize the expression
 * server-side: strip the `eq true` comparison off the three boolean string
 * functions.
 *
 * We do NOT touch `eq false`. Acumatica's contract-REST grammar rejects the
 * only equivalent negation (`not substringof(...)`) with a 500 — verified live
 * — so rewriting it would replace a silent empty result with a hard error.
 * `substringof(...) eq false` is a rare, awkward predicate ("rows NOT
 * containing X") that the contract API has no reliable way to express, so we
 * leave it verbatim rather than pretend to support it.
 *
 * The rewrite is deliberately narrow — it only fires when `eq true` immediately
 * follows the closing paren of `substringof` / `startswith` / `endswith`. A
 * plain boolean *field* comparison like `IsActive eq true` has no such
 * preceding function call and is left untouched.
 *
 * Lives in its own dependency-free module so the regression test can import it
 * under Node's TypeScript type-stripping without pulling in the
 * Cloudflare/agents import graph.
 */

// `[^()]*` for the argument list deliberately refuses nested parentheses. The
// only nesting would come from toupper()/tolower(), which Acumatica rejects
// outright (500) — so a non-match there leaves an already-doomed filter alone
// rather than silently mangling it.
const BOOL_FUNC_EQ_TRUE = /\b(substringof|startswith|endswith)\(([^()]*)\)\s+eq\s+true\b/gi;

export function normalizeODataFilter(filter: string | undefined): string | undefined {
  if (!filter) return filter;
  return filter.replace(BOOL_FUNC_EQ_TRUE, "$1($2)");
}

const TEXT_FUNCTIONS = new Set(["contains", "startswith", "endswith"]);

const COMPARISONS = new Set(["eq", "ne", "gt", "ge", "lt", "le", "in", "has"]);
const OPERATORS = new Set([
  ...COMPARISONS, "and", "or", "not", "add", "sub", "mul", "div", "divby", "mod",
]);

interface FilterToken {
  kind: "word" | "string" | "(" | ")" | ",";
  /** Lower-cased for words (keywords ignore case here); raw otherwise. */
  text: string;
  start: number;
  end: number;
}

/** Null when the text contains anything the tokenizer doesn't recognize. */
function tokenizeFilter(filter: string): FilterToken[] | null {
  // Words cover property names/paths, numbers, dates, GUIDs and @aliases.
  const pattern = /\s+|'(?:[^']|'')*'|[(),]|[\p{L}\p{N}_.$@:+\-/]+/uy;
  const tokens: FilterToken[] = [];
  while (pattern.lastIndex < filter.length) {
    const start = pattern.lastIndex;
    const match = pattern.exec(filter);
    if (!match) return null;
    const raw = match[0];
    if (raw.trim() === "") continue;
    const end = start + raw.length;
    if (raw === "(" || raw === ")" || raw === ",") tokens.push({ kind: raw, text: raw, start, end });
    else if (raw[0] === "'") tokens.push({ kind: "string", text: raw, start, end });
    else tokens.push({ kind: "word", text: raw.toLowerCase(), start, end });
  }
  return tokens;
}

/**
 * Generic Inquiry (OData v4) counterpart.
 *
 * On `/api/odata/gi`, a condition that is not a comparison, joined to anything
 * with `and`/`or`, makes Acumatica return HTTP 200 with an EMPTY BODY. A text
 * function is the usual case: `contains(F,'x') and G eq 'y'` fails, while
 * `contains(F,'x') eq true and G eq 'y'` returns the right rows. So `eq true`
 * is added to every contains/startswith/endswith used as a condition.
 *
 * Verified live on 25R2 (2026-12-30):
 *   contains(..)                              works alone; empty body with and/or
 *   (contains(..)) and ..                     empty body (brackets don't help)
 *   contains(..) eq true                      works alone, with and/or, in brackets
 *   contains(..) eq false / ne true           works with and
 *   not contains(..)                          works alone and with and
 *   not contains(..) eq true and ..           EMPTY BODY: `not` binds tighter than
 *                                             `eq`, so it reads (not f) eq true
 *   not (contains(..) eq true) and ..         works
 *   Contains(..), AND                         accepted (keywords ignore case)
 * startswith/endswith with `eq true` were checked as f(tolower(F),'x'), because
 * the server deployed then stripped `eq true` from their plain form.
 *
 * Hence the `not` rule: directly after `not` the function stays bare, and an
 * `eq true` already there is dropped (`(not f) eq true` means `not f`).
 *
 * The filter is tokenized, not pattern-matched, so quoted text and nested calls
 * such as `contains(tolower(F),'a')` are safe. Anything not understood with
 * certainty (unbalanced brackets or quotes, unknown characters, a function
 * inside another call, a bracketed group that is itself compared) is sent
 * unchanged, leaving Acumatica to accept or reject what the caller wrote.
 */
export function normalizeGiFilter(filter: string | undefined): string | undefined {
  if (!filter) return filter;
  const tokens = tokenizeFilter(filter);
  if (!tokens) return filter;

  const isWord = (t: FilterToken | undefined, words: Set<string>) => t?.kind === "word" && words.has(t.text);
  const isOperator = (t: FilterToken | undefined) => isWord(t, OPERATORS);

  // Pair the brackets, and note which ones hold a call's arguments.
  const closeOf = new Map<number, number>();
  const callBrackets = new Set<number>();
  const open: number[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const { kind } = tokens[i];
    const prev = tokens[i - 1];
    const next = tokens[i + 1];
    if (kind === "(") {
      if (prev?.kind === "word" && !isOperator(prev)) callBrackets.add(i);
      open.push(i);
    } else if (kind === ")") {
      const start = open.pop();
      if (start === undefined) return filter;
      closeOf.set(start, i);
    } else if (kind === "string") {
      // Something other than an operator right after a string means the quotes
      // are not where they seem, e.g. an unescaped 'O'Brien'.
      if (next && next.kind !== ")" && next.kind !== "," && !isOperator(next)) return filter;
    }
  }
  if (open.length) return filter;

  // Collect the edits, then apply them from the end so offsets stay valid.
  const edits: { start: number; end: number; text: string }[] = [];
  // For each open bracket: may a function inside it be rewritten?
  const scopes: { close: number; rewritable: boolean }[] = [];

  for (let i = 0; i < tokens.length; i++) {
    while (scopes.length && scopes[scopes.length - 1].close < i) scopes.pop();
    const rewritable = scopes.length ? scopes[scopes.length - 1].rewritable : true;

    if (tokens[i].kind === "(") {
      const close = closeOf.get(i)!;
      const compared = isWord(tokens[i - 1], COMPARISONS) || isWord(tokens[close + 1], COMPARISONS);
      scopes.push({ close, rewritable: rewritable && !callBrackets.has(i) && !compared });
      continue;
    }

    if (!rewritable || !isWord(tokens[i], TEXT_FUNCTIONS) || !callBrackets.has(i + 1)) continue;

    const close = closeOf.get(i + 1)!;
    const prev = tokens[i - 1];
    const next = tokens[close + 1];
    const negated = prev?.kind === "word" && prev.text === "not";
    const startsCondition =
      !prev || prev.kind === "(" || negated || (prev.kind === "word" && (prev.text === "and" || prev.text === "or"));
    if (!startsCondition) continue;

    const endsCondition = (t: FilterToken | undefined) =>
      !t || t.kind === ")" || (t.kind === "word" && (t.text === "and" || t.text === "or"));

    if (negated) {
      const literal = tokens[close + 2];
      if (next?.text === "eq" && literal?.text === "true" && endsCondition(tokens[close + 3])) {
        edits.push({ start: tokens[close].end, end: literal.end, text: "" });
      }
    } else if (endsCondition(next)) {
      const at = tokens[close].end;
      // `f(..)and` is legal, `true` + `and` would not be.
      const glued = next?.kind === "word" && next.start === at;
      edits.push({ start: at, end: at, text: glued ? " eq true " : " eq true" });
    }
  }

  let result = filter;
  for (const edit of edits.reverse()) {
    result = result.slice(0, edit.start) + edit.text + result.slice(edit.end);
  }
  return result;
}
