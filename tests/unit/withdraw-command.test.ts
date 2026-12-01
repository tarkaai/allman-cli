/**
 * `allman withdraw` end-to-end, fully mocked: no network, no filesystem.
 *
 * Withdrawing is irreversible (and blocks a re-invite for up to three weeks),
 * so the whole flow is covered here: both ways of finding the invitation, the
 * guards, and — above all — that a FAILED withdraw is recorded and exits
 * non-zero. The API client is a recording fake, so the real endpoint code
 * (URLs, payloads, response parsing) runs.
 *
 * All ids/slugs are synthetic and match no real LinkedIn profile.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const SLUG = "synthetic-target";
const TARGET_ID = "ACoSYNTH0000000000000000000000000000009";
const TARGET_URN = `urn:li:fsd_profile:${TARGET_ID}`;
const INVITATION_ID = "7000000000000000000";
const INVITATION_URN = `urn:li:fsd_invitation:${INVITATION_ID}`;

const h = vi.hoisted(() => {
  interface Inv {
    inviteeId: string;
    inviteeUrn: string;
    publicIdentifier: string | null;
    note: string | null;
    invitationUrn: string;
    sentAt: string | null;
    origin?: string;
    withdrawnAt?: string;
  }
  const state = {
    connections: new Set<string>(),
    invitations: new Map<string, Inv>(),
    attempts: [] as Array<Record<string, unknown>>,
    commits: [] as string[],
    rateState: null as Record<string, unknown> | null,
    config: {} as Record<string, unknown>,
    /** Pending sent invitations on "LinkedIn", newest first. */
    pending: [] as Array<{ id: string; profileId: string; slug: string }>,
    /** "ok" | "errors" | an HTTP status to throw. */
    withdraw: "ok" as "ok" | "errors" | number,
    listStatus: null as number | null,
  };
  const calls: Array<{ kind: "list" | "withdraw"; data: unknown }> = [];
  const out = {
    errors: [] as string[],
    successes: [] as string[],
    infos: [] as string[],
    data: [] as Array<Record<string, unknown>>,
  };
  return { state, calls, out };
});

vi.mock("@/utils/output.js", () => ({
  // The real `error` calls process.exit — record instead.
  error: (m: string) => h.out.errors.push(m),
  success: (m: string) => h.out.successes.push(m),
  info: (m: string) => h.out.infos.push(m),
  warn: () => {},
  debug: () => {},
  printData: (d: Record<string, unknown>) => h.out.data.push(d),
  setJsonMode: () => {},
  setDebugMode: () => {},
}));

vi.mock("@/utils/random-delay.js", () => ({ randomPageSleep: async () => {} }));

vi.mock("@/linkedin/api/session.js", () => ({
  loadSession: vi.fn().mockImplementation(async () => ({
    apiClient: {
      request: async ({ url, data }: { url: string; data: unknown }) => {
        const { LinkedInError } = await import("@/linkedin/api/client.js");
        if (url.endsWith("/actions/pagination")) {
          h.calls.push({ kind: "list", data });
          if (h.state.listStatus) throw new LinkedInError("boom", "UNKNOWN", h.state.listStatus);
          const start = (
            data as {
              paginationRequest: {
                requestedArguments: { payload: { invitationStartIndex: number } };
              };
            }
          ).paginationRequest.requestedArguments.payload.invitationStartIndex;
          return h.state.pending
            .slice(start, start + 10)
            .map(
              (p) =>
                `{"payload":{"profileUrn":"${p.profileId}","inviteeVanityName":"${p.slug}","firstName":"Syn","lastName":"Thetic","cardRef":{"key":"k"},"invitationUrn":{"invitationId":"${p.id}"}}}`
            )
            .join("\n");
        }
        if (url.endsWith("/actions/server-request")) {
          h.calls.push({ kind: "withdraw", data });
          if (typeof h.state.withdraw === "number") {
            throw new LinkedInError(
              `LinkedIn API error: HTTP ${h.state.withdraw}`,
              "UNKNOWN",
              h.state.withdraw
            );
          }
          const errors =
            h.state.withdraw === "errors"
              ? '[{"message":"Failed to withdraw invitation (response code: null)"}]'
              : "[]";
          return `1:[]\n0:{"states":[],"response":{"$type":"proto.sdui.responses.ServerRequestResponse","errors":${errors},"completionAction":{"actions":[]}}}`;
        }
        throw new Error(`unexpected request: ${url}`);
      },
    },
    profileId: "ACoSYNTHSELF",
    accountRecord: { cookieJar: { cookies: [] } },
    myProfileUrn: "urn:li:fsd_profile:ACoSYNTHSELF",
  })),
}));

