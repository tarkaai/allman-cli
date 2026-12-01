# CLAUDE.md — allman-cli

LinkedIn messenger CLI. File-backed, git-versioned, designed for AI agents and humans.

## Stack

- **Bun** (latest via asdf) — runtime and build tool
- **TypeScript** (strict) — language
- **commander** — CLI framework
- **playwright** (Chromium, headed) — the default (local) login flow + headless queryId capture
- **axios** + **tough-cookie** — HTTP client
- **https-proxy-agent** — per-account HTTP proxy (NOT `tunnel`: Bun ignores it and connects directly)
- **simple-git** — git auto-commit
- **vitest** — testing
- **biome** — lint + format

## Architecture summary

See `PLAN.md` for full details. Short version:

```
src/index.ts                 CLI entry (commander)
src/commands/                One file per subcommand
src/linkedin/auth/           Login flows: local Playwright, remote browser over raw CDP, cookie import
src/linkedin/api/            Axios client with LinkedIn headers + cookie management
src/linkedin/realtime/       SSE stream client with reconnect
src/store/                   File store: RECORD.json files + JSONL messages + git
src/utils/                   URN helpers, slug extraction, output formatting
tests/unit/                  Fast, no network
tests/integration/           Mock network responses
```

## File store layout

```
.allman/
├── .git/
├── {myProfileId}/
│   ├── AUTH.json                    # profile info, auth status (committed)
│   ├── COOKIES.json                 # cookie jar (gitignored)
│   ├── config.json                  # proxy, rate limits (committed)
│   ├── rate-state.json              # last send timestamp (gitignored)
│   ├── query-cache.json             # cached flagship search queryId (gitignored)
│   ├── {convId}/                    # 1:1 AND group threads (bare `2-…` id)
│   │   ├── RECORD.json              # contact + conversation + sync state (+ group fields)
│   │   └── messages/YYYY-MM.jsonl
│   ├── connections/                 # `connections`: {flagshipId}.json + {slug} symlinks
│   ├── invitations/                 # `connect`/`withdraw`: {inviteeId}.json + {slug} symlinks, withdrawals.jsonl
│   ├── connections-of/{targetId}/   # `connections-of`: RECORD.json + per-result files + symlinks
│   ├── {profileId} -> {convId}      # symlink: contact profile ID → 1:1 conversation (never a group)
│   └── {slug} -> {convId}           # symlink: LinkedIn slug → 1:1 conversation (never a group)
└── {accountSlug} -> {myProfileId}   # symlink: account slug → profile dir
```

Slug = the LinkedIn `publicIdentifier` (e.g. `linkedin.com/in/sarah-chen` → `sarah-chen`).

