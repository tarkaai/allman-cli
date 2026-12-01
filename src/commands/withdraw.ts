/**
 * `allman withdraw` — withdraw a pending connection invitation you sent.
 *
 *   allman withdraw <slug|url|urn>             withdraw the pending invitation
 *   allman withdraw <slug> --dry-run           show what would be withdrawn
 *
 * LinkedIn's policy (https://www.linkedin.com/help/linkedin/answer/a568295):
 *   - An invitation can be withdrawn any time before it is accepted.
 *   - The recipient is not notified, and stops getting reminder emails.
 *   - You can't send a new invitation to the same member for up to three weeks.
 *   - A withdrawn invitation can't be restored.
 *   - There is no bulk withdraw — one invitation per request, here too.
 *
 * Where the invitation comes from:
 *   - Sent with `allman connect` → the id is already in `invitations/`, so the
 *     withdraw is a single request.
 *   - Sent from the web or the app → allman pages through LinkedIn's own
 *     "sent invitations" list (10 per page, newest first) until it finds the
 *     person, then records the invitation locally before withdrawing it.
 *
 * Every attempt — failed ones included — is appended to
 * `invitations/withdrawals.jsonl`, and a failure exits non-zero.
 */

import { LinkedInError } from "../linkedin/api/client.js";
import {
  findSentInvitation,
  WithdrawRejectedError,
  withdrawInvitation,
} from "../linkedin/api/endpoints/invitations.js";
import { loadSession } from "../linkedin/api/session.js";
import type {
  StoredInvitation,
  WithdrawAttempt,
  WithdrawFailureReason,
} from "../store/connections-store.js";
import { resolveStorePath, Store } from "../store/index.js";
import * as output from "../utils/output.js";
import { randomPageSleep } from "../utils/random-delay.js";
import { buildRateLimiter } from "../utils/rate-limiter.js";
import { slugFromUrl } from "../utils/slug.js";
import { isUrn, profileUrnId } from "../utils/urn.js";

/** Default minimum interval between withdraws (ms). */
const DEFAULT_WITHDRAW_INTERVAL_MS = 5_000;
/** Pacing between pages of the sent-invitations list (10 per page). */
const LIST_PAGE_DELAY = { minMs: 1_000, maxMs: 3_000 };
/** LinkedIn: no new invitation to the same member "for up to three weeks". */
export const REINVITE_COOLDOWN_MS = 21 * 24 * 60 * 60 * 1000;

export interface WithdrawOptions {
  account?: string;
  store?: string;
  json?: boolean;
  /** Find the invitation and show what would be withdrawn, without withdrawing. */
  dryRun?: boolean;
}

