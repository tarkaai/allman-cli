/**
 * Connection invitations — send a connection request, optionally with a note.
 *
 *   POST /voyager/api/voyagerRelationshipsDashMemberRelationships
 *        ?action=verifyQuotaAndCreateV2
 *        &decorationId=com.linkedin.voyager.dash.deco.relationships.InvitationCreationResultWithInvitee-2
 *
 *   payload: {
 *     invitee: { inviteeUnion: { memberProfile: "urn:li:fsd_profile:<id>" } },
 *     customMessage?: "<note>"
 *   }
 *
 * Success is signalled by an `invitationUrn` in the response value.
 *
 * Reference: monorepo `sendConnectionRequestViaLinkedinGraphApi`.
 */
import type { LinkedInApiClient } from "../client.js";

const INVITE_URL =
  "https://www.linkedin.com/voyager/api/voyagerRelationshipsDashMemberRelationships";
const INVITE_DECORATION =
  "com.linkedin.voyager.dash.deco.relationships.InvitationCreationResultWithInvitee-2";

/** LinkedIn's hard cap on the connection-request note length. */
export const MAX_NOTE_LENGTH = 300;

export interface SendInvitationResult {
  /** `urn:li:fsd_invitation:<id>` */
  invitationUrn: string;
}

interface InvitePayload {
  invitee: { inviteeUnion: { memberProfile: string } };
  customMessage?: string;
}

interface InviteResponse {
  // Normalized and flat forms both observed.
  value?: { invitationUrn?: string };
  data?: { value?: { invitationUrn?: string }; ["*value"]?: string };
}

/**
 * Send a connection request to a profile.
 *
 * @param profileUrn  Recipient's profile URN (`urn:li:fsd_profile:<id>`) or bare id.
 * @param note        Optional custom note (<= MAX_NOTE_LENGTH chars). Caller validates length.
 * @throws if LinkedIn does not return an invitationUrn (the request was not created).
 */
export async function sendConnectionRequest(
  client: LinkedInApiClient,
  profileUrn: string,
  note?: string
): Promise<SendInvitationResult> {
  const memberProfile = profileUrn.startsWith("urn:li:fsd_profile:")
    ? profileUrn
    : `urn:li:fsd_profile:${profileUrn}`;

  const payload: InvitePayload = {
    invitee: { inviteeUnion: { memberProfile } },
  };
  if (note && note.length > 0) payload.customMessage = note;

  const resp = await client.request<InviteResponse>({
    method: "POST",
    url: INVITE_URL,
    params: { action: "verifyQuotaAndCreateV2", decorationId: INVITE_DECORATION },
    data: payload,
  });

  const invitationUrn = parseInvitationUrn(resp);
  if (!invitationUrn) {
    throw new Error("LinkedIn did not return an invitationUrn — the request was not created.");
  }
  return { invitationUrn };
}

/** Pull the invitationUrn out of either response shape. Exposed for tests. */
export function parseInvitationUrn(resp: InviteResponse): string | null {
  return (
    resp.value?.invitationUrn ?? resp.data?.value?.invitationUrn ?? resp.data?.["*value"] ?? null
  );
}

// ---------------------------------------------------------------------------
// Sent invitations: list + withdraw
// ---------------------------------------------------------------------------
//
// Both calls are the web client's own, captured from
// https://www.linkedin.com/mynetwork/invitation-manager/sent/ and verified
// live on 2026-11-30. That page is server-driven UI (SDUI): instead of a
// voyager REST resource it posts "actions" to `/flagship-web/rsc-action/…`
// and gets back a React Server Components stream (`<id>:<json>` lines,
// `content-type: application/octet-stream`), which axios hands us as a string.
//
//   list      POST /flagship-web/rsc-action/actions/pagination
//                  ?sduiid=com.linkedin.sdui.pagers.mynetwork.scribeSentInvitationManagerList
//             10 invitations per page, newest first, `invitationStartIndex`
//             = 0, 10, 20… Every card carries its Withdraw button's payload
//             (profile id, vanity name, names, invitation id) — that is what
//             we read; nothing else in the stream is stable enough to parse.
//
//   withdraw  POST /flagship-web/rsc-action/actions/server-request
//                  ?sduiid=com.linkedin.sdui.requests.mynetwork.addaWithdrawInvitation
//             Only `profileUrn` (a BARE profile id, no `urn:li:` prefix) and
//             `invitationUrn.invitationId` are required; names and the vanity
//             name only personalise the toast ("Invitation to Eric withdrawn.").
//
// Outcomes observed for withdraw:
//   - success        HTTP 200, `response.errors: []`, a SUCCESS toast
//   - unknown id     HTTP 200, `response.errors: [{ message: "Failed to
//                    withdraw invitation (response code: null)" }]`, no toast
//   - malformed id   HTTP 500
//   - LinkedIn also answers *success* for an invitation that was already
//     withdrawn — the call is idempotent, so success means "not pending
//     any more", not "this request is what withdrew it".

