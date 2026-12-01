/**
 * Sent-invitations list + withdraw endpoints (LinkedIn's SDUI actions).
 *
 * The response bodies are trimmed copies of the live RSC streams captured from
 * linkedin.com/mynetwork/invitation-manager/sent/ on 2026-11-30, with every
 * id, slug and name replaced by synthetic values. The API client is faked.
 */
import { describe, expect, it, vi } from "vitest";
import type { LinkedInApiClient } from "@/linkedin/api/client.js";
import {
  findSentInvitation,
  listSentInvitationsPage,
  parseSentInvitationsPage,
  parseWithdrawResponse,
  readSentInvitationsPage,
  SentListUnreadableError,
  WithdrawRejectedError,
  withdrawInvitation,
} from "@/linkedin/api/endpoints/invitations.js";

const ID_A = "ACoSYNTH0000000000000000000000000000001";
const ID_B = "ACoSYNTH0000000000000000000000000000002";

/** One invitation card as the pager stream carries it (its Withdraw button). */
function card(profileId: string, slug: string, first: string, last: string, invitationId: string) {
  return (
    `{"$type":"proto.sdui.actions.core.NavigateToScreen","screenId":"com.linkedin.sdui.flagshipnav.mynetwork.invitations.WithdrawConfirmationDialog",` +
    `"requestedArguments":{"$type":"proto.sdui.actions.requests.RequestedArguments","requestedStateKeys":[],` +
    `"payload":{"profileUrn":"${profileId}","queryName":"ProfileMemberRelationshipRefreshById","trackingActionType":"INVITATION_MANAGER_WITHDRAW",` +
    `"invitationType":1,"inviterActionType":2,"inviteeVanityName":"${slug}","firstName":"${first}","lastName":"${last}",` +
    `"cardRef":{"key":"auto-component-00000000-0000-0000-0000-000000000000"},"invitationUrn":{"invitationId":"${invitationId}"}},` +
    `"requestMetadata":{"$type":"proto.sdui.common.RequestMetadata"}}},"actionLabel":"Withdraw invitation sent to ${first} ${last}"}`
  );
}

function pageBody(...cards: string[]) {
  return `1:"030d6035cb3a997efb1cff7a008d2f89"\n2:I["$1",[],"default"]\n0:{"items":[${cards.join(",")}]}\n`;
}

const SUCCESS_BODY =
  '1:[]\n0:{"states":[],"response":{"$type":"proto.sdui.responses.ServerRequestResponse","errors":[],"isRetryable":false,' +
  '"completionAction":{"actions":[{"$type":"proto.sdui.actions.core.Navigate","value":{"content":{"$case":"back","back":{"$type":"proto.sdui.actions.core.NavigateBack","alsoRemoveScreen":false,"to":"$undefined","fallbackUrlOnWeb":""}}}},' +
  '{"$type":"proto.sdui.actions.core.ShowToast","value":{"duration":"ToastDuration_UNKNOWN","key":"00000000-0000-0000-0000-000000000000","presetToast":{"category":"ToastPresetCategory_SUCCESS","text":["Invitation to Syn withdrawn."]}}}],' +
  '"sduiTrackingProvenance":{"version":"0.2.7100"}}},"frontendContext":{"$type":"proto.frontendinfra.ResponseContext","templates":[]},"treeId":"AAAA"}';

const FAILURE_BODY =
  '1:[]\n0:{"states":[],"response":{"$type":"proto.sdui.responses.ServerRequestResponse","errors":[{"$type":"proto.sdui.responses.error.ServerError","message":"Failed to withdraw invitation (response code: null)"}],"isRetryable":false,' +
  '"completionAction":{"actions":[{"$type":"proto.sdui.actions.core.Navigate","value":{"content":{"$case":"back","back":{"$type":"proto.sdui.actions.core.NavigateBack"}}}}],"sduiTrackingProvenance":{"version":"0.2.7100"}}},"treeId":"AAAA"}';

type Call = {
  method: string;
  url: string;
  params: Record<string, string>;
  headers: Record<string, string>;
  // biome-ignore lint/suspicious/noExplicitAny: asserting on a deep captured payload
  data: any;
};