vi.mock("@/store/index.js", () => ({
  resolveStorePath: () => "/tmp/allman-test-store",
  Store: class {
    git = { flushOrWarn: vi.fn().mockResolvedValue(true) };
    accounts = {
      readConfig: async () => h.state.config,
      readRateState: async () => h.state.rateState,
      writeRateState: async (_id: string, s: Record<string, unknown>) => {
        h.state.rateState = s;
      },
    };
    async init() {}
    connectionsFor() {
      return {
        git: { scheduleCommit: (m: string) => h.state.commits.push(m) },
        hasConnection: async (k: string) => h.state.connections.has(k),
        findInvitation: async (k: string) =>
          h.state.invitations.get(k) ??
          [...h.state.invitations.values()].find((i) => i.publicIdentifier === k) ??
          null,
        recordInvitation: async (inv: { inviteeId: string }) => {
          h.state.invitations.set(inv.inviteeId, inv as never);
        },
        appendWithdrawAttempt: async (a: Record<string, unknown>) => {
          h.state.attempts.push(a);
        },
      };
    }
  },
}));

import { withdrawCommand } from "@/commands/withdraw.js";

function storedInvite(extra: Record<string, unknown> = {}) {
  h.state.invitations.set(TARGET_ID, {
    inviteeId: TARGET_ID,
    inviteeUrn: TARGET_URN,
    publicIdentifier: SLUG,
    note: "hello",
    invitationUrn: INVITATION_URN,
    sentAt: "2026-06-01T00:00:00.000Z",
    ...extra,
  });
}
const withdrawCalls = () => h.calls.filter((c) => c.kind === "withdraw");
const listCalls = () => h.calls.filter((c) => c.kind === "list");

beforeEach(() => {
  h.state.connections = new Set();
  h.state.invitations = new Map();
  h.state.attempts = [];
  h.state.commits = [];
  h.state.rateState = null;
  h.state.config = { rateLimit: { minWithdrawIntervalMs: 0 } };
  h.state.pending = [];
  h.state.withdraw = "ok";
  h.state.listStatus = null;
  h.calls.length = 0;
  for (const k of Object.keys(h.out) as Array<keyof typeof h.out>) h.out[k].length = 0;
});
afterEach(() => vi.clearAllMocks());

describe("withdraw: target resolution", () => {
  it("rejects a URL that isn't a LinkedIn profile, without touching the network", async () => {
    await withdrawCommand("https://example.com/someone", {});
    expect(h.out.errors[0]).toMatch(/Cannot resolve/);
    expect(h.calls).toHaveLength(0);
  });

  it("rejects a non-profile URN", async () => {
    await withdrawCommand(INVITATION_URN, {});
    expect(h.out.errors[0]).toMatch(/Cannot resolve/);
    expect(h.calls).toHaveLength(0);
  });
});

