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
//             Reading fails closed: see `readSentInvitationsPage`.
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

/** LinkedIn's sent-invitations list came back in a form we can't read reliably. */
export class SentListUnreadableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SentListUnreadableError";
  }
}

/**
 * The JSON object that opens at `text[open]` (`{`), found by brace matching
 * that respects strings and escapes. Null if it never closes.
 */
function balancedObject(text: string, open: number): string | null {
  let depth = 0;
  let inString = false;
  for (let i = open; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (ch === "\\") i++;
      else if (ch === '"') inString = false;
    } else if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      depth++;
    } else if (ch === "}") {
      depth--;
      if (depth === 0) return text.slice(open, i + 1);
    }
  }
  return null;
}

const PAYLOAD_KEY = '"payload":';
const str = (v: unknown): string | null => (typeof v === "string" && v.length > 0 ? v : null);

/**
 * Pull the invitations out of one pager response. Each card's Withdraw button
 * embeds `"payload":{"profileUrn":…,"inviteeVanityName":…,"firstName":…,
 * "lastName":…,"invitationUrn":{"invitationId":"…"}}`.
 *
 * A card is accepted only when that payload parses as ONE complete JSON object
 * whose own fields carry both the profile id and the invitation id — so an id
 * can never be paired with a profile from a neighbouring card. Anything that
 * doesn't fit is skipped here; `readSentInvitationsPage` turns "ids we could
 * not attribute" into an error. Exposed for tests.
 */
export function parseSentInvitationsPage(body: unknown): SentInvitation[] {
  const text = sduiText(body);
  const out: SentInvitation[] = [];
  const seen = new Set<string>();
  for (let at = text.indexOf(PAYLOAD_KEY); at >= 0; at = text.indexOf(PAYLOAD_KEY, at + 1)) {
    const open = at + PAYLOAD_KEY.length;
    if (text[open] !== "{") continue;
    const json = balancedObject(text, open);
    if (!json) continue;
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(json) as Record<string, unknown>;
    } catch {
      continue;
    }
    const invitationId = str((payload.invitationUrn as { invitationId?: unknown })?.invitationId);
    const profileId = str(payload.profileUrn)?.replace(/^urn:li:fsd_profile:/, "");
    if (!invitationId || !/^\d+$/.test(invitationId) || !profileId) continue;
    if (seen.has(invitationId)) continue;
    seen.add(invitationId);
    out.push({
      invitationId,
      profileId,
      slug: str(payload.inviteeVanityName),
      firstName: str(payload.firstName),
      lastName: str(payload.lastName),
    });
  }
  return out;
}

/** The response as text, with a payload that arrived inside a JSON string unescaped. */
function sduiText(body: unknown): string {
  const text = typeof body === "string" ? body : JSON.stringify(body ?? "");
  return !text.includes('"invitationId":"') && text.includes('\\"invitationId\\":\\"')
    ? text.replace(/\\"/g, '"')
    : text;
}

/**
 * Parse one pager response, failing closed. Throws SentListUnreadableError when
 * the body is not an SDUI stream at all (an HTML interstitial served with HTTP
 * 200), or when it mentions invitations we could not read — every invitation
 * id in the stream must belong to a parsed card. A stream with no invitations
 * in it is a genuine end of list and returns []. Exposed for tests.
 */
export function readSentInvitationsPage(body: unknown): SentInvitation[] {
  const text = sduiText(body);
  if (typeof body !== "string" || !/^[0-9a-f]+:/m.test(text)) {
    throw new SentListUnreadableError(
      "LinkedIn's sent-invitations list did not come back as the expected stream."
    );
  }
  const cards = parseSentInvitationsPage(text);
  const idsInStream = new Set(
    [...text.matchAll(/"invitationId":"?([^",}\s]+)/g)].map((m) => m[1] as string)
  );
  const unread = [...idsInStream].filter((id) => !cards.some((c) => c.invitationId === id));
  if (unread.length > 0 || (cards.length === 0 && /INVITATION_MANAGER_WITHDRAW/.test(text))) {
    throw new SentListUnreadableError(
      "LinkedIn's sent-invitations list has changed shape: " +
        `${unread.length || "some"} invitation(s) on the page could not be read.`
    );
  }
  return cards;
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
  return readSentInvitationsPage(resp);
}

export interface FindSentInvitationResult {
  invitation: SentInvitation | null;
  /** How many pending invitations were read before stopping. */
  scanned: number;
}

/**
 * Walk the sent-invitations pager until `match` hits, stopping at the first
 * page that brings nothing new. `pause` runs between pages (pacing).
 *
 * `invitation: null` means the WHOLE list was read and nobody matched. A list
 * that could not be read to its end throws SentListUnreadableError instead, so
 * "not found" is never reported on partial information.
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
    if (fresh.length === 0) return { invitation: null, scanned: seen.size };
    for (const inv of fresh) seen.add(inv.invitationId);
    const hit = fresh.find(match);
    if (hit) return { invitation: hit, scanned: seen.size };
  }
  throw new SentListUnreadableError(
    `Stopped after ${seen.size} sent invitations without reaching the end of the list.`
  );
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