export async function withdrawCommand(target: string, opts: WithdrawOptions): Promise<void> {
  // Resolve the target to an invitee id and/or slug — no network needed.
  let inviteeId: string | null = null;
  let slug: string | null = null;
  if (isUrn(target)) {
    if (!target.startsWith("urn:li:fsd_profile:")) {
      output.error(
        `Cannot resolve "${target}". Use a LinkedIn URL, profile slug, or profile URN.`,
        1
      );
      return;
    }
    inviteeId = profileUrnId(target);
  } else {
    try {
      slug = slugFromUrl(target);
    } catch {
      output.error(
        `Cannot resolve "${target}". Use a LinkedIn URL, profile slug, or profile URN.`,
        1
      );
      return;
    }
  }

  const storePath = resolveStorePath(opts.store);
  const store = new Store({ path: storePath });
  await store.init();

  let session: Awaited<ReturnType<typeof loadSession>>;
  try {
    session = await loadSession(store, opts.account);
  } catch (err) {
    output.error(String((err as Error).message), 1);
    return;
  }
  const { apiClient, profileId } = session;
  const cstore = store.connectionsFor(profileId);

  let invitation = await cstore.findInvitation(inviteeId ?? (slug as string));
  let source: "store" | "linkedin" | null = invitation ? "store" : null;
  const label = () =>
    invitation?.publicIdentifier ?? slug ?? invitation?.inviteeId ?? inviteeId ?? target;

  if (invitation?.withdrawnAt) {
    const message = `Invitation to ${label()} was already withdrawn on ${invitation.withdrawnAt.slice(0, 10)}. Nothing to do.`;
    if (opts.json) {
      output.printData({
        ok: true,
        alreadyWithdrawn: true,
        withdrawnAt: invitation.withdrawnAt,
        inviteeUrn: invitation.inviteeUrn,
        invitationUrn: invitation.invitationUrn,
      });
    } else {
      output.success(message);
    }
    return;
  }

  /** Log the failed attempt, commit it, then exit non-zero. */
  const fail = async (
    reason: WithdrawFailureReason,
    message: string,
    statusCode: number | null = null
  ): Promise<void> => {
    await cstore.appendWithdrawAttempt(
      attempt(target, false, invitation, inviteeId, slug, source, reason, message, statusCode)
    );
    cstore.git.scheduleCommit(`withdraw: failed (${reason}) ${label()}`);
    await store.git.flushOrWarn("Failed withdraw recorded");
    if (opts.json) {
      output.printData({
        ok: false,
        reason,
        message,
        statusCode,
        inviteeUrn:
          invitation?.inviteeUrn ?? (inviteeId ? `urn:li:fsd_profile:${inviteeId}` : null),
        invitationUrn: invitation?.invitationUrn ?? null,
      });
    }
    output.error(message, 1);
  };

  // An accepted invitation is a connection — there is nothing left to withdraw.
  const knownId = invitation?.inviteeId ?? inviteeId;
  if (
    (knownId && (await cstore.hasConnection(knownId))) ||
    (slug && (await cstore.hasConnection(slug)))
  ) {
    await fail(
      "already_connected",
      `${label()} is already a connection (in your local store) — the invitation was accepted, so there is nothing to withdraw.`
    );
    return;
  }

  // Not sent through allman: look it up in LinkedIn's own sent-invitations list.
  if (!invitation) {
    output.info(`Looking for a pending invitation to ${label()} in your sent invitations…`);
    let found: Awaited<ReturnType<typeof findSentInvitation>>;
    try {
      found = await findSentInvitation(
        apiClient,
        (inv) =>
          (inviteeId !== null && inv.profileId === inviteeId) ||
          (slug !== null && inv.slug?.toLowerCase() === slug),
        () => randomPageSleep(LIST_PAGE_DELAY)
      );
    } catch (err) {
      await fail("request_failed", withdrawErrorMessage(err), statusOf(err));
      return;
    }
    if (!found.invitation) {
      await fail(
        "not_pending",
        `No pending invitation to ${label()} among your ${found.scanned} sent invitation(s) — ` +
          "it was accepted, already withdrawn, or never sent."
      );
      return;
    }
    const hit = found.invitation;
    invitation = {
      inviteeId: hit.profileId,
      inviteeUrn: `urn:li:fsd_profile:${hit.profileId}`,
      publicIdentifier: hit.slug ?? slug,
      note: null,
      invitationUrn: `urn:li:fsd_invitation:${hit.invitationId}`,
      sentAt: null,
      origin: "linkedin",
      firstName: hit.firstName,
      lastName: hit.lastName,
    };
    source = "linkedin";
  }

  if (opts.dryRun) {
    if (opts.json) {
      output.printData({
        dryRun: true,
        inviteeUrn: invitation.inviteeUrn,
        invitationUrn: invitation.invitationUrn,
        slug: invitation.publicIdentifier,
        source,
      });
    } else {
      output.info(
        `[dry-run] Would withdraw the invitation to ${label()} (${invitation.invitationUrn}).`
      );
      output.info(
        "[dry-run] LinkedIn won't let you re-invite them for up to 3 weeks, and a withdrawn invitation can't be restored."
      );
    }
    return;
  }

  // Spacing throttle (persisted across runs) — withdraws go out one at a time.
  const config = await store.accounts.readConfig(profileId);
  const rateState = await store.accounts.readRateState(profileId);
  const limiter = buildRateLimiter({
    minIntervalMs: config.rateLimit?.minWithdrawIntervalMs ?? DEFAULT_WITHDRAW_INTERVAL_MS,
    initialLastSendAt: rateState?.lastWithdrawAt,
  });
  await limiter.acquire();
  await store.accounts.writeRateState(profileId, {
    ...(rateState ?? { lastMessageSentAt: 0 }),
    lastMessageSentAt: rateState?.lastMessageSentAt ?? 0,
    lastWithdrawAt: Date.now(),
  });

  let linkedinMessage: string | null;
  try {
    const res = await withdrawInvitation(apiClient, {
      invitationId: invitation.invitationUrn,
      profileId: invitation.inviteeId,
      slug: invitation.publicIdentifier,
      firstName: invitation.firstName,
      lastName: invitation.lastName,
    });
    linkedinMessage = res.message;
  } catch (err) {
    await fail(
      err instanceof WithdrawRejectedError ? "rejected" : "request_failed",
      withdrawErrorMessage(err),
      statusOf(err)
    );
    return;
  }

  const withdrawnAt = new Date().toISOString();
  invitation = { ...invitation, withdrawnAt };
  await cstore.recordInvitation(invitation);
  await cstore.appendWithdrawAttempt(
    attempt(target, true, invitation, inviteeId, slug, source, null, linkedinMessage, null)
  );
  cstore.git.scheduleCommit(`withdraw: ${label()}`);
  await store.git.flushOrWarn("Invitation withdrawn");

  const reinviteAfter = new Date(Date.parse(withdrawnAt) + REINVITE_COOLDOWN_MS).toISOString();
  if (opts.json) {
    output.printData({
      ok: true,
      inviteeUrn: invitation.inviteeUrn,
      invitationUrn: invitation.invitationUrn,
      slug: invitation.publicIdentifier,
      source,
      withdrawnAt,
      reinviteAfter,
      message: linkedinMessage,
    });
  } else {
    output.success(
      `Invitation to ${label()} withdrawn. LinkedIn won't let you re-invite them for up to 3 weeks (until about ${reinviteAfter.slice(0, 10)}).`
    );
  }
}

function attempt(
  target: string,
  ok: boolean,
  invitation: StoredInvitation | null,
  inviteeId: string | null,
  slug: string | null,
  source: "store" | "linkedin" | null,
  reason: WithdrawFailureReason | null,
  message: string | null,
  statusCode: number | null
): WithdrawAttempt {
  return {
    at: new Date().toISOString(),
    target,
    ok,
    inviteeId: invitation?.inviteeId ?? inviteeId,
    publicIdentifier: invitation?.publicIdentifier ?? slug,
    invitationUrn: invitation?.invitationUrn ?? null,
    source,
    reason,
    message,
    statusCode,
  };
}

function statusOf(err: unknown): number | null {
  return err instanceof LinkedInError ? (err.statusCode ?? null) : null;
}

/** Map withdraw failures to actionable messages. */
function withdrawErrorMessage(err: unknown): string {
  if (err instanceof WithdrawRejectedError) {
    return (
      `LinkedIn did not withdraw the invitation: ${err.message} ` +
      "It may have been accepted or have expired — check linkedin.com/mynetwork/invitation-manager/sent/."
    );
  }
  if (err instanceof LinkedInError) return err.message;
  return `Withdraw failed: ${String((err as Error)?.message ?? err)}`;
}
