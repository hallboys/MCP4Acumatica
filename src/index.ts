// Copyright 2026 Hall Boys, Inc.
// SPDX-License-Identifier: Apache-2.0

import { OAuthProvider, getOAuthApi } from "@cloudflare/workers-oauth-provider";
import { McpAgent } from "agents/mcp";
import { McpServer, type RegisteredTool } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Env, AppEnv, AuthProps } from "./types/acumatica";
import { GETTER_TOOLS, paramsShape, runGetter } from "./tools/getter-registry";
import { WRITER_TOOLS, writerParamsShape, runWriter } from "./tools/writer-registry";
import { handleRunInquiry } from "./tools/generic-inquiries";
import { handleListEntities } from "./tools/entity-list";
import { handleDescribeEntity } from "./tools/entity-schema";
import { handleListGenericInquiries, handleDescribeInquiry } from "./tools/generic-inquiry-discovery";
import { handleClearCache } from "./tools/clear-cache";
import {
  handleSearchSchema,
  handleGetSchemaEntity,
  handleListSchemaEntities,
} from "./tools/schema-discovery";
import { handleExplainGiXml } from "./tools/gi-explain";
import { annotationsFor, writesEnabled } from "./tools/tool-annotations";
import { handleSearchDocs, handleGetDocSection } from "./tools/docs-tools";
import { indexExists, INDEX_KEYS } from "./lib/index-store";
import { AcumaticaApiError } from "./lib/acumatica-client";
import { RateLimitError, rateLimitEnvelope } from "./lib/rate-limiter";
import { redactFields, redactParamsForLog } from "./lib/redact";
import { logRedaction, logError, logRateLimit, writeLogsToR2 } from "./lib/logger";
import { deliverAuditEntries } from "./lib/audit-delivery";
import { getConfig, resolveRateLimits } from "./lib/config";
import { CloudflareKVStore } from "./platform/cloudflare-kv-store";
import { CloudflareR2BlobStore } from "./platform/cloudflare-r2-blob-store";
import { DOTokenProvider } from "./platform/do-token-provider";
import { AcumaticaAuthHandler } from "./auth/acumatica-auth-handler";
import { ReauthRequiredError } from "./auth/acumatica-oauth";
import { pickAcumaticaTargetEnv } from "./lib/acumatica-target";

// Re-exported so the Cloudflare runtime can find the DO classes named in
// wrangler.jsonc's durable_objects bindings / migrations.
export { TokenManager } from "./token-manager";
export { AuditLog } from "./audit-log";

export class AcumaticaMcpServer extends McpAgent<Env, Record<string, unknown>, AuthProps> {
  server = new McpServer({
    name: "mcp4acumatica",
    version: "0.59.0",
  });

  // agents 0.21.0 types `props` as optional (`props?: Props`), but on this
  // server every /mcp request passes OAuthProvider bearer validation first,
  // which injects the auth props before the DO ever runs a tool. Re-narrow
  // to the 0.0.98-era non-optional type; `declare` emits no field, so the
  // base class keeps ownership of the actual value.
  declare props: AuthProps;

  private redactPatterns?: string;
  private redactSkip?: string;
  // Constructed in init(); never mutate `this.env` (which the CF runtime
  // hands us) because that object is shared across the isolate.
  private appEnv!: AppEnv;

  // ── Session log buffer (fallback) ──────────────────────────────
  // Audit entries normally go to the per-user AuditLog object (see
  // bufferLogs). This buffer takes over when that object is not configured
  // or cannot be reached, and still drains entries saved by older versions.
  //
  // Buffer entries and flush to R2 when the buffer hits a size
  // threshold OR a scheduled flush fires. The buffer is persisted to
  // `ctx.storage` on every append, so eviction between the tool call
  // and the scheduled flush can't drop the batch — the schedule runs
  // on a fresh DO instance with empty memory and hydrates the buffer
  // from storage before flushing.
  //
  // Scheduling goes through the Agent `schedule()` API, NOT a raw
  // `ctx.storage.setAlarm()` + `alarm()` override: since agents 0.21.0
  // the base Agent owns the DO's single alarm slot (its scheduler
  // re-arms and even deletes the alarm as it sees fit), so a raw
  // setAlarm would be silently cancelled and an alarm() override would
  // shadow the base dispatcher.
  /**
   * Every tool registered in init(), by name, so annotations and the
   * writes-disabled visibility rule can be applied in one place
   * (see applyToolPolicy / src/tools/tool-annotations.ts).
   */
  private registeredTools = new Map<string, RegisteredTool>();

