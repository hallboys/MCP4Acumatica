// Copyright 2026 Hall Boys, Inc.
// SPDX-License-Identifier: Apache-2.0
//
// What a write tool needs in order to ask a person before it writes. Knows
// nothing about an MCP SDK or Cloudflare (see src/mcp-2026-approval.ts for
// that side), so the rules can be unit-tested.

/** Travels through the client, signed but readable: never put field values in it. */
export interface ApprovalState {
  /** One-time id, used up by the first answer. */
  id: string;
  tool: string;
  /** hashPayload() of the exact payload the person was shown. */
  hash: string;
  /** ApprovalChannel.fingerprint() of the record the person was shown. */
  record: string;
}

export type ApprovalAnswer =
  /** Nobody has been asked yet. */
  | { kind: "none" }
  /** The state that came back is altered, expired or another user's. */
  | { kind: "invalid"; reason: string }
  | { kind: "answered"; state: ApprovalState; approved: boolean };

/**
 * A client that can put a question to the person using it. Tools get one only
 * when that is possible; without it they must not write.
 */
export interface ApprovalChannel {
  /** The answer that came with this call. */
  answer(): Promise<ApprovalAnswer>;
  /** A keyed hash, so the client cannot test guesses at hidden values against it. */
  fingerprint(text: string): Promise<string>;
  /**
   * Use up the id and store `entry` in the audit trail, together. Returns false
   * if the id was used before. Throws if that cannot be saved: do not write.
   */
  settle(id: string, entry: Record<string, unknown>): Promise<boolean>;
}

/** A tool returns this instead of a result to have the person asked. */
export class ApprovalRequest {
  readonly message: string;
  readonly state: ApprovalState;

  constructor(message: string, state: ApprovalState) {
    this.message = message;
    this.state = state;
  }
}

export async function hashPayload(payload: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(payload));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Characters that could change what the person sees: control, invisible and
 * unusual blank characters, spaces after a space, the quote that ends a value
 * and those that look like it, and what Markdown or HTML would turn into
 * something else.
 */