describe("parseSentInvitationsPage", () => {
  it("reads every card's invitation id, profile id, slug and names", () => {
    const body = pageBody(
      card(ID_A, "synthetic-one", "Syn", "One", "7000000000000000001"),
      card(ID_B, "synthetic-two", "Syn", "Two, P.E.", "7000000000000000002")
    );
    expect(parseSentInvitationsPage(body)).toEqual([
      {
        invitationId: "7000000000000000001",
        profileId: ID_A,
        slug: "synthetic-one",
        firstName: "Syn",
        lastName: "One",
      },
      {
        invitationId: "7000000000000000002",
        profileId: ID_B,
        slug: "synthetic-two",
        firstName: "Syn",
        lastName: "Two, P.E.",
      },
    ]);
  });

  it("does not bleed one card's fields into the next", () => {
    // Second card has no vanity name: it must come back null, not card one's.
    const second = card(ID_B, "", "Bee", "Two", "7000000000000000002");
    const parsed = parseSentInvitationsPage(
      pageBody(card(ID_A, "synthetic-one", "Syn", "One", "7000000000000000001"), second)
    );
    expect(parsed[1]).toMatchObject({ profileId: ID_B, slug: null, firstName: "Bee" });
  });

  it("decodes JSON escapes in names and de-duplicates repeated cards", () => {
    const c = card(ID_A, "synthetic-one", "Zo\\u00eb", 'O\\"Neil', "7000000000000000001");
    const parsed = parseSentInvitationsPage(pageBody(c, c));
    expect(parsed).toHaveLength(1);
    expect(parsed[0]).toMatchObject({ firstName: "Zoë", lastName: 'O"Neil' });
  });

  it("reads a payload that arrives escaped inside a JSON string", () => {
    const escaped = card(ID_A, "synthetic-one", "Syn", "One", "7000000000000000001").replace(
      /"/g,
      '\\"'
    );
    expect(parseSentInvitationsPage(`0:"${escaped}"`)).toHaveLength(1);
  });

  it("returns nothing for a page without invitations", () => {
    expect(parseSentInvitationsPage('1:[]\n0:{"items":[]}')).toEqual([]);
    expect(parseSentInvitationsPage(undefined)).toEqual([]);
  });
});

describe("parseSentInvitationsPage: an id is never paired with another card's profile", () => {
  const A = card(ID_A, "synthetic-one", "Syn", "One", "7000000000000000001");

  it("skips an id whose fields are not under their own payload object", () => {
    // Second card's fields under a key other than `payload`: looking back from
    // its id, the nearest `"payload":{` is card A's.
    const stray = card(ID_B, "synthetic-two", "Bee", "Two", "7000000000000000002").replace(
      '"payload":{',
      '"args":{'
    );
    const parsed = parseSentInvitationsPage(pageBody(A, stray));
    expect(parsed).toEqual([expect.objectContaining({ profileId: ID_A, slug: "synthetic-one" })]);
    expect(parsed.some((c) => c.invitationId === "7000000000000000002")).toBe(false);
  });

  it("skips a payload that never closes or is not valid JSON", () => {
    const truncated = card(ID_B, "synthetic-two", "Bee", "Two", "7000000000000000002").slice(
      0,
      -150
    );
    expect(parseSentInvitationsPage(pageBody(A) + truncated)).toHaveLength(1);
  });

  it("requires the profile id and a numeric invitation id on the payload itself", () => {
    const noProfile =
      '{"payload":{"inviteeVanityName":"x","invitationUrn":{"invitationId":"7000000000000000003"}}}';
    const nested = `{"payload":{"inner":{"profileUrn":"${ID_B}"},"invitationUrn":{"invitationId":"7000000000000000004"}}}`;
    const notNumeric = `{"payload":{"profileUrn":"${ID_B}","invitationUrn":{"invitationId":"abc"}}}`;
    expect(parseSentInvitationsPage(pageBody(noProfile, nested, notNumeric))).toEqual([]);
  });

  it("is not confused by braces and quotes inside names", () => {
    const tricky = card(ID_A, "synthetic-one", 'Sy}n \\"{', "O}ne", "7000000000000000001");
    expect(parseSentInvitationsPage(pageBody(tricky))[0]).toMatchObject({
      firstName: 'Sy}n "{',
      lastName: "O}ne",
      invitationId: "7000000000000000001",
    });
  });
});

