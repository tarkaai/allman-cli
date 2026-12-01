/**
 * `allman login` is agnostic to how the session is obtained (issue #58):
 *   - local browser (default) — launched through the account proxy
 *   - remote browser over CDP  (--cdp-url / ALLMAN_CDP_URL)
 *   - imported cookies         (--cookies) — no browser at all
 * and the account proxy is applied consistently and saved without clobbering
 * the rest of config.json. All ids/cookies are synthetic; no network.
 */
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  runLogin: vi.fn(),
  runCdpLogin: vi.fn(),
  getMyProfile: vi.fn(),
  buildApiClient: vi.fn(),
  storePath: "",
}));

vi.mock("@/linkedin/auth/playwright-auth.js", () => ({
  runLogin: (...a: unknown[]) => h.runLogin(...a),
}));
vi.mock("@/linkedin/auth/cdp-login.js", () => ({
  runCdpLogin: (...a: unknown[]) => h.runCdpLogin(...a),
}));
vi.mock("@/linkedin/api/endpoints/profiles.js", () => ({
  getProfileUrnBySlug: vi.fn().mockResolvedValue(null),
  getMyProfile: (...a: unknown[]) => h.getMyProfile(...a),
}));
vi.mock("@/linkedin/api/client.js", () => ({
  buildApiClient: (...a: unknown[]) => {
    h.buildApiClient(...a);
    return { updateJar: () => {}, request: vi.fn() };
  },
}));

import { loginCommand } from "@/commands/login.js";
import { selectLoginFlow } from "@/linkedin/auth/login-flow.js";
import { Store } from "@/store/index.js";

const ME_ID = "ACoSYNTH00000000000000000000000000000ME";
const JAR = { cookies: [{ key: "li_at", value: "x", domain: ".linkedin.com", path: "/" }] };
const PROXY = { host: "proxy.example", port: 8080, username: "alice", password: "a:b" };
const FUTURE = Math.floor(Date.now() / 1000) + 86_400;

const readConfig = async (id = ME_ID) =>
  JSON.parse(await readFile(join(h.storePath, id, "config.json"), "utf8"));

const SECOND_ID = "ACoSYNTH000000000000000000000000SECOND";

/** A second, unproxied account — so the store no longer has a single default. */
async function seedSecondAccount() {
  const store = new Store({ path: h.storePath, gitDebounceMs: 0 });
  await store.init();
  await store.accounts.write(SECOND_ID, {
    urn: `urn:li:fsd_profile:${SECOND_ID}`,
    profileSlug: "second-person",
    name: "Second Person",
    headline: null,
    profileUrl: null,
    imageUrl: null,
    userType: null,
    networkSize: null,
    status: "authenticated",
    cookieJar: JAR,
    cookiesUpdatedAt: "2026-01-01T00:00:00.000Z",
    lastSyncAt: null,
  });
  await store.accounts.createAlias("second-person", SECOND_ID);
  await store.git.flush();
}

async function seedAccount(config?: object) {
  const store = new Store({ path: h.storePath, gitDebounceMs: 0 });
  await store.init();
  await store.accounts.write(ME_ID, {
    urn: `urn:li:fsd_profile:${ME_ID}`,
    profileSlug: "synth-person",
    name: "Synth Person",
    headline: null,
    profileUrl: null,
    imageUrl: null,
    userType: null,
    networkSize: null,
    status: "authenticated",
    cookieJar: JAR,
    cookiesUpdatedAt: "2026-01-01T00:00:00.000Z",
    lastSyncAt: null,
  });
  await store.accounts.createAlias("synth-person", ME_ID);
  if (config) await store.accounts.writeConfig(ME_ID, config);
  await store.git.flush();
}

let stderr: ReturnType<typeof vi.spyOn>;
const logged = () => stderr.mock.calls.map((c: unknown[]) => String(c[0])).join("");

