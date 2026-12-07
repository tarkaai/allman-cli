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
 * A local record marked withdrawn is believed for 20 days (one day less than
 * LinkedIn's re-invite block); after that the sent list is consulted again,
 * because the person may have been re-invited from the web or the app.
 *
 * Every real run that reaches LinkedIn's session — the withdraws that worked
 * and every one that failed — is appended to `invitations/withdrawals.jsonl`,
 * and a failure exits non-zero. Not logged: an unparseable target, a missing
 * session, the "already withdrawn" no-op, and anything under `--dry-run`,
 * which never writes or commits.
 */

import { LinkedInError } from "../linkedin/api/client.js";
import {
  findSentInvitation,
  SentListUnreadableError,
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
import { AccountQuota } from "../utils/account-quota.js";
import * as output from "../utils/output.js";
import { DAY_MS, describeWait } from "../utils/quota.js";
import { randomPageSleep } from "../utils/random-delay.js";
import { buildRateLimiter } from "../utils/rate-limiter.js";
import { normalizeSlug, slugFromUrl } from "../utils/slug.js";
import { isUrn, profileUrnId } from "../utils/urn.js";

/** Default minimum interval between withdraws (ms). */
const DEFAULT_WITHDRAW_INTERVAL_MS = 5_000;
/** Pacing between pages of the sent-invitations list (10 per page). */
const LIST_PAGE_DELAY = { minMs: 1_000, maxMs: 3_000 };
/** LinkedIn: no new invitation to the same member "for up to three weeks". */
export const REINVITE_COOLDOWN_MS = 21 * DAY_MS;
/**
 * How long a local `withdrawnAt` is taken at its word. Inside LinkedIn's
 * re-invite block nothing new can be pending, so "already withdrawn" needs no
 * request. One day before the block can lift we stop trusting it: the person
 * may have been invited again (from the web or the app), so LinkedIn's sent
 * list is consulted instead.
 */
export const WITHDRAWN_TRUST_MS = REINVITE_COOLDOWN_MS - DAY_MS;

export interface WithdrawOptions {
  account?: string;
  store?: string;
  json?: boolean;
  /** Find the invitation and show what would be withdrawn. Writes nothing. */
  dryRun?: boolean;
}

export async function withdrawCommand(target: string, opts: WithdrawOptions): Promise<void> {
  // Resolve the target to an invitee id or a slug — no network needed.
  let inviteeId: string | null = null;
  let slug: string | null = null;
  try {
    if (isUrn(target)) {
      if (!target.startsWith("urn:li:fsd_profile:")) throw new Error("not a profile URN");
      inviteeId = profileUrnId(target);
    } else {
      slug = slugFromUrl(target);
    }
  } catch {
    output.error(
      `Cannot resolve "${target}". Use a LinkedIn URL, profile slug, or profile URN.`,
      1
    );
    return;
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

  // A URN names a record by id, a slug by its alias — never one as the other.
  const stored = inviteeId
    ? await cstore.readInvitation(inviteeId)
    : await cstore.readInvitationBySlug(slug as string);

  // A record already marked withdrawn no longer says which invitation is
  // pending (if any), so it is never used as the thing to withdraw.
  const priorWithdrawnAt = stored?.withdrawnAt ?? null;
  let invitation: StoredInvitation | null = priorWithdrawnAt ? null : stored;
  let source: "store" | "linkedin" | null = invitation ? "store" : null;
  const label = () =>
    invitation?.publicIdentifier ??
    slug ??
    stored?.publicIdentifier ??
    invitation?.inviteeId ??
    inviteeId ??
    target;

  const alreadyWithdrawn = (withdrawnAt: string, confirmed: boolean): void => {
    if (opts.json) {
      output.printData({
        ok: true,
        alreadyWithdrawn: true,
        withdrawnAt,
        confirmedByLinkedIn: confirmed,
        inviteeUrn: stored?.inviteeUrn ?? null,
        invitationUrn: stored?.invitationUrn ?? null,
      });
    } else {
      output.success(
        `Invitation to ${label()} was already withdrawn on ${withdrawnAt.slice(0, 10)}` +
          `${confirmed ? ", and nothing is pending now" : ""}. Nothing to do.`
      );
    }
  };

  if (priorWithdrawnAt && Date.now() - Date.parse(priorWithdrawnAt) < WITHDRAWN_TRUST_MS) {
    alreadyWithdrawn(priorWithdrawnAt, false);
    return;
  }

  /**
   * Report a failure and exit non-zero. A real run logs the attempt and
   * commits it first (`output.error(…, 1)` exits at once, so it must be last);
   * a dry run writes nothing at all.
   */
  const fail = async (
    reason: WithdrawFailureReason,
    message: string,
    statusCode: number | null = null
  ): Promise<void> => {
    if (!opts.dryRun) {
      await cstore.appendWithdrawAttempt(
        attempt(target, false, invitation, inviteeId, slug, source, reason, message, statusCode)
      );
      cstore.git.scheduleCommit(`withdraw: failed (${reason}) ${label()}`);
      await store.git.flushOrWarn("Failed withdraw recorded");
    }
    if (opts.json) {
      output.printData({
        ok: false,
        ...(opts.dryRun ? { dryRun: true } : {}),
        reason,
        message,
        statusCode,
        inviteeUrn:
          invitation?.inviteeUrn ?? (inviteeId ? `urn:li:fsd_profile:${inviteeId}` : null),
        invitationUrn: invitation?.invitationUrn ?? null,
      });
    }
    output.error(`${opts.dryRun ? "[dry-run] " : ""}${message}`, 1);
  };

  // An accepted invitation is a connection — there is nothing left to withdraw.
  const knownId = stored?.inviteeId ?? inviteeId;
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

  // Not sent through allman (or last withdrawn long enough ago that a new
  // invitation may exist): look it up in LinkedIn's own sent-invitations list.
  if (!invitation) {
    output.info(`Looking for a pending invitation to ${label()} in your sent invitations…`);
    const wantId = knownId;
    let found: Awaited<ReturnType<typeof findSentInvitation>>;
    try {
      found = await findSentInvitation(
        apiClient,
        (inv) =>
          (wantId !== null && inv.profileId === wantId) ||
          (slug !== null && normalizeSlug(inv.slug) === slug),
        () => randomPageSleep(LIST_PAGE_DELAY)
      );
    } catch (err) {
      if (err instanceof SentListUnreadableError) {
        await fail(
          "list_unreadable",
          `Could not read your sent invitations, so nothing was withdrawn: ${err.message} ` +
            "This is not the same as the invitation being gone — check linkedin.com/mynetwork/invitation-manager/sent/."
        );
      } else {
        await fail("request_failed", withdrawErrorMessage(err), statusOf(err));
      }
      return;
    }
    if (!found.invitation) {
      if (priorWithdrawnAt) {
        // The whole list was read and nothing is pending: the earlier
        // withdraw still stands.
        alreadyWithdrawn(priorWithdrawnAt, true);
        return;
      }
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
      // Normalized: this becomes the `{slug}` alias that lookups resolve.
      publicIdentifier: normalizeSlug(hit.slug) ?? slug,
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

  // Daily cap (persisted) — stops a runaway loop. Refuses rather than sleeps.
  const config = await store.accounts.readConfig(profileId);
  const quota = await AccountQuota.load(store, profileId, "withdraw", config, false);
  const before = quota.status();
  if (!(await quota.tryConsume())) {
    await fail(
      "quota_exceeded",
      `Daily withdraw limit reached (${before.max}/day). Capacity returns in ${describeWait(before.nextFreeAt)}. ` +
        "Override with rateLimit.maxWithdrawsPerDay in config.json if you know what you're doing."
    );
    return;
  }

  // Spacing throttle (persisted across runs) — withdraws go out one at a time.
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

  // LinkedIn has withdrawn it — that cannot be undone, so the record of it
  // must not depend on any single write. Log line first (append-only, the
  // cheapest write), then the invitation record; a failure in either is
  // reported but never hides the withdraw or stops the other.
  const withdrawnAt = new Date().toISOString();
  invitation = { ...invitation, withdrawnAt };
  const bookkeeping: string[] = [];
  const logged = attempt(target, true, invitation, inviteeId, slug, source, null, linkedinMessage);
  await cstore
    .appendWithdrawAttempt(logged)
    .catch((e) => bookkeeping.push(`withdrawals.jsonl: ${(e as Error).message}`));
  await cstore
    .recordInvitation(invitation)
    .catch((e) => bookkeeping.push(`invitation record: ${(e as Error).message}`));
  cstore.git.scheduleCommit(`withdraw: ${label()}`);
  await store.git.flushOrWarn("Invitation withdrawn");
  for (const problem of bookkeeping) {
    output.warn(
      `The invitation WAS withdrawn on LinkedIn, but allman could not save its own record (${problem}). ` +
        `Withdrawn at ${withdrawnAt}: ${invitation.invitationUrn}`
    );
  }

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
      ...(bookkeeping.length > 0 ? { recordErrors: bookkeeping } : {}),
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
  statusCode: number | null = null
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