describe("withdraw: an invitation sent with `allman connect`", () => {
  it("withdraws straight from the stored invitation id — no list walk", async () => {
    storedInvite();
    await withdrawCommand(SLUG, {});
    expect(listCalls()).toHaveLength(0);
    expect(withdrawCalls()).toHaveLength(1);
    const payload = (
      withdrawCalls()[0]?.data as {
        requestedArguments: { payload: Record<string, unknown> };
      }
    ).requestedArguments.payload;
    expect(payload.profileUrn).toBe(TARGET_ID);
    expect(payload.invitationUrn).toEqual({ invitationId: INVITATION_ID });
    expect(h.out.successes[0]).toMatch(/withdrawn/);
    expect(h.out.successes[0]).toMatch(/3 weeks/);
  });

  it("stamps withdrawnAt on the record, keeping what connect stored", async () => {
    storedInvite();
    await withdrawCommand(TARGET_URN, {});
    const rec = h.state.invitations.get(TARGET_ID);
    expect(rec?.withdrawnAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(rec?.note).toBe("hello");
    expect(rec?.sentAt).toBe("2026-06-01T00:00:00.000Z");
  });

  it("logs the successful attempt and commits", async () => {
    storedInvite();
    await withdrawCommand(SLUG, {});
    expect(h.state.attempts).toHaveLength(1);
    expect(h.state.attempts[0]).toMatchObject({
      ok: true,
      target: SLUG,
      inviteeId: TARGET_ID,
      invitationUrn: INVITATION_URN,
      source: "store",
      reason: null,
    });
    expect(h.state.commits).toEqual([`withdraw: ${SLUG}`]);
  });

  it("is a no-op when the invitation was already withdrawn", async () => {
    storedInvite({ withdrawnAt: "2026-11-01T00:00:00.000Z" });
    await withdrawCommand(SLUG, {});
    expect(h.calls).toHaveLength(0);
    expect(h.out.successes[0]).toMatch(/already withdrawn on 2026-11-01/);
    expect(h.state.attempts).toHaveLength(0);
  });
});

describe("withdraw: an invitation sent outside allman", () => {
  beforeEach(() => {
    h.state.pending = [
      ...Array.from({ length: 12 }, (_, i) => ({
        id: `71000000000000000${String(i).padStart(2, "0")}`,
        profileId: `ACoOTHER${i}`,
        slug: `other-${i}`,
      })),
      { id: INVITATION_ID, profileId: TARGET_ID, slug: SLUG },
    ];
  });

  it("finds it in LinkedIn's sent list (paging), withdraws, and records it", async () => {
    await withdrawCommand(`https://www.linkedin.com/in/${SLUG}/`, {});
    expect(listCalls()).toHaveLength(2); // 13th invitation is on page 2
    expect(withdrawCalls()).toHaveLength(1);
    expect(h.state.invitations.get(TARGET_ID)).toMatchObject({
      inviteeUrn: TARGET_URN,
      publicIdentifier: SLUG,
      invitationUrn: INVITATION_URN,
      origin: "linkedin",
      sentAt: null,
    });
    expect(h.state.invitations.get(TARGET_ID)?.withdrawnAt).toBeTruthy();
    expect(h.state.attempts[0]).toMatchObject({ ok: true, source: "linkedin" });
  });

  it("matches a profile URN target by profile id", async () => {
    await withdrawCommand(TARGET_URN, {});
    expect(withdrawCalls()).toHaveLength(1);
  });

  it("--dry-run finds the invitation but withdraws and records nothing", async () => {
    await withdrawCommand(SLUG, { dryRun: true });
    expect(listCalls().length).toBeGreaterThan(0);
    expect(withdrawCalls()).toHaveLength(0);
    expect(h.state.invitations.size).toBe(0);
    expect(h.state.attempts).toHaveLength(0);
    expect(h.state.rateState).toBeNull();
    expect(h.out.infos.join(" ")).toMatch(/dry-run.*7000000000000000000/);
  });

  it("--json reports the withdraw with the re-invite date", async () => {
    await withdrawCommand(SLUG, { json: true });
    expect(h.out.data[0]).toMatchObject({
      ok: true,
      inviteeUrn: TARGET_URN,
      invitationUrn: INVITATION_URN,
      source: "linkedin",
    });
    const d = h.out.data[0] as { withdrawnAt: string; reinviteAfter: string };
    expect(Date.parse(d.reinviteAfter) - Date.parse(d.withdrawnAt)).toBe(21 * 86_400_000);
  });
});

describe("withdraw: failures are captured", () => {
  it("no pending invitation → not_pending, logged, non-zero", async () => {
    h.state.pending = [{ id: "7100000000000000001", profileId: "ACoOTHER", slug: "someone-else" }];
    await withdrawCommand(SLUG, {});
    expect(withdrawCalls()).toHaveLength(0);
    expect(h.out.errors[0]).toMatch(/No pending invitation to synthetic-target among your 1 sent/);
    expect(h.state.attempts).toHaveLength(1);
    expect(h.state.attempts[0]).toMatchObject({
      ok: false,
      reason: "not_pending",
      target: SLUG,
      publicIdentifier: SLUG,
      invitationUrn: null,
    });
    expect(h.state.commits[0]).toMatch(/withdraw: failed \(not_pending\)/);
  });

  it("LinkedIn reports an error → rejected, logged, record NOT marked withdrawn", async () => {
    storedInvite();
    h.state.withdraw = "errors";
    await withdrawCommand(SLUG, {});
    expect(h.out.errors[0]).toMatch(/Failed to withdraw invitation/);
    expect(h.out.successes).toHaveLength(0);
    expect(h.state.attempts[0]).toMatchObject({
      ok: false,
      reason: "rejected",
      inviteeId: TARGET_ID,
      invitationUrn: INVITATION_URN,
      message: expect.stringContaining("Failed to withdraw invitation"),
    });
    expect(h.state.invitations.get(TARGET_ID)?.withdrawnAt).toBeUndefined();
  });

  it("HTTP failure on the withdraw → request_failed with the status code", async () => {
    storedInvite();
    h.state.withdraw = 500;
    await withdrawCommand(SLUG, {});
    expect(h.state.attempts[0]).toMatchObject({
      ok: false,
      reason: "request_failed",
      statusCode: 500,
    });
    expect(h.out.errors[0]).toMatch(/HTTP 500/);
    expect(h.state.invitations.get(TARGET_ID)?.withdrawnAt).toBeUndefined();
  });

  it("HTTP failure while reading the sent list → request_failed", async () => {
    h.state.listStatus = 429;
    await withdrawCommand(SLUG, {});
    expect(h.state.attempts[0]).toMatchObject({
      ok: false,
      reason: "request_failed",
      statusCode: 429,
    });
    expect(withdrawCalls()).toHaveLength(0);
  });

  it("already a connection → already_connected, nothing sent", async () => {
    storedInvite();
    h.state.connections.add(TARGET_ID);
    await withdrawCommand(SLUG, {});
    expect(h.calls).toHaveLength(0);
    expect(h.state.attempts[0]).toMatchObject({ ok: false, reason: "already_connected" });
    expect(h.out.errors[0]).toMatch(/already a connection/);
  });

  it("--json prints the failure to stdout as well", async () => {
    storedInvite();
    h.state.withdraw = "errors";
    await withdrawCommand(SLUG, { json: true });
    expect(h.out.data[0]).toMatchObject({
      ok: false,
      reason: "rejected",
      invitationUrn: INVITATION_URN,
    });
    expect(h.out.errors).toHaveLength(1);
  });
});

describe("withdraw: throttle", () => {
  it("persists lastWithdrawAt without clobbering other rate state", async () => {
    storedInvite();
    h.state.rateState = { lastMessageSentAt: 123, inviteTimestamps: [1, 2] };
    await withdrawCommand(SLUG, {});
    expect(h.state.rateState).toMatchObject({ lastMessageSentAt: 123, inviteTimestamps: [1, 2] });
    expect((h.state.rateState as { lastWithdrawAt: number }).lastWithdrawAt).toBeGreaterThan(0);
  });
});
