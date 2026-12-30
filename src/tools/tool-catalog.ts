// Copyright 2026 Hall Boys, Inc.
// SPDX-License-Identifier: Apache-2.0

import { z } from "zod";
import type { AppEnv } from "../types/acumatica";
import type { ToolClient } from "./call-tool";
import type { ApprovalChannel } from "./write-approval";
import { GETTER_TOOLS, paramsShape, runGetter } from "./getter-registry";
import { WRITER_TOOLS, writerParamsShape, runWriter } from "./writer-registry";
import { handleRunInquiry } from "./generic-inquiries";
import { handleListEntities } from "./entity-list";
import { handleDescribeEntity } from "./entity-schema";
import { handleListGenericInquiries, handleDescribeInquiry } from "./generic-inquiry-discovery";
import { handleClearCache } from "./clear-cache";
import {
  handleSearchSchema,
  handleGetSchemaEntity,
  handleListSchemaEntities,
} from "./schema-discovery";
import { handleSearchDocs, handleGetDocSection } from "./docs-tools";
import { handleExplainGiXml } from "./gi-explain";
import { annotationsFor, type ToolAnnotations } from "./tool-annotations";
import { indexExists, INDEX_KEYS } from "../lib/index-store";

/**
 * Every MCP tool this server offers, as data.
 *
 * Nothing here depends on an MCP SDK or on the Durable Object, so each way of
 * serving the tools needs only a short loop that registers `availableTools()`
 * and runs calls through `executeTool()` (./call-tool.ts).
 *
 * Adding a tool: a single-record lookup is one entry in GETTER_TOOLS, a write
 * tool is one entry in WRITER_TOOLS, anything else is one `defineTool()` below.
 * Annotations are attached to every entry here, so a tool cannot ship without
 * them (Microsoft 365 Copilot silently withholds unannotated tools).
 */

/** What a tool may use while it runs. */
export interface ToolContext {
  env: AppEnv;
  /** Acumatica username of the caller. */
  username: string;
  /** Add an entry (e.g. write_mutation) to this call's durable audit record. */
  audit: (entry: Record<string, unknown>) => void;
  /** The calling client, for the audit record. */
  client: ToolClient;
  /** Present only when this client can ask a person to approve a write. */
  approval?: ApprovalChannel;
}

export interface ToolDefinition {
  name: string;
  description: string;
  /** Zod shape of the arguments. */
  inputSchema: z.ZodRawShape;
  annotations: ToolAnnotations;
  /** True for tools that write to Acumatica; hidden while writes are off. */
  isWriter: boolean;
  /** Offer the tool only when this offline index has been uploaded. */
  requiresIndex?: "schema" | "docs";
  /**
   * The docs tools set this: their payload is vendor documentation, not
   * business data, and the payroll/1099/AP guides legitimately discuss fields
   * NAMED "SSN" etc. — pattern redaction would mangle the prose. Never set it
   * on a tool that can return tenant records.
   */
  skipRedaction?: boolean;
  /** What to log as the call's parameters. Defaults to the arguments. */
  auditParams?: (args: Record<string, unknown>) => Record<string, unknown>;
  run: (args: Record<string, unknown>, ctx: ToolContext) => Promise<unknown>;
}

type ToolSpec = Omit<ToolDefinition, "annotations" | "isWriter">;

/** Type-checks `run` and `auditParams` against the tool's own input schema. */
function defineTool<S extends z.ZodRawShape>(
  spec: Omit<ToolSpec, "inputSchema" | "run" | "auditParams"> & {
    inputSchema: S;
    run: (args: z.infer<z.ZodObject<S>>, ctx: ToolContext) => Promise<unknown>;
    auditParams?: (args: z.infer<z.ZodObject<S>>) => Record<string, unknown>;
  }
): ToolSpec {
  // Safe: the MCP SDK validates arguments against `inputSchema` before run().
  return {
    ...spec,
    run: spec.run as ToolSpec["run"],
    auditParams: spec.auditParams as ToolSpec["auditParams"],
  };
}

