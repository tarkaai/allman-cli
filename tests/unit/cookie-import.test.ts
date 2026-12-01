/**
 * `allman login --cookies` — the browser-agnostic login flow. All values synthetic.
 */
import { describe, expect, it } from "vitest";
import { getCsrfToken, loadCookieJar } from "@/linkedin/api/cookies.js";
import { importCookies, parseCookieInput } from "@/linkedin/auth/cookie-import.js";

const FUTURE = Math.floor(Date.now() / 1000) + 86_400;
const PAST = Math.floor(Date.now() / 1000) - 86_400;

async function names(jar: object): Promise<string[]> {
  const all = await loadCookieJar({ cookieJar: jar }).store.getAllCookies();
  return all.map((c) => c.key).sort();
}

describe("parseCookieInput", () => {
  it("reads a Playwright / CDP cookie array", () => {
    const cookies = parseCookieInput(
      JSON.stringify([
        { name: "li_at", value: "SYNTH", domain: ".www.linkedin.com", path: "/", expires: FUTURE },
      ])
    );
    expect(cookies).toMatchObject([{ name: "li_at", value: "SYNTH", expires: FUTURE }]);
  });

  it("reads a Playwright storageState object", () => {
    const cookies = parseCookieInput(
      JSON.stringify({
        cookies: [{ name: "li_at", value: "S", domain: ".linkedin.com" }],
        origins: [],
      })
    );
    expect(cookies.map((c) => c.name)).toEqual(["li_at"]);
  });

  it("reads a tough-cookie jar (allman's own COOKIES.json shape)", () => {
    const cookies = parseCookieInput(
      JSON.stringify({
        cookies: [
          {
            key: "li_at",
            value: "S",
            domain: "www.linkedin.com",
            expires: "2099-01-01T00:00:00.000Z",
          },
        ],
      })
    );
    expect(cookies[0]).toMatchObject({ name: "li_at", expires: 4070908800 });
  });

  it("reads browser-extension exports (expirationDate, sometimes in ms)", () => {
    const cookies = parseCookieInput(
      JSON.stringify([
        { name: "a", value: "1", domain: ".linkedin.com", expirationDate: FUTURE + 0.5 },
        { name: "b", value: "2", domain: ".linkedin.com", expirationDate: FUTURE * 1000 },
      ])
    );
    expect(cookies.map((c) => c.expires)).toEqual([FUTURE, FUTURE]);
  });

  it("reads Netscape cookies.txt, including #HttpOnly_ lines", () => {
    const text = [
      "# Netscape HTTP Cookie File",
      `#HttpOnly_.www.linkedin.com\tTRUE\t/\tTRUE\t${FUTURE}\tli_at\tSYNTH`,
      `.www.linkedin.com\tTRUE\t/\tTRUE\t0\tJSESSIONID\t"ajax:123"`,
    ].join("\n");
    expect(parseCookieInput(text)).toMatchObject([
      { name: "li_at", value: "SYNTH", httpOnly: true, secure: true, expires: FUTURE },
      { name: "JSESSIONID", value: '"ajax:123"', httpOnly: false, expires: undefined },
    ]);
  });

  it("reads a raw Cookie header", () => {
    expect(parseCookieInput('Cookie: li_at=SYNTH; JSESSIONID="ajax:123"; x=a=b')).toMatchObject([
      { name: "li_at", value: "SYNTH" },
      { name: "JSESSIONID", value: '"ajax:123"' },
      { name: "x", value: "a=b" },
    ]);
  });

  it("rejects empty and malformed input", () => {
    expect(() => parseCookieInput("  ")).toThrow(/empty/);
    expect(() => parseCookieInput("{nope")).toThrow(/does not parse/);
    expect(() => parseCookieInput('{"a":1}')).toThrow(/array/);
  });
});

describe("importCookies", () => {
  it("builds a usable jar from a logged-in session", async () => {
    const result = await importCookies(
      JSON.stringify([
        { name: "li_at", value: "SYNTH", domain: ".www.linkedin.com", expires: FUTURE },
        { name: "JSESSIONID", value: '"ajax:123"', domain: ".www.linkedin.com" },
        { name: "tracker", value: "x", domain: ".example.com" },
      ])
    );
    expect(result.success).toBe(true);
    expect(result.profileUrn).toBeNull(); // identity comes from the API afterwards
    expect(await names(result.cookieJar)).toEqual(["JSESSIONID", "li_at"]);
    expect(await getCsrfToken(loadCookieJar({ cookieJar: result.cookieJar }))).toBe("ajax:123");
  });

  it("refuses a session with no li_at", async () => {
    const result = await importCookies('JSESSIONID="ajax:123"');
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/li_at/);
  });

  it("refuses an expired session", async () => {
    const result = await importCookies(
      JSON.stringify([
        { name: "li_at", value: "SYNTH", domain: ".www.linkedin.com", expires: PAST },
        { name: "JSESSIONID", value: '"ajax:1"', domain: ".www.linkedin.com" },
      ])
    );
    expect(result).toMatchObject({ success: false });
    expect(result.error).toMatch(/li_at/);
  });

  it("reports unparseable input as a failed login, not a throw", async () => {
    expect(await importCookies("{nope")).toMatchObject({ success: false });
  });
});