const SDUI_BASE = "https://www.linkedin.com/flagship-web/rsc-action/actions";
const SENT_INVITATIONS_PAGER = "com.linkedin.sdui.pagers.mynetwork.scribeSentInvitationManagerList";
const SENT_INVITATIONS_SCREEN =
  "com.linkedin.sdui.flagshipnav.mynetwork.invitations.InvitationSentWithType";
const WITHDRAW_REQUEST = "com.linkedin.sdui.requests.mynetwork.addaWithdrawInvitation";
const WITHDRAW_SCREEN =
  "com.linkedin.sdui.flagshipnav.mynetwork.invitations.WithdrawConfirmationDialog";

const SDUI_HEADERS = {
  accept: "*/*",
  "x-li-rsc-stream": "true",
  referer: "https://www.linkedin.com/mynetwork/invitation-manager/sent/",
};

/** LinkedIn's fixed page size for the sent-invitations pager. */
export const SENT_INVITATIONS_PAGE_SIZE = 10;
/** Safety stop for the pager walk (1,000 pending invitations). */
const MAX_SENT_INVITATION_PAGES = 100;

/** A pending connection invitation you sent, as LinkedIn's invitation manager lists it. */
export interface SentInvitation {
  /** Numeric invitation id (the tail of `urn:li:fsd_invitation:<id>`). */
  invitationId: string;
  /** Invitee flagship profile id (`ACo…`). */
  profileId: string;
  /** Invitee public slug (`linkedin.com/in/<slug>`); null if LinkedIn omitted it. */
  slug: string | null;
  firstName: string | null;
  lastName: string | null;
}

function sduiArguments(payload: Record<string, unknown>) {
  return {
    $type: "proto.sdui.actions.requests.RequestedArguments",
    requestedStateKeys: [],
    payload,
    requestMetadata: { $type: "proto.sdui.common.RequestMetadata" },
  };
}

/** Decode a JSON string literal's contents (handles `\"`, `\uXXXX`, …). */
function jsonStringValue(raw: string): string {
  try {
    return JSON.parse(`"${raw}"`) as string;
  } catch {
    return raw;
  }
}

function field(chunk: string, name: string): string | null {
  const m = chunk.match(new RegExp(`"${name}":"((?:[^"\\\\]|\\\\.)*)"`));
  return m?.[1] ? jsonStringValue(m[1]) : null;
}

/**
 * Pull the invitations out of one pager response. Each card's Withdraw button
 * embeds `{"payload":{"profileUrn":…,"inviteeVanityName":…,"firstName":…,
 * "lastName":…,"invitationUrn":{"invitationId":"…"}}}`; we anchor on the
 * invitation id and read the payload it closes. Exposed for tests.
 */
