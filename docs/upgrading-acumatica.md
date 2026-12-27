# Upgrading / Changing the Acumatica Version

When the connected Acumatica instance moves to a new release (e.g. **2025 R2 → 2026 R1**),
or when you repoint the MCP server at a different instance/tenant, work through this
checklist. Items are ordered so you can do them top-to-bottom.

> Keep this page current: whenever a feature is added that depends on the Acumatica
> version (a new index built from instance data, a hardcoded entity/endpoint, a new cached
> artifact), add its upgrade step here. See the maintenance note at the bottom.

## 1. Find the new contract endpoint version

The contract REST base URL is `/entity/{ACUMATICA_ENDPOINT_NAME}/{ACUMATICA_ENDPOINT_VERSION}`
— e.g. `/entity/Default/25.200.001`. `ACUMATICA_ENDPOINT_NAME` defaults to `Default`
(Acumatica's stock system endpoint) and rarely changes; a release upgrade usually introduces
a new **version** under the same endpoint name (Acumatica keeps older versions available for
backward compatibility, so nothing breaks immediately, but you want the new one to see new
entities/fields).

- In Acumatica: **Integration → Web Service Endpoints (SM207060)** → the `Default` endpoint
  → note the highest version (e.g. `26.200.001`).
- Or read it from the OpenAPI doc title at
  `{ACUMATICA_URL}/entity/Default/{version}/swagger.json` (the `info.title` is
  `Default/{version}`).

> **Custom endpoint?** If you target a custom Web Service Endpoint instead of `Default`, set
> `ACUMATICA_ENDPOINT_NAME` to that endpoint's name. Be aware a custom endpoint can rename or
> reshape entities, so the hardcoded names in `GETTER_TOOLS` (`src/tools/getter-registry.ts`)
> are only guaranteed against `Default`. The getters are endpoint-aware: on a non-`Default`
> endpoint, a 404 from a getter is re-messaged to tell the model the entity may not be exposed
> by that endpoint (vs. just a wrong key), pointing it at `acumatica_describe_entity` /
> `acumatica_search_schema`. Still spot-check and adjust entries if your custom endpoint
> differs. See **§7** for how to add/extend registry entries.

## 2. Update `ACUMATICA_ENDPOINT_VERSION`

- **Production (hallboys):** edit `wrangler.jsonc` `vars.ACUMATICA_ENDPOINT_VERSION`
  (the local copy is `skip-worktree`d) and `npx wrangler deploy`. Or change it in the
  Cloudflare dashboard (**Workers & Pages → mcp4acumatica → Settings → Variables and
  Secrets**) — Cloudflare redeploys on save.
- **Adopters:** same var, via dashboard or `setup.sh` (which substitutes it).

## 3. Rebuild the schema-knowledge index

The `acumatica_search_schema` / `acumatica_get_schema_entity` /
`acumatica_list_schema_entities` tools answer from `schema-index.json`, built **offline**
from the instance's `swagger.json`. After an upgrade it is stale until rebuilt.

```bash
# Export the new spec to the repo root as swagger.json:
#   {ACUMATICA_URL}/entity/Default/{NEW_VERSION}/swagger.json
npm run build-index      # rebuilds .index/schema-index.json and uploads it to R2
```

`setup.sh` does this automatically after deploy when `swagger.json` is present. The tools
keep working through the rebuild (they just describe the old shape until the new index
lands). No redeploy is needed for an index refresh — the next Durable Object instance picks
up the new R2 object (the parsed index is memoized per isolate, so reconnect/allow idle
recycle to force a fresh read).

### 3b. Rebuild the documentation index (if you use the documentation tools)

`acumatica_search_docs` / `acumatica_get_doc_section` answer from a docs index built from
one release's official Markdown documentation set. After an upgrade they describe the OLD
release until rebuilt — release-note lookups in particular will be wrong.

There are two places to get that Markdown set. Either works — the ingestion script
walks a folder of `.md` files and does not care which one produced it.

**Option A — Acumatica's public GitHub repo (2026 R1 and later).** Acumatica publishes
the official documentation as Markdown at
[`Acumatica/Acumatica-AI-Resources`](https://github.com/Acumatica/Acumatica-AI-Resources),
**versioned by branch** (`2026R1`, …) with no tags or releases. Check out the branch
matching your target release and point the script at `Documentation/`:

```bash
git clone --depth 1 --branch 2026R1 \
  https://github.com/Acumatica/Acumatica-AI-Resources.git acumatica-docs-2026R1
npm run build-docs-index -- acumatica-docs-2026R1/Documentation 2026R1
npm run upload-index
```

This set is DITA-converted rather than PDF-converted, which makes it the better input:
no page-break/dot-leader artifacts, clean Markdown field tables, one file per help
topic, and a Form ID recoverable from most filenames (`SM_20_40_07.md` → `SM204007`).
Only releases Acumatica has published a branch for are available — there is no branch
for releases predating the repo's first publication (August 2026).

> **Per-topic corpora are supported.** The script was originally calibrated for
> the PDF-converted, guide-per-file Beacon corpus and degraded silently on a
> topic-per-file one. It now detects the layout from the median file size (override with
> `--layout topic|guide`) and, for a per-topic set:
>
> - **groups topics into one guide per top-level folder** (`user-guide`, `release-notes`,
>   …) instead of one guide per file, so the `guide` filter stays usable and chunk text
>   packs into ~700 KB parts (2026R2: 11 guides, 44 parts, not 3,652 of each);
> - **scopes a Form ID to the heading it is defined under and everything beneath it**, so
>   a form defined under a topic's `#` reaches its `##` toolbar and tabs
>   (`get_doc_section(AP301000)` on 2026R2: 31 sections, previously 1);
> - **strips Pandoc heading attributes** (`# Action Executions {#_1fe5f9f7-… .reference}`)
>   from breadcrumbs, which search matches against.
>
> Escaped parens (`Form ID: \(AP301000\)`), `Report ID:` lines and alphanumeric screen
> IDs (`PMGI3055`, `FS4010PL`) are recognized in both layouts. None of this was a defect in
> Acumatica's conversion; escaping literal parens and emitting element IDs are both correct
> for a direct DITA→Markdown render. The 2026R1 GitHub branch itself has not been
> ingested yet; the per-topic support was verified on the 2026R2 Beacon export, which has
> the same shape.

**Option B — the Beacon Portal (any release, incl. pre-2026 R1).**

```bash
# Download the new release's Markdown documentation set from Acumatica's
# Beacon Portal (https://beacon.acumatica.com/ — sign in with your customer
# portal credentials), then:
npm run build-docs-index -- path/to/new-release-docs-folder
npm run upload-index
```

Since 2026 R2 the Beacon download is a per-topic export too (one file per help topic,
HTML field tables), split across several zips: the main help export (named
`MarkdownReleaseNotes<release>` despite its content), a Form and Report Reference export,
and the developer release notes. The two help exports overlap; merge them into one folder
before ingesting. `hallboys/acumatica-docs` → `2026R2/CATALOG.md` records how that was
done for 2026R2.

**Building for a second worker.** When a separate worker serves another instance (for
example a release sandbox ahead of an upgrade), build that release into its own folder
and upload it to that worker's index bucket, so the production index is untouched.
If that instance is a SaaS sandbox copy of the live site (same tenant names and client
ids), turn on the host/tenant guard on both workers (README → "Host/tenant guard for
sandbox copies"), and when you repoint the sandbox worker at a new sandbox, update its
`ACUMATICA_SANDBOX_HOSTS` with `ACUMATICA_URL`:

```bash
npm run build-docs-index -- path/to/2026R2 --out .index/2026R2
node scripts/build-schema-index.mjs swagger-26R2.json --out .index/2026R2
node scripts/upload-indexes.mjs --dir .index/2026R2 --bucket <that worker's index bucket>
```

> **Licensing (both options).** The documentation is licensed, not open content. In the
> GitHub repo the `Documentation/` directory is explicitly **excluded** from that repo's
> GPLv3 and carries an all-rights-reserved notice; being publicly readable does not make
> it redistributable. Keep the built index private (that is what the `INDEX_STORE` R2
> bucket and the gitignored `.index/` folder are for) and never commit the source corpus
> or the index to a public repository.

> **Release skew.** Index the release your *instance* runs, not the newest one published.
> A 2026 R1 index served against a 2025 R2 tenant will describe screens and fields the
> instance does not have.

Same no-redeploy semantics as the schema index. See
[Documentation Tools](documentation-tools) for details.

## 4. Clear the runtime metadata cache

Live schema (`$adHocSchema`), the GI list, inferred GI field schemas, **and the GI tool
registry** (`cache:gi_registry`) are cached in KV (24 h / 1 h / ~1 h freshness). After an
upgrade these can be stale (renamed fields, new GIs, changed `$metadata` types).

- Run the `acumatica_clear_cache` tool with no argument (clears everything), **or**
- Admin console → clear cache, **or**
- Targeted: `target=schema:<Entity>` / `target=gi`.

The GI registry (gate list + curated descriptions + `$metadata`-declared field types) is built
lazily from the `MCPGIs`/`MCPGIFields` feeds + OData `$metadata` and self-refreshes within ~1 h
of its `builtAt`; clearing the cache forces an immediate rebuild on the next GI request. Because
the field **types** come from `$metadata`, an endpoint-version change is exactly when a refresh
matters — clear it so curated tools don't describe the old shape.

**Re-verify the `MCPGIFields` feed after an upgrade.** Curated *column* descriptions are attached
positionally — design rows are matched to `$metadata` properties by grid position, because a
column's property name can't be predicted from the design (see `resolveFields` in
`src/lib/gi-registry.ts`). That needs the feed's `SortOrder` and `IsActive` output columns, and it
assumes Acumatica's projection rule (keys hoisted to the front, then active rows in `SortOrder`
order, then non-result keys appended). Two things to check:

- The feed still emits `SortOrder` and `IsActive` — re-import `acumatica/MCPGIFields.xml` if the
  instance predates the 0.48.0 version of it.
- Spot-check one GI with `acumatica_describe_inquiry`: fields should carry `description` text. If
  a GI's fields come back with names and types but no descriptions, its alignment was **rejected**
  (deliberate — a mis-shifted description is worse than none), which on a new release would suggest
  the projection rule itself changed. Re-run
  `skills/acumatica-gi-descriptions/scripts/align_columns.mjs --report` to see which GIs failed and
  why before changing the algorithm (as of 0.49.0 the script carries the same rejection rules as the
  server — declared-type constraint and tie refusal — so its verdicts track `resolveFields`).
  Before concluding the projection rule changed, try captioning the GI's hoisted key
  columns with the property names OData already reports — most refusals are an under-determined
  hoist, not a platform change. See `docs/generic-inquiries.md` → "How it behaves".

**Re-verify parameterized GIs after an upgrade (0.56.0+).** A GI with parameters is called through
its `{Name}_WithParameters` OData function, and the server takes each parameter's name, type and
required-ness from the `<Function>` / `<FunctionImport>` elements of `$metadata` (`Nullable="false"`
= **Is Required**). That shape is documented but release-coupled. After an upgrade, on one
parameterized GI:

- `acumatica_describe_inquiry` lists its parameters, with the required ones matching the GI's
  **Is Required** checkboxes;
- `acumatica_run_inquiry` with a valid `parameters` value returns filtered rows, and the response's
  `parameters.defaulted` lists the optional ones left out;
- if the `MCPGIParams` feed is imported, display names and default values appear. If they don't,
  check that the feed's `GIFilter` columns still resolve (field names in
  `acumatica/MCPGIParams.xml`).

## 5. Re-run preflight

Visit `/docs/admin/preflight` and run the diagnostic (or `setup.sh` runs it automatically).
The unauthenticated checks confirm:

- `ACUMATICA_URL` reachable + OIDC discovery,
- Connected App `client_credentials` grant.

**Then run the "Authenticated checks" form on the same page** with the Acumatica username of
anyone who has signed in. This step is not optional after a version change: the unauthenticated
checks **cannot** confirm the tenant or the endpoint version. Acumatica authenticates *before*
routing, so an unauthenticated request returns **401 for every path** — including a tenant or a
version that does not exist (verified on 25R2: `/entity/Default/99.999.999` → 401, not 404).
Those rows therefore report `warn` ("unverifiable without a token"), never a false `pass`.

With a real token a 404 means what it should, so the authenticated checks are what actually
catch a wrong `ACUMATICA_ENDPOINT_VERSION` from step 2 or a mistyped `ACUMATICA_TENANT`:

- **tenant** — 200 confirms it; 404 means `ACUMATICA_TENANT` is wrong (case-sensitive),
- **contract API endpoint version** — 200 confirms `ACUMATICA_ENDPOINT_NAME`/`_VERSION`;
  404 means the endpoint/version pair is not published (check SM207060),
- plus the informational DAC-OData capability probe.

If the token has expired (they live about an hour) you will get "Token rejected"; have that user
make one tool call through Claude to refresh, then re-run.

## 6. Verify access control still holds

A version upgrade does not normally touch these, but confirm:

- The **`MCPAccess` canary GI** (name configurable via `ACUMATICA_CANARY_GI`) still exists and is
  still **Exposed via OData** (the login access gate reads it), and read access is still restricted
  to permitted users (a marker `MCP Access` role is the recommended way). A 403 on the canary =
  users locked out; a 404/5xx = "Configuration Error" page.
- The **Connected Application** (SM303010) redirect URIs are intact. (Scopes aren't
  configured on the app — the server sends `api openid profile email offline_access` in the
  authorization request. `offline_access` is required for refresh tokens — without it sessions
  die after ~1 h.)

## 7. Spot-check entities and tools

The 38 `acumatica_get_*` tools use hardcoded entity names (`GETTER_TOOLS` in
`src/tools/getter-registry.ts`). These are stable across releases, but a new version can
add/rename/deprecate entities or change field shapes:

- `acumatica_describe_entity` on a couple of key entities (e.g. `Customer`, `SalesOrder`)
  → confirm fields resolve.
- `acumatica_search_schema` for any new entities you expect from the release.
- `acumatica_list_entities` + `acumatica_run_inquiry` smoke test (one filtered call each).
- If an entity was removed/renamed upstream, update its `GETTER_TOOLS` entry.
- Re-verify the hardcoded **complex-document-entity list** in `src/lib/complex-entities.ts`
  (`PurchaseOrder`, `Shipment`, `PhysicalInventoryCount` + their key fields `OrderNbr`/`ShipmentNbr`).
  These drive the "can't server-side `$filter` on a non-key field" structured error and the
  `possibleFalseNegative` warning. If a release renames one of these entities or its key field,
  or makes a previously-unfilterable field optimizable, update the list. The mode-A 500 classifier
  (`getFilterErrorKind`) is body-based and entity-agnostic, so it needs no per-release change.
- **Parameterized Generic Inquiries (`ACUMATICA_GI_PARAMETERS`).** Off by default, so
  parameterized GIs are refused. Verified on 2026 R2 and on 2025 R2 production (2026-11-03).
  Note that 2025 R2 declares GI date parameters as `Edm.DateTimeOffset` and 2026 R2 as `Edm.Date`;
  the server reads the type from live `$metadata`, so nothing needs changing at the upgrade. Before setting it to `"true"` for
  an instance, verify on that release: one call through the function URL with a parameter value
  must return rows filtered by it, and a misspelled parameter name must come back unfiltered
  (that silent behaviour is what the server's name check exists for). Then set the variable,
  redeploy, and run the checks in §4 ("Re-verify parameterized GIs").
- **Exact totals for Generic Inquiries (`ACUMATICA_GI_COUNT`).** Off by default. The 2025 R2
  Reporting Tools guide lists `$count` as unsupported on the GI-based OData interface; on a
  2026 R2 sandbox it works (verified 2026-11-03: filtered and unfiltered totals returned, and the
  total equals the rows the same query returns). After moving to 2026 R2 or later, set
  `ACUMATICA_GI_COUNT` to `"true"`, redeploy, and run `acumatica_run_inquiry` with a small `topN`
  on a large GI: a truncated result should carry `totalCount` and `mayBeComplete: false`. If the
  query fails or `totalCount` is absent, turn the setting back off.

### Adding or extending a getter entry

You only need to touch the registry to add a *dedicated* `acumatica_get_<entity>` tool. Any
entity the endpoint exposes is **already reachable** without code via `acumatica_list_entities`
(filter + `$top`) and `acumatica_describe_entity` (live schema) — add a getter only when an
entity is queried often enough to deserve a first-class, well-described tool. Extended/custom
entities (from a customization or a custom Web Service Endpoint) are added the exact same way.

A getter is a data entry in `GETTER_TOOLS` (`src/tools/getter-registry.ts`) — no handler file,
no `server.tool(...)` block. `src/tools/tool-catalog.ts` wires each entry through the shared
`runGetter()` handler. `npm test` compares the tool list with a saved copy, so finish with
`UPDATE_SNAPSHOTS=1 npm test` and review the diff of `test/snapshots/tools-list.json`. To add one:

1. **Confirm the entity name and its key fields.** Run `acumatica_describe_entity` (or
   `acumatica_search_schema`) against the live instance. The entity name is the first path
   segment; the keys are the path segments after it, **in order**. For a custom endpoint, make
   sure the entity actually exists *in the endpoint you set via `ACUMATICA_ENDPOINT_NAME`* — a
   custom endpoint may expose, rename, or hide entities differently from `Default`.
2. **Add the entry.** Append to `GETTER_TOOLS`:

   ```ts
   {
     name: "acumatica_get_widget",            // MCP tool name (snake_case, acumatica_get_ prefix)
     description: "Retrieve a widget by Widget ID. Returns ...",  // model-facing
     entity: "Widget",                         // first path segment — the Acumatica entity name
     params: [
       // path segments after the entity, in order. Each becomes a URL-encoded segment.
       { name: "widgetID", describe: "Widget ID. Format is instance-specific — use acumatica_list_entities with entityName='Widget' to look it up." },
       // Discriminator-style leading keys take a default:
       //   { name: "type", describe: "...", default: "Normal" },
       // A trailing key that may be omitted:
       //   { name: "revision", describe: "...", optional: true },
     ],
     expand: "Details,Attributes",             // optional $expand (comma-separated nav properties)
   },
   ```

   - **Required** param: no `default`, no `optional` → must be a non-empty string or `runGetter`
     returns a loud error (an empty value would otherwise collapse the URL to a list endpoint).
   - **`default`**: optional param with a fallback (e.g. `orderType` → `"SO"`). Good for the
     discriminator key that leads a compound key.
   - **`optional`**: optional param with no default; omitted → no path segment.
   - **`expand`**: only the nav properties you want inlined. `custom` is intentionally dropped by
     `unwrapFields()` — see the note in `src/lib/acumatica-client.ts` if you need extension fields.
3. **Keep Zod simple.** Parameter schemas may only use `z.string()` / `.optional()` / `.default()`
   — the registry builds these for you. Numeric or complex Zod types break MCP JSON-Schema
   serialization (the tool silently won't appear in client discovery).
4. **Update the tool count.** The docs say "49 tools" in several places — bump them if you add a
   tool: `docs/tool-reference.md`, `src/docs/docs-handler.ts` nav brand, the architecture diagram
   in `CLAUDE.md`, and this guide's tool tallies. Add a `CHANGELOG.md` entry.
5. **Type-check and smoke test.** `npx tsc --noEmit`, deploy, then call the new tool once and
   reconnect the Claude.ai connector if the tool list looks stale (it caches per DO session).

## 8. Update version strings & tag prefix

The release tag prefix tracks the **targeted Acumatica release**: `25R2-X.Y.Z`. Moving the
*target* to a new release changes the prefix to e.g. `26R1-X.Y.Z`, and the human-readable
"2025 R2" / "Acumatica 25R2 SaaS" references should follow. Locations:

- `CLAUDE.md` — Project Overview (Current tag), Architecture diagram ("Acumatica 25R2 SaaS")
- `README.md` — intro ("Acumatica ERP 2025 R2"), Architecture diagram, prerequisites
- `docs/architecture.md`, `docs/tool-reference.md`
- `package.json` `version`, `src/index.ts` McpServer version, `src/docs/docs-handler.ts`
  nav brand
- `CHANGELOG.md` — new entry

> Distinguish two version numbers: the **MCP server version** (`0.34.0`, bumped on every
> release) and the **targeted Acumatica release** (the `25R2`/`26R1` tag prefix, changed
> only when you re-target). They move independently.

## 9. Deploy & smoke test

`npx wrangler deploy`, then confirm the live nav brand shows the new MCP version and a
couple of tools respond. Existing Claude.ai connections may cache the old tool list —
reconnect to force a fresh `init()`.

---

## Forward-looking (update as these ship)

These steps don't exist yet but will once the corresponding workstreams land — add the
concrete commands here when they do:

- **GI XML examples (planned).** Re-export and rebuild `gi-examples-index.json` if examples
  are version-specific.
- **GI descriptions (planned, 26R1).** If the `MCPGIIndex` meta-GI is published, confirm it
  still resolves and its description columns still exist after the upgrade.