### Slugs: one canonical form (`utils/slug.ts`)
- `normalizeSlug()` is the only way a slug becomes a lookup key, a comparison, or
  a file name: percent-decoded, Unicode NFC, lowercased; letters/digits/marks in
  any script plus `-` and `_`. It returns **null** for anything else — never a
  best guess. `slugFromUrl()` (every command's target parser) is built on it.
- **Never truncate.** The old pattern stopped at the first non-ASCII character,
  so `/in/josé-garcia` became `jos` — a different person. A URL's whole `/in/`
  segment (up to `/`, `?`, `#`, end) must be a slug or the input is refused.
- Slug aliases (`{slug}` symlinks in the account dir, `connections/`,
  `connections-of/`, `invitations/`) are named with the **normalized** slug; a
  public identifier that isn't a well-formed slug gets no alias. Records keep
  LinkedIn's raw `publicIdentifier`/`slug` value as data.
- `store/alias.ts` refuses any alias name that is empty, `.`/`..`, or contains a
  path separator or NUL (`isSafeAliasName`) — create throws, resolve returns null.
- Compare a slug from LinkedIn with `normalizeSlug(theirs) === ours`, not
  `toLowerCase()`. A slug interpolated into a URL goes through `encodeURIComponent`.

### Group conversations
`sync` and `listen` store group threads alongside 1:1 threads; both are built by
`store/conversation-record.ts` (`buildConversationRecord`) so the shapes never drift.

- A group RECORD adds `isGroup: true`, `title` (LinkedIn's, or null) and
  `participants[]` — every member **except the signed-in user**, in LinkedIn's
  order, each with `profileId`, `profileUrn` (`urn:li:fsd_profile:…`),
  `backendUrn` (`urn:li:msg_messagingParticipant:…`), `slug`, names, headline,
  pictures, distance, badges. 1:1 records are byte-for-byte unchanged (no group keys).
- The single-contact fields (`profileId`, `profileUrn`, `firstName`, `headline`, …)
  are filled from the **first** other participant so 1:1 readers still see a person.
  `slug` is `null`; `name` is `title` if set, else the participants' full names joined
  with `", "`.
- **No alias symlinks for a group.** `{profileId}`/`{slug}` links always mean "the
  1:1 thread with this person"; a group is addressable only by its bare `2-…` convId
  (`messages|read|media|send <convId>`). `findByProfileUrn` skips groups for the same
  reason — `send <slug>` never lands in a group.
- `StoredMessage.fromUrn` is the **fsd_profile URN** (REST: `*sender` →
  participant `hostIdentityUrn`; SSE: `fs_miniProfile` normalized). Match a sender
  with `participants[].profileUrn`. Only if LinkedIn omits the participant from the
  response graph does it degrade to the raw messagingParticipant reference, which
  then matches `participants[].backendUrn`.
- Participant slug lookups are bounded: reuse the existing record's `participants[]`
  (cached even when null), then a local 1:1 record for that person, then the API
  through the shared backoff, capped at `MAX_GROUP_SLUG_LOOKUPS` (10) per group.
- `send --dry-run <target>` resolves the target and prints the preview without any
  LinkedIn call beyond slug→URN lookup for unknown slugs. With `--audio`/`--file` the
  same preview carries the upload plan (`attachment`, `upload.step1/step2/renderUnit`).
- **Attachments ride on both paths.** `sendCommand` reads and validates `--audio`/`--file`
  (20 MB cap, audio mime, required positive-integer `--duration-ms`) *before* dispatching to
  `sendToOne`/`sendToGroup`; each path uploads right before its `createMessage`, passes the
  render unit (`sendFirstMessage(..., renderUnits)` for groups), stores the `voice`/`file`
  attachment on the message, and caches the bytes as `{conv}/media/<messageId>-<index>.<ext>`
  only once both the bare conv id and the message id are known.
- **Creating a group**: `send` with several people — comma-separated `<to>` and/or
  repeated `--to` (`send alice-example,bob-example "hi"`, `send alice-example --to
  urn:li:fsd_profile:… "hi"`) — starts a **new** group thread. Each target resolves to
  a person exactly like a single target (local 1:1 record → `getProfileUrnBySlug`;
  `urn:li:fsd_profile:…` as-is); thread ids/URNs are refused, self and duplicates are
  dropped, and `--reply-to` is rejected. The write is the same `createMessage` as a
  new 1:1 (`sendFirstMessage`): every recipient in `hostRecipientUrns`, **no**
  `conversationUrn` key — that is how the web client creates a group. The new thread
  is read from the created message's `backendConversationUrn`, confirmed through
  `findConversationsByRecipients` (the `messengerConversationsByRecipients` query
  with all recipients, exact-membership match), and stored via
  `buildConversationRecord`; if the lookup fails, a provisional group record is
  stored from what the send knows (ids, slugs, local names) and the next
  `sync`/`listen` replaces it. Every send with several people creates another
  group — continue an existing one with `send <convId>`.

## Critical patterns

### Cookie management
Every API call must:
1. Read cookies from `accounts/{slug}/RECORD.json`
2. Filter out expired cookies
3. Build `Cookie:` header string
4. Extract `csrf-token` from `JSESSIONID` value (strip surrounding quotes)
5. After response: parse `Set-Cookie` headers with `tough-cookie`, merge them into the
   in-memory jar, and persist by re-reading `COOKIES.json` and merging the new cookies
   into it (`persistSetCookies` in `session.ts`). Never overwrite the file with one
   process's snapshot — a long-running `listen` would clobber a fresh `login`.

### URN construction for send
```
conversationUrn in payload: urn:li:msg_conversation:(urn:li:fsd_profile:{senderUrn},{conversationUrn})
mailboxUrn: urn:li:fsd_profile:{senderUrn}
originToken: UUID v4
trackingId: UUID v4 converted to byte array (see existing message-sender.ts)
```

For **new conversations** (no existing thread), omit `conversationUrn` from the `message` object
entirely — do not set it to empty string. LinkedIn returns 400 if it is present but malformed.

### Per-account proxy (never bypassed)
An account's `config.json` proxy must cover **every** request made with that
account's cookies. The rules, enforced by `tests/unit/proxy-transport.test.ts`:

- All of it lives in `linkedin/api/proxy.ts`. `LinkedInApiClient.request()` applies
  it automatically; any **raw** axios call made with the account's jar must spread
  `...client.transportConfig(url)` (see `media.ts`, `media-upload.ts`, `sse-client.ts`,
  `queryid-capture.ts`), and should map failures with `client.transportError(err)` and
  error statuses with `await client.transportStatusError(status, url)`. Don't use
  global `fetch` for LinkedIn traffic. Every `chromium.launch` passes
  `toPlaywrightProxy(...)`. Structural guard tests fail on a call site that forgets.
- No direct fallback, ever: a proxied request that can't use the proxy throws
  `PROXY_ERROR` naming `host:port` (never the credentials).
- **Bun vs Node**: Bun ignores a custom agent's socket factory and only honours
  `agent.proxy`, so a `tunnel` agent silently went direct in the shipped binary
  while passing on Node. vitest runs on Node — the proxy scenarios therefore run
  again in a Bun subprocess (`bun scripts/proxy-smoke.ts`). Keep both.
- **`NO_PROXY`**: Bun applies it to the target host even with an explicit proxy, and
  snapshots it at startup (deleting it from `process.env` does nothing). So
  `transportConfig(url)` *throws* when NO_PROXY covers the host (`assertNotBypassed`).
  That is why it takes the URL.
- **Who answered?** A proxy that refuses CONNECT (403/429/502/407) hands its status
  back as if it were LinkedIn's. On an error status `proxyStatusFailure` re-asks the
  proxy over a plain socket (`probeProxyConnect`); a non-2xx reply → `PROXY_ERROR`,
  not "session expired" / "rate limited".
- `login --proxy` merges into `config.json` (never replace the file: rate limits and
  the git remote live there); `--no-proxy` removes it.
- `login` can't know the account (hence its proxy) before the session exists. The
  account is `--account`, else `$ALLMAN_ACCOUNT`, else the store's only account (proxy
  only — its cookies/identity are never assumed). With several accounts, any of them
  proxied, and none named, it refuses to run.

### Login flows (browser-agnostic)
`login` only needs a cookie jar, so `commands/login.ts` talks to a `LoginFlow`
(`auth/login-flow.ts`) and never to a browser:

- `local` (default) — `playwright-auth.ts`, headed Chromium launched through the proxy.
- `remote` (`--cdp-url` / `ALLMAN_CDP_URL`) — `cdp-login.ts`, a ~10-method raw CDP
  client over the platform `WebSocket`. No Playwright: `connectOverCDP` does not work
  on Bun (its bundled `ws` never finishes the handshake). Works with any CDP endpoint
  (hosted providers, `--remote-debugging-port`). Read-only on the browser's cookies
  (never `Storage.setCookies` — it may be someone's everyday Chrome). "Logged in" means
  session cookies AND its *own* tab on a logged-in page; every CDP call has a timeout.
  Closes only its own tab; never `Browser.close`. The account proxy is not applied —
  the provider owns that network path.
- `cookies` (`--cookies <file|->`) — `cookie-import.ts`, no browser at all.

Remote and cookie flows return no profile; `login.ts` identifies the session through
the API (`getMyProfile`), and for those flows an unidentified session is never saved
(no "assume it's the named account" fallback — that is local-flow only).
A new flow = another `LoginFlow` from `selectLoginFlow`.

### Rate limiting
Outbound message sends are rate-limited per account. Default: 3000ms between sends.

- Enforced inside `LinkedInApiClient.request()` on every `POST` to the messages endpoint
- State persisted to `rate-state.json` (`lastMessageSentAt`) — survives process restarts
- Configurable via `config.json`: `rateLimit.minMessageIntervalMs`
- **All send paths are automatically rate-limited** — no per-command opt-in needed

### Volume quotas (enrichment + invitations)
Enrichment and connection requests are the two most account-sensitive surfaces,
so they carry **persistent rolling-window volume caps** on top of the spacing
throttles. Defaults are seat-aware — a Sales Navigator seat is the signal that
an account is provisioned for higher-volume work:

| | with SalesNav seat | without |
|---|---|---|
| enrichment | 100 / hour | 25 / day |
| connection requests | 40 / day | 10 / day |

- Implemented in `utils/quota.ts` (pure rolling-window counter) +
  `utils/account-quota.ts` (store binding). Ledgers persist as timestamp arrays
  in `rate-state.json` (`enrichmentTimestamps`, `inviteTimestamps`), so **caps
  survive process restarts** — ten `enrich` runs don't each get a fresh
  allowance.
- Quotas **refuse rather than sleep** (windows are hours/days; blocking would
  hang the CLI). `enrich` stops early and reports when capacity returns;
  `connect` exits non-zero.
- A slot is claimed *before* the request and only for work actually done —
  skipped (already-enriched) records don't burn quota.
- **Counting unit differs by backend**, deliberately: flagship `enrich` charges
  **per profile** (matches the user-facing "100/hour"), while the SalesNav
  connections sweep is a bulk list operation charged per *page* of up to 100
  people — it is not billed as per-person enrichment.
- Override per account in `config.json` → `rateLimit`: `maxEnrichments`,
  `enrichmentWindowMs`, `maxInvitesPerDay`, `minInviteIntervalMs`,
  `maxWithdrawsPerDay`, `minWithdrawIntervalMs`.

### SSE parsing
Stream from `https://www.linkedin.com/realtime/connect?rc=1` with `Accept: text/event-stream`.
Lines arrive as `data: {JSON}`. Extract event type from `topic` field via:
`topic.match(/:(\w+):urn:li-realtime/)` → group 1 is the event type key.

### Read state, reactions, replies (verified live 2026-10)
- `read`: `POST voyagerMessagingDashMessengerConversations/{msg_conversation urn}` with
  `{patch:{$set:{read:true}}}`; `?action=markAllMessagesAsSeen` is HTTP 400 for every URN form.
- `people`: `voyagerMessagingDashMessagingTypeahead?q=typeaheadKeyword&keyword=…&types=List(CONNECTIONS,COWORKERS)`
  — the compose-box lookup. The flagship `voyagerSearchDashClusters` keyword search returns 0 results
  for plain name queries, so don't use it for this.
- `send --reply-to`: a `repliedMessageContent` render unit with **request** keys
  `originalSenderUrn` (participant URN), `originalMessageUrn` (composite `urn:li:msg_message:(me,id)`),
  `originalSendAt`, `messageBody` (`_type` AttributedText). The normalized *response* stores
  `*originalSender`/`*originalMessage`; sending those keys is HTTP 500. Captured from the web client
  and verified live 2026-10-11.
- `media`: `dms/prv/…` attachment URLs need the session cookies; `downloadMedia` fetches with the
  jar (arraybuffer) into `{conv}/media/` (gitignored). Messaging images carry the full URL in
  `vectorImage.rootUrl` with empty `artifacts`.
- `listen` persists reaction summaries and the viewer's own seen receipts onto RECORD/JSONL;
  store commits retry on `.git/index.lock` contention.

### stdout vs stderr
`allman listen` streams NDJSON to **stdout**. All logs, errors, debug output go to **stderr**.
This separation is mandatory — agents parse stdout.

## Commands

```
allman login [--account <slug>] [--proxy host:port[:user:pass] | --no-proxy] [--cdp-url <url> | --cookies <file|->]
allman logout [--account <slug>]
allman status [--account <slug>] [--json]
allman sync [--account <slug>] [--since 3mo|6mo|1y|YYYY-MM-DD]
allman listen [--account <slug>]
allman conversations [--account <slug>] [--json] [--limit N]
allman messages <contact-slug|url|urn|convId> [--account <slug>] [--json] [--limit N]
allman send <contact-slug|url|urn|convId> [text] [--to <target>…] [--reply-to <messageUrn>] [--audio <file> --duration-ms <n> | --file <file>] [--dry-run] [--account <slug>] [--json]
allman send <a,b,…> <text> [--to <target>]... [--dry-run] [--json]   # several people → NEW group thread
allman read <contact-slug|url|urn|convId> [--json]
allman whoami [--refresh] [--json]      # own profile → AUTH.json (name/headline/slug/photo)
allman people <query> [--limit N] [--json]
allman media <contact-slug|url|urn|convId> [--message <urn>] [--limit N] [--json]
allman connections [--salesnav|--flagship] [--limit N] [--csv <path>] [--no-save] [--include-headline] [--enrich [--deep]] [--json]
allman connections-of <slug> [--flagship|--salesnav] [--region <ids>] [--exclude-region <ids>] [--seniority <ids>] [--exclude-seniority <ids>] [--relationship 1st|2nd|all] [--slice] [--limit N] [--csv <path>] [--no-save] [--json]
allman enrich [target] [--deep] [--force] [--limit N] [--json]
allman connect <slug|url|urn> [--note <text>] [--dry-run] [--json]
allman withdraw <slug|url|urn> [--dry-run] [--json]   # withdraw a pending sent invitation
allman store path|commit|status
```

### Connections (network export)
- `connections` (your 1st-degree) uses flagship `relationships/dash/connections`; `connections-of`
  defaults to Sales Navigator (`salesApiLeadSearch`) and falls back to flagship people search
  (`voyagerSearchDashClusters`) when there's no SalesNav seat. `--flagship`/`--salesnav` force a
  backend (no fallback). IDs only — never fetch a profile page.
- SalesNav seat = the `li_a` cookie that `login` captures by visiting `/sales/` (best-effort,
  `--no-salesnav` to skip). The flagship search queryId rotates per deploy and is auto-discovered
  from the live bundle (headless) and cached in `query-cache.json`; `ALLMAN_SEARCH_CLUSTERS_QID`
  overrides.
- Both commands **store by default** (per-entity files + slug symlinks via `ConnectionsStore`,
  git-committed, idempotent firstSeenAt/lastSeenAt). `--csv <path>` also exports; `--no-save` skips
  the store; `--json` streams NDJSON to stdout without storing. Pages are paced with a random 2–8s
  delay (`utils/random-delay.ts`).

### Connections backends (`connections --salesnav|--flagship`)
Two backends with **different identity models** — this is the thing to understand
before touching either:

| | flagship | Sales Navigator |
|---|---|---|
| resource | `relationships/dash/connections` | `salesApiLeadSearch` + `RELATIONSHIP:F` |
| identity | flagship id (`ACo…`) + **public slug** | salesnav id (`ACw…`) + **numeric member id** |
| profile data | none (needs `enrich`, 2 req/person) | title, company, location, about **inline** |
| page size | 100 | 100 (not 25) |
| depth cap | **none** observed | **2500, hard** — `start=2500` → HTTP 400 |
| extras | `connectedAt` | `degree`, `pendingInvitation` |

- **Default: flagship, always.** SalesNav is opt-in via `--salesnav` despite
  being richer, because its 2500 wall silently truncates any larger network.
  Don't "improve" this by defaulting to the seat.
- SalesNav results live in `connections-salesnav/{memberId}.json`, not merged
  into `connections/`, because the search returns no flagship id or slug.
- **The join key exists**: `salesApiProfiles?ids=List(...)` takes *flagship* ids
  and returns salesnav ids, **100 per request** (150 → 400) —
  `resolveSalesnavIdsFromFlagshipIds`. It is a genuine batched lookup over a
  known id set.
- **There is no per-person SalesNav enrichment.** `salesApiProfiles` with a
  field projection returns 400, and without one returns empty shells; rich
  SalesNav data only comes from the search sweep. Do NOT rebuild "SalesNav
  enrichment" by scanning the sweep for particular people — that is a
  brute-force search wearing a lookup's clothes, and it reads thousands of
  profiles to find a handful. Bulk SalesNav data belongs to
  `connections --salesnav`, where enumerating IS the operation.
- Only flagship records have slugs, so only they are usable as
  `allman send <slug>` / `connect <slug>` targets without a lookup.
- Not found (guessed names, all 404): `salesApiConnections`, `salesApiMyNetwork`,
  `salesApiRelationships`, `salesApiLeadLists`, `salesApiSavedLeads`. If a
  higher-capacity SalesNav enumeration endpoint exists, find it by driving the
  SalesNav UI in a browser and watching the network tab — don't guess names.

### Enrichment (`enrich`, `connections --enrich`)
- `connections` stores IDs + name + headline only. `enrich` does the per-profile
  fetch that fills in **title, company, location, about** (and, with `--deep`,
  work history + education + skills), writing them back onto each connection
  record with an `enrichedAt` / `enrichDepth` stamp. Idempotent: skips
  already-enriched records unless `--force` (a core→deep upgrade re-fetches).
- **Split across four resources** (all `identity/dash/*` API calls, not
  profile-page scrapes, so the `no-profile-pages` guard still holds):
  `profiles?q=memberIdentity` (name/headline/location/about),
  `profilePositions?q=viewee` (title/company/history),
  `profileEducations?q=viewee`, `profileSkills?q=viewee`.
  The core resource carries **no** positions/education/skills — verified against
  live responses — so title/company *always* costs a second request. Core = 2
  requests/profile, `--deep` = 4. The `?q=viewee` sub-resources take no
  decorationId, so they're immune to decoration rotation; only the core one
  needs `ALLMAN_PROFILE_DECORATION` if LinkedIn rotates it. `memberIdentity`
  accepts a slug **or** a flagship profile id.
- **Order matters**: `included[]` is unordered — resolve `data["*elements"]` to
  get LinkedIn's display order. Someone with several concurrent roles (CTO at
  one company, venture partner at another) reports the wrong current employer
  if you trust `included[]` order. Same idiom as `parseConnectionsResponse`.
- Location lives at `profile.geoLocation["*geo"]` → resolve into `included`.
  Never fall back to "any Geo in the graph": the graph also carries a
  country-level Geo, which silently downgrades a metro area to "United States".
- The legacy `identity/profiles/{slug}/profileView` aggregate (one call for
  everything) now returns **HTTP 410 Gone**.
- Fetches are paced with the same random 2–8s page delay. `enrich <slug>`
  enriches one person (adding them to the store if new).

### Connection requests (`connect`)
- `POST voyagerRelationshipsDashMemberRelationships?action=verifyQuotaAndCreateV2`
  with `{ invitee: { inviteeUnion: { memberProfile } }, customMessage? }`; success =
  an `invitationUrn` in the response. Sent invites are stored under
  `{profileId}/invitations/{inviteeId}.json` (+ slug symlink).
- **Conservative by default**: refuses to re-invite anyone already in
  `connections/` or already recorded in `invitations/`; caps the note at 300
  chars (`MAX_NOTE_LENGTH`); rate-limits invites on their **own** slow throttle
  (`rateLimit.minInviteIntervalMs`, default 60s, persisted as
  `rate-state.json:lastInviteSentAt`). A 403 is surfaced as a likely
  invitation-quota hit. `--dry-run` previews without sending.
- The pre-check is **local by necessity**: LinkedIn's `memberRelationships`
  REST resource returns HTTP 400 for every documented URL form (verified live
  2026-08-08; the `MemberRelationshipV2` decoration still exists in the bundle,
  so the data moved behind GraphQL). See `endpoints/relationships.ts`. A store
  miss means "not known locally", not "definitely not connected" — LinkedIn
  still rejects true duplicates server-side.

### Withdrawing invitations (`withdraw`) — verified live 2026-11-30
- LinkedIn's invitation manager is **SDUI**, not voyager REST: it posts actions to
  `/flagship-web/rsc-action/actions/…` and answers with a React Server Components
  stream (`<id>:<json>` lines, `application/octet-stream`) that axios returns as a
  **string**. Both calls go through `LinkedInApiClient.request()` like everything
  else (cookies, csrf, proxy); the default voyager headers are accepted. Captured
  from the web client — see the header comment in `endpoints/invitations.ts`.
- **List** — `POST actions/pagination?sduiid=…pagers.mynetwork.scribeSentInvitationManagerList`,
  `invitationStartIndex` 0, 10, 20… (page size is fixed at 10, newest first). We
  parse only each card's Withdraw-button payload (`profileUrn`, `inviteeVanityName`,
  `firstName`, `lastName`, `invitationUrn.invitationId`): every `"payload":{…}` is
  brace-matched and `JSON.parse`d as ONE object that must itself hold both ids, so
  an id is never paired with a neighbouring card's profile. Don't parse anything
  else out of the stream.