export function parseSentInvitationsPage(body: unknown): SentInvitation[] {
  let text = typeof body === "string" ? body : JSON.stringify(body ?? "");
  // Tolerate the payload arriving inside a JSON string (escaped quotes).
  if (!text.includes('"invitationId":"') && text.includes('\\"invitationId\\":\\"')) {
    text = text.replace(/\\"/g, '"');
  }
  const out: SentInvitation[] = [];
  const seen = new Set<string>();
  for (const m of text.matchAll(/"invitationUrn":\{"invitationId":"(\d+)"\}/g)) {
    const invitationId = m[1] as string;
    if (seen.has(invitationId)) continue;
    const start = text.lastIndexOf('"payload":{', m.index);
    if (start < 0) continue;
    const chunk = text.slice(start, m.index);
    const profileId = field(chunk, "profileUrn")?.replace(/^urn:li:fsd_profile:/, "");
    if (!profileId) continue;
    seen.add(invitationId);
    out.push({
      invitationId,
      profileId,
      slug: field(chunk, "inviteeVanityName") || null,
      firstName: field(chunk, "firstName") || null,
      lastName: field(chunk, "lastName") || null,
    });
  }
  return out;
}

/** Fetch one page (10) of pending sent connection invitations, newest first. */
export async function listSentInvitationsPage(
  client: LinkedInApiClient,
  start: number
): Promise<SentInvitation[]> {
  const args = sduiArguments({
    invitationDirectionEnum: "PendingInvitationDirection_SENT",
    invitationTypeEnum: ["GenericInvitationType_CONNECTION"],
    invitationClassificationTypes: [],
    relevantLevels: [],
    filterCriteriaEnum: "FilterCriteria_UNKNOWN",
    highlightedInvitationIds: [],
    showCleanupBulkFooter: false,
    inlineBulkCategory: "Focused",
    suggestionsEnabled: false,
    paginateSuggestions: false,
    invitationPaginationCacheHoldout: false,
    phase: "Invitations",
    invitationStartIndex: start,
  });
  const resp = await client.request<unknown>({
    method: "POST",
    url: `${SDUI_BASE}/pagination`,
    params: { sduiid: SENT_INVITATIONS_PAGER },
    headers: SDUI_HEADERS,
    data: {
      pagerId: SENT_INVITATIONS_PAGER,
      clientArguments: {
        ...args,
        states: [],
        screenId: SENT_INVITATIONS_SCREEN,
        knownTemplateIds: [],
      },
      paginationRequest: {
        $type: "proto.sdui.actions.requests.PaginationRequest",
        pagerId: SENT_INVITATIONS_PAGER,
        trigger: {
          $case: "itemDistanceTrigger",
          itemDistanceTrigger: {
            $type: "proto.sdui.actions.requests.ItemDistanceTrigger",
            preloadDistance: 3,
            preloadLength: 250,
          },
        },
        retryCount: 2,
        requestedArguments: args,
      },
    },
  });
  return parseSentInvitationsPage(resp);
}

export interface FindSentInvitationResult {
  invitation: SentInvitation | null;
  /** How many pending invitations were read before stopping. */
  scanned: number;
}

/**
 * Walk the sent-invitations pager until `match` hits, stopping at the first
 * page that brings nothing new. `pause` runs between pages (pacing).
 */
export async function findSentInvitation(
  client: LinkedInApiClient,
  match: (inv: SentInvitation) => boolean,
  pause: () => Promise<void> = async () => {}
): Promise<FindSentInvitationResult> {
  const seen = new Set<string>();
  for (let page = 0; page < MAX_SENT_INVITATION_PAGES; page++) {
    if (page > 0) await pause();
    const batch = await listSentInvitationsPage(client, page * SENT_INVITATIONS_PAGE_SIZE);
    const fresh = batch.filter((inv) => !seen.has(inv.invitationId));
    if (fresh.length === 0) break;
    for (const inv of fresh) seen.add(inv.invitationId);
    const hit = fresh.find(match);
    if (hit) return { invitation: hit, scanned: seen.size };
  }
  return { invitation: null, scanned: seen.size };
}

export interface WithdrawInvitationInput {
  /** Numeric id or a full `urn:li:fsd_invitation:<id>`. */
  invitationId: string;
  /** Invitee profile id or `urn:li:fsd_profile:<id>`. */
  profileId: string;
  slug?: string | null;
  firstName?: string | null;
  lastName?: string | null;
}

export interface WithdrawResult {
  ok: boolean;
  /** LinkedIn's toast on success, its error message(s) on failure. */
  message: string | null;
}

/** LinkedIn answered, but refused or did not confirm the withdraw. */
export class WithdrawRejectedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WithdrawRejectedError";
  }
}

