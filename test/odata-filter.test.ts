// Copyright 2026 Hall Boys, Inc.
// SPDX-License-Identifier: Apache-2.0

// Regression guard for the substringof/startswith/endswith "returns []" bug.
// Acumatica's contract-REST $filter parser silently returns an empty result
// set (HTTP 200, no error) for `substringof(...) eq true`, but works for the
// bare boolean function `substringof(...)`. Verified live: `eq true` → [],
// bare → matching rows. normalizeODataFilter strips the `eq true` so the bare
// form reaches Acumatica.
//
// Run with:  node --test --experimental-strip-types test/odata-filter.test.ts
// (Node >= 22; on Node >= 23.6 the --experimental-strip-types flag is implied.)

import { test } from "node:test";
import assert from "node:assert";
import { normalizeODataFilter, normalizeGiFilter, endsWithWarning } from "../src/lib/odata-filter.ts";
import { filterReferencedColumns } from "../src/lib/odata-v4-errors.ts";

test("substringof: strips trailing 'eq true'", () => {
  assert.equal(
    normalizeODataFilter("substringof('LENNAR', CustomerName) eq true"),
    "substringof('LENNAR', CustomerName)"
  );
});

test("startswith: strips 'eq true'", () => {
  assert.equal(
    normalizeODataFilter("startswith(VendorID,'A-') eq true"),
    "startswith(VendorID,'A-')"
  );
});

test("endswith: strips 'eq true'", () => {
  assert.equal(
    normalizeODataFilter("endswith(InventoryID,'TRACE-G') eq true"),
    "endswith(InventoryID,'TRACE-G')"
  );
});

test("compound filter: only the function comparison is rewritten", () => {
  assert.equal(
    normalizeODataFilter("substringof('x', Description) eq true and Status eq 'Open'"),
    "substringof('x', Description) and Status eq 'Open'"
  );
});

test("eq false: left verbatim (Acumatica 500s on `not substringof(...)`)", () => {
  // We intentionally do NOT rewrite `eq false` — the only equivalent negation
  // (`not startswith(...)`) is rejected by Acumatica's contract API with a 500.
  assert.equal(
    normalizeODataFilter("startswith(CustomerName,'LEN') eq false"),
    "startswith(CustomerName,'LEN') eq false"
  );
});

test("case-insensitive: EQ TRUE is also stripped", () => {
  assert.equal(
    normalizeODataFilter("substringof('x', F) EQ TRUE"),
    "substringof('x', F)"
  );
});

test("bare boolean function is left unchanged", () => {
  assert.equal(
    normalizeODataFilter("substringof('TRACER', Description)"),
    "substringof('TRACER', Description)"
  );
});

test("a plain boolean field comparison is NOT touched", () => {
  // No preceding substringof/startswith/endswith — must survive verbatim.
  assert.equal(
    normalizeODataFilter("IsActive eq true and Balance gt 100"),
    "IsActive eq true and Balance gt 100"
  );
});

test("undefined / empty pass through unchanged", () => {
  assert.equal(normalizeODataFilter(undefined), undefined);
  assert.equal(normalizeODataFilter(""), "");
});

test("v3 path never gains `eq true`, and leaves contains() alone", () => {
  for (const f of [
    "startswith(VendorID,'A-') and Status eq 'Active'",
    "contains(Description,'x') eq true and Status eq 'Active'",
  ]) {
    assert.equal(normalizeODataFilter(f), f);
  }
});

// ── normalizeGiFilter: Generic Inquiries (OData v4) ──────────────────────
// On the GI endpoint the rule is reversed: a bare text function joined with
// and/or returns HTTP 200 with an empty body, and `eq true` fixes it. The
// expected strings marked "live" are forms verified against 25R2 (2026-12-30);
// see normalizeGiFilter's comment for exactly which.

const gi = (input: string, expected: string) => assert.equal(normalizeGiFilter(input), expected);
const giUnchanged = (input: string) => gi(input, input);

test("GI: each text function joined with `and` gains `eq true` (live)", () => {
  for (const fn of ["contains", "startswith"]) {
    gi(`${fn}(ItemCode,'AB') and Site eq 'EAST'`, `${fn}(ItemCode,'AB') eq true and Site eq 'EAST'`);
    gi(`Site eq 'EAST' and ${fn}(ItemCode,'AB')`, `Site eq 'EAST' and ${fn}(ItemCode,'AB') eq true`);
  }
});

test("GI: a lone text function gains `eq true` too (live)", () => {
  gi("contains(ItemCode,'AB')", "contains(ItemCode,'AB') eq true");
});

test("GI: several functions in one filter, with or (live)", () => {
  gi(
    "contains(A,'x') or startswith(B,'y') or endswith(C,'z')",
    "contains(A,'x') eq true or startswith(B,'y') eq true or endswith(trim(C),'z') eq true"
  );
});

