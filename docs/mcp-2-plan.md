# Plan: MCP 2.0 (protocol 2026-07-28)

Status: **Stage 1 shipped in 0.58.0 and 0.59.0, stage 2 in 0.60.0, stage 3 in 0.61.0, switched off. Stage 4 shipped in 0.62.0: nothing can write until the switch is on.** Stages 5 and 6
wait for client evidence. Written 2026-12-26 against `agents` 0.38.1 and
`@modelcontextprotocol/server` 2.6.0. The riskiest parts were prototyped locally (section 2).

"MCP 2.0" means two things that arrive together: protocol revision `2026-07-28`, and version 2 of
the TypeScript SDK. This server runs on SDK v1 inside `McpAgent`, which cannot host a v2 server, so
the move is a second request path beside the current one, not an in-place upgrade.

## 1. Why, and by when

- **Human approval for writes.** Before 0.62.0 the model confirmed its own write by passing
  `confirm: 'true'`. In 2.0 the server can pause a write and have
  the client ask the person. This is the main user-visible gain.
- **No session state.** Each request gets its own server instance, so there is no shared table of
  pending replies in which two overlapping calls could be mixed up.
- **Support window.** SDK v1 is promised fixes for at least six months after 2026-07-27, so nothing
  is guaranteed after about 2027-01-27. `McpAgent` is deprecated but has no announced removal
  date. This is a reason to start, not an emergency.
- **Claude is ready.** Worker logs show Claude already trying `server/discover` with `2026-07-28`,
  getting a 400, and falling back. Expect Claude traffic to move as soon as 2.0 is offered.

## 2. What the prototype showed

Run locally under `wrangler dev`, behind the real `OAuthProvider` 0.3.3, with two users and no
Acumatica connection. The tools returned test data.

| Question | Result |
|---|---|
| Can both client generations share `/mcp`? | Yes. `isLegacyRequest()` sent old clients to the current `McpAgent`, new ones to the v2 handler. |
| Does the signed-in user reach the tools without a session? | Yes. 30 overlapping calls from two users, reusing the same request ids: every reply and identity correct. |
| Do the registries carry over? | Yes for the 38 getters. `paramsShape()` works inside `z.object()`, and all annotations were present. |
| Can audit logging leave `McpAgent`? | Yes. A small per-user Durable Object wrote all 31 entries to R2 once each. |
| Can a write wait for a person? | Yes, and it held up against misuse: changed payload, another user's approval, tampering, decline and an unticked box all wrote nothing. Three simultaneous replays wrote once. |
| Can one v2 handler serve old clients too? | Yes for a basic `initialize` and tool call, so stage 5 is feasible. |
| Cost of rebuilding 51 tools per request | About 1 ms for a list and 0.5 ms for a call, in Node on a laptop. Not measured on Workers. |

**Not shown:** any real client, real Acumatica calls, an actual grant revocation on the new path, R2
failures, or the 12 hand-written tools and the real writer on SDK v2.

## 3. Target design

```
/mcp → OAuthProvider → isLegacyRequest?
                         ├─ yes → McpAgent (SDK v1, unchanged)      … until stage 5
                         └─ no  → createMcpHandler(factory)         (SDK v2, no session)
                                     both use → shared tool layer
                                                 ├─ TokenManager DO (unchanged)
                                                 └─ AuditLog DO (new, one per user) → R2 do-logs/
```

