#!/usr/bin/env node
/**
 * allman — LinkedIn messenger from the CLI
 *
 * Usage: allman <command> [options]
 *
 * Global flags (all commands):
 *   --account <slug>   Account to use (default: first found, or $ALLMAN_ACCOUNT)
 *   --store <path>     Store directory (default: ./.allman, or $ALLMAN_STORE)
 *   --json             Output machine-readable JSON
 *   --debug            Verbose debug output to stderr
 */

import { Command } from "commander";
import { companiesCommand } from "./commands/companies.js";
import { connectCommand } from "./commands/connect.js";
import { connectionsCommand } from "./commands/connections.js";
import { connectionsOfCommand } from "./commands/connections-of.js";
import { conversationsCommand } from "./commands/conversations.js";
import { enrichCommand } from "./commands/enrich.js";
import { grepCommand } from "./commands/grep.js";
import { inboxCommand } from "./commands/inbox.js";
import { listenCommand } from "./commands/listen.js";
import { loginCommand } from "./commands/login.js";
import { logoutCommand } from "./commands/logout.js";
import { mediaCommand } from "./commands/media.js";
import { messagesCommand } from "./commands/messages.js";
import { peopleCommand } from "./commands/people.js";
import { reactCommand } from "./commands/react.js";
import { readCommand } from "./commands/read.js";
import { searchCommand } from "./commands/search.js";
import { sendCommand } from "./commands/send.js";
import { startCommand } from "./commands/start.js";
import { statusCommand } from "./commands/status.js";
import { storeCommitCommand, storePathCommand, storeStatusCommand } from "./commands/store-cmd.js";
import { syncCommand } from "./commands/sync.js";
import { whoamiCommand } from "./commands/whoami.js";
import { withdrawCommand } from "./commands/withdraw.js";
import { error as printError, setDebugMode, setJsonMode } from "./utils/output.js";
import { parseFilterFlags } from "./utils/salesnav-filters.js";

const program = new Command();

program
  .name("allman")
  .description("LinkedIn messenger from the CLI")
  .version("0.8.0")
  .option("-a, --account <slug>", "account to use ($ALLMAN_ACCOUNT)")
  .option("-s, --store <path>", "store directory ($ALLMAN_STORE)")
  .option("--json", "output as JSON")
  .option("--debug", "enable debug output")
  .hook("preAction", (thisCommand) => {
    const opts = thisCommand.opts();
    if (opts.json) setJsonMode(true);
    if (opts.debug) setDebugMode(true);
  });

// ---------------------------------------------------------------------------
// login
// ---------------------------------------------------------------------------

program
  .command("login")
  .description(
    "Authenticate with LinkedIn (local browser by default; --cdp-url or --cookies for other flows)"
  )
  .option("-a, --account <slug>", "account name to create or re-authenticate")
  .option("-s, --store <path>", "store directory")
  .option(
    "--proxy <host:port[:user:pass]>",
    "HTTP proxy for this account (login browser + all LinkedIn traffic)"
  )
  .option("--no-proxy", "remove this account's saved proxy")
  .option(
    "--cdp-url <url>",
    "log in with a remote browser over CDP (Browserbase, Browserless, any Chrome) instead of a local one"
  )
  .option(
    "--cookies <file>",
    "log in by importing LinkedIn cookies (JSON, cookies.txt, or Cookie header; - for stdin)"
  )
  .option("--no-salesnav", "skip the optional Sales Navigator seat capture")
  .option("--json", "output as JSON")
  .action(async (opts, cmd) => {
    const globalOpts = cmd.parent?.opts() ?? {};
    await loginCommand({
      account: opts.account ?? globalOpts.account,
      store: opts.store ?? globalOpts.store,
      // string = set this proxy, false = --no-proxy, anything else = leave as is
      proxy: typeof opts.proxy === "string" || opts.proxy === false ? opts.proxy : undefined,
      cdpUrl: opts.cdpUrl,
      cookies: opts.cookies,
      salesnav: opts.salesnav,
      json: opts.json ?? globalOpts.json,
    });
  });

// ---------------------------------------------------------------------------
// start
// ---------------------------------------------------------------------------