test("GI: only the function without a comparison is changed", () => {
  gi(
    "contains(A,'x') eq true and contains(B,'y') and contains(C,'z') eq false",
    "contains(A,'x') eq true and contains(B,'y') eq true and contains(C,'z') eq false"
  );
});

test("GI: existing comparisons are kept, not stripped or doubled (live)", () => {
  giUnchanged("startswith(ItemCode,'AB') eq true and Site eq 'EAST'");
  giUnchanged("contains(ItemCode,'AB') eq false and Site eq 'EAST'");
  giUnchanged("contains(ItemCode,'AB') ne true and Site eq 'EAST'");
  giUnchanged("true eq contains(ItemCode,'AB') and Site eq 'EAST'");
});

test("GI: applying it twice changes nothing more", () => {
  for (const f of [
    "contains(A,'x') and (startswith(B,'y') or C eq 1)",
    "not contains(A,'x') eq true and B eq 1",
  ]) {
    const once = normalizeGiFilter(f);
    assert.equal(normalizeGiFilter(once), once);
  }
});

test("GI: brackets (live)", () => {
  gi("(contains(A,'x')) and B eq 'y'", "(contains(A,'x') eq true) and B eq 'y'");
  gi(
    "(contains(A,'x') or contains(B,'y')) and C eq 'z'",
    "(contains(A,'x') eq true or contains(B,'y') eq true) and C eq 'z'"
  );
});

test("GI: a bracketed group that is itself compared is left alone", () => {
  giUnchanged("(contains(A,'x')) eq true and B eq 'y'");
  giUnchanged("true eq (contains(A,'x')) and B eq 'y'");
  giUnchanged("((contains(A,'x')) or B eq 1) eq true");
});

test("GI: directly after `not` the function stays bare (live: `eq true` there breaks it)", () => {
  giUnchanged("not contains(A,'x')");
  giUnchanged("not contains(A,'x') and B eq 'y'");
  gi(
    "not contains(A,'x') and contains(B,'y')",
    "not contains(A,'x') and contains(B,'y') eq true"
  );
});

test("GI: `not f(...) eq true` loses the `eq true`; other comparisons stay", () => {
  gi("not contains(A,'x') eq true and B eq 'y'", "not contains(A,'x') and B eq 'y'");
  gi("(not startswith(A,'x') eq true)", "(not startswith(A,'x'))");
  giUnchanged("not contains(A,'x') eq false and B eq 'y'");
  giUnchanged("not contains(A,'x') eq true eq true");
});

test("GI: `not (...)` around a group still rewrites inside it (live)", () => {
  gi("not (contains(A,'x')) and B eq 'y'", "not (contains(A,'x') eq true) and B eq 'y'");
  gi("not(contains(A,'x') and B eq 'y')", "not(contains(A,'x') eq true and B eq 'y')");
});

test("GI: nested calls (live)", () => {
  gi("contains(tolower(A),'x') and B eq 'y'", "contains(tolower(A),'x') eq true and B eq 'y'");
  gi(
    "startswith(trim(toupper(A)),'X') or B eq 'y'",
    "startswith(trim(toupper(A)),'X') eq true or B eq 'y'"
  );
});

test("GI: a text function inside another call is an argument, not a condition", () => {
  giUnchanged("iif(contains(A,'x'),1,0) eq 1");
  giUnchanged("Lines/any(l: contains(l/A,'x') and l/B eq 1)");
});

test("GI: quoted text is never read as syntax", () => {
  gi("contains(Name,'O''Brien') and B eq 'y'", "contains(Name,'O''Brien') eq true and B eq 'y'");
  gi("contains(A,'salt and pepper')", "contains(A,'salt and pepper') eq true");
  gi("contains(A,') eq true or (')", "contains(A,') eq true or (') eq true");
  gi("contains(A,'''') and B eq ''", "contains(A,'''') eq true and B eq ''");
  giUnchanged("Memo eq 'contains(A,''x'') and more'");
  giUnchanged("Memo eq 'startswith(A,B)' and C eq 1");
});

test("GI: keywords ignore case, as the endpoint does (live); original case is kept", () => {
  gi("Contains(A,'x') AND B eq 'y'", "Contains(A,'x') eq true AND B eq 'y'");
  gi("NOT contains(A,'x') EQ TRUE and B eq 'y'", "NOT contains(A,'x') and B eq 'y'");
  giUnchanged("contains(A,'x') EQ true and B eq 'y'");
});

test("GI: odd spacing", () => {
  gi("contains ( A , 'x' )and B eq 1", "contains ( A , 'x' ) eq true and B eq 1");
  gi("  contains(A,'x')\n and B eq 1 ", "  contains(A,'x') eq true\n and B eq 1 ");
});

test("GI: filters without a text function are unchanged", () => {
  for (const f of [
    "Status eq 'Open' and (Amount gt -100.5 or CreatedOn ge 2026-01-01T00:00:00Z)",
    "Site in ('EAST','WEST')",
    "IsActive eq true and tolower(A) eq 'x'",
    "contains eq 'x' and startswith ne 1", // columns that share a function's name
    "Montant_Été gt 5",
  ]) {
    giUnchanged(f);
  }
});