interface ServerRequestLine {
  response?: {
    errors?: Array<{ message?: string }>;
    completionAction?: {
      actions?: Array<{
        $type?: string;
        value?: { presetToast?: { category?: string; text?: unknown } };
      }>;
    };
  };
}

/**
 * Read a `server-request` RSC stream. Success requires LinkedIn's
 * `ServerRequestResponse` with an empty `errors` list — anything we cannot
 * recognise is reported as not-ok rather than assumed to have worked.
 * Exposed for tests.
 */
export function parseWithdrawResponse(body: unknown): WithdrawResult {
  const candidates: unknown[] = [];
  if (typeof body === "string") {
    for (const line of body.split("\n")) {
      const json = line.match(/^[0-9a-f]+:(\{.*)$/)?.[1];
      if (!json) continue;
      try {
        candidates.push(JSON.parse(json));
      } catch {
        // not a JSON row — skip
      }
    }
  } else if (body && typeof body === "object") {
    candidates.push(body);
  }
  const row = candidates.find(
    (c): c is ServerRequestLine => !!(c as ServerRequestLine | null)?.response
  );
  if (!row?.response) return { ok: false, message: null };

  const errors = row.response.errors;
  if (!Array.isArray(errors)) return { ok: false, message: null };
  if (errors.length > 0) {
    const message = errors
      .map((e) => e?.message)
      .filter(Boolean)
      .join("; ");
    return { ok: false, message: message || "LinkedIn reported an error" };
  }
  const toast = row.response.completionAction?.actions?.find((a) => a.value?.presetToast)?.value
    ?.presetToast;
  if (toast?.category === "ToastPresetCategory_ERROR") {
    return { ok: false, message: toastText(toast.text) ?? "LinkedIn reported an error" };
  }
  return { ok: true, message: toastText(toast?.text) };
}

function toastText(text: unknown): string | null {
  if (typeof text === "string") return text;
  if (Array.isArray(text)) return text.filter((t) => typeof t === "string").join(" ") || null;
  return null;
}

/**
 * Withdraw a pending connection invitation.
 *
 * @throws WithdrawRejectedError when LinkedIn answers without confirming it;
 *         LinkedInError (from the client) on HTTP-level failures.
 */
export async function withdrawInvitation(
  client: LinkedInApiClient,
  input: WithdrawInvitationInput
): Promise<WithdrawResult> {
  const invitationId = input.invitationId.replace(/^urn:li:fsd_invitation:/, "");
  if (!/^\d+$/.test(invitationId)) {
    throw new WithdrawRejectedError(`Not a LinkedIn invitation id: "${input.invitationId}"`);
  }
  const payload: Record<string, unknown> = {
    inviterActionType: "InviterActionType_WITHDRAW",
    profileUrn: input.profileId.replace(/^urn:li:fsd_profile:/, ""),
    queryName: "ProfileMemberRelationshipRefreshById",
    invitationType: "GenericInvitationType_CONNECTION",
    invitationUrn: { invitationId },
  };
  if (input.slug) payload.inviteeVanityName = input.slug;
  if (input.firstName) payload.firstName = input.firstName;
  if (input.lastName) payload.lastName = input.lastName;
  const args = sduiArguments(payload);

  const resp = await client.request<unknown>({
    method: "POST",
    url: `${SDUI_BASE}/server-request`,
    params: { sduiid: WITHDRAW_REQUEST },
    headers: SDUI_HEADERS,
    data: {
      requestId: WITHDRAW_REQUEST,
      serverRequest: {
        requestId: WITHDRAW_REQUEST,
        requestedArguments: args,
        isApfcEnabled: false,
        isStreaming: false,
        rumPageKey: "",
      },
      states: [],
      requestedArguments: {
        ...args,
        states: [],
        screenId: WITHDRAW_SCREEN,
        knownTemplateIds: [],
      },
    },
  });

  const result = parseWithdrawResponse(resp);
  if (!result.ok) {
    throw new WithdrawRejectedError(
      result.message ?? "LinkedIn did not confirm the withdraw (unrecognised response)."
    );
  }
  return result;
}