program
  .command("start")
  .description("Verify auth (login if needed), sync from last sync date, then listen")
  .option("-a, --account <slug>", "account to use")
  .option("-s, --store <path>", "store directory")
  .action(async (opts, cmd) => {
    const globalOpts = cmd.parent?.opts() ?? {};
    await startCommand({
      account: opts.account ?? globalOpts.account,
      store: opts.store ?? globalOpts.store,
    });
  });

// ---------------------------------------------------------------------------
// logout
// ---------------------------------------------------------------------------

program
  .command("logout")
  .description("Clear session cookies for an account")
  .option("-a, --account <slug>", "account to log out")
  .option("-s, --store <path>", "store directory")
  .action(async (opts, cmd) => {
    const globalOpts = cmd.parent?.opts() ?? {};
    await logoutCommand({
      account: opts.account ?? globalOpts.account,
      store: opts.store ?? globalOpts.store,
    });
  });

// ---------------------------------------------------------------------------
// status
// ---------------------------------------------------------------------------

program
  .command("status")
  .description("Show authentication status for accounts")
  .option("-a, --account <slug>", "show only this account")
  .option("-s, --store <path>", "store directory")
  .option("--json", "output as JSON")
  .action(async (opts, cmd) => {
    const globalOpts = cmd.parent?.opts() ?? {};
    await statusCommand({
      account: opts.account ?? globalOpts.account,
      store: opts.store ?? globalOpts.store,
      json: opts.json ?? globalOpts.json,
    });
  });

// ---------------------------------------------------------------------------
// whoami — the signed-in member's own profile (cached in AUTH.json)
// ---------------------------------------------------------------------------

program
  .command("whoami")
  .description("Show the signed-in member's own profile (name, headline, slug, photo)")
  .option("-a, --account <slug>", "account to inspect")
  .option("-s, --store <path>", "store directory")
  .option("--refresh", "re-fetch the profile from LinkedIn and update AUTH.json")
  .option("--json", "output as JSON")
  .action(async (opts, cmd) => {
    const globalOpts = cmd.parent?.opts() ?? {};
    await whoamiCommand({
      account: opts.account ?? globalOpts.account,
      store: opts.store ?? globalOpts.store,
      refresh: opts.refresh,
      json: opts.json ?? globalOpts.json,
    });
  });

// ---------------------------------------------------------------------------
// sync
// ---------------------------------------------------------------------------

program
  .command("sync")
  .description("Pull conversation history from LinkedIn into the local store")
  .argument("[conversation]", "sync a single conversation (slug, profileId, or convId)")
  .option("-a, --account <slug>", "account to sync")
  .option("-s, --store <path>", "store directory")
  .option(
    "--from <duration>",
    "older boundary — oldest message to fetch (3mo, 6mo, 1y, YYYY-MM-DD)"
  )
  .option("--to <duration>", "newer boundary — newest message to fetch (defaults to now)")
  .option("--since <duration>", "[deprecated] alias for --from")
  .option("-n, --limit <n>", "max conversations (inbox sync) or messages (single-conv sync)")
  .option("--json", "output as JSON")
  .option(
    "--resync",
    "full re-sync: upsert all fetched messages (fixes stale reactions, parser changes)"
  )
  .action(async (conversation: string | undefined, opts, cmd) => {
    const globalOpts = cmd.parent?.opts() ?? {};
    await syncCommand({
      conversation,
      account: opts.account ?? globalOpts.account,
      store: opts.store ?? globalOpts.store,
      since: opts.since,
      from: opts.from,
      to: opts.to,
      limit: opts.limit ? parseInt(opts.limit, 10) : undefined,
      json: opts.json ?? globalOpts.json,
      resync: opts.resync,
    });
  });

// ---------------------------------------------------------------------------
// listen
// ---------------------------------------------------------------------------

program
  .command("listen")
  .description("Stream real-time LinkedIn events to stdout as NDJSON")
  .option("-a, --account <slug>", "account to listen on")
  .option("-s, --store <path>", "store directory")
  .action(async (opts, cmd) => {
    const globalOpts = cmd.parent?.opts() ?? {};
    await listenCommand({
      account: opts.account ?? globalOpts.account,
      store: opts.store ?? globalOpts.store,
    });
  });

