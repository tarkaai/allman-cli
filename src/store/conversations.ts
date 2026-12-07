/**
 * Unified conversation store.
 *
 * Layout (inside account dir):
 *   {accountDir}/{convId}/RECORD.json         — conversation + contact data
 *   {accountDir}/{convId}/messages/YYYY-MM.jsonl
 *   {accountDir}/{profileId} -> {convId}      — symlink (1:1 only)
 *   {accountDir}/{slug} -> {convId}           — symlink (1:1 only, real LinkedIn publicIdentifier)
 *
 * Every 1:1 conversation maps to exactly one contact, and the contact's
 * profileId / slug alias the conversation directory. Group conversations
 * (`record.isGroup`) get NO aliases — the person in the contact fields is just
 * the first other participant, and aliasing them would hijack their 1:1
 * thread — so a group is only addressable by its bare convId.
 * The convId is the canonical key (directory name).
 */

import { createReadStream as fsCreateReadStream } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { normalizeSlug } from "../utils/slug.js";
import { ensureAlias, ensureDir, forceAlias, removeAlias, resolveAlias } from "./alias.js";
import type { StoreGit } from "./git.js";
import type { ConversationRecord, StoredMessage, SyncState } from "./types.js";

const RECORD_FILE = "RECORD.json";
// Conv IDs always start with "2-"
const CONV_ID_PATTERN = /^2-/;

/**
 * Extract the bare message ID from any LinkedIn message URN format.
 * - urn:li:fs_event:(convId,msgId) → msgId (strip trailing paren)
 * - urn:li:messagingMessage:msgId → msgId
 * The msgId is identical across both formats (e.g. "2-MTc3NDkz...").
 */
function extractMsgId(urn: string): string {
  // fs_event format: everything after the last comma, strip trailing )
  if (urn.includes("fs_event")) {
    const lastComma = urn.lastIndexOf(",");
    if (lastComma !== -1) return urn.slice(lastComma + 1).replace(/\)$/, "");
  }
  // messagingMessage format: everything after the last colon
  const lastColon = urn.lastIndexOf(":");
  return lastColon !== -1 ? urn.slice(lastColon + 1) : urn;
}

const DEFAULT_SYNC_STATE: SyncState = {
  oldestMessageAt: null,
  newestMessageAt: null,
  lastSyncAt: null,
  totalSynced: 0,
  fullyBackfilled: false,
};

export class ConversationStore {
  private writeLocks = new Map<string, Promise<void>>();

  constructor(
    private readonly accountDir: string,
    private readonly git: StoreGit
  ) {}

  private dir(convId: string): string {
    return join(this.accountDir, convId);
  }

  private messagesDir(convId: string): string {
    return join(this.dir(convId), "messages");
  }

  private messageFile(convId: string, timestampMs: number): string {
    // Messages with no server-provided timestamp (rare — certain shared-post
    // payloads) get filed under the current month so they still land near
    // their sync time instead of in 1970-01.jsonl.
    const d = new Date(timestampMs > 0 ? timestampMs : Date.now());
    const month = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
    return join(this.messagesDir(convId), `${month}.jsonl`);
  }

  /** List all convIds (real dirs with 2- prefix, not symlinks). */
  async list(): Promise<string[]> {
    try {
      const entries = await readdir(this.accountDir, { withFileTypes: true });
      return entries
        .filter((e) => e.isDirectory() && CONV_ID_PATTERN.test(e.name))
        .map((e) => e.name);
    } catch {
      return [];
    }
  }

  async exists(convId: string): Promise<boolean> {
    try {
      await readFile(join(this.dir(convId), RECORD_FILE), "utf8");
      return true;
    } catch {
      return false;
    }
  }

  async read(convId: string): Promise<ConversationRecord | null> {
    try {
      const raw = await readFile(join(this.dir(convId), RECORD_FILE), "utf8");
      return JSON.parse(raw) as ConversationRecord;
    } catch {
      return null;
    }
  }

  /**
   * Resolve any identifier (slug, profileId, or convId) to a convId.
   * Follows symlinks for slug/profileId, direct lookup for convId.
   */
  async resolve(input: string): Promise<string | null> {
    // Direct convId
    if (CONV_ID_PATTERN.test(input)) {
      if (await this.exists(input)) return input;
    }
    // Try symlink (slug or profileId)
    return resolveAlias(this.accountDir, input);
  }