**Rollback rule that shapes the order.** Cloudflare does not allow a rollback past a deploy that
adds or removes a Durable Object class
([rollbacks](https://developers.cloudflare.com/workers/versions-and-deployments/rollbacks/#bindings)).
So every class change ships alone, with no behaviour change in the same deploy.

## 4. Stages

Each stage is its own release: test worker first, then production on the owner's approval. Stages 1
and 6 need two. "Version numbers" below lists them.

### Stage 0: dependency patch (0.57.1)
Finish what is open: token refresh on the test worker, then merge and production.

### Stage 1: move the audit log out of `McpAgent`
Useful even if 2.0 stops here, and no client can see it.

1. **Deploy A:** add the `AuditLog` class, binding and migration entry only. Nothing calls it.
2. **Deploy B:** `bufferLogs()` sends entries to `AuditLog`. Keep the old flush code so buffers
   saved before the deploy still drain.

Design points:
- A plain `DurableObject` keyed by username, like `TokenManager`. It owns its alarm, so the ban on
  raw `setAlarm()` in `McpAgent` classes does not apply.
- **Catch R2 failures and set a new alarm.** Cloudflare retries a failing alarm only
  [six times](https://developers.cloudflare.com/durable-objects/api/alarms/), so just throwing (as
  the prototype did) could strand entries in a long outage.
- Alarms can run twice. Derive the R2 key from the first entry's timestamp and sequence number so a
  repeat overwrites the same file. Keep the `do-logs/{date}/{ts}-{suffix}.ndjson` shape, so the
  admin log viewer needs no change.
- Await the append before replying, so a finished call is never missing from the trail. If the
  append fails or takes longer than 2.5 seconds, the session object's existing buffer takes the entries.
  A late save can leave two copies; both carry the same `entryId` and the log viewer shows one.

**Rejected:** Logpush only (needs a separate dashboard job, so self-hosters could lose the trail
silently) and one R2 object per request (many more files for the viewer to read).

**Done when:** a forced R2 failure loses nothing and leaves no unidentified duplicates, and test-worker entry counts match
the worker logs.

### Stage 2: one shared tool layer
A refactor with no behaviour change.

- Move `callTool()` (redaction, audit, rate-limit envelope, re-auth) and the tool definitions out of
  the `AcumaticaMcpServer` class into plain modules that take the user and environment as arguments.
- Turn the 12 hand-written `this.tool(...)` blocks into data like `GETTER_TOOLS`, so SDK v1 and v2
  each need only a thin registration loop. `annotationsFor()` stays the only source of annotations:
  Microsoft 365 Copilot silently drops tools without them.
- Replace the SDK v1 type import in `src/tools/tool-annotations.ts` with a local type.

**Done when:** a saved `tools/list` snapshot (names, descriptions, schemas, annotations) is identical
before and after. **Result:** the list of 51 tools, 123 replies and 118 audit entries from a local run
against a fake Acumatica were identical. The snapshot is now a unit test.

### Stage 3: serve 2.0 beside the current path
Behind a new variable, `MCP_2026_ENABLED`, **off by default**. With it off, requests take exactly
today's path, which gives an off switch that needs no code rollback.

- Route with `isLegacyRequest()`; use `createMcpHandler(factory, { route: "/mcp", legacy: "reject" })`.
- **User identity** comes from the OAuth props on the request's execution context. Refuse the request if there is no username.
- **Settings.** `init()` runs once per session today; the factory runs on every request. Cache the KV
  settings and R2 index checks per isolate for about 60 s. Admin changes would then apply within
  about a minute rather than on the next session. `runWriter` keeps reading the write kill switch
  live on every call.
- **Rate limits.** The per-minute cap is in KV and carries over. The concurrency cap counts per
  isolate. A session's calls share one isolate today, but stateless requests may not, so the cap of
  3 becomes looser. Measure it on the test worker; if it matters, move the count into a per-user
  Durable Object.
- **Re-auth.** On `ReauthRequiredError`, revoke grants through `env.OAUTH_PROVIDER`, which is present
  on this path. Test this against a really expired login.
- **Write tools** are not registered on the 2.0 path until stage 4 (done there).
- **Tool-list caching** starts at `ttlMs: 0`. Raise it only after checking that turning writes off
  hides the tools promptly.
- Record the protocol version and client name in each audit entry. Stages 5 and 6 depend on it.

**Built, and what the local run showed.** The real worker ran under `wrangler dev` with the real
sign-in flow and a fake Acumatica:
- Existing clients get identical replies with the switch on or off (123 replies, 118 audit entries
  compared with the code before stage 2). The only change is the added client details in the audit.
- The official SDK client negotiates 2026-07-28 with the switch on and falls back with it off.
- 24 overlapping calls from two users on both paths at once: right user, right reply, one audit
  entry each. A dead login, the rate limit, and a client that disconnects mid-call also behave.
- Found on the way: this path runs in the Worker, so its console output reaches Logpush. Entries
  that are both logged and audited now share an `entryId`, and logged parameters are scrubbed.
- Difference to know about: the 2.0 handler refuses requests whose `Origin` is another website
  (403). The session path accepts them. This matters only for clients that run inside a web page.

**Switching it off again (2026-12-30, on the test worker, 0.62.0).** Claude goes back to the old
protocol by itself, without a new sign-in:
- A chat that had used 2.0 earlier asked again which protocol the server speaks and carried on. No
  call failed.
- A session that had used 2.0 one and a half minutes before lost one call (400, "Unsupported protocol
  version"). Its next call worked. So expect open sessions to lose at most about one call each.
- A write request gave a preview, and Claude said that nothing was saved.
- Switched on again, a session that had just fallen back stayed on the old protocol, without an error.
  How long it does so is unknown. Until then, writes from it are previews only.
- After a deploy it took up to about a minute until every request reached the new version.
- On the old protocol, calls from a Claude chat were logged with the client name `claude-code`, so
  that name does not tell Claude's apps apart.

**A really dead login (2026-12-30, on the test worker, 26R2, with Claude).** The user revoked the
app's access under their own profile (SM203010) and then ran an inquiry in the same chat:
- Acumatica rejected the token before its expiry and also refused the refresh (`invalid_grant`), so
  revoking ends both tokens.
- The call returned an error, Claude's next request got a 401, and Claude asked for a new sign-in. After it, the
  same chat worked again, on 2.0.
- Preparing this test showed two gaps, on both paths and since before 2.0, now fixed: a login that
  Acumatica ends early kept failing until its token expired, and Generic Inquiry tools hid a dead
  login instead of asking for a new sign-in.
- Seen on the way: the browser opened `/callback` twice, dropped the first request, and the second got
  "Invalid or expired state" (400). Connecting again worked. Fixed since: the server starts the login over.

**The concurrency cap (2026-12-30, on the test worker, 0.62.1 code, 26R2).** Eight small lookups sent
at the same moment, with the default cap of 3 and a wait of 2 seconds:

| Path | At once in Acumatica | Succeeded | Refused | First start to last end |
|---|---|---|---|---|
| 2025-11-25 (one burst) | 3 | 6 | 2 | 2.4 s |
| 2026-07-28 (two bursts, Claude) | 8 | 8 | 0 | 2.9 s and 2.5 s |

- On 2026-07-28 the cap does not hold. Each isolate counts for itself, and the calls were spread out.
- From the code, not measured: the per-minute cap in KV is weaker too. Calls that start together read
  the same count, so a burst can count as one call.
- Acumatica finished the calls of one login about 0.3 s apart on both paths, as if it ran them one by
  one. So the cap hardly protects Acumatica's processors from one user. What it protects is the queue:
  Acumatica declines API requests when more than 20 wait, for all integrations together (License
  Restrictions for API Sessions and Requests, Integration Development Guide).
- **Fixed since:** both caps are now counted in the per-user `TokenManager` object, which is asked for
  a token on every call anyway, so no new class was needed and a rollback stays possible. The wait is
  15 seconds. Checked locally in the Workers runtime: 8 calls at once on 2026-07-28, and 12 spread
  over 2026-07-28 and two older sessions, ran 3 at a time with none refused. It also held when the
  object was reset in the middle of a burst.
- An approved write now takes its slot before the last check of the record, so it cannot queue between
  the check and the write.

**The same with the new counting (2026-12-31, on the test worker, 26R2, protocol 2026-07-28, Claude
Code).** Eight calls sent at the same moment:

| Calls | At once in Acumatica | Succeeded | Refused | Slowest call |
|---|---|---|---|---|
| Small lookups, as above | 3 | 8 | 0 | 2.4 s |
| One very large warehouse record (184 KB) | 3 | 4 | 4, after 15 s | 20.9 s |

- The cap holds and a normal burst is worked off. A burst of slow calls is still partly refused:
  Acumatica finished the large ones one by one, the first after 13 s and the others about 4 s apart.
- Not measured live: one user with several chats at once, and the per-minute cap.

**Done when:** each client in section 5 passes on the test worker, including a login, a token
refresh, overlapping calls and a forced re-auth, followed by a quiet week in production.

### Stage 4: human approval for writes
| Step | Rule |
|---|---|
| Client can ask | Return `inputRequired` showing the record and the values to be written. |
| Client cannot ask | Preview only, no write. See decision 1. |
| Bind the approval | Sign it with `createRequestStateCodec`: user, tool, payload hash, one-time id, five-minute expiry. Use a key derived from `COOKIE_ENCRYPTION_KEY` with its own label, not the raw key. |
| Accept | Only an explicit tick counts. Missing, declined or changed means no write. |
| Use once | Mark the id used **before** calling Acumatica. If the write then fails, ask again; a second prompt is better than a duplicate record. |
| Audit | Record asked, approved, declined and written. If the approval cannot be logged, do not write. |

- Read the client's ability from
  `ctx.mcpReq.envelope["io.modelcontextprotocol/clientCapabilities"]`, on every call. The prototype
  first looked in `_meta`, where the SDK has already removed it, and wrongly fell back to preview.
- The signed state is readable by the client, so it holds a hash, never field values.
- Claude allows about 90 seconds to answer in chat. Cowork (where separate from chat) and
  `claude -p` cannot ask.
- **Limit:** the server trusts the client to have really asked the person. Signing stops changed,
  copied or repeated approvals; it cannot prove a human clicked.

**Built, and what the local run showed.** The official SDK client approved, declined and had a write
refused by a fake Acumatica, through the real worker. Eight simultaneous repeats of one approval
wrote once. Every misuse case is a unit test (`test/write-approval.test.ts`). Choices made while
building:
- The `confirm` argument is gone. The session path is preview only too, so **no client can write
  while `MCP_2026_ENABLED` is off**.
- The question shows current and new values. If the current record cannot be read, nobody is asked.
- The used id and the `approved` entry are stored together in `AuditLog`, in one call. This adds a
  method, not a class, so the rollback rule is not affected. Without the binding: preview only.
- Any answer uses up the question, so a "no" cannot later be turned into a "yes".
- The record is read again just before the write. If it changed, or someone created it meanwhile, the
  person is asked again. A gap of one request remains between that read and the write.
- A repeated or expired approval, and a write with no clear answer, say that the record may already
  have been saved, so that the model does not create it twice.
- The customer tool's address fields did not exist in the API and were corrected from the endpoint's
  description. Of these, only `AddressLine2` has been written to a real Acumatica so far.
- Values are shown with invisible characters escaped, and objects are refused where a plain value
  belongs, so the question cannot show something other than what is written.

**Tried on the test worker (2026-12-29), from claude.ai chat over 2026-07-28.** A declined change
wrote nothing. An approved phone number was refused by Acumatica (422: it did not fit the field's
input mask); the corrected number needed, and got, its own approval, and was saved. Two problems
showed up, both fixed since:
- The billing and shipping contacts can be the same record as the main contact, so they change too.
  The question now says so, and also names what it does not check: a vendor record of the same
  company and other locations, which share these details according to the documentation. On all five customers checked the three had one `ContactID`, while
  `ShippingContactOverride` was true, so the server goes by the ID.
- Acumatica returns a phone number without its punctuation, which caused a false "not confirmed"
  warning and an unreadable old value in the next question.

**Tried again after the fixes (2026-12-30).** One approved change to a phone number and an address
line was saved, without a false warning. The sentences about shared contacts were right: the billing
and shipping contacts got the number too. The shipping address followed the main one. The billing
address could not be read back with the server's tools. One new problem: **Claude drops the line
breaks and shows the question as one paragraph.** The question now counts and numbers the changes,
lists what stays the same after them, and escapes characters that look like a double quote, because
quotes are then the only sign of where a value ends.

**The new layout (2026-12-30).** A person read the new question in Claude, found it clear and declined
it. The audit log has the question and the refusal under one approval ID, and no write. The request
had a phone number that was already set, an address line that changed and a city that did not. The log
does not store the text of the question, so it does not show how "(same number)" looked.

**The remaining tests (2026-12-30), from claude.ai chat.**
- **A shared billing address follows the main one.** After a write to the main address only, the next
  question found the billing and shipping addresses equal to it, with the new text in them.
- **The customer's own `Email` is the main contact's e-mail.** A write to `Email` alone also changed
  it in the main, billing and shipping contacts, which are one record (checked on one customer). The
  question now says so when the two values are equal, and "may" when they are not.
- **A new customer under a chosen ID** could not be created: for an unknown ID Acumatica answers 500
  with "No entity satisfies the condition", and only a 404 counted as "does not exist yet". Fixed;
  then a customer was created with one approval and one write.
- **Nobody answers:** 10 minutes after the question no answer had reached the server and nothing was
  written. The log then has an `asked` entry and nothing after it. The five-minute limit was
  therefore not reached live; it is covered by unit tests.
- **IDs shown with a mask:** no such ID was found. An ID typed without its dash does not match the
  record, so the question offers to *create* a customer, which the person has to notice.

**Done when:** every misuse case from the prototype is an automated test, and a person has approved
and declined a real write in Claude against the test tenant.

### Stage 5: serve old clients from the 2.0 handler
Switch to `legacy: "stateless"`, so old clients use the same handler without sessions. Keep `McpAgent`
deployed and selectable by variable. Old clients lose sessions, the background GET stream and
session deletion; this server's tools use none of them, but each client still has to be tested.

**Done when:** the audit log shows every client in use working this way for two weeks.

### Stage 6: retire `McpAgent`
1. **Deploy A:** remove the `McpAgent` route and class code, its binding and SDK v1.
2. **Deploy B:** delete the class with a migration entry.

Deploy B permanently deletes stored session data and cannot be rolled back. Before it, confirm that
no session still holds unsent audit entries. Whether deploy A is accepted while the class still has
stored objects must be checked on the test worker first.

### Version numbers

The version describes this server, not the protocol it speaks, so MCP 2.0 support does not make it
2.x. Clients negotiate the protocol version when they connect and do not need ours. Each production
release gets one number, set when that release is prepared:

| Version | Contents |
|---|---|
| 0.57.1 | Stage 0: dependency patches |
| 0.57.2, 0.57.3 | Text search fixes, not part of this plan |
| 0.58.0 | Stage 1, deploy A: adds the `AuditLog` class, unused |
| 0.59.0 | Stage 1, deploy B: uses it |
| 0.60.0 | Stage 2: shared tool layer, no change for users |
| 0.61.0 | Stage 3: protocol 2026-07-28 available, off by default |
| 0.62.0 | Stage 4: a person approves every write. **Breaking** for users of write tools |
| 0.62.1 | Fix: a login that Acumatica ends leads to a new sign-in at once |
| 0.62.2 | Fix: the per-user rate limits hold across chats and isolates; calls wait up to 15 seconds |
| 0.62.3 | Fix: a return page opened twice no longer ends the sign-in; docs links; `setup.sh` on fresh installs |
| 0.62.4 | Fix: a result too large to deliver, or a request that takes too long, ends with a message instead of no answer |
| 1.0.0 | 2026-07-28 on by default, proven in production, and `McpAgent` removed (stage 6) |

Fixes between these take a patch number, and an unplanned feature release moves the later numbers
up. Stage 5 and deploy A of stage 6 get the next free 0.x numbers; deploy B is 1.0.0. Until then,
breaking changes come in a minor release and the changelog must say so. From 0.61.0 on, the README
and release notes state which protocol versions are supported and that 2026-07-28 is optional.

## 5. Client test matrix

| Client | 2.0 support | Before it is switched on in production |
|---|---|---|
| Claude (web, desktop, mobile) | Yes; already tries it | Required |
| Claude Code | Yes, including approval prompts | Required |
| Microsoft 365 Copilot | **Unknown** | Not needed: not in use here |
| ChatGPT | **Unclear** | Not needed: not in use here |

A client that does not speak 2.0 should stay on the old path. That is the design, but it is only
proven per client by testing.

## 6. Risks

| Risk | Handling |
|---|---|
| Claude moves to 2.0 as soon as it is on, and something is wrong | Turn `MCP_2026_ENABLED` off. Tested with Claude: it falls back by itself; a session in the middle of its work can lose one call. |
| Two paths drift apart | The shared layer from stage 2, plus a test comparing both tool lists. |
| SDK v2 rejects or rewords something v1 accepted | Snapshot tests, and a real `/mcp` call under `wrangler dev`. Type checks and unit tests missed the `WeakRef` failure in 0.57.1. |
| Audit entries lost while moving | Stage 1 ships alone, and its audit entries are compared with the worker logs before stage 2 ships. |
| A bad release after a class change cannot be rolled back past it | Class changes ship alone. |

## 7. Kept separate: OAuth library 1.x

`@cloudflare/workers-oauth-provider` stays at 0.3.3, which worked with the 2.0 path in the prototype.
Version 1.x compares each grant's stored resource with the configured one exactly, and a mismatch
signs everyone out. This server answers on more than one hostname, so existing grants need checking
first. Do not combine it with any stage above.

## 8. Decisions

**Made:** the audit log gets its own Durable Object, the work goes through stage 4, and clients that
cannot ask a person get a preview only. Versions stay at 0.x until `McpAgent` is gone.

No clients besides Claude are in use here (2026-12-30), so Copilot and ChatGPT are not tested. Other
deployments should test theirs before switching 2.0 on.