// ---------------------------------------------------------------------------
// conversations
// ---------------------------------------------------------------------------

program
  .command("conversations")
  .alias("convs")
  .description("List conversations from the local store")
  .option("-a, --account <slug>", "filter by account")
  .option("-s, --store <path>", "store directory")
  .option("--json", "output as JSON")
  .option("-n, --limit <n>", "max conversations to show", "50")
  .action(async (opts, cmd) => {
    const globalOpts = cmd.parent?.opts() ?? {};
    await conversationsCommand({
      account: opts.account ?? globalOpts.account,
      store: opts.store ?? globalOpts.store,
      json: opts.json ?? globalOpts.json,
      limit: parseInt(opts.limit, 10),
    });
  });

// ---------------------------------------------------------------------------
// messages
// ---------------------------------------------------------------------------

program
  .command("messages <conversation>")
  .alias("msgs")
  .description(
    "Show messages for a conversation\n" +
      "  <conversation> can be: slug, LinkedIn URL, or conversation URN"
  )
  .option("-a, --account <slug>", "account")
  .option("-s, --store <path>", "store directory")
  .option("--json", "output as JSON")
  .option("-n, --limit <n>", "max messages to show", "50")
  .option("--since <date>", "show messages since this date (ISO format)")
  .option("--no-sync", "don't auto-sync if conversation not found")
  .action(async (conversation: string, opts, cmd) => {
    const globalOpts = cmd.parent?.opts() ?? {};
    await messagesCommand(conversation, {
      account: opts.account ?? globalOpts.account,
      store: opts.store ?? globalOpts.store,
      json: opts.json ?? globalOpts.json,
      limit: parseInt(opts.limit, 10),
      since: opts.since,
      noSync: opts.sync === false,
    });
  });

// ---------------------------------------------------------------------------
// send
// ---------------------------------------------------------------------------

program
  .command("send <to> [text]")
  .description(
    "Send a message\n" +
      "  <to> can be: LinkedIn profile URL, profile slug, profile URN, conversation URN, or a conversation id (2-…)\n" +
      "  [text] may be omitted when sending --audio or --file\n" +
      "  Several people (comma-separated <to> and/or repeated --to) start a NEW group thread:\n" +
      '    allman send alice-example,bob-example "hi both"\n' +
      '    allman send alice-example --to bob-example --to urn:li:fsd_profile:… "hi all"'
  )
  .option("-a, --account <slug>", "account to send from")
  .option("-s, --store <path>", "store directory")
  .option(
    "--to <target>",
    "additional recipient (repeatable); with <to> makes a new group thread",
    (value: string, previous: string[] = []) => [...previous, value]
  )
  .option("--reply-to <messageUrn>", "quote a message in this thread as the one you're replying to")
  .option(
    "--audio <path>",
    "send an audio file (m4a/aac/mp3/wav/ogg/caf) as a voice note; requires --duration-ms"
  )
  .option("--file <path>", "send a file as an attachment (20 MB max)")
  .option("--duration-ms <n>", "voice note length in milliseconds (required with --audio)")
  .option(
    "--dry-run",
    "resolve the target(s) and preview the message (and any upload) without sending"
  )
  .option("--json", "output as JSON")
  .action(async (to: string, text: string | undefined, opts, cmd) => {
    const globalOpts = cmd.parent?.opts() ?? {};
    await sendCommand(to, text ?? "", {
      account: opts.account ?? globalOpts.account,
      store: opts.store ?? globalOpts.store,
      json: opts.json ?? globalOpts.json,
      replyTo: opts.replyTo,
      audio: opts.audio,
      file: opts.file,
      durationMs: opts.durationMs,
      dryRun: opts.dryRun === true,
      to: opts.to ?? [],
    });
  });

// ---------------------------------------------------------------------------
// react
// ---------------------------------------------------------------------------