const getterTools: ToolSpec[] = GETTER_TOOLS.map((spec) =>
  defineTool({
    name: spec.name,
    description: spec.description,
    inputSchema: paramsShape(spec.params),
    run: (args, { env, username }) => runGetter(spec, env, username, args),
  })
);

const writerTools: ToolSpec[] = WRITER_TOOLS.map((spec) =>
  defineTool({
    name: spec.name,
    description: spec.description,
    inputSchema: writerParamsShape(spec),
    // `audit` puts the write_mutation entry in the durable trail; logMutation()'s
    // console.log alone only reaches `wrangler tail`.
    run: (args, context) => runWriter(spec, args.payload ?? "", context),
    // The write_mutation entry has the values, redacted by field name. The raw
    // JSON text here could not be.
    auditParams: ({ payload }) => ({ payloadLength: payload?.length ?? 0 }),
  })
);

/** Tools that do more than a plain GET or a registry-driven write. */
const otherTools: ToolSpec[] = [
  // ── Utility / discovery ─────────────────────────────────────────
  defineTool({
    name: "acumatica_run_inquiry",
    description:
      "Execute a Generic Inquiry (GI) exposed via OData in Acumatica and return filtered results. Use this for custom reports and cross-entity queries. Use acumatica_list_generic_inquiries to discover GI names and acumatica_describe_inquiry to get field schema before calling this tool. Some GIs take PARAMETERS (acumatica_list_generic_inquiries and acumatica_describe_inquiry show them): such a GI must be called with the `parameters` argument, and is refused without it.",
    inputSchema: {
      inquiryName: z
        .string()
        .describe("Generic Inquiry name as configured in Acumatica (e.g., 'ProjectBudgetSummary'). Names are arbitrary identifiers chosen when the GI was created — use acumatica_list_generic_inquiries to discover available names."),
      filterExpression: z
        .string()
        .optional()
        .describe("OData v4 $filter expression. Generic Inquiries use a DIFFERENT dialect from acumatica_list_entities (which is OData v3) — do NOT carry filter syntax between the two tools. Partial match: contains(Field,'needle') — field FIRST. substringof() does NOT exist here and fails with 'unknown function'. startswith(Field,'prefix') and endswith(Field,'suffix') work in both. tolower(Field)/toupper(Field) ARE supported here (unlike acumatica_list_entities). These functions can be combined with other conditions using and/or; a true/false column needs an explicit comparison (IsActive eq true, not just IsActive). Dates are bare ISO-8601 instants with no prefix or quotes: \"CreatedOn gt 2024-01-01T00:00:00Z\" — the v3 form datetimeoffset'2024-01-01' is rejected. Numbers unquoted, strings single-quoted. Property names are the inquiry's RESULT-COLUMN CAPTIONS, which often differ from the underlying entity's field names, and are case-sensitive — call acumatica_describe_inquiry first if unsure. CALCULATED columns (marked 'calculated: true' by acumatica_describe_inquiry) cannot be filtered — Acumatica fails such filters with an empty response, so this tool refuses them up front; filter on stored columns (keys, dates, statuses, codes) and apply conditions on calculated columns to the returned rows yourself."),
      topN: z
        .coerce.number()
        .int()
        .min(1)
        .max(1000)
        .default(100)
        .describe("Maximum number of rows to return (default 100, max 1000). Do NOT paginate or make multiple calls to retrieve all records. If results are truncated, ask the user to narrow their query with filterExpression instead."),
      selectFields: z
        .string()
        .optional()
        .describe("Comma-separated field names to return (e.g., 'CustomerID,Balance')"),
      parameters: z
        .string()
        .optional()
        .describe("For a GI that takes parameters ONLY: a JSON object keyed by the parameter names acumatica_describe_inquiry reports, e.g. {\"Warehouse\":\"WHOLESALE\",\"StartDate\":\"2026-10-01\"}. Required parameters must have a value — ask the user rather than guess. Dates are YYYY-MM-DD (also accepted for date-time parameters; a full date-time needs an offset, e.g. 2026-10-01T00:00:00Z); booleans true/false. An optional parameter left out takes the inquiry's own default value (for example a default date range), which can narrow the results — the response lists which defaults applied; tell the user. Pass {} to run with every optional parameter at its default. Unknown names are refused. Omit this argument for GIs without parameters. Parameters are applied before filterExpression, which still works on top."),
    },
    run: async ({ inquiryName, filterExpression, topN, selectFields, parameters }, { env, username }) =>
      handleRunInquiry(env, username, { inquiryName, filterExpression, topN, selectFields, parameters }),
  }),
  defineTool({
    name: "acumatica_list_entities",
    description:
      "List or search any Acumatica entity in the contract-based Default endpoint with filtering, sorting, and field selection. Use this to find records matching criteria (e.g., open invoices over $10,000, customers in a state, stock items below reorder point) or to look up an ID by name when calling an acumatica_get_* tool. IMPORTANT: Always pass filterExpression to scope queries — never retrieve all records from large entities (JournalTransaction, Invoice, Bill, Payment, etc.). Do NOT paginate by making multiple calls to fetch all data — if the response is truncated, ask the user to narrow their filter. Auth/role metadata entities (User, UserRole, Role) are intentionally blocked and will return an error. To discover available entity names, use the entityName from any acumatica_get_* tool, or call acumatica_describe_entity to verify a candidate name. NOTE: some complex document entities (PurchaseOrder, PhysicalInventoryCount, Shipment) cannot be server-side $filtered except by their key field — a broad/non-key filter (including substringof) either errors with a CannotOptimizeException or silently returns an empty set even when matching records exist. On these, filter by the key field for a single record (e.g. OrderNbr/ShipmentNbr eq '<value>' with topN=1), and use a Generic Inquiry (acumatica_run_inquiry) for any broad search.",
    inputSchema: {
      entityName: z
        .string()
        .describe("Acumatica entity name (e.g., 'Customer', 'Invoice', 'SalesOrder', 'StockItem'). Bare entity name only — do not include a 'Default/' path prefix."),
      filterExpression: z
        .string()
        .optional()
        .describe("OData v3 $filter expression (e.g., \"Status eq 'Open' and Amount gt 10000\", \"CustomerClass eq 'LOCAL'\", \"Date gt datetimeoffset'2026-01-01'\"). For partial match use the BARE boolean function — substringof('needle', Field) (needle comes first), startswith(Field,'prefix'), or endswith(Field,'suffix'). For IDs and codes use substringof() instead of endswith(): Acumatica pads many of them with trailing spaces, which endswith() does not match. Do NOT append `eq true`: write substringof('needle', Field), NOT substringof('needle', Field) eq true — Acumatica's parser silently returns an empty result set for the `eq true` form. Do NOT use contains() (v4 syntax) or wrap fields in toupper()/tolower() — Acumatica does not support these and returns a 500. Substring matching is case-insensitive, so pass the needle in any casing."),
      topN: z
        .coerce.number()
        .int()
        .min(1)
        .max(1000)
        .default(100)
        .describe("Maximum number of rows to return (default 100, max 1000). Do NOT paginate or make multiple calls to retrieve all records. If results are truncated, ask the user to narrow their query with filterExpression instead."),
      selectFields: z
        .string()
        .optional()
        .describe("Comma-separated field names to return (e.g., 'CustomerID,CustomerName,Status'). Some entities reject $select on certain fields and 500; the tool auto-retries without $select and returns a warning if that happens."),
      orderBy: z
        .string()
        .optional()
        .describe("OData $orderby expression (e.g., 'Amount desc', 'Date asc', 'CustomerName asc')"),
      expand: z
        .string()
        .optional()
        .describe("Comma-separated sub-entities to include (e.g., 'Details', 'MainContact,BillingContact'). Single-level only — nested paths like 'Details/Tax' or 'MainContact/UserInfo' are rejected. To pull deeper detail, call the matching acumatica_get_* tool on the related record."),
    },
    run: async ({ entityName, filterExpression, topN, selectFields, orderBy, expand }, { env, username }) =>
      handleListEntities(env, username, { entityName, filterExpression, topN, selectFields, orderBy, expand }),
  }),
  defineTool({
    name: "acumatica_describe_entity",
    description:
      "Describe the fields and structure of any Acumatica entity. Call this before acumatica_list_entities to discover available field names, types, and sub-entities for filtering, sorting, and selection. Schemas are cached for 24 hours — if an Acumatica administrator just added a custom field or modified the entity, call acumatica_clear_cache (target='schema:EntityName') first.",
    inputSchema: {
      entityName: z
        .string()
        .describe("Acumatica entity name (e.g., 'Customer', 'Invoice', 'SalesOrder', 'StockItem')"),
    },
    run: async ({ entityName }, { env, username }) =>
      handleDescribeEntity(env, username, { entityName }),
  }),
  defineTool({
    name: "acumatica_list_generic_inquiries",
    description:
      "List all Generic Inquiries (GIs) exposed via OData in Acumatica. Returns inquiry names, and for GIs that take parameters, the parameter names (required ones marked). Use this to discover available GI names before calling acumatica_run_inquiry or acumatica_describe_inquiry.",
    inputSchema: {
      titleFilter: z
        .string()
        .optional()
        .describe("Optional partial name match to narrow results (case-insensitive contains)."),
      topN: z
        .coerce.number()
        .int()
        .min(1)
        .max(1000)
        .default(200)
        .describe("Maximum number of GIs to return (default 200, max 1000)"),
    },
    run: async ({ titleFilter, topN }, { env, username }) =>
      handleListGenericInquiries(env, username, { titleFilter, topN }),
  }),
  defineTool({
    name: "acumatica_describe_inquiry",
    description:
      "Returns the field schema for a Generic Inquiry (GI) exposed via OData. Field names and types are inferred from a single live sample row — types may be approximate (e.g. a column that is null in the sample reports as 'unknown'), and a GI that returns no rows yields an empty field list. Curated GIs return authoritative names/types instead, and mark calculated (expression) columns with 'calculated: true' — those columns CANNOT be used in a run_inquiry filterExpression. Use this before calling acumatica_run_inquiry to know which fields are available for filtering and selection. For a GI that takes parameters, also returns each parameter's name, type, whether it is required, and its default value — call this before running such a GI. For authoritative entity schemas (not GIs), use acumatica_describe_entity instead.",
    inputSchema: {
      inquiryName: z
        .string()
        .describe("Generic Inquiry name as configured in Acumatica (e.g., 'ProjectBudgetSummary'). Use acumatica_list_generic_inquiries to discover names."),
    },
    run: async ({ inquiryName }, { env, username }) =>
      handleDescribeInquiry(env, username, { inquiryName }),
  }),
  defineTool({
    name: "acumatica_clear_cache",
    description:
      "Clear cached metadata (entity schemas, GI lists, GI field schemas). Use when an Acumatica administrator has changed customizations and cached schema data is stale. With no arguments, clears all cached metadata.",
    inputSchema: {
      target: z
        .string()
        .optional()
        .describe(
          "What to clear. Accepted values:\n" +
            "  - omitted        → clear everything\n" +
            "  - 'schemas'      → clear all entity schemas (bulk)\n" +
            "  - 'gi'           → clear the GI list + OData $metadata + GI tool registry + all per-GI inferred field schemas (bulk)\n" +
            "  - 'schema:<EntityName>'    → clear one entity schema (e.g. 'schema:Customer')\n" +
            "  - 'gi_schema:<InquiryName>' → clear one GI's inferred field schema (e.g. 'gi_schema:ProjectBudgetSummary')\n" +
            "Other strings are rejected. Note 'schemas' (plural, bulk) vs 'schema:Foo' (singular, specific)."
        ),
    },
    run: async ({ target }, { env }) =>
      handleClearCache(env, target),
  }),

  // ── Schema knowledge ──────────────────────────────────────────
  // Offline catalog/search over the index built from swagger.json
  // (scripts/build-schema-index.mjs → INDEX_STORE R2). No tenant round-trip.
  defineTool({
    name: "acumatica_search_schema",
    description:
      "Search the Acumatica entity catalog (contract/OData API schema) by name/keyword and/or find which entities contain a given field. Use this to discover the right entity and its shape when building integrations or queries — it answers offline from your instance's API schema, with no record query. For authoritative live per-entity detail (including custom fields), follow up with acumatica_describe_entity.",
    requiresIndex: "schema",
    inputSchema: {
      query: z
        .string()
        .optional()
        .describe("Entity name or keyword (e.g. 'tax', 'salesorder', 'inventory'). Matches entity names and module tags."),
      field: z
        .string()
        .optional()
        .describe("A field name to locate (e.g. 'CustomerID', 'TaxZoneID'). Returns entities containing a matching field. Partial matches allowed."),
      topN: z
        .coerce.number()
        .int()
        .min(1)
        .max(500)
        .default(25)
        .describe("Maximum number of matching entities to return (default 25)."),
    },
    run: async ({ query, field, topN }, { env }) =>
      handleSearchSchema(env, { query, field, topN }),
  }),
  defineTool({
    name: "acumatica_get_schema_entity",
    description:
      "Return the full schema for one Acumatica entity from the offline catalog: fields (name + type), available actions, and expandable sub-entities ($expand targets). Fast and tenant-free — use it to learn an entity's shape before calling acumatica_list_entities or an acumatica_get_* tool. Use acumatica_describe_entity instead when you need the authoritative live schema (e.g. to confirm a just-added custom field).",
    requiresIndex: "schema",
    inputSchema: {
      entityName: z
        .string()
        .describe("Entity name (e.g. 'SalesOrder', 'Customer', 'StockItem'). Use acumatica_search_schema to find the exact name."),
    },
    run: async ({ entityName }, { env }) =>
      handleGetSchemaEntity(env, { entityName }),
  }),
  defineTool({
    name: "acumatica_list_schema_entities",
    description:
      "List the Acumatica entity catalog from the offline schema index, optionally filtered by a name/module prefix. Use this to browse what entities exist. Returns names + field counts; call acumatica_get_schema_entity for detail.",
    requiresIndex: "schema",
    inputSchema: {
      namespace: z
        .string()
        .optional()
        .describe("Optional name/module prefix to filter by (e.g. 'Sales', 'Project', 'Inventory'). Omit to list everything."),
      topN: z
        .coerce.number()
        .int()
        .min(1)
        .max(500)
        .default(200)
        .describe("Maximum number of entities to return (default 200)."),
    },
    run: async ({ namespace, topN }, { env }) =>
      handleListSchemaEntities(env, { namespace, topN }),
  }),

  // ── Documentation knowledge ───────────────────────────────────
  // Offline search + retrieval over the official Acumatica documentation set
  // (scripts/build-docs-index.mjs → INDEX_STORE R2). Licensed material the
  // operator downloads with their own portal login; it is served only to this
  // server's authenticated users.
  defineTool({
    name: "acumatica_search_docs",
    description:
      "Search the official Acumatica documentation (user guides, form/screen reference, release notes) for this instance's release. Use this for 'how do I...' / 'what does this screen or field do' / 'what changed in this release' questions — it answers from the vendor's official docs with no tenant data access. IMPORTANT: search matches SECTION HEADINGS and Form IDs, not body text — query with feature/section terminology (e.g. 'expense reclassification', 'release AP retainage'), not full sentences. For questions about a specific screen, pass its Form ID (e.g. formId='AP301000') — or just call acumatica_get_doc_section with the Form ID directly. Follow up with acumatica_get_doc_section to read a result's text.",
    requiresIndex: "docs",
    skipRedaction: true,
    inputSchema: {
      query: z
        .string()
        .optional()
        .describe("Feature/section keywords as the documentation would title them (e.g. 'dunning letters', 'physical inventory count'). Not full questions — headings are matched, not body text."),
      formId: z
        .string()
        .optional()
        .describe("A screen's Form ID (two letters + six characters, usually digits, e.g. 'AP301000', 'PMGI3055') to find that screen's reference sections."),
      guide: z
        .string()
        .optional()
        .describe("Optional guide filter by name (e.g. 'projects', 'form-reference', 'release-notes'). Omit to search all guides."),
      topN: z
        .coerce.number()
        .int()
        .min(1)
        .max(100)
        .default(20)
        .describe("Maximum number of matching sections to return (default 20)."),
    },
    run: async ({ query, formId, guide, topN }, { env }) =>
      handleSearchDocs(env, { query, formId, guide, topN }),
  }),
  defineTool({
    name: "acumatica_get_doc_section",
    description:
      "Read a section of the official Acumatica documentation. Pass either a chunkId from acumatica_search_docs (e.g. 'projects:214') to get that section's text plus prev/next neighbors for browsing, or a Form ID (e.g. 'AP301000') to get the screen's reference documentation (purpose, toolbar commands, tabs and fields) — large screens return the first sections plus a list of the remaining ones to fetch individually. Content is the vendor's official documentation for this instance's release; it contains no tenant data.",
    requiresIndex: "docs",
    skipRedaction: true,
    inputSchema: {
      ref: z
        .string()
        .describe("A chunkId ('{guide}:{number}') from acumatica_search_docs, or a Form ID like 'AP301000'."),
    },
    run: async ({ ref }, { env }) =>
      handleGetDocSection(env, { ref }),
  }),

  // Stateless GI XML explainer — no index, no tenant call, always available.
  defineTool({
    name: "acumatica_explain_gi_xml",
    description:
      "Summarize the structure of a Generic Inquiry definition XML (as exported from the GI editor, SM208000): tables joined, relations, parameters, filters, grouping/sorting, and output columns. Paste the GI XML to understand an existing inquiry's design. This is a reading aid that parses the pasted XML — it does not query Acumatica or validate the GI.",
    auditParams: ({ xml }) => ({ xmlLength: xml?.length ?? 0 }),
    inputSchema: {
      xml: z
        .string()
        .describe("The Generic Inquiry definition XML to summarize (paste the full export)."),
    },
    run: async ({ xml }) =>
      handleExplainGiXml({ xml }),
  }),
];

const writerNames: ReadonlySet<string> = new Set(writerTools.map((t) => t.name));

/** All tools, in the order clients see them. */
export const TOOLS: readonly ToolDefinition[] = [...getterTools, ...writerTools, ...otherTools].map(
  (spec) => ({
    ...spec,
    annotations: annotationsFor(spec.name, writerNames),
    isWriter: writerNames.has(spec.name),
  })
);

/**
 * The tools this deployment can offer: index-backed tools are left out when
 * their index was never uploaded, so clients are not shown tools that would
 * only return an error. Writers are included; the caller decides whether to
 * show them (see writesEnabled()), and runWriter() checks again on every call.
 */
export async function availableTools(env: AppEnv): Promise<ToolDefinition[]> {
  const [schema, docs] = await Promise.all([
    indexExists(env, INDEX_KEYS.schema),
    indexExists(env, INDEX_KEYS.docs),
  ]);
  const present = { schema, docs };
  return TOOLS.filter((tool) => !tool.requiresIndex || present[tool.requiresIndex]);
}