- **The list fails closed** (`readSentInvitationsPage`, `SentListUnreadableError`):
  a body that isn't an RSC stream, an invitation id in the stream that no parsed
  card owns, or hitting the 100-page cap is `list_unreadable` — never "not
  pending". `findSentInvitation` returning `invitation: null` means the whole
  list was read.
- **Withdraw** — `POST actions/server-request?sduiid=…requests.mynetwork.addaWithdrawInvitation`.
  Required: `profileUrn` (a **bare** profile id, no `urn:li:` prefix) and
  `invitationUrn: { invitationId }`. Names/vanity only personalise the toast.
- **Outcomes**: success = HTTP 200 with `response.errors: []`; unknown invitation =
  HTTP 200 with `errors: [{ message: "Failed to withdraw invitation (response code: null)" }]`;
  malformed id = HTTP 500. `parseWithdrawResponse` treats anything it can't
  recognise as a failure. **The call is idempotent** — an already-withdrawn
  invitation also returns success.
- **Flow** (`commands/withdraw.ts`): local `invitations/` record → one request
  (the stored id is trusted on purpose — the list walk is the rare path);
  otherwise walk the sent list (1–3s between pages) and create a record with
  `origin: "linkedin"`, `sentAt: null`. Success stamps `withdrawnAt`.