program
  .command("react <target> <emoji>")
  .description(
    "Add an emoji reaction to a message\n" +
      "  <target> can be: slug, LinkedIn URL, or conversation URN\n" +
      "  Defaults to the most recent message (use --message to pick one)"
  )
  .option("-a, --account <slug>", "account to react from")
  .option("-s, --store <path>", "store directory")
  .option("-m, --message <urn>", "message URN to react to (defaults to most recent)")
  .option("--unreact", "remove your reaction instead of adding")
  .option("--json", "output as JSON")
  .action(async (target: string, emoji: string, opts, cmd) => {
    const globalOpts = cmd.parent?.opts() ?? {};
    await reactCommand(target, emoji, {
      account: opts.account ?? globalOpts.account,
      store: opts.store ?? globalOpts.store,
      json: opts.json ?? globalOpts.json,
      message: opts.message,
      unreact: opts.unreact,
    });
  });

program
  .command("people <query>")
  .description(
    "Search LinkedIn for people by name or keywords (results carry the slug for send/connect)"
  )
  .option("-a, --account <slug>", "account to search with")
  .option("-s, --store <path>", "store directory")
  .option("-n, --limit <n>", "max results (default 10, max 50)", (v: string) => parseInt(v, 10))
  .option("--json", "output as JSON")
  .action(async (query: string, opts, cmd) => {
    const globalOpts = cmd.parent?.opts() ?? {};
    await peopleCommand(query, {
      account: opts.account ?? globalOpts.account,
      store: opts.store ?? globalOpts.store,
      json: opts.json ?? globalOpts.json,
      limit: opts.limit,
    });
  });

program
  .command("media <conversation>")
  .description(
    "Download a conversation's attachments (images, files, voice, video) into the store\n" +
      "  <conversation> can be: slug, LinkedIn URL, or conversation URN"
  )
  .option("-a, --account <slug>", "account to use")
  .option("-s, --store <path>", "store directory")
  .option("-m, --message <urn>", "only this message")
  .option("-n, --limit <n>", "max messages to scan, newest first (default 200)", (v: string) =>
    parseInt(v, 10)
  )
  .option("--json", "output as JSON")
  .action(async (conversation: string, opts, cmd) => {
    const globalOpts = cmd.parent?.opts() ?? {};
    await mediaCommand(conversation, {
      account: opts.account ?? globalOpts.account,
      store: opts.store ?? globalOpts.store,
      json: opts.json ?? globalOpts.json,
      message: opts.message,
      limit: opts.limit,
    });
  });

program
  .command("read <target>")
  .description(
    "Mark a conversation as read on LinkedIn\n" +
      "  <target> can be: slug, LinkedIn URL, or conversation URN"
  )
  .option("-a, --account <slug>", "account to use")
  .option("-s, --store <path>", "store directory")
  .option("--json", "output as JSON")
  .action(async (target: string, opts, cmd) => {
    const globalOpts = cmd.parent?.opts() ?? {};
    await readCommand(target, {
      account: opts.account ?? globalOpts.account,
      store: opts.store ?? globalOpts.store,
      json: opts.json ?? globalOpts.json,
    });
  });

// ---------------------------------------------------------------------------
// search
// ---------------------------------------------------------------------------

program
  .command("search <query>")
  .description("Search contacts and conversations by name")
  .option("-a, --account <slug>", "account to search")
  .option("-s, --store <path>", "store directory")
  .option("--json", "output as JSON")
  .option("-n, --limit <n>", "max results (default: 10)", "10")
  .action(async (query: string, opts, cmd) => {
    const globalOpts = cmd.parent?.opts() ?? {};
    await searchCommand(query, {
      account: opts.account ?? globalOpts.account,
      store: opts.store ?? globalOpts.store,
      json: opts.json ?? globalOpts.json,
      limit: parseInt(opts.limit, 10),
    });
  });

// ---------------------------------------------------------------------------
// inbox
// ---------------------------------------------------------------------------