beforeEach(async () => {
  h.storePath = await mkdtemp(join(tmpdir(), "allman-login-flows-"));
  h.runLogin.mockResolvedValue({
    success: true,
    profileUrn: `urn:li:fsd_profile:${ME_ID}`,
    name: "Synth Person",
    headline: null,
    profileUrl: null,
    imageUrl: null,
    cookieJar: JAR,
  });
  h.getMyProfile.mockResolvedValue({
    urn: `urn:li:fsd_profile:${ME_ID}`,
    publicIdentifier: "synth-person",
  });
  stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  delete process.env.ALLMAN_CDP_URL;
  delete process.env.ALLMAN_ACCOUNT;
});
afterEach(async () => {
  delete process.env.ALLMAN_ACCOUNT;
  vi.clearAllMocks();
  vi.restoreAllMocks();
  delete process.env.ALLMAN_CDP_URL;
  await rm(h.storePath, { recursive: true, force: true });
});

describe("login: account proxy", () => {
  it("--proxy is given to the login browser and saved", async () => {
    await loginCommand({
      store: h.storePath,
      salesnav: false,
      proxy: "proxy.example:8080:alice:a:b",
    });

    expect(h.runLogin).toHaveBeenCalledWith(expect.objectContaining({ proxy: PROXY }));
    expect(h.runCdpLogin).not.toHaveBeenCalled();
    expect((await readConfig()).proxy).toEqual(PROXY);
  });

  it("saving a proxy keeps the rest of config.json", async () => {
    const existing = {
      rateLimit: { minMessageIntervalMs: 9000, maxInvitesPerDay: 5 },
      git: { remote: "git@example.com:synthetic/store.git", autoPush: true },
    };
    await seedAccount(existing);

    await loginCommand({
      store: h.storePath,
      account: "synth-person",
      salesnav: false,
      proxy: "proxy.example:8080",
    });

    expect(await readConfig()).toEqual({
      ...existing,
      proxy: { host: "proxy.example", port: 8080 },
    });
  });

  it("re-login of a proxied account reuses its saved proxy for the browser and the API", async () => {
    await seedAccount({ proxy: PROXY });
    h.runLogin.mockResolvedValue({
      success: true,
      profileUrn: null, // forces the identity lookup through the temp API client
      name: null,
      headline: null,
      profileUrl: null,
      imageUrl: null,
      cookieJar: JAR,
    });

    await loginCommand({ store: h.storePath, account: "synth-person", salesnav: false });

    expect(h.runLogin).toHaveBeenCalledWith(expect.objectContaining({ proxy: PROXY }));
    // every API client built during login carries the proxy (3rd positional arg)
    expect(h.buildApiClient.mock.calls.length).toBeGreaterThan(0);
    for (const call of h.buildApiClient.mock.calls) expect(call[2]).toEqual(PROXY);
    expect((await readConfig()).proxy).toEqual(PROXY);
  });

  it("--no-proxy removes the saved proxy and nothing else", async () => {
    await seedAccount({ proxy: PROXY, rateLimit: { minMessageIntervalMs: 9000 } });

    await loginCommand({
      store: h.storePath,
      account: "synth-person",
      salesnav: false,
      proxy: false,
    });

    expect(h.runLogin.mock.calls[0]?.[0].proxy).toBeUndefined();
    expect(await readConfig()).toEqual({ rateLimit: { minMessageIntervalMs: 9000 } });
  });

  it("with several accounts and one proxied, login without naming one is refused before anything runs", async () => {
    await seedAccount({ proxy: PROXY });
    await seedSecondAccount();
    const exit = vi.spyOn(process, "exit").mockImplementation((() => {}) as never);

    await loginCommand({ store: h.storePath, salesnav: false });

    expect(exit).toHaveBeenCalledWith(1);
    expect(logged()).toMatch(/saved proxy \(synth-person\)/);
    expect(logged()).toMatch(/--account <slug>/);
    expect(logged()).not.toContain("a:b"); // never print the password
    // no browser, no cookie import, no identity lookup from this machine's IP
    expect(h.runLogin).not.toHaveBeenCalled();
    expect(h.runCdpLogin).not.toHaveBeenCalled();
    expect(h.buildApiClient).not.toHaveBeenCalled();
  });

  it.each([
    ["--cookies", { cookies: "ignored.json" }],
    ["--cdp-url", { cdpUrl: "ws://127.0.0.1:9222" }],
  ])("the same refusal applies to %s", async (_flag, extra) => {
    await seedAccount({ proxy: PROXY });
    await seedSecondAccount();
    const exit = vi.spyOn(process, "exit").mockImplementation((() => {}) as never);

    await loginCommand({ store: h.storePath, salesnav: false, ...extra });

    expect(exit).toHaveBeenCalledWith(1);
    expect(h.buildApiClient).not.toHaveBeenCalled();
    expect(h.runCdpLogin).not.toHaveBeenCalled();
  });

  describe('--new-account (a front-end\'s "Add account")', () => {
    const OTHER = "ACoSYNTH0000000000000000000000000OTHER";
    const asOther = () =>
      h.runLogin.mockResolvedValue({
        success: true,
        profileUrn: `urn:li:fsd_profile:${OTHER}`,
        name: "Other Person",
        headline: null,
        profileUrl: null,
        imageUrl: null,
        cookieJar: JAR,
      });

    it("is not refused in a store with several accounts and a proxied one", async () => {
      await seedAccount({ proxy: PROXY });
      await seedSecondAccount();
      asOther();

      await loginCommand({ store: h.storePath, salesnav: false, newAccount: true });

      expect(h.runLogin.mock.calls[0]?.[0].proxy).toBeUndefined();
      const auth = JSON.parse(await readFile(join(h.storePath, OTHER, "AUTH.json"), "utf8"));
      expect(auth.status).toBe("authenticated");
    });

    it("does not borrow the proxy of the store's only account", async () => {
      await seedAccount({ proxy: PROXY });
      asOther();

      await loginCommand({ store: h.storePath, salesnav: false, newAccount: true });

      expect(h.runLogin).toHaveBeenCalledWith(
        expect.objectContaining({ proxy: undefined, existingCookieJar: null })
      );
      for (const call of h.buildApiClient.mock.calls) expect(call[2]).toBeUndefined();
    });

    it("ignores ALLMAN_ACCOUNT — that names an existing account, not the new one", async () => {
      await seedAccount({ proxy: PROXY });
      process.env.ALLMAN_ACCOUNT = "synth-person";
      asOther();

      await loginCommand({ store: h.storePath, salesnav: false, newAccount: true });

      expect(h.runLogin.mock.calls[0]?.[0].proxy).toBeUndefined();
      expect(h.runLogin.mock.calls[0]?.[0].existingCookieJar).toBeNull();
    });

    it("takes --proxy for the new account and saves it there only", async () => {
      await seedAccount();
      asOther();

      await loginCommand({
        store: h.storePath,
        salesnav: false,
        newAccount: true,
        proxy: "proxy.example:8080:alice:a:b",
      });

      expect(h.runLogin).toHaveBeenCalledWith(expect.objectContaining({ proxy: PROXY }));
      expect((await readConfig(OTHER)).proxy).toEqual(PROXY);
      await expect(readConfig(ME_ID)).rejects.toThrow(); // the existing account's config untouched
    });

    it("warns if the 'new' account turns out to be an existing proxied one", async () => {
      await seedAccount({ proxy: PROXY });

      await loginCommand({ store: h.storePath, salesnav: false, newAccount: true }); // logs in as synth-person

      expect(logged()).toMatch(/saved proxy \(proxy\.example:8080\) but this login did not use it/);
      expect((await readConfig()).proxy).toEqual(PROXY);
    });

    it("contradicts --account naming an existing account", async () => {
      await seedAccount();
      const exit = vi.spyOn(process, "exit").mockImplementation((() => {}) as never);

      await loginCommand({
        store: h.storePath,
        salesnav: false,
        newAccount: true,
        account: "synth-person",
      });

      expect(exit).toHaveBeenCalledWith(1);
      expect(logged()).toMatch(/already an account in this store/);
      expect(h.runLogin).not.toHaveBeenCalled();
    });
  });

  it("ALLMAN_ACCOUNT names the account just as --account does", async () => {
    await seedAccount({ proxy: PROXY });
    await seedSecondAccount();
    process.env.ALLMAN_ACCOUNT = "synth-person";

    await loginCommand({ store: h.storePath, salesnav: false });

    expect(h.runLogin).toHaveBeenCalledWith(expect.objectContaining({ proxy: PROXY }));
    for (const call of h.buildApiClient.mock.calls) expect(call[2]).toEqual(PROXY);
  });

  it("a store's only account is the default: `start`-style login with no name uses its proxy", async () => {
    await seedAccount({ proxy: PROXY });

    await loginCommand({ store: h.storePath, salesnav: false }); // what `allman start` calls

    expect(h.runLogin).toHaveBeenCalledWith(
      expect.objectContaining({ proxy: PROXY, existingCookieJar: null }) // proxy only, no cookies
    );
    for (const call of h.buildApiClient.mock.calls) expect(call[2]).toEqual(PROXY);
  });

  it("the default account's identity is never assumed for an unnamed login", async () => {
    await seedAccount({ proxy: PROXY });
    h.runLogin.mockResolvedValue({
      success: true,
      profileUrn: null,
      name: null,
      headline: null,
      profileUrl: null,
      imageUrl: null,
      cookieJar: JAR,
    });
    h.getMyProfile.mockResolvedValue(null);
    const exit = vi.spyOn(process, "exit").mockImplementation((() => {}) as never);

    await loginCommand({ store: h.storePath, salesnav: false });

    expect(exit).toHaveBeenCalledWith(1);
    expect(logged()).toMatch(/Could not determine LinkedIn profile ID/);
    expect(logged()).not.toMatch(/assuming it is the existing account/);
  });

  it("local flow: a proxy failure while identifying the session is not papered over", async () => {
    await seedAccount({ proxy: PROXY });
    h.runLogin.mockResolvedValue({
      success: true,
      profileUrn: null,
      name: null,
      headline: null,
      profileUrl: null,
      imageUrl: null,
      cookieJar: { cookies: [{ key: "li_at", value: "NEW", domain: ".linkedin.com", path: "/" }] },
    });
    h.getMyProfile.mockRejectedValue(
      Object.assign(
        new Error("Could not reach LinkedIn through the account proxy proxy.example:8080"),
        {
          code: "PROXY_ERROR",
        }
      )
    );
    const exit = vi.spyOn(process, "exit").mockImplementation((() => {}) as never);
    const before = await readFile(join(h.storePath, ME_ID, "COOKIES.json"), "utf8");

    await loginCommand({ store: h.storePath, account: "synth-person", salesnav: false });

    expect(exit).toHaveBeenCalledWith(1);
    expect(logged()).toMatch(/account proxy proxy\.example:8080/);
    expect(logged()).not.toMatch(/assuming it is the existing account/);
    expect(await readFile(join(h.storePath, ME_ID, "COOKIES.json"), "utf8")).toBe(before);
  });

  it("naming a new account in that store is allowed, and runs unproxied", async () => {
    await seedAccount({ proxy: PROXY });
    const OTHER = "ACoSYNTH0000000000000000000000000OTHER";
    h.runLogin.mockResolvedValue({
      success: true,
      profileUrn: `urn:li:fsd_profile:${OTHER}`,
      name: "Other Person",
      headline: null,
      profileUrl: null,
      imageUrl: null,
      cookieJar: JAR,
    });

    await loginCommand({ store: h.storePath, account: "second-account", salesnav: false });

    expect(h.runLogin.mock.calls[0]?.[0].proxy).toBeUndefined();
    const auth = JSON.parse(await readFile(join(h.storePath, OTHER, "AUTH.json"), "utf8"));
    expect(auth.status).toBe("authenticated");
  });

  it("warns when --account named a different account than the proxied one that logged in", async () => {
    await seedAccount({ proxy: PROXY });

    // "wrong-name" resolves to nothing, but the session turns out to be synth-person's
    await loginCommand({ store: h.storePath, account: "wrong-name", salesnav: false });

    expect(logged()).toMatch(/saved proxy \(proxy\.example:8080\) but this login did not use it/);
    expect(logged()).not.toContain("a:b");
    expect((await readConfig()).proxy).toEqual(PROXY);
  });

  it("rejects a malformed --proxy before opening anything", async () => {
    const exit = vi.spyOn(process, "exit").mockImplementation((() => {}) as never);
    await loginCommand({ store: h.storePath, salesnav: false, proxy: "proxy.example" });
    expect(exit).toHaveBeenCalledWith(1);
    expect(h.runLogin).not.toHaveBeenCalled();
  });
});