  /** Thin wrapper over server.tool() that records the RegisteredTool by name. */
  private tool: McpServer["tool"] = ((...args: unknown[]) => {
    const registered = (this.server.tool as (...a: unknown[]) => RegisteredTool)(...args);
    this.registeredTools.set(args[0] as string, registered);
    return registered;
  }) as McpServer["tool"];

  private logBuffer: Record<string, unknown>[] = [];
  private bufferHydrated = false;
  private flushScheduled = false;
  private flushing = false;
  private static readonly LOG_FLUSH_THRESHOLD = 25;  // entries
  private static readonly LOG_FLUSH_DELAY_MS = 15_000;
  private static readonly LOG_RETRY_DELAY_MS = 30_000;
  private static readonly LOG_BUFFER_KEY = "log_buffer";

  async init() {
    // Build the platform-agnostic AppEnv from the Cloudflare bindings.
    // We construct a fresh object rather than mutating `this.env`; the CF
    // runtime may share that env reference across requests in the same
    // isolate, so hot-patching a `store` field onto it would be a
    // cross-request side effect masquerading as instance state.
    this.appEnv = {
      // The host/tenant guard's variables, copied as a set so none can be
      // dropped here (a missing ACUMATICA_PRODUCTION_HOST would turn the
      // guard off for every tool call). The explicit fields below win.
      ...pickAcumaticaTargetEnv(this.env),
      ACUMATICA_URL: this.env.ACUMATICA_URL,
      ACUMATICA_TENANT: this.env.ACUMATICA_TENANT,
      ACUMATICA_ENDPOINT_VERSION: this.env.ACUMATICA_ENDPOINT_VERSION,
      ACUMATICA_ENDPOINT_NAME: this.env.ACUMATICA_ENDPOINT_NAME,
      ACUMATICA_MAX_RECORDS: this.env.ACUMATICA_MAX_RECORDS,
      ACUMATICA_CLIENT_ID: this.env.ACUMATICA_CLIENT_ID,
      ACUMATICA_CLIENT_SECRET: this.env.ACUMATICA_CLIENT_SECRET,
      COOKIE_ENCRYPTION_KEY: this.env.COOKIE_ENCRYPTION_KEY,
      ACUMATICA_WRITES_ENABLED: this.env.ACUMATICA_WRITES_ENABLED,
      REDACT_PATTERNS: this.env.REDACT_PATTERNS,
      REDACT_SKIP: this.env.REDACT_SKIP,
      ACUMATICA_MAX_CONCURRENT: this.env.ACUMATICA_MAX_CONCURRENT,
      ACUMATICA_MAX_PER_MINUTE: this.env.ACUMATICA_MAX_PER_MINUTE,
      ACUMATICA_RATE_LIMIT_QUEUE_WAIT_MS: this.env.ACUMATICA_RATE_LIMIT_QUEUE_WAIT_MS,
      ACUMATICA_GI_COUNT: this.env.ACUMATICA_GI_COUNT,
      ACUMATICA_GI_PARAMETERS: this.env.ACUMATICA_GI_PARAMETERS,
      store: new CloudflareKVStore(this.env.TOKEN_STORE),
      tokenProvider: new DOTokenProvider(this.env.TOKEN_MANAGER),
      indexStore: this.env.INDEX_STORE ? new CloudflareR2BlobStore(this.env.INDEX_STORE) : undefined,
    };

    // Read runtime config from KV with env var fallback
    this.redactPatterns = await getConfig(this.appEnv.store, "redact_patterns", this.appEnv.REDACT_PATTERNS);
    this.redactSkip = await getConfig(this.appEnv.store, "redact_skip", this.appEnv.REDACT_SKIP);

    // Resolve rate limits once here rather than per Acumatica call — the
    // alternative is three KV reads on every outbound request. Same
    // "applies on the next DO instance" semantics as the other settings.
    this.appEnv.rateLimits = await resolveRateLimits(this.appEnv.store, this.appEnv);

    // Register the 38 per-entity getter tools from the registry.
    // Each entry describes a path shape + optional $expand; the shared
    // `runGetter` handler does the actual work. Adding a new single-record
    // lookup = one entry in GETTER_TOOLS — no per-tool handler file or
    // per-tool `server.tool(...)` boilerplate.
    for (const spec of GETTER_TOOLS) {
      this.tool(
        spec.name,
        spec.description,
        paramsShape(spec.params),
        async (args: Record<string, string | undefined>) => {
          return this.callTool(
            () => runGetter(spec, this.appEnv, this.props.acumaticaUsername, args),
            spec.name,
            args
          );
        }
      );
    }

    // ── Write tools ───────────────────────────────────────────
    // Registry-driven, parallel to the getter loop. Each spec defines an
    // entity, an allowed-field list, and optional $expand. The shared
    // `runWriter` handler validates the payload, enforces the kill-switch,
    // performs the dry-run gate, and calls client.put(). Adding a new write
    // entity = one entry in WRITER_TOOLS — no per-tool handler file needed.
    for (const spec of WRITER_TOOLS) {
      this.tool(
        spec.name,
        spec.description,
        writerParamsShape(spec),
        async (args: Record<string, string | undefined>) => {
          // Collect the write_mutation audit entry so callTool persists it to
          // R2 alongside tool_invocation — logMutation()'s console.log alone
          // only reaches `wrangler tail`, not the durable trail / admin console.
          const mutationEntries: Record<string, unknown>[] = [];
          return this.callTool(
            () => runWriter(
              spec,
              this.appEnv,
              this.props.acumaticaUsername,
              { payload: args.payload ?? "", confirm: args.confirm },
              (entry) => mutationEntries.push(entry),
            ),
            spec.name,
            args,
            mutationEntries,
          );
        }
      );
    }

    // ── Utility / discovery tools ─────────────────────────────
    // These do more than a plain GET (cache, pagination envelope,
    // OData $metadata parse, cache invalidation), so they stay as
    // dedicated handlers.

    this.tool(
      "acumatica_run_inquiry",
      "Execute a Generic Inquiry (GI) exposed via OData in Acumatica and return filtered results. Use this for custom reports and cross-entity queries. Use acumatica_list_generic_inquiries to discover GI names and acumatica_describe_inquiry to get field schema before calling this tool. Some GIs take PARAMETERS (acumatica_list_generic_inquiries and acumatica_describe_inquiry show them): such a GI must be called with the `parameters` argument, and is refused without it.",
      {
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
      async ({ inquiryName, filterExpression, topN, selectFields, parameters }) => {
        return this.callTool(
          () => handleRunInquiry(this.appEnv, this.props.acumaticaUsername, { inquiryName, filterExpression, topN, selectFields, parameters }),
          "acumatica_run_inquiry",
          { inquiryName, filterExpression, topN, selectFields, parameters }
        );
      }
    );

    this.tool(
      "acumatica_list_entities",
      "List or search any Acumatica entity in the contract-based Default endpoint with filtering, sorting, and field selection. Use this to find records matching criteria (e.g., open invoices over $10,000, customers in a state, stock items below reorder point) or to look up an ID by name when calling an acumatica_get_* tool. IMPORTANT: Always pass filterExpression to scope queries — never retrieve all records from large entities (JournalTransaction, Invoice, Bill, Payment, etc.). Do NOT paginate by making multiple calls to fetch all data — if the response is truncated, ask the user to narrow their filter. Auth/role metadata entities (User, UserRole, Role) are intentionally blocked and will return an error. To discover available entity names, use the entityName from any acumatica_get_* tool, or call acumatica_describe_entity to verify a candidate name. NOTE: some complex document entities (PurchaseOrder, PhysicalInventoryCount, Shipment) cannot be server-side $filtered except by their key field — a broad/non-key filter (including substringof) either errors with a CannotOptimizeException or silently returns an empty set even when matching records exist. On these, filter by the key field for a single record (e.g. OrderNbr/ShipmentNbr eq '<value>' with topN=1), and use a Generic Inquiry (acumatica_run_inquiry) for any broad search.",
      {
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
      async ({ entityName, filterExpression, topN, selectFields, orderBy, expand }) => {
        return this.callTool(
          () => handleListEntities(this.appEnv, this.props.acumaticaUsername, { entityName, filterExpression, topN, selectFields, orderBy, expand }),
          "acumatica_list_entities",
          { entityName, filterExpression, topN, selectFields, orderBy, expand }
        );
      }
    );

    this.tool(
      "acumatica_describe_entity",
      "Describe the fields and structure of any Acumatica entity. Call this before acumatica_list_entities to discover available field names, types, and sub-entities for filtering, sorting, and selection. Schemas are cached for 24 hours — if an Acumatica administrator just added a custom field or modified the entity, call acumatica_clear_cache (target='schema:EntityName') first.",
      {
        entityName: z
          .string()
          .describe("Acumatica entity name (e.g., 'Customer', 'Invoice', 'SalesOrder', 'StockItem')"),
      },
      async ({ entityName }) => {
        return this.callTool(
          () => handleDescribeEntity(this.appEnv, this.props.acumaticaUsername, { entityName }),
          "acumatica_describe_entity",
          { entityName }
        );
      }
    );

    this.tool(
      "acumatica_list_generic_inquiries",
      "List all Generic Inquiries (GIs) exposed via OData in Acumatica. Returns inquiry names, and for GIs that take parameters, the parameter names (required ones marked). Use this to discover available GI names before calling acumatica_run_inquiry or acumatica_describe_inquiry.",
      {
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
      async ({ titleFilter, topN }) => {
        return this.callTool(
          () => handleListGenericInquiries(this.appEnv, this.props.acumaticaUsername, { titleFilter, topN }),
          "acumatica_list_generic_inquiries",
          { titleFilter, topN }
        );
      }
    );

    this.tool(
      "acumatica_describe_inquiry",
      "Returns the field schema for a Generic Inquiry (GI) exposed via OData. Field names and types are inferred from a single live sample row — types may be approximate (e.g. a column that is null in the sample reports as 'unknown'), and a GI that returns no rows yields an empty field list. Curated GIs return authoritative names/types instead, and mark calculated (expression) columns with 'calculated: true' — those columns CANNOT be used in a run_inquiry filterExpression. Use this before calling acumatica_run_inquiry to know which fields are available for filtering and selection. For a GI that takes parameters, also returns each parameter's name, type, whether it is required, and its default value — call this before running such a GI. For authoritative entity schemas (not GIs), use acumatica_describe_entity instead.",
      {
        inquiryName: z
          .string()
          .describe("Generic Inquiry name as configured in Acumatica (e.g., 'ProjectBudgetSummary'). Use acumatica_list_generic_inquiries to discover names."),
      },
      async ({ inquiryName }) => {
        return this.callTool(
          () => handleDescribeInquiry(this.appEnv, this.props.acumaticaUsername, { inquiryName }),
          "acumatica_describe_inquiry",
          { inquiryName }
        );
      }
    );

    this.tool(
      "acumatica_clear_cache",
      "Clear cached metadata (entity schemas, GI lists, GI field schemas). Use when an Acumatica administrator has changed customizations and cached schema data is stale. With no arguments, clears all cached metadata.",
      {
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
      async ({ target }) => {
        return this.callTool(
          () => handleClearCache(this.appEnv, target),
          "acumatica_clear_cache",
          { target }
        );
      }
    );

    // ── Schema-knowledge tools ────────────────────────────────
    // Offline catalog/search over the schema index built from swagger.json
    // (scripts/build-schema-index.mjs → INDEX_STORE R2). No tenant round-trip.
    // Registered only when the schema index is present, so a deploy without a
    // built index simply doesn't advertise tools that would error.
    if (await indexExists(this.appEnv, INDEX_KEYS.schema)) {
      this.tool(
        "acumatica_search_schema",
        "Search the Acumatica entity catalog (contract/OData API schema) by name/keyword and/or find which entities contain a given field. Use this to discover the right entity and its shape when building integrations or queries — it answers offline from your instance's API schema, with no record query. For authoritative live per-entity detail (including custom fields), follow up with acumatica_describe_entity.",
        {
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
        async ({ query, field, topN }) => {
          return this.callTool(
            () => handleSearchSchema(this.appEnv, { query, field, topN }),
            "acumatica_search_schema",
            { query, field, topN }
          );
        }
      );

      this.tool(
        "acumatica_get_schema_entity",
        "Return the full schema for one Acumatica entity from the offline catalog: fields (name + type), available actions, and expandable sub-entities ($expand targets). Fast and tenant-free — use it to learn an entity's shape before calling acumatica_list_entities or an acumatica_get_* tool. Use acumatica_describe_entity instead when you need the authoritative live schema (e.g. to confirm a just-added custom field).",
        {
          entityName: z
            .string()
            .describe("Entity name (e.g. 'SalesOrder', 'Customer', 'StockItem'). Use acumatica_search_schema to find the exact name."),
        },
        async ({ entityName }) => {
          return this.callTool(
            () => handleGetSchemaEntity(this.appEnv, { entityName }),
            "acumatica_get_schema_entity",
            { entityName }
          );
        }
      );

      this.tool(
        "acumatica_list_schema_entities",
        "List the Acumatica entity catalog from the offline schema index, optionally filtered by a name/module prefix. Use this to browse what entities exist. Returns names + field counts; call acumatica_get_schema_entity for detail.",
        {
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
        async ({ namespace, topN }) => {
          return this.callTool(
            () => handleListSchemaEntities(this.appEnv, { namespace, topN }),
            "acumatica_list_schema_entities",
            { namespace, topN }
          );
        }
      );
    }

    // ── Documentation-knowledge tools ─────────────────────────
    // Offline search + retrieval over the official Acumatica documentation
    // set (scripts/build-docs-index.mjs → INDEX_STORE R2). The content is
    // licensed material the operator downloads with their own portal login;
    // it is served only to this server's authenticated users. Registered
    // only when the docs index is present. Both tools skip field redaction
    // (vendor documentation, not tenant data — see callTool).
    if (await indexExists(this.appEnv, INDEX_KEYS.docs)) {
      this.tool(
        "acumatica_search_docs",
        "Search the official Acumatica documentation (user guides, form/screen reference, release notes) for this instance's release. Use this for 'how do I...' / 'what does this screen or field do' / 'what changed in this release' questions — it answers from the vendor's official docs with no tenant data access. IMPORTANT: search matches SECTION HEADINGS and Form IDs, not body text — query with feature/section terminology (e.g. 'expense reclassification', 'release AP retainage'), not full sentences. For questions about a specific screen, pass its Form ID (e.g. formId='AP301000') — or just call acumatica_get_doc_section with the Form ID directly. Follow up with acumatica_get_doc_section to read a result's text.",
        {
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
        async ({ query, formId, guide, topN }) => {
          return this.callTool(
            () => handleSearchDocs(this.appEnv, { query, formId, guide, topN }),
            "acumatica_search_docs",
            { query, formId, guide, topN },
            undefined,
            true
          );
        }
      );

      this.tool(
        "acumatica_get_doc_section",
        "Read a section of the official Acumatica documentation. Pass either a chunkId from acumatica_search_docs (e.g. 'projects:214') to get that section's text plus prev/next neighbors for browsing, or a Form ID (e.g. 'AP301000') to get the screen's reference documentation (purpose, toolbar commands, tabs and fields) — large screens return the first sections plus a list of the remaining ones to fetch individually. Content is the vendor's official documentation for this instance's release; it contains no tenant data.",
        {
          ref: z
            .string()
            .describe("A chunkId ('{guide}:{number}') from acumatica_search_docs, or a Form ID like 'AP301000'."),
        },
        async ({ ref }) => {
          return this.callTool(
            () => handleGetDocSection(this.appEnv, { ref }),
            "acumatica_get_doc_section",
            { ref },
            undefined,
            true
          );
        }
      );
    }

    // Stateless GI XML explainer — no index, no tenant call, always available.
    this.tool(
      "acumatica_explain_gi_xml",
      "Summarize the structure of a Generic Inquiry definition XML (as exported from the GI editor, SM208000): tables joined, relations, parameters, filters, grouping/sorting, and output columns. Paste the GI XML to understand an existing inquiry's design. This is a reading aid that parses the pasted XML — it does not query Acumatica or validate the GI.",
      {
        xml: z
          .string()
          .describe("The Generic Inquiry definition XML to summarize (paste the full export)."),
      },
      async ({ xml }) => {
        return this.callTool(
          () => handleExplainGiXml({ xml }),
          "acumatica_explain_gi_xml",
          { xmlLength: xml?.length ?? 0 }
        );
      }
    );

    await this.applyToolPolicy();
  }

  /**
   * Annotate every registered tool and hide writer tools while the writes
   * kill switch is off.
   *
   * - readOnlyHint is what Microsoft 365 Copilot federated connectors require
   *   before they will enable a tool; Claude treats it as a hint only.
   * - Hiding (disable) rather than removing keeps the writer tools registered,
   *   so a future per-user write gate can re-enable them per session. runWriter
   *   still enforces the kill switch on every call regardless.
   * - Same "applies on the next DO instance" semantics as the other settings.
   */
  private async applyToolPolicy(): Promise<void> {
    const writerNames = new Set(WRITER_TOOLS.map((s) => s.name));
    for (const [name, registered] of this.registeredTools) {
      const annotations = annotationsFor(name, writerNames);
      registered.update({ title: annotations.title, annotations });
    }
    const enabled = writesEnabled(
      await getConfig(this.appEnv.store, "writes_enabled", this.appEnv.ACUMATICA_WRITES_ENABLED)
    );
    if (!enabled) {
      for (const name of writerNames) this.registeredTools.get(name)?.disable();
    }
  }

  /**
   * Hydrate the in-memory buffer from persistent storage. Runs once per
   * DO instance lifetime. This is the piece that lets the scheduled
   * flush survive DO eviction: when the runtime spins up a fresh
   * instance to run the schedule callback, `this.logBuffer` starts
   * empty, and without hydration the flush would be a no-op.
   */
  private async hydrateBuffer(): Promise<void> {
    if (this.bufferHydrated) return;
    const persisted = await this.ctx.storage.get<Record<string, unknown>[]>(
      AcumaticaMcpServer.LOG_BUFFER_KEY
    );
    if (persisted && persisted.length > 0) {
      // Persisted entries are older than anything already pushed in this
      // instance — keep them first so R2 files stay chronologically ordered.
      this.logBuffer = [...persisted, ...this.logBuffer];
    }
    this.bufferHydrated = true;
  }

  /** Mirror the in-memory buffer to DO storage (or clear it when empty). */
  private async persistBuffer(): Promise<void> {
    if (this.logBuffer.length === 0) {
      await this.ctx.storage.delete(AcumaticaMcpServer.LOG_BUFFER_KEY);
    } else {
      await this.ctx.storage.put(AcumaticaMcpServer.LOG_BUFFER_KEY, this.logBuffer);
    }
  }

  /**
   * Flush buffered log entries to R2. Serialized via `flushing` so the
   * threshold path and scheduled path can't race. On R2 failure the
   * snapshot is re-enqueued at the head of the buffer and a retry
   * flush is scheduled — previously this silently dropped the batch.
   */
  private async flushLogs(): Promise<void> {
    if (this.flushing) return;
    this.flushing = true;
    try {
      await this.hydrateBuffer();
      if (this.logBuffer.length === 0) return;
      const entries = this.logBuffer.slice();
      this.logBuffer = [];
      await this.persistBuffer();
      const ok = await writeLogsToR2(this.env.mcp4acumatica_logs, entries);
      if (!ok) {
        // Re-enqueue at the head so ordering is preserved, and schedule
        // a retry flush. Any entries buffered during the await go after.
        this.logBuffer = [...entries, ...this.logBuffer];
        await this.persistBuffer();
        await this.scheduleFlush(AcumaticaMcpServer.LOG_RETRY_DELAY_MS);
      }
    } finally {
      this.flushing = false;
    }
  }

  /**
   * Hand audit entries to the per-user AuditLog object, or to this session's
   * own buffer when that object is not configured or does not answer in time.
   * Never throws (see src/lib/audit-delivery.ts).
   */
  private async bufferLogs(entries: Record<string, unknown>[]): Promise<void> {
    const namespace = this.env.AUDIT_LOG;
    const username = this.props.acumaticaUsername;
    await deliverAuditEntries(
      entries,
      namespace && username
        ? async (batch) => { await namespace.get(namespace.idFromName(username)).append(batch); }
        : undefined,
      (batch) => this.bufferLogsInSession(batch)
    );
  }

  /**
   * Add log entries to this session's own buffer. Flush immediately if the
   * size threshold is reached; otherwise ensure a flush is scheduled so an
   * idle buffer still lands in R2. The buffer is mirrored to DO
   * storage so eviction before the schedule fires can't drop it.
   */
  private async bufferLogsInSession(entries: Record<string, unknown>[]): Promise<void> {
    await this.hydrateBuffer();
    this.logBuffer.push(...entries);
    await this.persistBuffer();
    if (this.logBuffer.length >= AcumaticaMcpServer.LOG_FLUSH_THRESHOLD && !this.flushing) {
      await this.flushLogs();
      return;
    }
    await this.scheduleFlush(AcumaticaMcpServer.LOG_FLUSH_DELAY_MS);
  }

  /**
   * Arm a one-shot scheduled flush via the Agent scheduler. The
   * in-memory dedup flag resets on eviction while the schedule row
   * persists; a duplicate row is harmless (flushLogs is mutex'd and
   * no-ops on an empty buffer), so per-instance dedup is enough.
   */
  private async scheduleFlush(delayMs: number): Promise<void> {
    if (this.flushScheduled) return;
    this.flushScheduled = true;
    await this.schedule(Math.ceil(delayMs / 1000), "flushLogsScheduled");
  }

  /**
   * Scheduled-flush callback — fires after LOG_FLUSH_DELAY_MS of idle
   * to drain the buffer. May run on a fresh DO instance after
   * eviction, so `flushLogs()` hydrates from storage before flushing
   * to R2. Public because the Agent scheduler dispatches to it by
   * method name.
   */
  async flushLogsScheduled(): Promise<void> {
    this.flushScheduled = false;
    await this.flushLogs();
  }

  /**
   * Revoke this user's MCP grant(s) so the next `/mcp` request fails bearer
   * validation (401 + WWW-Authenticate) and the client silently re-runs OAuth.
   * Called when the downstream Acumatica authorization is permanently dead.
   *
   * The grant's `userId` is the Acumatica username (see completeAuthorization
   * in the auth handler), so we can find this user's grants without threading a
   * grant ID through props. All of the user's grants share the one per-user
   * Acumatica token — if it's dead it's dead for every client, so revoking all
   * of them is correct; each re-auths independently on its next call.
   *
   * `env.OAUTH_PROVIDER` is injected only on the Worker request path, not on the
   * DO's env, so we reconstruct the helpers from the shared provider options.
   */
  private async revokeUserGrantsForReauth(): Promise<void> {
    const username = this.props.acumaticaUsername;
    if (!username) return;
    try {
      const api = getOAuthApi(oauthProviderOptions, this.env);
      let cursor: string | undefined;
      do {
        const page = await api.listUserGrants(username, cursor ? { cursor } : undefined);
        await Promise.allSettled(page.items.map((g) => api.revokeGrant(g.id, username)));
        cursor = page.cursor;
      } while (cursor);
    } catch (err) {
      // Revocation is best-effort — if it fails the user falls back to the
      // existing "please reconnect" behavior rather than silent re-auth.
      console.error("Failed to revoke MCP grant for re-auth:", err instanceof Error ? err.message : err);
    }
  }

  /**
   * Wraps a tool handler, catching known errors and returning
   * MCP-formatted text content.
   */
  private async callTool(
    fn: () => Promise<unknown>,
    toolName?: string,
    params?: Record<string, unknown>,
    extraR2Entries?: Record<string, unknown>[],
    // The docs tools set this: their payload is vendor documentation, not
    // business data, and the payroll/1099/AP guides legitimately discuss
    // fields NAMED "SSN" etc. — pattern redaction would mangle the prose.
    // Never set it on a tool that can return tenant records.
    skipRedaction = false
  ): Promise<{ content: Array<{ type: "text"; text: string }> }> {
    const start = Date.now();
    const r2Entries: Record<string, unknown>[] = [];
    // Scrub any SSN/card-shaped needles the model passed inside filter
    // expressions or other string params. These go into the long-term
    // audit log; the name-based redactor doesn't help here because the
    // param *keys* (filterExpression, topN, etc.) are not PII.
    const toolParams = redactParamsForLog(params || {});

    try {
      const result = await fn();

      // Apply sensitive field redaction (uses KV config with env var fallback)
      const { data, redactedFields: redacted } = skipRedaction
        ? { data: result, redactedFields: [] as string[] }
        : redactFields(result, this.redactPatterns, this.redactSkip);

      if (redacted.length > 0) {
        logRedaction(
          toolName || "unknown",
          this.props.acumaticaUsername,
          redacted
        );
        r2Entries.push({
          level: "info",
          type: "field_redaction",
          timestamp: new Date().toISOString(),
          tool: toolName || "unknown",
          acumaticaUsername: this.props.acumaticaUsername,
          redactedFields: redacted,
          redactedCount: redacted.length,
        });
      }

      // Log successful tool invocation. Per-HTTP-call logs are emitted
      // separately by AcumaticaClient as `acumatica_http_call`; this is
      // the MCP-level outcome as seen by the model.
      const durationMs = Date.now() - start;
      const invocationEntry = {
        level: "info",
        type: "tool_invocation",
        timestamp: new Date().toISOString(),
        tool: toolName || "unknown",
        acumaticaUsername: this.props.acumaticaUsername,
        params: toolParams,
        status: "success",
        durationMs,
      };
      console.log(JSON.stringify(invocationEntry));
      r2Entries.push(invocationEntry);

      // Include any handler-supplied entries (e.g. write_mutation from runWriter)
      // so they land in the durable R2 trail, not just `wrangler tail`.
      if (extraR2Entries?.length) r2Entries.push(...extraR2Entries);

      // Buffer log entries (flushed to R2 on threshold or delayed alarm)
      await this.bufferLogs(r2Entries);

      const content: Array<{ type: "text"; text: string }> = [
        { type: "text" as const, text: JSON.stringify(data, null, 2) },
      ];

      if (redacted.length > 0) {
        content.push({
          type: "text" as const,
          text: `[Note: ${redacted.length} sensitive field(s) were automatically redacted. Verify critical data directly in Acumatica.]`,
        });
      }

      return { content };
    } catch (error) {
      const message =
        error instanceof AcumaticaApiError
          ? error.message
          : error instanceof RateLimitError
            ? error.message
            : error instanceof Error
              ? error.message
              : "An unexpected error occurred.";

      // Log failed tool invocation
      const durationMs = Date.now() - start;
      const errorEntry = {
        level: "error",
        type: "tool_invocation",
        timestamp: new Date().toISOString(),
        tool: toolName || "unknown",
        acumaticaUsername: this.props.acumaticaUsername,
        params: toolParams,
        status: "error",
        durationMs,
        error: message,
      };
      logError(toolName || "unknown", error);
      r2Entries.push(errorEntry);

      // Rate-limit rejections get their own durable entry so the admin console
      // can answer "are the limits too tight?" — without this they're
      // indistinguishable from Acumatica failures in the tool_error stream,
      // and there'd be no data to tune the (now configurable) caps against.
      if (error instanceof RateLimitError) {
        r2Entries.push(
          logRateLimit({
            timestamp: new Date().toISOString(),
            tool: toolName || "unknown",
            acumaticaUsername: this.props.acumaticaUsername,
            limit: error.limit,
            limitValue: error.limitValue,
            retryAfterSeconds: error.retryAfterSeconds,
            waitedMs: error.waitedMs,
          })
        );
      }

      // A dry-run mutation entry may already have been collected before a later
      // failure — persist it too so the attempt is in the durable trail.
      if (extraR2Entries?.length) r2Entries.push(...extraR2Entries);

      // Buffer log entries (flushed to R2 on threshold or delayed alarm)
      await this.bufferLogs(r2Entries);

      // Hard auth failure: revoke the MCP grant so the next request 401s and
      // the client re-runs OAuth automatically instead of the user manually
      // disconnecting/reconnecting. This turn still returns the error text;
      // Claude typically retries, at which point the re-auth kicks in.
      if (error instanceof ReauthRequiredError) {
        await this.revokeUserGrantsForReauth();
      }

      // A rate-limit rejection is a server-side guardrail, not a failed query.
      // Return a structured envelope (retryAfterSeconds + explicit "don't
      // reword, don't switch tools, don't loop" guidance) rather than a bare
      // error string, which the model tends to answer by retrying instantly or
      // by trying a different tool. Same pattern as the truncation envelope.
      if (error instanceof RateLimitError) {
        return {
          content: [
            { type: "text" as const, text: JSON.stringify(rateLimitEnvelope(error), null, 2) },
          ],
        };
      }

      return {
        content: [{ type: "text" as const, text: `Error: ${message}` }],
      };
    }
  }
}

// The OAuthProvider wraps the entire worker.
// - apiRoute requests (/mcp, /sse) require a valid bearer token
// - All other requests are passed to the AcumaticaAuthHandler (login flow, health, etc.)
//
// The cast on `apiHandler` is narrow on purpose: `McpAgent.serve(path)`
// returns `{ fetch<E>(...) }` with a generic method, while OAuthProvider
// expects `ExportedHandler<Env>`. The shapes match but TS can't unify the
// generic, so we cast to the interface OAuthProvider wants. Replacing the
// previous `as any` keeps the rest of the type-check honest.
type ExportedHandlerWithFetch<E> = ExportedHandler<E> & Required<Pick<ExportedHandler<E>, "fetch">>;
const mcpApiHandler = AcumaticaMcpServer.serve("/mcp") as unknown as ExportedHandlerWithFetch<Env>;

// Shared between the live provider and the DO's grant-revocation path
// (getOAuthApi reconstructs the helpers from these same options).
export const oauthProviderOptions = {
  apiRoute: ["/mcp", "/sse"],
  apiHandler: mcpApiHandler,
  defaultHandler: AcumaticaAuthHandler,
  authorizeEndpoint: "/authorize",
  tokenEndpoint: "/token",
  clientRegistrationEndpoint: "/register",
  clientIdMetadataDocumentEnabled: true,
  scopesSupported: ["api"],
};

export default new OAuthProvider(oauthProviderOptions);