const MISLEADING = new RegExp(
  [
    /[\p{C}\p{Default_Ignorable_Code_Point}\u2800]|(?! )\p{Z}|(?<= ) /u,
    /["\\<`*~]/u,
    /[“”„‟″‶〝〞〟＂ʺˮ˝]/u,
    /(?<![\p{L}\p{N}])_|_(?![\p{L}\p{N}])/u, // not the one in jane_doe@…
    /\[(?=[^]*\]\()/u, // a link; not "[GA]"
    /&(?=#?\w+;)/u,
  ].map((part) => part.source).join("|"),
  "gu"
);

/**
 * Show a value on one line, with nothing hidden. The model chose these values,
 * so they could otherwise fake or hide text in the question the person reads.
 */
function show(value: unknown): string {
  if (value === undefined || value === null || value === "") return "(empty)";
  if (typeof value !== "string") return JSON.stringify(value);
  return `"${value.replace(MISLEADING, (c) => `\\u{${c.codePointAt(0)!.toString(16)}}`)}"`;
}

/** `{ A: 1, B: { C: 2 } }` → `[["A", 1], ["B.C", 2]]` */
function flatten(fields: Record<string, unknown>, prefix = ""): [string, unknown][] {
  return Object.entries(fields).flatMap(([key, value]) =>
    value !== null && typeof value === "object" && !Array.isArray(value)
      ? flatten(value as Record<string, unknown>, `${prefix}${key}.`)
      : [[prefix + key, value] as [string, unknown]]
  );
}

/**
 * The value at "MainContact.Address.City". undefined: the record says nothing
 * about this field. null: it is empty, which Acumatica sends as `{}`. The
 * spaces Acumatica pads IDs with are dropped.
 */
function valueAt(record: unknown, path: string): unknown {
  let value = record;
  for (const key of path.split(".")) {
    if (value === null || typeof value !== "object" || !Object.hasOwn(value, key)) return undefined;
    value = (value as Record<string, unknown>)[key];
  }
  if (typeof value === "string") return value.trimEnd();
  return value !== null && typeof value === "object" && Object.keys(value).length === 0 ? null : value;
}

const PHONE_PUNCTUATION = "[ ()./-]*";

/**
 * Acumatica returns phone numbers without their punctuation: "(555) 555-0100"
 * comes back as "555  555 0100". So these fields are compared without blanks
 * and ( ) - . / but with everything else: "#" or "," can start an extension.
 * Only these fields: "Smith-Jones" and "Smith Jones" are different names.
 */
function samePhone(field: string, a: unknown, b: unknown): boolean {
  const [x, y] = [barePhone(a), barePhone(b)];
  return isPhone(field) && x !== "" && x === y;
}

function barePhone(value: unknown): string {
  return String(value ?? "").replace(new RegExp(PHONE_PUNCTUATION, "g"), "");
}

function isPhone(field: string): boolean {
  return /(^|\.)(Phone\d*|Fax)$/.test(field);
}

/** Contacts that can be the same record as the one being written. */
export interface SharedContacts {
  /** The contact a write tool can change, e.g. "MainContact". */
  contact: string;
  /** The others, and what the person knows them as: `{ BillingContact: "billing" }`. */
  others: Readonly<Record<string, string>>;
  /** The record's own e-mail field, which is also the contact's `Email`. */
  emailField?: string;
  /** Said with every change to the contact: what else can share it, unchecked. */
  unchecked: string;
}

/**
 * Sentences about contacts that change along with the one being written.
 *
 * Contacts are compared by ContactID. The "…ContactOverride" fields are not
 * used: seen live, ShippingContactOverride is true on customers whose shipping
 * contact is the main one. Addresses have no ID in this API. A linked address
 * always equals the main one, so an equal address "may" change and a different
 * one does not. The record's own e-mail is the contact's: seen live, writing it
 * changed both. If the two differ now, that does not hold and the text says "may".
 */
function sharedContactNotes(shared: SharedContacts, changed: string[], current: Record<string, unknown>): string[] {
  const inAddress = `${shared.contact}.Address.`;
  const address = changed.some((field) => field.startsWith(inAddress));
  const email = shared.emailField !== undefined && changed.includes(shared.emailField);
  const emailIsContacts = email && sameEmail(current, shared.emailField!, `${shared.contact}.Email`);
  const contact =
    emailIsContacts ||
    changed.some((field) => field.startsWith(`${shared.contact}.`) && !field.startsWith(inAddress));
  const names = (compare: (other: string) => boolean | undefined, result: boolean | undefined) =>
    Object.keys(shared.others).filter((other) => compare(other) === result).map((other) => shared.others[other]!).join(" and ");

  const notes: string[] = [];
  if (emailIsContacts) notes.push(`${shared.emailField} is also the main contact's e-mail, so it changes there too.`);
  if (contact) {
    const compare = (other: string) => sameContact(current, shared.contact, other);
    const [same, unknown] = [names(compare, true), names(compare, undefined)];
    if (same) notes.push(`This also changes the ${same} contact: it is the same contact record.`);
    if (unknown) notes.push(`This may also change the ${unknown} contact: Acumatica did not say whether it is the same record.`);
  }
  if (address) {
    const compare = (other: string) => sameAddress(current, shared.contact, other);
    const [same, unknown] = [names(compare, true), names(compare, undefined)];
    if (same) notes.push(`This may also change the ${same} address: it is the same as the main address now.`);
    if (unknown) notes.push(`This may also change the ${unknown} address: Acumatica did not return enough to compare it.`);
  }
  if (email && !emailIsContacts) {
    notes.push(`${shared.emailField} may be the main contact's e-mail. If so, it also changes there and in every contact that is the same record.`);
  }
  if (contact || address || email) notes.push(shared.unchecked);
  return notes;
}

/** undefined: cannot tell. */
function sameContact(record: unknown, a: string, b: string): boolean | undefined {
  const [x, y] = [valueAt(record, `${a}.ContactID`), valueAt(record, `${b}.ContactID`)];
  return x === undefined || x === null || y === undefined || y === null ? undefined : x === y;
}

/** Both are in the record and equal. Two empty ones count as equal. */
function sameEmail(record: unknown, a: string, b: string): boolean {
  const [x, y] = [valueAt(record, a), valueAt(record, b)];
  return x !== undefined && y !== undefined && (x ?? "") === (y ?? "");
}

/** undefined: no difference found, but some part was missing from the record. */
function sameAddress(record: unknown, a: string, b: string): boolean | undefined {
  let same: boolean | undefined = true;
  for (const part of ["AddressLine1", "AddressLine2", "City", "State", "PostalCode", "Country"]) {
    const [x, y] = [valueAt(record, `${a}.Address.${part}`), valueAt(record, `${b}.Address.${part}`)];
    if (x === undefined || y === undefined) same = undefined;
    else if ((x ?? "") !== (y ?? "")) return false;
  }
  return same;
}

export interface WriteDescription {
  entity: string;
  /** Which Acumatica: a sandbox can have the same tenant name as the live site. */
  target: string;
  key?: string;
  /** The field `key` is in. The title shows it, so it is listed only if it differs. */
  keyField?: string;
  nameField?: string;
  fields: Record<string, unknown>;
  /** The record as it is now, or null when the write would create it. */
  current: Record<string, unknown> | null;
  /** The same record with sensitive values hidden, for display. */
  shown: Record<string, unknown> | null;
  sharedContacts?: SharedContacts;
}

/**
 * The question the person answers.
 *
 * Seen live: Claude drops the line breaks and shows one paragraph. So numbers,
 * punctuation and quotes must separate the parts; line breaks only help.
 */
export function describeWrite(write: WriteDescription): string {
  const { entity, target, key, keyField, nameField, fields, current, shown, sharedContacts } = write;
  const changed: string[] = [];
  const changes: string[] = [];
  const same: string[] = [];
  for (const [field, value] of flatten(fields)) {
    if (!current) {
      changes.push(`${field}: ${show(value)}`);
      continue;
    }
    const before = valueAt(current, field);
    // Compared before hiding anything: two hidden values can look the same.
    if (before !== undefined && (before ?? "") === (value ?? "")) {
      if (field !== keyField) same.push(`${field} ${show(value)}`);
      continue;
    }
    let old = valueAt(shown, field);
    // The blanks Acumatica puts in place of punctuation would show as \u{20}.
    if (isPhone(field) && typeof old === "string") old = old.replace(/ +/g, " ").trim();
    const change = `${field}: ${before === undefined ? "(current value unknown)" : show(old)} → ${show(value)}`;
    // The same number is still a change: the text is written again, perhaps differently.
    changed.push(field);
    changes.push(samePhone(field, before, value) ? `${change} (same number)` : change);
  }
  const label = key === undefined ? "" : ` ${show(key)}`;
  const name = nameField ? valueAt(shown, nameField) : undefined;
  const title = current
    ? `Change ${entity}${label}${name === undefined || name === null ? "" : `, ${show(name)}`} in Acumatica (${target})?`
    : `Create a new ${entity}${label} in Acumatica (${target})?`;
  const notes = current && sharedContacts ? sharedContactNotes(sharedContacts, changed, current) : [];

  const parts = [title];
  if (changes.length === 0) {
    parts.push("Nothing changes.");
  } else {
    // The count shows whether the list was read, or displayed, to its end.
    const count = `${changes.length} ${current ? "change" : "value"}${changes.length === 1 ? "" : "s"}:`;
    parts.push(`${count}\n${changes.map((change, i) => `${i + 1}) ${change}`).join(";\n")}.`);
  }
  if (same.length > 0) parts.push(`Stays the same: ${same.join("; ")}.`);
  if (notes.length > 0) parts.push(`Please note: ${notes.join("\n\n")}`);
  return parts.join("\n\n");
}

/** The fields whose saved value is missing from the reply or is not what was sent. */
export function unconfirmedFields(sent: Record<string, unknown>, saved: unknown): string[] {
  const text = (value: unknown) => String(value ?? "").trim();
  return flatten(sent)
    .filter(([field, value]) => {
      const now = valueAt(saved, field);
      return now === undefined || (text(now) !== text(value) && !samePhone(field, now, value));
    })
    .map(([field]) => field);
}

/**
 * A function that removes from a text every value that differs between a record
 * and its redacted copy, for error texts that quote what was sent or stored.
 */
export function hideValues(pairs: { raw: unknown; redacted: unknown }[]): (text: string) => string {
  const values = new Set<string>();
  const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const collect = (raw: unknown, redacted: unknown, field = "") => {
    if (raw !== null && typeof raw === "object") {
      for (const [key, value] of Object.entries(raw)) {
        const other = redacted !== null && typeof redacted === "object" ? (redacted as Record<string, unknown>)[key] : redacted;
        collect(value, other, key);
      }
    } else if (raw !== redacted && String(raw ?? "").trim() !== "") {
      values.add(escape(String(raw).trim()));
      // Acumatica may quote a phone number with other punctuation than was sent.
      const phone = isPhone(field) ? barePhone(raw) : "";
      if (phone !== "") values.add([...phone].map(escape).join(PHONE_PUNCTUATION));
    }
  };
  for (const { raw, redacted } of pairs) collect(raw, redacted);
  if (values.size === 0) return (text) => text;
  const pattern = new RegExp([...values].sort((a, b) => b.length - a.length).join("|"), "gi");
  return (text) => text.replace(pattern, "[REDACTED]");
}