describe("readSentInvitationsPage (fails closed)", () => {
  const A = card(ID_A, "synthetic-one", "Syn", "One", "7000000000000000001");

  it("returns the cards of a healthy page, and [] for a stream with none", () => {
    expect(readSentInvitationsPage(pageBody(A))).toHaveLength(1);
    expect(readSentInvitationsPage('1:[]\n0:{"items":[]}')).toEqual([]);
  });

  it("throws on a body that is not an SDUI stream", () => {
    for (const body of ["<html><body>Sign in</body></html>", "", undefined, { some: "json" }]) {
      expect(() => readSentInvitationsPage(body)).toThrow(SentListUnreadableError);
    }
  });

  it("throws when the page holds an invitation id it could not attribute", () => {
    const stray = card(ID_B, "synthetic-two", "Bee", "Two", "7000000000000000002").replace(
      '"payload":{',
      '"args":{'
    );
    expect(() => readSentInvitationsPage(pageBody(A, stray))).toThrow(/changed shape/);
  });

  it("throws when cards are present but none is readable", () => {
    const renamed = A.replace('"invitationUrn":{"invitationId":', '"invitation":{"id":');
    expect(() => readSentInvitationsPage(pageBody(renamed))).toThrow(SentListUnreadableError);
  });
});

describe("listSentInvitationsPage", () => {
  it("posts the web client's pager action for SENT connection invitations", async () => {
    const request = vi.fn().mockResolvedValue(pageBody());
    await listSentInvitationsPage({ request } as unknown as LinkedInApiClient, 20);
    const call = request.mock.calls[0]?.[0] as Call;
    expect(call.method).toBe("POST");
    expect(call.url).toBe("https://www.linkedin.com/flagship-web/rsc-action/actions/pagination");
    expect(call.params.sduiid).toBe(
      "com.linkedin.sdui.pagers.mynetwork.scribeSentInvitationManagerList"
    );
    const payload = call.data.paginationRequest.requestedArguments.payload;
    expect(payload.invitationDirectionEnum).toBe("PendingInvitationDirection_SENT");
    expect(payload.invitationTypeEnum).toEqual(["GenericInvitationType_CONNECTION"]);
    expect(payload.invitationStartIndex).toBe(20);
    expect(call.data.clientArguments.payload.invitationStartIndex).toBe(20);
  });
});

describe("findSentInvitation", () => {
  function pagedClient(pages: string[]) {
    const starts: number[] = [];
    const request = vi.fn().mockImplementation(async ({ data }: Call) => {
      const start = data.paginationRequest.requestedArguments.payload.invitationStartIndex;
      starts.push(start);
      return pages[start / 10] ?? pageBody();
    });
    return { client: { request } as unknown as LinkedInApiClient, starts };
  }

  const P0 = pageBody(card(ID_A, "synthetic-one", "Syn", "One", "7000000000000000001"));
  const P1 = pageBody(card(ID_B, "synthetic-two", "Syn", "Two", "7000000000000000002"));

  it("pages 0, 10, 20… and stops at the page that has the match", async () => {
    const { client, starts } = pagedClient([P0, P1, P0]);
    const pause = vi.fn().mockResolvedValue(undefined);
    const res = await findSentInvitation(client, (i) => i.slug === "synthetic-two", pause);
    expect(res.invitation?.invitationId).toBe("7000000000000000002");
    expect(res.scanned).toBe(2);
    expect(starts).toEqual([0, 10]);
    expect(pause).toHaveBeenCalledTimes(1); // between pages only
  });

  it("returns null with the scanned count once the list runs out", async () => {
    const { client, starts } = pagedClient([P0, P1]);
    const res = await findSentInvitation(client, () => false);
    expect(res).toEqual({ invitation: null, scanned: 2 });
    expect(starts).toEqual([0, 10, 20]);
  });

  it("throws rather than report 'not found' when it hits the page cap", async () => {
    let n = 0;
    const request = vi
      .fn()
      .mockImplementation(async () =>
        pageBody(card(ID_A, "someone", "S", "O", String(7000000000000000000n + BigInt(++n))))
      );
    await expect(
      findSentInvitation({ request } as unknown as LinkedInApiClient, () => false)
    ).rejects.toThrow(SentListUnreadableError);
    expect(request).toHaveBeenCalledTimes(100);
  });

  it("throws when page 0 is unreadable, instead of 'nothing pending'", async () => {
    const request = vi.fn().mockResolvedValue("<html>interstitial</html>");
    await expect(
      findSentInvitation({ request } as unknown as LinkedInApiClient, () => true)
    ).rejects.toThrow(SentListUnreadableError);
  });

  it("stops if LinkedIn keeps returning the same page", async () => {
    const { client, starts } = pagedClient([P0, P0, P0, P0]);
    const res = await findSentInvitation(client, () => false);
    expect(res.scanned).toBe(1);
    expect(starts).toEqual([0, 10]);
  });
});