program
  .command("inbox")
  .description("Show new messages since last check (watermark-based)")
  .option("-a, --account <slug>", "account to check")
  .option("-s, --store <path>", "store directory")
  .option("--since <duration>", "override watermark (1h, 3d, 1w, or ISO date)")
  .option("--no-mark", "don't advance the watermark after viewing")
  .option("-n, --limit <n>", "max conversations to show")
  .option("--json", "output as JSON")
  .action(async (opts, cmd) => {
    const globalOpts = cmd.parent?.opts() ?? {};
    await inboxCommand({
      account: opts.account ?? globalOpts.account,
      store: opts.store ?? globalOpts.store,
      since: opts.since,
      noMark: opts.mark === false,
      limit: opts.limit ? parseInt(opts.limit, 10) : undefined,
      json: opts.json ?? globalOpts.json,
    });
  });

// ---------------------------------------------------------------------------
// grep
// ---------------------------------------------------------------------------

program
  .command("grep <query>")
  .description("Full-text search across all stored messages")
  .option("-a, --account <slug>", "account to search")
  .option("-s, --store <path>", "store directory")
  .option("--since <duration>", "only search messages after this date/duration")
  .option("-n, --limit <n>", "max results (default: 50)", "50")
  .option("--json", "output as JSON")
  .action(async (query: string, opts, cmd) => {
    const globalOpts = cmd.parent?.opts() ?? {};
    await grepCommand(query, {
      account: opts.account ?? globalOpts.account,
      store: opts.store ?? globalOpts.store,
      since: opts.since,
      limit: parseInt(opts.limit, 10),
      json: opts.json ?? globalOpts.json,
    });
  });

// ---------------------------------------------------------------------------
// store (subcommands)
// ---------------------------------------------------------------------------

const storeCmd = program.command("store").description("Manage the local file store");

storeCmd
  .command("path")
  .description("Print the store path")
  .option("-s, --store <path>", "store directory")
  .action(async (opts, cmd) => {
    const globalOpts = cmd.parent?.parent?.opts() ?? {};
    await storePathCommand({ store: opts.store ?? globalOpts.store });
  });

storeCmd
  .command("commit [message]")
  .description("Manually trigger a git commit")
  .option("-s, --store <path>", "store directory")
  .action(async (message: string | undefined, opts, cmd) => {
    const globalOpts = cmd.parent?.parent?.opts() ?? {};
    await storeCommitCommand(message, { store: opts.store ?? globalOpts.store });
  });

storeCmd
  .command("status")
  .description("Show store statistics")
  .option("-s, --store <path>", "store directory")
  .action(async (opts, cmd) => {
    const globalOpts = cmd.parent?.parent?.opts() ?? {};
    await storeStatusCommand({ store: opts.store ?? globalOpts.store });
  });

// ---------------------------------------------------------------------------
// connections — export 1st-degree connections to CSV/NDJSON
// ---------------------------------------------------------------------------

program
  .command("connections")
  .description(
    "Export your 1st-degree LinkedIn connections into the store (per-connection files + slug symlinks)"
  )
  .option("-a, --account <slug>", "account to use")
  .option("-s, --store <path>", "store directory")
  .option("--csv <path>", "also export a CSV to this path")
  .option("--no-save", "don't write to the store (use with --csv for a pure export)")
  .option("-n, --limit <n>", "max connections to fetch (default: all)")
  .option("--page-size <n>", "results per request (default: 100, max: 500)", "100")
  .option("--include-headline", "include the LinkedIn headline in stored records / CSV")
  .option(
    "--enrich",
    "after storing, fetch each connection's full profile (title, company, location, about)"
  )
  .option("--deep", "with --enrich: also fetch work history, education, and skills")
  .option("--salesnav", "force the Sales Navigator backend (default when a seat exists)")
  .option("--flagship", "force the flagship backend")
  .option("--json", "stream NDJSON to stdout (ephemeral — does not write the store)")
  .action(async (opts, cmd) => {
    const globalOpts = cmd.parent?.opts() ?? {};
    await connectionsCommand({
      account: opts.account ?? globalOpts.account,
      store: opts.store ?? globalOpts.store,
      json: opts.json ?? globalOpts.json,
      csv: opts.csv,
      noStore: opts.save === false,
      limit: opts.limit ? parseInt(opts.limit, 10) : undefined,
      pageSize: opts.pageSize ? parseInt(opts.pageSize, 10) : undefined,
      includeHeadline: opts.includeHeadline === true,
      enrich: opts.enrich === true,
      deep: opts.deep === true,
      salesnav: opts.salesnav === true,
      flagship: opts.flagship === true,
    });
  });