  /**
   * Write or update a conversation record.
   * Also creates/validates profileId and slug symlinks for 1:1 records.
   * Group records never get aliases (see module doc).
   */
  async upsert(convId: string, record: ConversationRecord): Promise<void> {
    await ensureDir(this.accountDir, convId);

    const existing = await this.read(convId);
    // Preserve existing syncState if incoming has no tracked data
    const incomingSyncHasData =
      record.syncState.oldestMessageAt !== null ||
      record.syncState.newestMessageAt !== null ||
      record.syncState.totalSynced > 0;
    const merged: ConversationRecord = existing
      ? {
          ...existing,
          ...record,
          syncState: incomingSyncHasData ? record.syncState : existing.syncState,
        }
      : record;

    await writeFile(
      join(this.dir(convId), RECORD_FILE),
      `${JSON.stringify(merged, null, 2)}\n`,
      "utf8"
    );

    // A slug that changed (or was cleared) leaves its old alias pointing here.
    const oldAlias = normalizeSlug(existing?.slug);
    if (oldAlias && oldAlias !== normalizeSlug(merged.slug)) {
      await removeAlias(this.accountDir, oldAlias, convId).catch(() => {});
    }

    if (!merged.isGroup) {
      // Create profileId symlink → convId
      if (merged.profileId) {
        await ensureAlias(this.accountDir, merged.profileId, convId).catch(() => {});
      }

      // Create slug symlink → convId (only if slug is resolved)
      // The alias name is the normalized slug — the form every lookup uses.
      const alias = normalizeSlug(merged.slug);
      if (alias) {
        // Use forceAlias for slug since it may be newly resolved
        await forceAlias(this.accountDir, alias, convId).catch(() => {});
      }
    }

    this.git.scheduleCommit(`conversation: update ${convId.slice(0, 20)}`);
  }

  /** Find a conversation by its frontend or backend URN. Scans all records. */
  async findByUrn(urn: string): Promise<{ convId: string; record: ConversationRecord } | null> {
    const ids = await this.list();
    for (const convId of ids) {
      const record = await this.read(convId);
      if (record && (record.convUrn === urn || record.backendUrn === urn)) {
        return { convId, record };
      }
    }
    return null;
  }

  /**
   * Find the 1:1 conversation with a contact by profile URN. Scans all records.
   * Group records are skipped even though their `profileUrn` names a person —
   * that person is only the first participant, not the thread's counterpart.
   */
  async findByProfileUrn(
    profileUrn: string
  ): Promise<{ convId: string; record: ConversationRecord } | null> {
    const ids = await this.list();
    for (const convId of ids) {
      const record = await this.read(convId);
      if (record && !record.isGroup && record.profileUrn === profileUrn) {
        return { convId, record };
      }
    }
    return null;
  }

  /**
   * Upsert messages into the JSONL store. New messages are appended;
   * existing messages (matched by URN) are replaced with fresh data so
   * re-syncing picks up reaction changes, parser fixes, etc.
   * Returns the number of new messages written (updates are not counted).
   */
  async appendMessages(convId: string, messages: StoredMessage[]): Promise<number> {
    if (messages.length === 0) return 0;

    const byFile = new Map<string, StoredMessage[]>();
    for (const msg of messages) {
      const file = this.messageFile(convId, msg.timestamp);
      if (!byFile.has(file)) byFile.set(file, []);
      byFile.get(file)?.push(msg);
    }

    let totalAdded = 0;
    for (const [file, msgs] of byFile) {
      // Serialize writes to the same file to prevent race conditions
      const prev = this.writeLocks.get(file) ?? Promise.resolve();
      const work = prev.then(async () => {
        await mkdir(join(file, ".."), { recursive: true });

        // Read existing lines into an ordered map keyed by message ID.
        const existing = new Map<string, string>();
        try {
          const content = await readFile(file, "utf8");
          for (const line of content.split("\n")) {
            if (!line.trim()) continue;
            try {
              const m = JSON.parse(line) as StoredMessage;
              if (m.urn) existing.set(extractMsgId(m.urn), line);
            } catch {
              /* skip malformed */
            }
          }
        } catch {
          /* file doesn't exist yet */
        }

        const beforeSize = existing.size;

        // Upsert: replace existing lines or add new ones.
        for (const m of msgs) {
          existing.set(extractMsgId(m.urn), JSON.stringify(m));
        }

        totalAdded += existing.size - beforeSize;

        // Write the merged file.
        const out = `${[...existing.values()].join("\n")}\n`;
        await writeFile(file, out, "utf8");
      });
      this.writeLocks.set(file, work);
      await work;
    }
    return totalAdded;
  }

