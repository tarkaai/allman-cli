# allman

LinkedIn messenger from the CLI. File-backed, git-versioned, designed for AI agents and humans.

Messages are stored locally as JSONL files in a git repository. All reads come from disk. Network calls go to LinkedIn's private APIs using cookies captured via a headed Playwright browser session.

> **Want an inbox on top of this?** Two front-ends build on this CLI and bundle the `allman` binary, so installing either gets you both: [`tarkaai/allman-tui`](https://github.com/tarkaai/allman-tui), the terminal inbox, and [`tarkaai/allman-mac`](https://github.com/tarkaai/allman-mac), the native macOS menu bar app.

---

## Installation

### From GitHub Releases (Linux and macOS, x64 and arm64)

```bash
curl -fsSL https://raw.githubusercontent.com/tarkaai/allman-cli/main/install.sh | bash
```

Pin a version or change the install prefix:

```bash
curl -fsSL .../install.sh | VERSION=v0.4.0 bash
curl -fsSL .../install.sh | PREFIX=$HOME/.local bash
```

Or grab a binary directly from the [releases page](https://github.com/tarkaai/allman-cli/releases).

### From source

Requires [Bun](https://bun.sh) (latest, via asdf or direct install).

```bash
git clone git@github.com:tarkaai/allman-cli.git
cd allman-cli
bun install
bun run build          # produces dist/allman
```

Add `dist/allman` to your `$PATH`, or run directly with:

```bash
bun run dev -- <command> [options]
```

Playwright's Chromium browser is required for login only:

```bash
allman install-browsers
# or, from a source checkout only: bunx playwright install chromium
```

`allman install-browsers` installs the Chromium revision matching the Playwright embedded in the
binary. A bare `npx`/`bunx playwright install chromium` run outside a checkout resolves the *latest*
Playwright, which fetches a different revision that `allman login` won't find.

---

## Quick start

```bash
allman login                       # opens browser, saves session
allman sync                        # pull conversation history (default: since last sync)
allman conversations               # list conversations
allman messages sarah-chen         # show messages with sarah-chen
allman send sarah-chen "Hey!"      # send a message
allman send sarah-chen,jamie-rivera "Hey both!"   # start a group thread
allman listen                      # stream real-time events to stdout as NDJSON
```

---

## Commands

### Global flags

All commands accept these flags:

| Flag | Description |
|------|-------------|
| `-a, --account <slug>` | Account to use (default: `$ALLMAN_ACCOUNT`, or the only account if there is one) |
| `-s, --store <path>` | Store directory (default: `$ALLMAN_STORE`, or `./.allman`) |
| `--json` | Output as machine-readable JSON (stdout) |
| `--debug` | Verbose debug output to stderr |

---

### `allman login`

Authenticate with LinkedIn. All `login` needs is the session's cookies, so it is agnostic about where the login happens. Pick a flow:

| Flow | Flag | What happens | Needs locally |
|------|------|--------------|---------------|
| **Local browser** (default) | — | Opens a headed Chromium window; you log in there. | Playwright's Chromium |
| **Remote browser** | `--cdp-url <url>` | Attaches over the Chrome DevTools Protocol to a browser running somewhere else — a hosted provider such as Browserbase, Browserless or Steel, or any Chromium-family browser started with `--remote-debugging-port`. You log in through that browser's own window / live view. | Nothing |
| **Cookie import** | `--cookies <file>` | Imports cookies from a login done anywhere, by any means. No browser involved. | Nothing |

```bash
# Local browser
allman login
allman login --account your-account
allman login --proxy host:port
allman login --proxy host:port:username:password

# Remote browser over CDP
allman login --cdp-url 'wss://<your-provider-connect-url>'     # hosted browser session
allman login --cdp-url http://127.0.0.1:9222                   # chrome --remote-debugging-port=9222

# Cookies from any other login flow
allman login --cookies cookies.json
some-tool-that-prints-cookies | allman login --cookies -
```

On success, writes `AUTH.json` and `COOKIES.json` to the store and creates a slug symlink for the account. The remote and cookie flows don't scrape a profile; the account is identified through the API after the session is captured.

**Remote browser (`--cdp-url`).** Create a browser session with your provider and pass its CDP connect URL (`ws://`, `wss://`, or an `http(s)://` debugging endpoint). The CLI opens a tab on the LinkedIn login page, waits (5 minutes by default, `LOGIN_TIMEOUT_MS`) until that tab is on a logged-in LinkedIn page, reads the LinkedIn cookies, closes only its own tab, and detaches — it never shuts the browser down. If you log in in a different tab, it re-checks through its own. It only reads cookies from the remote browser and never writes any, so an existing session there is left alone. It speaks raw CDP, so no Playwright or local Chromium is required. Connect URLs usually embed an API key; the CLI prints only the scheme and host. `ALLMAN_CDP_URL` sets the endpoint without a flag.

**Cookie import (`--cookies`).** Accepts, auto-detected: a JSON cookie array (Playwright, Puppeteer, CDP, browser-extension exports), a Playwright `storageState` / tough-cookie object with a `cookies` array, a Netscape `cookies.txt`, or a raw `Cookie:` header value. Only `linkedin.com` cookies are kept; an unexpired `li_at` and `JSESSIONID` are required. Use `-` to read from stdin. If LinkedIn does not confirm who the session belongs to, nothing is saved. This is the escape hatch for browsers that don't speak CDP (Firefox, Safari) and for login automation you run yourself.

**Options:**

| Flag | Description |
|------|-------------|
| `--account <slug>` | Account name to create or re-authenticate |
| `--proxy <spec>` | HTTP proxy for this account, saved to `config.json`. `host:port`, `host:port:user:pass`, or `http://user:pass@host:port`. See [Proxy support](#proxy-support). |
| `--no-proxy` | Remove the account's saved proxy |
| `--cdp-url <url>` | Log in with a remote browser over CDP instead of launching one |
| `--cookies <file>` | Log in by importing cookies (`-` for stdin) |
| `--no-salesnav` | Skip the optional Sales Navigator seat capture (browser flows) |

---

### `allman logout`

Clear session cookies for an account. Does not delete message history.

```bash
allman logout
allman logout --account your-account
```

---

### `allman status`

Show authentication status for one or all accounts.

```bash
allman status
allman status --account your-account
allman status --json
```

Output includes: profile slug, name, auth status, cookie validity, last sync time, proxy, and store path.

---

### `allman start`

Verify auth (login if needed), sync from the last sync date, then run `listen` indefinitely. Designed as a single entrypoint for daemon use.

```bash
allman start
allman start --account your-account
```

---

### `allman sync`

Pull conversation history from LinkedIn into the local store.

```bash
allman sync                         # sync all conversations since last sync
allman sync --since 3mo             # sync all conversations from 3 months ago
allman sync --since 2025-01-01      # sync from a specific date
allman sync sarah-chen              # sync only this conversation
```

**Behavior:**
- Default window: since `lastSyncAt` in `AUTH.json`. Falls back to 90 days if no prior sync.
- Fetches conversation list, then messages for each conversation.
- Resolves the contact's LinkedIn `publicIdentifier` (slug) via the profile API, with exponential backoff on rate limits.
- Writes `RECORD.json` and `messages/YYYY-MM.jsonl` files for each conversation.
- Auto-commits the store on completion.

**Options:**

| Flag | Description |
|------|-------------|
| `[conversation]` | Sync a single conversation (slug, profileId, or convId) |
| `--since <duration\|date>` | Duration (`1h`, `3d`, `1w`, `3mo`, `1y`) or ISO date (`YYYY-MM-DD`) |

---

### `allman listen`

Stream real-time LinkedIn events to **stdout** as NDJSON. All logs go to stderr.

```bash
allman listen
allman listen --account your-account

# Pipe to a handler
allman listen | while read -r event; do
  echo "Event: $event"
done
```

**Event types emitted:**

| Event | Description |
|-------|-------------|
| `connected` | SSE connection established |
| `heartbeat` | Keep-alive (every 60s) |
| `message.received` | Inbound message from a contact |
| `message.sent` | Outbound message echo (confirming delivery) |
| `typing` | Contact is typing |
| `read_receipt` | Contact read a message |
| `reaction` | Reaction added or removed |

Each event is a JSON object on a single line. Example:

```json
{"event":"message.received","account":"ACoAA...","timestamp":1704067200000,"conversation":{"urn":"urn:li:messagingThread:...","convId":"2-abc123","name":"Sarah Chen","slug":"sarah-chen"},"from":{"urn":"urn:li:fsd_profile:...","name":"Sarah Chen"},"message":{"urn":"urn:li:messagingMessage:...","body":"Hey, got a minute?","isFromMe":false}}
```

**Behavior:**
- Reconnects automatically with exponential backoff (1s → 2s → 4s → ... → 60s).
- Sends a heartbeat POST to LinkedIn every 60s to keep the connection alive.
- Persists received messages to the local store (JSONL files).
- Appends inbound messages to `INBOX.jsonl` (gitignored) for hook-based integrations.
- Schedules a debounced git commit after each new message (5s debounce).
- Fetches missing message body from the API when SSE delivers an empty body.
- Fetches and upserts conversation metadata for unknown conversations on first contact.

---

`listen` also keeps the store current for two things the realtime stream carries that a sync would
otherwise only catch later: reaction summaries (added or removed on linkedin.com) are written onto
the stored message, and your own seen receipts (you read the thread on linkedin.com or your phone)
flip the record to read.

### `allman conversations` (alias: `convs`)

List conversations from the local store, sorted by most recent activity.

```bash
allman conversations
allman conversations --limit 20
allman conversations --json
```

**Options:**

| Flag | Default | Description |
|------|---------|-------------|
| `-n, --limit <n>` | 50 | Max conversations to show |

---

### `allman messages <conversation>`  (alias: `msgs`)

Show messages for a conversation. Auto-syncs if the conversation is not found locally or if the last sync was more than 1 minute ago.

```bash
allman messages sarah-chen
allman messages sarah-chen --limit 100
allman messages sarah-chen --since 2025-01-01
allman messages "https://www.linkedin.com/in/sarah-chen"
allman messages "urn:li:messagingThread:2-abc123"
allman messages sarah-chen --no-sync   # skip auto-sync
```

The `<conversation>` argument accepts:
- LinkedIn profile slug (e.g. `sarah-chen`)
- LinkedIn profile URL (e.g. `https://www.linkedin.com/in/sarah-chen`)
- Conversation URN (e.g. `urn:li:messagingThread:2-abc123`)

**Options:**

| Flag | Default | Description |
|------|---------|-------------|
| `-n, --limit <n>` | 50 | Max messages to show |
| `--since <date>` | — | ISO date filter |
| `--no-sync` | — | Skip auto-sync |

---

### `allman send <to> [text]`

Send a message to a LinkedIn contact.

```bash
allman send sarah-chen "Hey, how are you?"
allman send "https://www.linkedin.com/in/sarah-chen" "Hello!"
allman send "urn:li:messagingThread:2-abc123" "Following up"
allman send 2-abc123 "Following up"                              # bare conversation id (1:1 or group)
```

The `<to>` argument accepts a slug, profile URL, profile URN, conversation URN, or a bare conversation id.

**Behavior:**
- **Pre-send sync**: fetches the 10 most recent messages before sending. If there are new inbound messages since the last sync that arrived after your last reply, the send is **aborted** and the new messages are shown. Re-run after reading them.
- **New conversations**: if no existing thread is found (in local store or via LinkedIn API), starts a new conversation.
- **Rate limiting**: minimum 3000ms between sends (configurable). State persisted to `rate-state.json` across process restarts.
- Stores the sent message locally and commits the store.

#### Group threads

Several people start a **new group conversation**. List them comma-separated in `<to>` and/or repeat `--to`; each one is a slug, profile URL, or `urn:li:fsd_profile:…` URN (conversation ids are not people and are refused):

```bash
allman send sarah-chen,jamie-rivera "Hi both — can we find 30 minutes this week?"
allman send sarah-chen --to jamie-rivera --to urn:li:fsd_profile:ACoAAEXAMPLE000001 "Hi all"
allman send sarah-chen,jamie-rivera "Hi both" --dry-run        # show the resolved people + plan, send nothing
```

- Every recipient is resolved before anything is sent (local 1:1 record first, then the profile lookup); you and duplicates are dropped. If only one person is left, it is an ordinary 1:1 send.
- One request creates the thread and delivers the message — the same call the LinkedIn web client makes.
- **Each run creates another group**, even with the same people. To keep talking in a group you already have, address it by its conversation id: `allman send <convId> "…"` (see `allman conversations`).
- The new thread is stored like any group synced by `sync`/`listen` (`isGroup`, `participants[]`, no slug alias) and `--json` reports its `convId`. If LinkedIn does not confirm the thread right away, a provisional record is written and the next `allman sync` fills it in.
- `--reply-to` needs an existing thread, so it cannot be combined with several recipients.

---

Reply to a specific message (LinkedIn renders the quoted original above your text):

```bash
allman send jamie-rivera "Thursday works" --reply-to urn:li:messagingMessage:2-…
```

The message must already be synced locally; any URN form from `allman messages --json` works.
Verified live: the quoted original renders on linkedin.com exactly as a reply sent from the web client.

#### Voice notes and file attachments

```bash
allman send sarah-chen --audio note.m4a --duration-ms 12300        # voice note (text optional)
allman send sarah-chen "see attached" --file deck.pdf              # file attachment
allman send sarah-chen,jamie-rivera --file deck.pdf "for you both" # works for new groups too
allman send sarah-chen --audio note.m4a --duration-ms 12300 --dry-run --json   # plan only, sends nothing
```

- `--audio <file>` sends a voice note; the file must be audio (`m4a`, `aac`, `mp3`, `wav`, `ogg`, `caf`) and **`--duration-ms` is required** — the length in milliseconds, a positive integer, as your recorder reported it. The container is not parsed.
- `--file <file>` sends any file as an attachment. One attachment per send; `[text]` may be omitted when either flag is given.
- Attachments are capped at **20 MB**; the file is read and checked (size, type, duration) before any request is made.
- The upload follows the web client's attachment flow: upload-metadata request → PUT the bytes → `createMessage` with an `audio` / `file` render unit. The sent bytes are cached beside the thread as `{conv}/media/<messageId>-<index>.<ext>` (the same name `allman media` writes) so front-ends render them from disk.
- **The upload endpoint and render-unit shapes are modelled on the web client and have not been verified live yet.** `--dry-run` prints exactly what would go out, and `ALLMAN_AUDIO_UPLOAD_TYPE` / `ALLMAN_FILE_UPLOAD_TYPE` override the upload type if LinkedIn's enum differs.

### `allman search <query>`

Search contacts and conversations by name, slug, or profile ID. Fuzzy matching with confidence scores.

```bash
allman search "sarah"
allman search "ali smi"    # matches "Alice Smith"
allman search sarah-chen
allman search --limit 5 "sarah"
allman search --json "sarah"
```

**Confidence scoring:**

| Score | Match type |
|-------|-----------|
| 100 | Exact slug or profile ID |
| 95 | Exact name (case-insensitive) |
| 80 | Name starts with query |
| 70 | Every query word matches a word start in name (`"ali smi"` → `"Alice Smith"`) |
| 60 | Name or slug contains query as substring |
| 40 | Any query word found in name or slug |

**Options:**

| Flag | Default | Description |
|------|---------|-------------|
| `-n, --limit <n>` | 10 | Max results |

---

### `allman media <conversation>`

Download a conversation's attachments — images, files, voice notes, video — into the store.

```bash
allman media jamie-rivera                      # everything in the newest 200 messages
allman media jamie-rivera --message <urn> --json
```

Files land in `{account}/{convId}/media/{messageId}-{index}.{ext}` and are **gitignored** (binary
blobs don't belong in the store's history). Already-present files are skipped, so front-ends can
call this every time a thread opens. The private `dms/prv/…` CDN URLs only work with the session
cookies, which is why the download goes through the CLI rather than a front-end fetching them.
Records synced before the parser captured media URLs are handled by reading the raw payload.

### `allman whoami`

The signed-in member's own profile — name, headline, slug and photo — cached in `AUTH.json`.
`allman login` only captures what the browser shows, which is often incomplete, so front-ends
call this to label the account. Fetched from LinkedIn once when the name is missing, or on demand.

```bash
allman whoami
allman whoami --refresh --json
```

### `allman people <query>`

Find people you can message, by name — the same lookup as linkedin.com's "New message" box
(your connections and coworkers). Read-only.

```bash
allman people "jane roe"                 # name, degree, headline
allman people "jane roe" --limit 5 --json
```

Each result carries the `slug` you need for `allman send <slug>` / `allman connect <slug>`,
the profile id, headline, picture, and `convId` when a local thread already exists. Slugs come
from the local store (a conversation or exported connection) when the person is known, otherwise
one profile lookup per result.

### `allman read <target>`

Mark a conversation as read on LinkedIn (and in the local record).

```bash
allman read jamie-rivera
allman read https://www.linkedin.com/in/jamie-rivera/ --json
```

Front-ends call this when a thread is opened so the unread state on linkedin.com matches what you
have actually seen. Uses the web client's partial update on the conversation (`{"patch":{"$set":{"read":true}}}`);
the `markAllMessagesAsSeen` action returns HTTP 400.

### `allman inbox`

Show new messages since the last time `inbox` was run (watermark-based). Syncs first, then scans all conversations for inbound messages newer than the watermark.

```bash
allman inbox
allman inbox --since 1h        # override watermark
allman inbox --no-mark         # don't advance the watermark
allman inbox --limit 10
allman inbox --json
```

The watermark is stored in `inbox-state.json` (gitignored). On first run, defaults to 24 hours ago.

Per-conversation read tracking: if you sent a message to a conversation, that conversation is considered read up to the time of your send, so it won't appear in `inbox` unless a reply arrives after that.

**Options:**

| Flag | Description |
|------|-------------|
| `--since <duration\|date>` | Override watermark (`1h`, `3d`, `1w`, or ISO date) |
| `--no-mark` | Don't advance the watermark after viewing |
| `-n, --limit <n>` | Max conversations to show |

---

### `allman grep <query>`

Full-text search across all locally stored message bodies. Scans JSONL files directly.

```bash
allman grep "project proposal"
allman grep "contract" --since 3mo
allman grep "meeting" --limit 100
allman grep "invoice" --json
```

Results are sorted newest-first.

**Options:**

| Flag | Default | Description |
|------|---------|-------------|
| `--since <duration\|date>` | — | Only search messages after this date |
| `-n, --limit <n>` | 50 | Max results |

---

### `allman connections`

Export your 1st-degree LinkedIn connections into the store. Random 2–8s delay between pages, no profile-page scraping.

**Two backends.** The flagship API is the default; `--salesnav` opts into Sales Navigator, which returns profile data inline but **cannot see past 2,500 connections**.

| | flagship (default) | Sales Navigator (`--salesnav`) |
|---|---|---|
| Identifies people by | flagship ID + **public slug** | SalesNav ID + **numeric member ID** |
| Profile data included | no — run `allman enrich` | **yes** — title, company, location, about |
| Result ceiling | **none** — your whole network | **2,500, hard** (`start=2500` → HTTP 400) |
| Also gives you | `connectedAt` | `degree`, `pendingInvitation` |
| Stored in | `connections/` | `connections-salesnav/` |

> **Why flagship is the default even with a seat:** Sales Navigator refuses to paginate past 2,500 results, so on any network larger than that it would silently return only part of it — hence opt-in. The flagship resource has no such cap.

> **The two stores don't merge automatically.** SalesNav search returns no public slug, so its records live separately and only flagship records can be passed straight to `allman send` / `allman connect`.

```bash
allman connections                       # store all connections (per-file + symlinks), git-committed
allman connections --limit 500           # cap the number fetched
allman connections --csv ./conns.csv     # also export a CSV
allman connections --no-save --csv x.csv # CSV only, don't write the store
allman connections --json                # stream NDJSON to stdout (ephemeral; no store write)
allman connections --include-headline    # also store the headline
allman connections --enrich              # also fetch each connection's full profile
allman connections --enrich --deep       # ...including work history, education, skills
allman connections --salesnav            # force Sales Navigator (rich data, no slugs)
allman connections --flagship            # force flagship (slugs, needs `enrich`)
```

Writes `{myProfileId}/connections/{flagshipId}.json` per connection plus a `{slug} -> {flagshipId}.json` symlink. Re-running is idempotent: `firstSeenAt` is preserved and `lastSeenAt` is refreshed.

**Options:**

| Flag | Default | Description |
|------|---------|-------------|
| `-n, --limit <n>` | all | Max connections to fetch |
| `--page-size <n>` | 100 | Results per request (max 500) |
| `--csv <path>` | — | Also export a CSV to this path |
| `--no-save` | — | Don't write to the store (use with `--csv`) |
| `--include-headline` | — | Include the LinkedIn headline |
| `--enrich` | — | After storing, fetch each connection's full profile (see `allman enrich`) |
| `--deep` | — | With `--enrich`: also fetch work history, education, and skills |
| `--salesnav` | auto | Force Sales Navigator (errors without a seat) |
| `--flagship` | auto | Force the flagship backend |
| `--json` | — | Stream NDJSON to stdout (no store write) |

---

### `allman connections-of <slug>`

List the 1st-degree connections of another person (`<slug>` = a LinkedIn slug or profile URL). Results are stored under `connections-of/{targetId}/`.

Two backends, chosen automatically:
- **Sales Navigator** (default when the account has a seat): `salesApiLeadSearch` with a `CONNECTION_OF` filter. Returns SalesNav id + numeric member id. **1,000-result cap per search** — pass `--slice` for bigger networks.
- **Flagship** (fallback, or `--flagship`): `voyagerSearchDashClusters` people search with `connectionOf` + `network=[S]`. Returns flagship id + numeric member id + slug. ~1,000-result cap. The (rotating) queryId is discovered from the live bundle and cached in `query-cache.json`.

```bash
allman connections-of jane-doe                 # auto: SalesNav if a seat exists, else flagship
allman connections-of jane-doe --flagship      # force flagship (no fallback)
allman connections-of jane-doe --salesnav      # force SalesNav (errors without a seat)
allman connections-of jane-doe --csv ./x.csv   # also export a CSV
allman connections-of jane-doe --json          # stream NDJSON (no store write)
allman connections-of jane-doe --slice         # network > 1,000: split by region, then seniority, and merge
allman connections-of jane-doe --region bay,seattle          # only Bay Area + Seattle
allman connections-of jane-doe --exclude-region us --seniority exec   # non-US VPs, CXOs, owners
allman connections-of jane-doe --relationship 1st            # only your mutuals with Jane
allman connections-of jane-doe --relationship all --slice    # her whole network: mutuals + 2nd-degree
```

**Mutuals are left out by default.** The search asks for Jane's connections who are 2nd-degree to you, so your own connections who also know Jane (the mutuals LinkedIn shows on her profile) are not returned. `--relationship 1st` returns only those mutuals; `--relationship all` returns both halves, which is Jane's whole visible network.

**Getting past the 1,000-result cap.** A single Sales Navigator search returns at most 1,000 results, whatever `total` it reports. `--slice` probes the total with a one-result request and, when it exceeds the cap, partitions the search by region (Bay Area, Seattle, rest of US, non-US) and then by seniority (VP/CXO/Owner vs. the rest), pulls each slice, and merges them by SalesNav id. Slices overlap a little on LinkedIn's side and the unfiltered total undercounts, so the merged count can exceed the reported total. A slice still over the cap after both splits is truncated with a warning.

`--region`, `--exclude-region`, `--seniority`, and `--exclude-seniority` take comma-separated LinkedIn ids or aliases (`bay` = 90000084, `seattle` = 90000091, `us` = 103644278; `vp` = 300, `cxo` = 310, `owner` = 320, `exec` = all three). With `--slice`, explicit filters form the base of every slice, and a split is skipped when your filters already include a value for that facet (`--region bay --slice` goes straight to the seniority split; with both an included region and an included seniority there is nothing left to split, so the search is pulled as one slice and truncated at the cap). These facets exist only on Sales Navigator, so they error out on the flagship backend.

> Only works for people whose network LinkedIn exposes to you (generally your own 1st-degree connections). If a search returns nothing, the command stops before paginating further.

**Options:**

| Flag | Default | Description |
|------|---------|-------------|
| `-n, --limit <n>` | backend cap | Max results to fetch |
| `--flagship` | — | Force flagship (no fallback) |
| `--salesnav` | — | Force Sales Navigator (no fallback; errors without a seat) |
| `--region <ids>` / `--exclude-region <ids>` | — | SalesNav only: geo ids or aliases (`bay`, `seattle`, `us`) |
| `--seniority <ids>` / `--exclude-seniority <ids>` | — | SalesNav only: seniority ids or aliases (`vp`, `cxo`, `owner`, `exec`) |
| `--slice` | — | SalesNav only: partition the search to get past the 1,000-result cap |
| `--csv <path>` | — | Also export a CSV to this path |
| `--no-save` | — | Don't write to the store (use with `--csv`) |
| `--json` | — | Stream NDJSON to stdout (no store write) |

The SalesNav seat is captured automatically by `allman login` (it visits Sales Navigator once and saves the `li_a` cookie); `allman login --no-salesnav` skips that step.

---

### `allman enrich [target]`

Turn stored connections (IDs + name) into full **profiles**: current title, company, location, and About — plus, with `--deep`, full work history, education, and skills. Results are written back onto each connection record with an `enrichedAt` stamp, so re-runs skip already-enriched people (unless `--force`). Fetches use the flagship profile **API** (no profile-page scraping) and are paced with the same 2–8s delay as `connections`.

LinkedIn serves this across several resources, so enriching one person costs **2 requests** (4 with `--deep`). Budget accordingly on large networks — that's why `--limit` exists.

```bash
allman connections                 # first, pull the connection list
allman enrich                      # then fill in profiles (core fields)
allman enrich --deep               # include work history, education, skills
allman enrich --limit 200          # only fetch 200 profiles this run
allman enrich --force              # re-fetch even already-enriched records
allman enrich sarah-chen           # enrich a single person (adds them if new)
allman enrich --json               # stream enriched records as NDJSON
```

**Options:**

| Flag | Default | Description |
|------|---------|-------------|
| `[target]` | — | A slug, URL, or profile URN to enrich one person (omit to enrich all stored connections) |
| `--deep` | — | Also fetch work history, education, and skills |
| `--raw` | — | Also store LinkedIn's untouched payloads on each record — see below |
| `--force` | — | Re-fetch even connections already enriched |
| `-n, --limit <n>` | all | Max profiles to fetch this run |
| `--json` | — | Stream enriched records to stdout as NDJSON |

> Enriching reads only what your own LinkedIn session already shows you. `ALLMAN_PROFILE_DECORATION` overrides the profile decoration if LinkedIn rotates it.

`--raw` keeps LinkedIn's untouched entity payloads on each record under `raw`, so you can see what the parsers dropped. They are roughly 10x the size of the parsed record — at ~9,000 connections that is a third of a gigabyte in a git-versioned store, rewritten on every pass — so turn it on for a sample when you suspect a field is missing, not for a bulk run.

#### Rate limits

Profile enrichment and connection requests are the two endpoints most likely to get an account restricted, so both carry a **volume cap that persists across runs** — closing the CLI and re-running does not hand you a fresh allowance. Defaults depend on whether you have a Sales Navigator seat:

| | With a SalesNav seat | Without |
|---|---|---|
| **Enrichment** | 100 / hour | 25 / day |
| **Company lookups** | 500 / hour | 100 / day |
| **Connection requests** | 40 / day | 10 / day |

Company lookups keep their own ledger rather than sharing the enrichment one: they read org pages on a different LinkedIn resource, so resolving employers never eats the budget for enriching people. When a cap is hit, `enrich` and `companies` stop early and tell you when capacity returns; `connect` refuses. Already-enriched records that get skipped don't consume quota. The Sales Navigator connections sweep is a bulk list operation and is *not* billed per person.

Override per account in `config.json`:

```json
{
  "rateLimit": {
    "maxEnrichments": 100,
    "enrichmentWindowMs": 3600000,
    "maxCompanyLookups": 500,
    "companyWindowMs": 3600000,
    "maxInvitesPerDay": 40,
    "minInviteIntervalMs": 60000
  }
}
```

> These limits exist to protect your account. Raising them is your call and your risk — LinkedIn enforces its own limits server-side regardless.

---

### `allman companies [target]`

Resolve the companies behind stored work history. Every position carries a `companyUrn`, so the employer can be looked up directly instead of guessing a domain from the company name.

```bash
allman companies                   # resolve every employer referenced by stored connections
allman companies --current-only    # only people's current employers
allman companies --limit 200       # cap how many to fetch this run
allman companies --force           # re-fetch companies already stored
allman companies urn:li:fsd_company:100001   # resolve one company
allman companies example-corp      # ...by slug or numeric id too
```

A URN or numeric id is fetched directly. A vanity slug costs one extra request first, to resolve it to an id.

Records land in `{myProfileId}/companies/{id}.json`, shared by everyone who works there, with a `{universalName} -> {id}.json` symlink. Re-running is idempotent and merges: a later, sparser response never downgrades a known value to null.

| Field | Notes |
|---|---|
| `website` | The company's own site (`companyPageUrl`) — not the LinkedIn page |
| `staffCount`, `staffCountRange` | Exact headcount when exposed, plus the band (e.g. `{start: 2, end: 10}`) |
| `industries` | Standardized industry names |
| `foundedYear`, `companyType`, `specialties`, `headquarters` | From the company profile |
| `followerCount`, `logoUrl` | `logoUrl` is a signed CDN URL and expires — a cache, not a permalink |
| `autoGenerated` | True for LinkedIn's machine-created stub pages — weak evidence about the firm |

| Option | Default | Description |
|---|---|---|
| `[target]` | — | A company URN, numeric id, or LinkedIn company slug to resolve one company |
| `--current-only` | — | Only resolve employers of people's current roles |
| `--force` | — | Re-fetch companies already stored |
| `-n, --limit <n>` | all | Max companies to fetch this run |
| `--json` | — | Stream resolved companies as NDJSON |

Paced with the same random 2–8s delay as the other bulk readers, and metered on **its own quota** — 500/hour with a Sales Navigator seat, 100/day without — rather than the enrichment one, since it reads org pages on a different LinkedIn resource. A company that can't be fetched (restricted, deleted, 403) is skipped rather than ending the run.

---

### `allman connect <target>`

Send a connection request, optionally with a personalized note. `<target>` = a LinkedIn slug, URL, or profile URN.

**Conservative by design** (allman is not a cold-outbound tool — see `RESPONSIBLE_USE.md`): it won't re-invite anyone already in your stored connections or anyone allman has already invited; the note is capped at LinkedIn's 300-char limit; and invitations run on their own slow rate limit (default one per minute, persisted across runs).

> The "already connected?" check reads your **local** store, so run `allman connections` first for it to be meaningful — LinkedIn's server-side relationship endpoint no longer works. If someone isn't in your store, allman will attempt the invite and surface LinkedIn's own response.

```bash
allman connect sarah-chen                              # bare connection request
allman connect sarah-chen --note "Hi Sarah — loved your talk on X."
allman connect https://www.linkedin.com/in/sarah-chen --note "..." --dry-run  # preview, don't send
```

Sent invitations are stored under `{myProfileId}/invitations/{inviteeId}.json`. To take one back, see [`allman withdraw`](#allman-withdraw-target) — after a withdraw, `connect` refuses to re-invite that person for three weeks, which is how long LinkedIn blocks it.

**Options:**

| Flag | Default | Description |
|------|---------|-------------|
| `--note <text>` | — | Personalized note (max 300 chars) |
| `--dry-run` | — | Preview the request without sending |
| `--json` | — | Output as JSON |

allman also caps invitations locally — **40/day** with a Sales Navigator seat, **10/day** without — persisted across runs. See [Rate limits](#rate-limits).

> LinkedIn caps invitations server-side too — free accounts limit invitations *with a note* (~5/month) and have weekly invite caps. A 403 from this command usually means you've hit one of those limits.

---

### `allman withdraw <target>`

Withdraw a pending connection invitation you sent. `<target>` = a LinkedIn slug, URL, or profile URN. It works for any pending invitation, whether it was sent with `allman connect`, from linkedin.com, or from the mobile app.

```bash
allman withdraw sarah-chen                              # withdraw the pending invitation
allman withdraw https://www.linkedin.com/in/sarah-chen --dry-run   # find it and preview, don't withdraw
allman withdraw sarah-chen --json                       # machine-readable result (also on failure)
```

**LinkedIn's rules for withdrawing** ([LinkedIn Help: Withdraw sent invitations](https://www.linkedin.com/help/linkedin/answer/a568295)):

- You can withdraw an invitation any time **before it is accepted**. Once accepted, the person is a connection — removing a connection is a different action that allman does not do.
- The recipient is **not notified**, and withdrawing stops LinkedIn's reminder emails to them.
- You **can't send a new invitation to the same member for up to three weeks**. `allman connect` knows this: it refuses to re-invite someone inside that window and tells you the date it reopens.
- A withdrawn invitation **can't be restored**.
- There is **no bulk withdraw**. This command withdraws one invitation per run, spaced at least 5s apart (`rateLimit.minWithdrawIntervalMs`) and capped at **50 per rolling day** (`rateLimit.maxWithdrawsPerDay`), both persisted across runs.

**How it finds the invitation.** An invitation sent with `allman connect` is already in `invitations/`, so the withdraw is one request. Otherwise allman pages through your *Sent invitations* list (the one at `linkedin.com/mynetwork/invitation-manager/sent/`, 10 per page, newest first, 1–3s between pages) until it finds the person, so an old invitation in a long list takes a little while. `--dry-run` does the lookup and stops — it never writes to the store or commits, whether the lookup succeeds or fails.

**If allman already withdrew it.** A record marked `withdrawnAt` is believed for **20 days** — one day less than LinkedIn's three-week re-invite block, during which nothing new can be pending — and the command says "already withdrawn" without a request. After that the person may have been invited again from the web or the app, so allman reads the sent list: a pending invitation is withdrawn, and if there is none it reports the earlier withdraw as confirmed.

**The target must be an exact slug.** A URL is accepted only if its whole `/in/<slug>` segment is a well-formed slug (percent-escapes are decoded, so `…/in/jos%C3%A9-garcia` and `…/in/josé-garcia` are the same person). Anything else is refused rather than shortened to a slug that could be somebody else.

**What gets stored.** On success the invitation record (`{myProfileId}/invitations/{inviteeId}.json`, created if allman didn't send the invitation) gets a `withdrawnAt` timestamp. Every real run that gets as far as a LinkedIn session — **the withdraws that worked and every one that failed** — is appended to `{myProfileId}/invitations/withdrawals.jsonl` and committed. Not logged: a target that can't be parsed, a missing login, the "already withdrawn" no-op, and anything under `--dry-run`.

```json
{"at":"2026-12-01T05:22:02.280Z","target":"sarah-chen","ok":false,"inviteeId":null,"publicIdentifier":"sarah-chen","invitationUrn":null,"source":null,"reason":"not_pending","message":"No pending invitation to sarah-chen among your 89 sent invitation(s) — …","statusCode":null}
```

A failed withdraw exits non-zero. `reason` is one of:

| `reason` | Meaning |
|----------|---------|
| `not_pending` | No pending invitation to this person in your sent list — it was accepted, already withdrawn, or never sent |
| `already_connected` | The person is in your local `connections/` store, so the invitation was accepted |
| `rejected` | LinkedIn answered but did not confirm the withdraw (its message is in `message`) |
| `list_unreadable` | The sent list could not be read to its end (LinkedIn changed its shape, served an interstitial, or it is over 1,000 long) — **not** the same as "nothing pending" |
| `quota_exceeded` | The local daily withdraw cap was reached |
| `request_failed` | HTTP, session, proxy, or network failure (`statusCode` when there is one) |

**Options:**

| Flag | Default | Description |
|------|---------|-------------|
| `--dry-run` | — | Find the invitation and show what would be withdrawn, without withdrawing |
| `--json` | — | Output as JSON |

> LinkedIn reports success when asked to withdraw an invitation that is no longer pending, so for an invitation recorded by `allman connect` a ✓ means "not pending any more", not necessarily "withdrawn just now".

---

### `allman store`

Manage the local file store.

```bash
allman store path              # print the store path
allman store status            # show account and conversation counts
allman store commit "message"  # manually trigger a git commit
```

---

### `allman install-browsers`

Install Playwright's Chromium browser (required for `allman login`).

```bash
allman install-browsers
```

---

## Local store layout

The store is a git repository. All message history is committed; session-sensitive files are gitignored.

```
.allman/
├── .git/
├── .gitignore
├── {myProfileId}/                    # one directory per logged-in account
│   ├── AUTH.json                     # profile info, auth status (committed)
│   ├── COOKIES.json                  # cookie jar (gitignored)
│   ├── config.json                   # proxy, rate limit config (committed)
│   ├── rate-state.json               # last send timestamp (gitignored)
│   ├── inbox-state.json              # inbox watermark (gitignored)
│   ├── INBOX.jsonl                   # new message log (gitignored)
│   ├── listen.log                    # SSE debug log (gitignored)
│   ├── query-cache.json              # cached flagship search queryId (gitignored)
│   ├── {convId}/                     # one directory per conversation
│   │   ├── RECORD.json               # contact + conversation + sync metadata
│   │   └── messages/
│   │       ├── 2024-11.jsonl
│   │       └── 2025-01.jsonl
│   ├── connections/                  # `allman connections` output (+ `enrich` fields)
│   │   ├── {flagshipId}.json         # one record per 1st-degree connection
│   │   └── {slug} -> {flagshipId}.json   # symlink: slug → connection record
│   ├── companies/                    # `allman companies` output (+ slug symlinks)
│   ├── connections-salesnav/         # `allman connections --salesnav` output
│   │   └── {memberId}.json           # includes title, company, location, about
│   ├── invitations/                  # `allman connect` / `withdraw`: sent requests + withdrawals.jsonl
│   │   ├── {inviteeId}.json          # one record per sent invitation
│   │   └── {slug} -> {inviteeId}.json    # symlink: slug → invitation record
│   ├── connections-of/               # `allman connections-of` output
│   │   ├── {targetId}/
│   │   │   ├── RECORD.json           # target, backend, total, timestamps
│   │   │   ├── {resultId}.json       # one record per result
│   │   │   └── {slug} -> {resultId}.json  # symlink (flagship results have slugs)
│   │   └── {targetSlug} -> {targetId}     # symlink: target slug → search dir
│   ├── {profileId} -> {convId}       # symlink: contact profile ID → conversation
│   └── {slug} -> {convId}           # symlink: LinkedIn slug → conversation
└── {accountSlug} -> {myProfileId}   # symlink: account slug → profile directory
```

**Gitignored:** `COOKIES.json`, `rate-state.json`, `inbox-state.json`, `query-cache.json`, `INBOX.jsonl`, `listen.log`

### Committed to git

| File | Contents |
|------|----------|
| `AUTH.json` | Profile URN, slug, name, headline, `status`, `lastSyncAt` |
| `config.json` | Proxy config, rate limit settings, optional git remote |
| `{convId}/RECORD.json` | Contact info, conversation metadata, sync state |
| `{convId}/messages/YYYY-MM.jsonl` | Message history (one JSON object per line) |

### RECORD.json fields

| Field | Description |
|-------|-------------|
| `convId` | LinkedIn conversation ID (matches directory name) |
| `profileId` | Contact's LinkedIn profile ID |
| `slug` | Contact's LinkedIn `publicIdentifier`, or `null` if unresolved |
| `convUrn` | `urn:li:msg_conversation:...` |
| `backendUrn` | `urn:li:messagingThread:...` |
| `firstName`, `lastName`, `name` | Contact name |
| `headline` | Contact's LinkedIn headline |
| `unreadCount` | Unread message count (from last sync) |
| `lastActivityAt` | ISO timestamp of last conversation activity |
| `lastReadAt` | ISO timestamp of last read (used by `inbox`) |
| `syncState` | `oldestMessageAt`, `newestMessageAt`, `lastSyncAt`, `totalSynced` |

### Message JSONL format

Each line in a `YYYY-MM.jsonl` file is one message:

```json
{
  "urn": "urn:li:messagingMessage:...",
  "timestamp": 1704067200000,
  "fromUrn": "urn:li:fsd_profile:...",
  "fromName": "Jamie Rivera",
  "isFromMe": false,
  "body": "Hey, got a minute?",
  "reactions": [],
  "attachments": [],
  "originToken": null
}
```

Attachment types: `image`, `video`, `file`, `gif`, `link_preview`, `voice`, `other`.

### Git commit strategy

| Operation | Commit timing |
|-----------|--------------|
| `send` | Immediate on send |
| `sync` | One commit at end of sync |
| `listen` | Debounced — 5s after last write |
| `store commit` | Immediate (manual) |

---

## Key concepts

### Slug resolution

Slugs are the LinkedIn `publicIdentifier` (e.g. `sarah-chen` from `linkedin.com/in/sarah-chen`). They are never guessed from names — always fetched from the LinkedIn profile API.

During `sync`, each new contact's slug is resolved via the profile API with exponential backoff:
- Success: 1s base delay
- HTTP 429 or 5xx: delay doubles (1s → 2s → 4s → ... → 60s cap), then retry
- HTTP 401: abort sync, prompt user to re-login
- Unresolvable: `slug: null` stored in `RECORD.json`, symlink skipped

Once resolved, slugs are cached in `RECORD.json` and used for all subsequent lookups. Three O(1) lookups:
- `convId` → direct directory
- `profileId` → symlink → `convId`
- `slug` → symlink → `convId`

### Rate limiting

Outbound messages are rate-limited per account. Default: 3000ms minimum between sends.

- Enforced automatically on every message send
- State persisted to `rate-state.json` — survives process restarts
- Configurable in `config.json`: `rateLimit.minMessageIntervalMs`

To change the interval:

```json
// .allman/{profileId}/config.json
{
  "rateLimit": {
    "minMessageIntervalMs": 5000
  }
}
```

### Pre-send abort

Before sending, `allman send` fetches the 10 most recent messages from LinkedIn. If new inbound messages arrived since your last reply, the send is aborted and the new messages are printed to stderr. This prevents sending without reading context.

### SSE streaming

`allman listen` connects to `https://www.linkedin.com/realtime/connect?rc=1` with `Accept: text/event-stream`. The stream delivers `data: {JSON}` lines. Event type is extracted from the `topic` field.

The stream reconnects automatically on disconnect. A heartbeat POST is sent every 60s to keep the connection alive.

### stdout vs stderr

`allman listen` writes NDJSON events to **stdout**. All informational output, warnings, errors, and debug messages go to **stderr**. This separation is intentional — agents and pipes read stdout without log noise.

All other commands write human-readable output to stdout, and errors to stderr.

### Inbox watermark

`allman inbox` uses a per-account watermark (`inbox-state.json`) to track what has been seen. Each run:
1. Syncs from LinkedIn
2. Scans all conversations for inbound messages newer than the watermark
3. Advances the watermark to now (unless `--no-mark`)

Per-conversation: if you sent a message in a conversation, that conversation's read position is the time of your last send. A reply only appears in `inbox` if it arrives after your last send.

---

## Environment variables

| Variable | Description |
|----------|-------------|
| `ALLMAN_STORE` | Override default store path (default: `./.allman`) |
| `ALLMAN_ACCOUNT` | Default account slug (used when `--account` is not specified) |
| `ALLMAN_SEARCH_CLUSTERS_QID` | Override the flagship people-search queryId (otherwise auto-discovered + cached) |
| `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` | Use an existing Chromium binary for login |
| `ALLMAN_CDP_URL` | Log in with a remote browser at this CDP endpoint (same as `login --cdp-url`) |
| `LOGIN_TIMEOUT_MS` | How long `login` waits for you to finish logging in (default 300000) |

---

## Architecture

```
src/index.ts                     CLI entry (commander), registers all commands
src/commands/                    One file per subcommand
src/linkedin/auth/
  playwright-auth.ts             Headed Chromium login, captures cookies
src/linkedin/api/
  client.ts                      Axios client with LinkedIn headers + cookie management
  cookies.ts                     Cookie jar loading, CSRF token extraction
  session.ts                     Session loading (reads account + initializes client)
  flagship-queryid.ts            Resolve+cache the rotating people-search queryId
  endpoints/
    conversations.ts             List conversations, find by recipient
    messages.ts                  Fetch messages, send message, send first message
    profiles.ts                  Resolve profile slug and URN by ID
    connections.ts               List 1st-degree connections (relationships/dash)
    people-search.ts             Flagship connectionOf people search (voyagerSearchDashClusters)
    salesnav.ts                  Sales Navigator lead search + id resolution
src/linkedin/auth/
  queryid-capture.ts             Headless capture of the flagship search queryId
src/linkedin/realtime/
  sse-client.ts                  SSE stream with reconnect + heartbeat
src/store/
  index.ts                       Store class (init, git, accounts, conversations)
  types.ts                       TypeScript types for all stored data
  accounts.ts                    AccountStore: AUTH.json, COOKIES.json, config, state
  conversations.ts               ConversationStore: RECORD.json, JSONL messages, symlinks
  connections-store.ts           ConnectionsStore: connection records + slug symlinks
  git.ts                         Debounced git auto-commit
  alias.ts                       Symlink helpers (create, resolve)
  search.ts                      Fuzzy name search with confidence scoring
src/utils/
  output.ts                      stdout/stderr helpers, JSON mode, relativeTime
  rate-limiter.ts                Per-account message rate limiter
  slug.ts                        Extract slug from LinkedIn URL
  time.ts                        parseSince: duration/ISO string → Unix ms
  urn.ts                         URN parsing and construction helpers
```

### HTTP client

Every API request uses the stored cookie jar. After each response, `Set-Cookie` headers are merged by name and written back to `COOKIES.json`. The CSRF token is extracted from the `JSESSIONID` cookie value.

### Proxy support

A proxy is configured **per account** (`allman login --proxy …`, stored in that account's `config.json`). Once set, it is used by every path that carries the account's session — and it is never bypassed: if the proxy is unreachable or rejects its credentials, the command fails with an error naming the proxy (`PROXY_ERROR`) instead of quietly connecting from your own IP.

| Path | Commands | Uses the account proxy |
|------|----------|------------------------|
| LinkedIn API calls | every command that calls the LinkedIn API — `sync`, `send`, `read`, `react`, `people`, `connections`, `connections-of`, `enrich`, `connect`, `whoami`, … | Yes |
| Live event stream and its 60s heartbeat | `listen`, `start` | Yes |
| Attachment download | `media`, `sync` | Yes |
| Attachment upload | `send --audio` / `--file` | Yes |
| Login browser — local | `login` | Yes — Chromium is launched through the proxy |
| Identity lookups during login | `login` (all flows) | Yes, when the account is known up front (`--account` or `--proxy`) — see the note below |
| Headless queryId discovery | `connections-of` on the flagship backend | Yes — both the headless browser and the bundle fetch |
| Login browser — remote | `login --cdp-url` | **No** — a remote browser's network path belongs to its provider. Configure the same proxy there. The CLI warns when an account proxy is set. |
| Cookie import | `login --cookies` | n/a — makes no browser traffic; the identity lookup that follows is proxied |

Notes:

- Only HTTP proxies (`CONNECT` tunnelling) are supported; SOCKS is not. TLS to LinkedIn is verified end-to-end through the tunnel, so the proxy cannot read the session. A TLS-intercepting proxy will therefore fail.
- **Name the account when logging in.** Until a login finishes the CLI can't tell which account it is, so it can't know which proxy applies. If the store has several accounts and any of them has a saved proxy, `allman login` without an account is refused; use `--account <slug>` or `ALLMAN_ACCOUNT` (an existing account's proxy is then used for the browser and the identity lookup), or `--account <new-name>` for a new account. A store with a single account needs no flag: that account is the default, and its proxy is used. If the session turns out to belong to a different, proxied account than the one named, the CLI warns that this login ran without that proxy.
- **`NO_PROXY` is refused, not obeyed.** If `NO_PROXY` / `no_proxy` in the environment covers the LinkedIn host (`*`, `linkedin.com`, `.linkedin.com`, …), requests for a proxied account are not sent and the error says why. The runtime would otherwise route them around the proxy. `HTTP_PROXY` / `HTTPS_PROXY` do not override or stack on top of an account proxy.
- When the proxy itself refuses a connection (blocked destination, quota, bad credentials), the error says the proxy refused it — it is not reported as an expired LinkedIn session or a LinkedIn rate limit.
- `allman login --no-proxy --account <slug>` removes it. `allman status` shows the proxy host and port (never credentials).
- The proxy username and password are stored in `config.json`, which is committed to the store's git repo — keep that repo private.

---

## Development

```bash
bun install
bun run dev -- <command>        # run without building
bun test                        # vitest (unit + integration)
bun run build                   # compile to dist/allman (standalone binary)
bun run lint                    # biome check
bun run lint:fix                # biome check --write
```

Tests are in `tests/unit/` (no network, temp dirs) and `tests/integration/` (mock axios).

Never install packages with `npm` or `yarn` — use `bun add <package>`.

---

## Contributing

Issues and pull requests welcome. For non-trivial changes, open an issue first so we can align on approach.

Before sending a PR:

```bash
bun test
bun run lint
```

## License

MIT — see [LICENSE](./LICENSE).

`allman` is named in tribute to [Eric Allman](https://en.wikipedia.org/wiki/Eric_Allman), author of sendmail.