// ---------------------------------------------------------------------------
// connections-of — list people connected to <input> via Sales Navigator
// ---------------------------------------------------------------------------

program
  .command("connections-of <slug>")
  .description(
    "List the 1st-degree connections of <slug> (a LinkedIn slug or profile URL). Uses Sales Navigator when a seat is present and falls back to flagship otherwise; --flagship/--salesnav force a backend (no fallback)."
  )
  .option("-a, --account <slug>", "account to use")
  .option("-s, --store <path>", "store directory")
  .option("--csv <path>", "also export a CSV to this path")
  .option("--no-save", "don't write to the store (use with --csv for a pure export)")
  .option("-n, --limit <n>", "max results to fetch")
  .option("--flagship", "force the flagship people-search backend (no fallback)")
  .option("--salesnav", "force the Sales Navigator backend (no fallback; errors without a seat)")
  .option(
    "--region <ids>",
    "SalesNav only: keep people in these LinkedIn geo ids (comma-separated; aliases: bay, seattle, us)"
  )
  .option("--exclude-region <ids>", "SalesNav only: drop people in these geo ids (same aliases)")
  .option(
    "--seniority <ids>",
    "SalesNav only: keep these seniority levels (comma-separated; aliases: vp, cxo, owner, exec = vp+cxo+owner)"
  )
  .option("--exclude-seniority <ids>", "SalesNav only: drop these seniority levels (same aliases)")
  .option(
    "--relationship <degrees>",
    "SalesNav only: which of their connections to return by distance from you — 2nd (default), 1st (your mutuals), or all"
  )
  .option(
    "--slice",
    "SalesNav only: when the network exceeds the 1,000-result cap, split the search by region then seniority and merge the slices"
  )
  .option("--json", "stream NDJSON to stdout (ephemeral — does not write the store)")
  .action(async (slug: string, opts, cmd) => {
    const globalOpts = cmd.parent?.opts() ?? {};
    let filters: ReturnType<typeof parseFilterFlags>;
    try {
      filters = parseFilterFlags({
        region: opts.region,
        excludeRegion: opts.excludeRegion,
        seniority: opts.seniority,
        excludeSeniority: opts.excludeSeniority,
        relationship: opts.relationship,
      });
    } catch (err) {
      printError((err as Error).message, 1);
      return;
    }
    await connectionsOfCommand(slug, {
      account: opts.account ?? globalOpts.account,
      store: opts.store ?? globalOpts.store,
      json: opts.json ?? globalOpts.json,
      csv: opts.csv,
      noStore: opts.save === false,
      limit: opts.limit ? parseInt(opts.limit, 10) : undefined,
      flagship: opts.flagship === true,
      salesnav: opts.salesnav === true,
      filters,
      slice: opts.slice === true,
    });
  });

// ---------------------------------------------------------------------------
// enrich — turn stored connections into full profiles
// ---------------------------------------------------------------------------

program
  .command("enrich [target]")
  .description(
    "Fetch full profiles (title, company, location, about) for stored connections.\n" +
      "  With no <target>, enriches every stored connection missing data.\n" +
      "  <target> can be a LinkedIn slug, URL, or profile URN to enrich one person."
  )
  .option("-a, --account <slug>", "account to use")
  .option("-s, --store <path>", "store directory")
  .option("--deep", "also fetch work history, education, and skills")
  .option(
    "--raw",
    "also store LinkedIn's untouched payloads on each record (large — sampling aid, not for bulk runs)"
  )
  .option("--force", "re-fetch even connections already enriched")
  .option("-n, --limit <n>", "max profiles to fetch this run (default: all)")
  .option("--json", "stream enriched records to stdout as NDJSON")
  .action(async (target: string | undefined, opts, cmd) => {
    const globalOpts = cmd.parent?.opts() ?? {};
    await enrichCommand(target, {
      account: opts.account ?? globalOpts.account,
      store: opts.store ?? globalOpts.store,
      json: opts.json ?? globalOpts.json,
      deep: opts.deep === true,
      raw: opts.raw === true,
      force: opts.force === true,
      limit: opts.limit ? parseInt(opts.limit, 10) : undefined,
    });
  });