- **A `withdrawnAt` record short-circuits for 20 days only** (`WITHDRAWN_TRUST_MS`
  = LinkedIn's 3-week block − 1 day). Older than that, the record is never used
  as the thing to withdraw: the sent list decides (new pending invitation →
  withdraw it; none → "already withdrawn", confirmed).
- **Logging**: every non-dry-run run that reaches a session appends to
  `invitations/withdrawals.jsonl` — success or failure (`reason`: `not_pending` |
  `already_connected` | `rejected` | `list_unreadable` | `quota_exceeded` |
  `request_failed`) — and commits *before* the non-zero exit (`output.error(…, 1)`
  exits immediately, so nothing may come after it). **`--dry-run` writes and
  commits nothing**, on any path. After a successful withdraw the log line is
  written first, then the record; a failed write warns but never hides the
  withdraw.
- **Limits**: 5s spacing + 50/rolling day (`AccountQuota` kind `withdraw`,
  `rate-state.json:withdrawTimestamps`, `rateLimit.maxWithdrawsPerDay`), same for
  seat and no seat. Each list-path withdraw re-walks the list from page 0.
- **Policy** (linkedin.com/help/linkedin/answer/a568295): withdraw any time before
  acceptance; recipient not notified; no re-invite to the same member for up to
  3 weeks (`REINVITE_COOLDOWN_MS` — `connect` refuses inside it, allows after);
  can't be restored; no bulk withdraw (one per run, `rateLimit.minWithdrawIntervalMs`,
  default 5s, persisted as `rate-state.json:lastWithdrawAt`).

## Environment variables

```
ALLMAN_STORE        Override default store path (default: ./.allman)
ALLMAN_ACCOUNT      Default account slug
ALLMAN_SEARCH_CLUSTERS_QID  Override the flagship people-search queryId (else auto-discovered)
ALLMAN_PROFILE_DECORATION   Override the `enrich` profile decoration (else FullProfile default)
PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH  Use existing Chromium
ALLMAN_CDP_URL      Remote browser CDP endpoint for `login` (same as --cdp-url)
```

## Development

```bash
bun install
bun run dev          # runs src/index.ts directly
bun test             # vitest
bun run build        # bun build --compile → dist/allman
```

Never install packages without using `bun add <package>` (or `bun add -d <package>`
for dev deps). Always install to get the latest version — don't assume a version exists.

## Testing

Unit tests: `tests/unit/` — no network, no filesystem side effects (use temp dirs).
Integration tests: `tests/integration/` — mock axios, assert file store state.

Use `vitest`'s `vi.mock` for axios. Use real temp directories (via `os.tmpdir()`) for
store tests — don't mock the filesystem.

Recorded LinkedIn API fixtures go in `tests/fixtures/`.