describe("login: remote browser over CDP", () => {
  it("--cdp-url attaches to the remote browser and never launches a local one", async () => {
    h.runCdpLogin.mockResolvedValue({
      success: true,
      profileUrn: null, // the remote flow leaves identity to the API
      name: null,
      headline: null,
      profileUrl: null,
      imageUrl: null,
      cookieJar: JAR,
    });

    await loginCommand({
      store: h.storePath,
      salesnav: false,
      cdpUrl: "wss://connect.remote-browser.example?apiKey=SECRET&sessionId=abc",
    });

    expect(h.runLogin).not.toHaveBeenCalled();
    expect(h.runCdpLogin).toHaveBeenCalledWith(
      expect.objectContaining({
        cdpUrl: "wss://connect.remote-browser.example?apiKey=SECRET&sessionId=abc",
      })
    );
    expect(h.getMyProfile).toHaveBeenCalled();
    const auth = JSON.parse(await readFile(join(h.storePath, ME_ID, "AUTH.json"), "utf8"));
    expect(auth).toMatchObject({ status: "authenticated", profileSlug: "synth-person" });
    expect(logged()).not.toContain("SECRET");
  });

  it("ALLMAN_CDP_URL selects the remote flow", () => {
    process.env.ALLMAN_CDP_URL = "http://127.0.0.1:9222";
    expect(selectLoginFlow({}).name).toBe("remote");
  });

  it("the remote flow is not marked as using the account proxy", () => {
    expect(selectLoginFlow({ cdpUrl: "ws://127.0.0.1:9222" }).usesAccountProxy).toBe(false);
    expect(selectLoginFlow({}).usesAccountProxy).toBe(true);
  });

  it("rejects a non-CDP endpoint and conflicting flows", () => {
    expect(() => selectLoginFlow({ cdpUrl: "localhost:9222" })).toThrow(/ws:\/\//);
    expect(() => selectLoginFlow({ cdpUrl: "ws://x", cookies: "c.json" })).toThrow(/not both/);
  });
});

describe("login: imported cookies (no browser)", () => {
  const cookieFile = () => join(h.storePath, "cookies.json");
  const session = JSON.stringify([
    { name: "li_at", value: "SYNTH", domain: ".www.linkedin.com", expires: FUTURE },
    { name: "JSESSIONID", value: '"ajax:123"', domain: ".www.linkedin.com" },
  ]);

  it("--cookies logs in without ever touching a browser", async () => {
    await writeFile(cookieFile(), session);

    await loginCommand({ store: h.storePath, salesnav: false, cookies: cookieFile() });

    expect(h.runLogin).not.toHaveBeenCalled();
    expect(h.getMyProfile).toHaveBeenCalled(); // identity comes from the API
    const auth = JSON.parse(await readFile(join(h.storePath, ME_ID, "AUTH.json"), "utf8"));
    expect(auth).toMatchObject({ status: "authenticated", profileSlug: "synth-person" });
    const saved = JSON.parse(await readFile(join(h.storePath, ME_ID, "COOKIES.json"), "utf8"));
    expect(saved.cookieJar.cookies.map((c: { key: string }) => c.key).sort()).toEqual([
      "JSESSIONID",
      "li_at",
    ]);
  });

  it("--cookies with --proxy identifies the session through the proxy", async () => {
    await writeFile(cookieFile(), session);

    await loginCommand({
      store: h.storePath,
      salesnav: false,
      cookies: cookieFile(),
      proxy: "proxy.example:8080:alice:a:b",
    });

    for (const call of h.buildApiClient.mock.calls) expect(call[2]).toEqual(PROXY);
    expect((await readConfig()).proxy).toEqual(PROXY);
  });

  it("reads cookies from stdin with -", async () => {
    const flow = selectLoginFlow({ cookies: "-", readStdin: async () => session });
    expect(flow.name).toBe("cookies");
    expect(await flow.run()).toMatchObject({ success: true });
  });

  it("a cookie file that is not a session fails and writes nothing", async () => {
    await writeFile(
      cookieFile(),
      JSON.stringify([{ name: "lang", value: "en", domain: ".linkedin.com" }])
    );
    const exit = vi.spyOn(process, "exit").mockImplementation((() => {}) as never);

    await loginCommand({ store: h.storePath, salesnav: false, cookies: cookieFile() });

    expect(exit).toHaveBeenCalledWith(1);
    expect(logged()).toMatch(/not a logged-in LinkedIn session/);
    await expect(readFile(join(h.storePath, ME_ID, "AUTH.json"), "utf8")).rejects.toThrow();
  });

  it("never files an unidentified session under the named account", async () => {
    await seedAccount();
    await writeFile(cookieFile(), session); // could be anyone's cookies
    h.getMyProfile.mockResolvedValue(null); // LinkedIn would not say whose
    const exit = vi.spyOn(process, "exit").mockImplementation((() => {}) as never);
    const before = await readFile(join(h.storePath, ME_ID, "COOKIES.json"), "utf8");

    await loginCommand({
      store: h.storePath,
      account: "synth-person",
      salesnav: false,
      cookies: cookieFile(),
    });

    expect(exit).toHaveBeenCalledWith(1);
    expect(logged()).toMatch(/did not confirm who this session belongs to/);
    expect(logged()).not.toMatch(/assuming it is the existing account/);
    expect(await readFile(join(h.storePath, ME_ID, "COOKIES.json"), "utf8")).toBe(before);
  });

  it("a proxy failure during identification is reported as such, and nothing is written", async () => {
    await seedAccount({ proxy: PROXY });
    await writeFile(cookieFile(), session);
    h.getMyProfile.mockRejectedValue(
      Object.assign(
        new Error("Could not reach LinkedIn through the account proxy proxy.example:8080"),
        {
          code: "PROXY_ERROR",
        }
      )
    );
    const exit = vi.spyOn(process, "exit").mockImplementation((() => {}) as never);
    const before = await readFile(join(h.storePath, ME_ID, "COOKIES.json"), "utf8");

    await loginCommand({
      store: h.storePath,
      account: "synth-person",
      salesnav: false,
      cookies: cookieFile(),
    });

    expect(exit).toHaveBeenCalledWith(1);
    expect(logged()).toMatch(/account proxy proxy\.example:8080/);
    expect(await readFile(join(h.storePath, ME_ID, "COOKIES.json"), "utf8")).toBe(before);
  });

  it("warns when an imported session belongs to a proxied account that was not named", async () => {
    await seedAccount({ proxy: PROXY });
    await writeFile(cookieFile(), session);

    await loginCommand({
      store: h.storePath,
      account: "wrong-name",
      salesnav: false,
      cookies: cookieFile(),
    });

    expect(logged()).toMatch(/saved proxy \(proxy\.example:8080\) but this login did not use it/);
    expect(logged()).toMatch(/identity lookup went direct/);
  });

  it("a missing cookie file is reported by name", async () => {
    const exit = vi.spyOn(process, "exit").mockImplementation((() => {}) as never);
    await loginCommand({
      store: h.storePath,
      salesnav: false,
      cookies: join(h.storePath, "nope.json"),
    });
    expect(exit).toHaveBeenCalledWith(1);
    expect(logged()).toMatch(/Could not read cookie file/);
  });
});