test("GI: filters that can't be parsed with certainty are sent unchanged", () => {
  for (const f of [
    "contains(A,'x' and B eq 1",
    "contains(A,'x')) and B eq 1",
    "contains(A,'x) and B eq 1",
    "contains(Name,'O'Brien') and B eq 'y'",
    "contains(N,'O'Brien') and contains(M,'D'Arcy')",
    "contains(A,\"x\") and B eq 1",
    "contains(A,'x') && B eq 1",
    "contains(A,'x') B eq 1",
    "contains(A,'x');",
  ]) {
    giUnchanged(f);
  }
});

// Fixed-width columns are padded with spaces, so endswith() has to trim them.
test("GI: endswith trims the column, alone, combined and nested (live)", () => {
  gi("endswith(ItemCode,'AB')", "endswith(trim(ItemCode),'AB') eq true");
  gi("endswith(ItemCode,'AB') and Site eq 'EAST'", "endswith(trim(ItemCode),'AB') eq true and Site eq 'EAST'");
  gi("Site eq 'EAST' and (endswith(A,'x') or B eq 1)", "Site eq 'EAST' and (endswith(trim(A),'x') eq true or B eq 1)");
  gi("endswith(tolower(A),'x')", "endswith(trim(tolower(A)),'x') eq true");
  gi("endswith ( A , 'x' ) and B eq 1", "endswith ( trim(A) , 'x' ) eq true and B eq 1");
});

test("GI: endswith trims the result of a function with several arguments", () => {
  gi("endswith(concat(A,B),'x')", "endswith(trim(concat(A,B)),'x') eq true");
});

test("GI: endswith is trimmed when negated or compared too (live)", () => {
  gi("not endswith(A,'x') and B eq 1", "not endswith(trim(A),'x') and B eq 1");
  gi("endswith(A,'x') eq false and B eq 1", "endswith(trim(A),'x') eq false and B eq 1");
});

test("GI: endswith trimming together with the other rewrites", () => {
  gi("not endswith(A,'x') eq true and B eq 1", "not endswith(trim(A),'x') and B eq 1");
  gi("(endswith(A,'x')) eq true", "(endswith(trim(A),'x')) eq true");
});

test("GI: endswith is not trimmed twice, nor when that could change its meaning", () => {
  gi("endswith(trim(A),'x')", "endswith(trim(A),'x') eq true");
  gi("endswith(A,'x ')", "endswith(A,'x ') eq true"); // asks for the padding
  gi("endswith(A,B)", "endswith(A,B) eq true");
  gi("endswith(A)", "endswith(A) eq true");
  gi("endswith(A,B,'x')", "endswith(A,B,'x') eq true");
  giUnchanged("iif(endswith(A,'x'),1,0) eq 1");
  giUnchanged("Memo eq 'endswith(A,''x'')'");
  giUnchanged("endswith(A,'x' and B eq 1");
  gi("endswith(concat(trim(A),trim(B)),'x')", "endswith(trim(concat(trim(A),trim(B))),'x') eq true");
});

test("GI: trimming is stable when applied twice", () => {
  for (const f of ["endswith(A,'x') and not endswith(tolower(B),'y')", "endswith(A,'x') or C eq 1"]) {
    const once = normalizeGiFilter(f);
    assert.equal(normalizeGiFilter(once), once);
  }
});

test("v3: endswith is not trimmed (the contract API rejects trim)", () => {
  assert.equal(normalizeODataFilter("endswith(SiteID,'x') and B eq 1"), "endswith(SiteID,'x') and B eq 1");
});

test("v3: an empty endswith() result carries a warning, nothing else does", () => {
  assert.match(endsWithWarning("Active eq true and EndsWith (SiteID,'x')", [])!, /FALSE NEGATIVE/);
  assert.equal(endsWithWarning("endswith(SiteID,'x')", [{ SiteID: "AX" }]), null);
  assert.equal(endsWithWarning("startswith(SiteID,'x')", []), null);
  assert.equal(endsWithWarning("Memo eq 'endswith(a,b)'", []), null);
  assert.equal(endsWithWarning(undefined, []), null);
  assert.equal(endsWithWarning("endswith(SiteID,'x')", { error: "x" }), null);
});

test("GI: undefined / empty pass through unchanged", () => {
  assert.equal(normalizeGiFilter(undefined), undefined);
  assert.equal(normalizeGiFilter(""), "");
});

test("GI: the calculated-column check still sees the real columns afterwards", () => {
  const normalized = normalizeGiFilter("contains(Descr,'Amount') and Amount gt 5")!;
  assert.deepEqual(filterReferencedColumns(normalized, ["Amount", "Descr"]), ["Descr", "Amount"]);
  assert.deepEqual(
    filterReferencedColumns(normalizeGiFilter("contains(tolower(Descr),'x')")!, ["Amount", "Descr"]),
    ["Descr"]
  );
});