// ---------------------------------------------------------------------------
// companies — resolve employers referenced by stored work history
// ---------------------------------------------------------------------------

program
  .command("companies [target]")
  .description(
    "Resolve the companies behind stored positions (website, headcount, industry).\n" +
      "  With no <target>, resolves every employer referenced by stored connections.\n" +
      "  <target> can be a company URN, numeric id, or LinkedIn company slug."
  )
  .option("-a, --account <slug>", "account to use")
  .option("-s, --store <path>", "store directory")
  .option("--current-only", "only resolve employers of people's current roles")
  .option("--force", "re-fetch companies already stored")
  .option("-n, --limit <n>", "max companies to fetch this run (default: all)")
  .option("--json", "stream resolved companies to stdout as NDJSON")
  .action(async (target: string | undefined, opts, cmd) => {
    const globalOpts = cmd.parent?.opts() ?? {};
    await companiesCommand(target, {
      account: opts.account ?? globalOpts.account,
      store: opts.store ?? globalOpts.store,
      json: opts.json ?? globalOpts.json,
      currentOnly: opts.currentOnly === true,
      force: opts.force === true,
      limit: opts.limit ? parseInt(opts.limit, 10) : undefined,
    });
  });

// ---------------------------------------------------------------------------
// connect — send a connection request with an optional note
// ---------------------------------------------------------------------------

program
  .command("connect <target>")
  .description(
    "Send a LinkedIn connection request\n" +
      "  <target> can be a LinkedIn slug, URL, or profile URN"
  )
  .option("-a, --account <slug>", "account to send from")
  .option("-s, --store <path>", "store directory")
  .option("--note <text>", "personalized note (max 300 chars)")
  .option("--dry-run", "preview the request without sending")
  .option("--json", "output as JSON")
  .action(async (target: string, opts, cmd) => {
    const globalOpts = cmd.parent?.opts() ?? {};
    await connectCommand(target, {
      account: opts.account ?? globalOpts.account,
      store: opts.store ?? globalOpts.store,
      json: opts.json ?? globalOpts.json,
      note: opts.note,
      dryRun: opts.dryRun === true,
    });
  });

// ---------------------------------------------------------------------------
// withdraw — withdraw a pending connection invitation
// ---------------------------------------------------------------------------

program
  .command("withdraw <target>")
  .description(
    "Withdraw a pending connection invitation you sent\n" +
      "  <target> can be a LinkedIn slug, URL, or profile URN\n" +
      "  LinkedIn blocks re-inviting the same person for up to 3 weeks; a withdraw can't be undone"
  )
  .option("-a, --account <slug>", "account to use")
  .option("-s, --store <path>", "store directory")
  .option("--dry-run", "find the invitation and preview, without withdrawing")
  .option("--json", "output as JSON")
  .action(async (target: string, opts, cmd) => {
    const globalOpts = cmd.parent?.opts() ?? {};
    await withdrawCommand(target, {
      account: opts.account ?? globalOpts.account,
      store: opts.store ?? globalOpts.store,
      json: opts.json ?? globalOpts.json,
      dryRun: opts.dryRun === true,
    });
  });

// ---------------------------------------------------------------------------
// install-browsers
// ---------------------------------------------------------------------------

program
  .command("install-browsers")
  .description("Install Playwright's Chromium browser (required for login)")
  .action(async () => {
    const { execFileSync } = await import("node:child_process");
    const { playwrightInstallArgs } = await import("./utils/playwright-install.js");
    const args = playwrightInstallArgs();
    process.stderr.write(`Installing Chromium via ${args[0]}...\n`);
    execFileSync("npx", args, { stdio: "inherit" });
    process.stderr.write("Done.\n");
  });

// ---------------------------------------------------------------------------
// Parse & run
// ---------------------------------------------------------------------------

program.parseAsync(process.argv).catch((err: unknown) => {
  process.stderr.write(`Error: ${String(err)}\n`);
  process.exit(1);
});