describe("parseWithdrawResponse", () => {
  it("accepts an empty errors list and surfaces the toast", () => {
    expect(parseWithdrawResponse(SUCCESS_BODY)).toEqual({
      ok: true,
      message: "Invitation to Syn withdrawn.",
    });
  });

  it("reports LinkedIn's error message", () => {
    expect(parseWithdrawResponse(FAILURE_BODY)).toEqual({
      ok: false,
      message: "Failed to withdraw invitation (response code: null)",
    });
  });

  it("treats an error toast as a failure even without errors[]", () => {
    const body = SUCCESS_BODY.replace("ToastPresetCategory_SUCCESS", "ToastPresetCategory_ERROR");
    expect(parseWithdrawResponse(body).ok).toBe(false);
  });

  it("never assumes success from a body it cannot recognise", () => {
    expect(parseWithdrawResponse("").ok).toBe(false);
    expect(parseWithdrawResponse("<html>Sign in</html>").ok).toBe(false);
    expect(parseWithdrawResponse('0:{"states":[]}').ok).toBe(false);
    expect(parseWithdrawResponse({ response: {} }).ok).toBe(false);
  });
});

describe("withdrawInvitation", () => {
  function fakeClient(response: unknown) {
    const request = vi.fn().mockResolvedValue(response);
    return { client: { request } as unknown as LinkedInApiClient, request };
  }

  it("posts the addaWithdrawInvitation server request with a bare profile id", async () => {
    const { client, request } = fakeClient(SUCCESS_BODY);
    const res = await withdrawInvitation(client, {
      invitationId: "urn:li:fsd_invitation:7000000000000000001",
      profileId: `urn:li:fsd_profile:${ID_A}`,
      slug: "synthetic-one",
      firstName: "Syn",
      lastName: "One",
    });
    expect(res.ok).toBe(true);

    const call = request.mock.calls[0]?.[0] as Call;
    expect(call.method).toBe("POST");
    expect(call.url).toBe(
      "https://www.linkedin.com/flagship-web/rsc-action/actions/server-request"
    );
    expect(call.params.sduiid).toBe("com.linkedin.sdui.requests.mynetwork.addaWithdrawInvitation");
    expect(call.data.requestId).toBe(call.params.sduiid);
    const expected = {
      inviterActionType: "InviterActionType_WITHDRAW",
      profileUrn: ID_A,
      queryName: "ProfileMemberRelationshipRefreshById",
      invitationType: "GenericInvitationType_CONNECTION",
      invitationUrn: { invitationId: "7000000000000000001" },
      inviteeVanityName: "synthetic-one",
      firstName: "Syn",
      lastName: "One",
    };
    // The web client sends the arguments twice; both must agree.
    expect(call.data.serverRequest.requestedArguments.payload).toEqual(expected);
    expect(call.data.requestedArguments.payload).toEqual(expected);
  });

  it("works from ids alone (names and slug are optional)", async () => {
    const { client, request } = fakeClient(SUCCESS_BODY);
    await withdrawInvitation(client, { invitationId: "7000000000000000001", profileId: ID_A });
    const payload = (request.mock.calls[0]?.[0] as Call).data.requestedArguments.payload;
    expect(payload).not.toHaveProperty("inviteeVanityName");
    expect(payload).not.toHaveProperty("firstName");
    expect(payload.invitationUrn).toEqual({ invitationId: "7000000000000000001" });
  });

  it("throws WithdrawRejectedError when LinkedIn reports an error", async () => {
    const { client } = fakeClient(FAILURE_BODY);
    await expect(
      withdrawInvitation(client, { invitationId: "7000000000000000001", profileId: ID_A })
    ).rejects.toThrow(WithdrawRejectedError);
  });

  it("refuses a non-numeric invitation id without calling LinkedIn", async () => {
    const { client, request } = fakeClient(SUCCESS_BODY);
    await expect(
      withdrawInvitation(client, { invitationId: "nope", profileId: ID_A })
    ).rejects.toThrow(/invitation id/);
    expect(request).not.toHaveBeenCalled();
  });
});