  async readMessages(
    convId: string,
    opts: { since?: number; limit?: number } = {}
  ): Promise<StoredMessage[]> {
    const dir = this.messagesDir(convId);
    let files: string[];
    try {
      files = (await readdir(dir)).filter((f) => f.endsWith(".jsonl")).sort();
    } catch {
      return [];
    }

    const messages: StoredMessage[] = [];
    for (const file of files) {
      const rl = createInterface({
        input: fsCreateReadStream(join(dir, file)),
        crlfDelay: Infinity,
      });
      for await (const line of rl) {
        if (!line.trim()) continue;
        try {
          const msg = JSON.parse(line) as StoredMessage;
          if (opts.since && msg.timestamp < opts.since) continue;
          messages.push(msg);
        } catch {
          /* skip malformed lines */
        }
      }
    }

    messages.sort((a, b) => a.timestamp - b.timestamp);
    if (opts.limit && messages.length > opts.limit) {
      return messages.slice(messages.length - opts.limit);
    }
    return messages;
  }

  /**
   * Rewrite a single message's fields in place.
   *
   * Scans every JSONL file in the conversation's messages/ directory (since
   * we don't know which month the message lives in without the timestamp)
   * and replaces the matching line. Returns true if the message was found.
   */
  async updateMessage(
    convId: string,
    messageUrn: string,
    patch: Partial<StoredMessage>
  ): Promise<boolean> {
    const dir = this.messagesDir(convId);
    let files: string[];
    try {
      files = (await readdir(dir)).filter((f) => f.endsWith(".jsonl"));
    } catch {
      return false;
    }

    const targetId = extractMsgId(messageUrn);
    for (const name of files) {
      const file = join(dir, name);
      const prev = this.writeLocks.get(file) ?? Promise.resolve();
      let found = false;
      const work = prev.then(async () => {
        const content = await readFile(file, "utf8").catch(() => "");
        if (!content) return;
        const lines = content.split("\n");
        const out: string[] = [];
        for (const line of lines) {
          if (!line.trim()) {
            out.push(line);
            continue;
          }
          try {
            const msg = JSON.parse(line) as StoredMessage;
            if (msg.urn && extractMsgId(msg.urn) === targetId) {
              out.push(JSON.stringify({ ...msg, ...patch }));
              found = true;
            } else {
              out.push(line);
            }
          } catch {
            out.push(line);
          }
        }
        if (found) {
          await writeFile(file, out.join("\n"), "utf8");
        }
      });
      this.writeLocks.set(file, work);
      await work;
      if (found) return true;
    }
    return false;
  }

  async updateSyncState(convId: string, updates: Partial<SyncState>): Promise<void> {
    const record = await this.read(convId);
    if (!record) return;
    const syncState: SyncState = { ...DEFAULT_SYNC_STATE, ...record.syncState, ...updates };
    await this.upsert(convId, { ...record, syncState });
  }

  /**
   * Bump RECORD metadata to reflect a newly-received message:
   *   - `lastActivityAt` → the message timestamp (so the TUI sidebar re-sorts)
   *   - `lastReadAt` → ditto, only if the message is from the user themselves
   *   - `unreadCount` → incremented for inbound, left alone for outbound
   *   - `syncState.newestMessageAt` → max of current and the new timestamp
   *
   * Falls back to `updateSyncState` alone if the RECORD doesn't exist yet
   * (first message in a brand-new conversation via listen, before fetch has
   * had a chance to materialize the record).
   */
  async bumpForIncomingMessage(
    convId: string,
    opts: { timestamp: number; isFromMe: boolean }
  ): Promise<void> {
    const record = await this.read(convId);
    if (!record) {
      await this.updateSyncState(convId, { newestMessageAt: opts.timestamp });
      return;
    }
    const iso = new Date(opts.timestamp).toISOString();
    const currentNewest = record.syncState?.newestMessageAt ?? 0;
    await this.upsert(convId, {
      ...record,
      lastActivityAt: iso,
      lastReadAt: opts.isFromMe ? iso : record.lastReadAt,
      unreadCount: opts.isFromMe ? record.unreadCount : (record.unreadCount ?? 0) + 1,
      syncState: {
        ...DEFAULT_SYNC_STATE,
        ...record.syncState,
        newestMessageAt: Math.max(currentNewest, opts.timestamp),
      },
    });
  }
}
