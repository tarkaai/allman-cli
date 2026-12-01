/**
 * Remote-browser login over raw CDP (`allman login --cdp-url`). A fake browser
 * speaks just enough CDP over an in-memory socket — no Playwright, no Chromium,
 * no network. All cookies are synthetic.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type CdpSocket,
  redactEndpoint,
  resolveWsEndpoint,
  runCdpLogin,
} from "@/linkedin/auth/cdp-login.js";

interface FakeCookie {
  name: string;
  value: string;
  domain: string;
  path?: string;
  expires?: number;
  secure?: boolean;
  httpOnly?: boolean;
}

/** A browser reduced to the CDP surface the login flow uses. */
class FakeBrowser {
  cookies: FakeCookie[] = [];
  tabs = new Map<string, string>([["preexisting", "about:blank"]]);
  calls: Array<{ method: string; params: Record<string, unknown>; sessionId?: string }> = [];
  socketClosed = false;
  /** Runs after every handled command — lets a test play the human. */
  onCommand: (method: string) => void = () => {};
  private handler: (data: string) => void = () => {};
  private closeHandler: () => void = () => {};
  private nextTab = 1;

  socket(): CdpSocket {
    return {
      send: (data) => queueMicrotask(() => this.receive(data)),
      close: () => {
        this.socketClosed = true;
      },
      onMessage: (handler) => {
        this.handler = handler;
      },
      onClose: (handler) => {
        this.closeHandler = handler;
      },
    };
  }

  drop(): void {
    this.closeHandler();
  }

  private receive(data: string): void {
    const { id, method, params, sessionId } = JSON.parse(data);
    this.calls.push({ method, params, sessionId });
    let result: Record<string, unknown> = {};
    switch (method) {
      case "Storage.setCookies":
        this.cookies.push(...(params.cookies as FakeCookie[]));
        break;
      case "Storage.getCookies":
        result = { cookies: this.cookies };
        break;
      case "Target.createTarget": {
        const targetId = `tab-${this.nextTab++}`;
        this.tabs.set(targetId, params.url);
        result = { targetId };
        break;
      }
      case "Target.attachToTarget":
        result = { sessionId: `session-${params.targetId}` };
        break;
      case "Target.getTargets":
        result = {
          targetInfos: [
            ...[...this.tabs].map(([targetId, url]) => ({ targetId, type: "page", url })),
            { targetId: "worker", type: "service_worker", url: "https://www.linkedin.com/feed/" },
          ],
        };
        break;
      case "Target.closeTarget":
        this.tabs.delete(params.targetId);
        break;
      case "Page.navigate":
        this.tabs.set(String(sessionId).replace("session-", ""), params.url);
        break;
      default:
        this.handler(JSON.stringify({ id, error: { message: `unexpected ${method}` } }));
        return;
    }
    this.handler(JSON.stringify({ id, result }));
    this.onCommand(method);
  }

  logIn(tab = "tab-1"): void {
    this.cookies.push(
      { name: "li_at", value: "SYNTH", domain: ".www.linkedin.com", secure: true, httpOnly: true },
      { name: "JSESSIONID", value: '"ajax:42"', domain: ".www.linkedin.com", secure: true },
      { name: "unrelated", value: "x", domain: ".example.com" }
    );
    this.tabs.set(tab, "https://www.linkedin.com/feed/");
  }
}

const FAST = { timeoutMs: 400, pollMs: 5, salesnavTimeoutMs: 40 };
const names = (jar: object) =>
  (jar as { cookies: Array<{ key: string }> }).cookies.map((c) => c.key).sort();

let browser: FakeBrowser;
let stderr: ReturnType<typeof vi.spyOn>;
const logged = () => stderr.mock.calls.map((c: unknown[]) => String(c[0])).join("");
const login = (extra: Partial<Parameters<typeof runCdpLogin>[0]> = {}) =>
  runCdpLogin({
    cdpUrl: "wss://connect.remote-browser.example/?apiKey=SECRET",
    connect: async () => browser.socket(),
    salesnav: false,
    ...FAST,
    ...extra,
  });

beforeEach(() => {
  browser = new FakeBrowser();
  stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
});
afterEach(() => vi.restoreAllMocks());

describe("runCdpLogin", () => {
  it("opens the login page, waits for the user, and returns only LinkedIn cookies", async () => {
    let polls = 0;
    browser.onCommand = (method) => {
      if (method === "Storage.getCookies" && ++polls === 3) browser.logIn();
    };

    const result = await login();

    expect(result.success).toBe(true);
    expect(names(result.cookieJar)).toEqual(["JSESSIONID", "li_at"]);
    expect(result.profileUrn).toBeNull(); // identity is resolved via the API afterwards
    expect(browser.calls.find((c) => c.method === "Target.createTarget")?.params.url).toBe(
      "https://www.linkedin.com/login"
    );
    expect(polls).toBeGreaterThanOrEqual(3);
  });

  it("counts a login completed in any tab, not just the one it opened", async () => {
    browser.onCommand = (method) => {
      if (method === "Target.attachToTarget") browser.logIn("preexisting");
    };
    expect((await login()).success).toBe(true);
  });

  it("session cookies alone are not a login — a tab must be on a logged-in page", async () => {
    browser.cookies.push(
      { name: "li_at", value: "STALE", domain: ".www.linkedin.com" },
      { name: "JSESSIONID", value: '"ajax:1"', domain: ".www.linkedin.com" }
    );
    const result = await login({ timeoutMs: 60 });
    expect(result).toMatchObject({ success: false });
    expect(result.error).toMatch(/timed out/);
  });

  it("a look-alike URL or a non-page target does not count as logged in", async () => {
    browser.onCommand = (method) => {
      if (method === "Target.attachToTarget") {
        browser.logIn();
        browser.tabs.set("tab-1", "https://example.com/?next=linkedin.com/feed/");
      }
    };
    expect((await login({ timeoutMs: 60 })).success).toBe(false);
  });

  it("leaves the remote browser running: closes only its own tab, then detaches", async () => {
    browser.onCommand = (method) => {
      if (method === "Target.attachToTarget") browser.logIn();
    };
    await login();

    expect(browser.calls.filter((c) => c.method === "Target.closeTarget")).toEqual([
      expect.objectContaining({ params: { targetId: "tab-1" } }),
    ]);
    expect(browser.calls.some((c) => c.method === "Browser.close")).toBe(false);
    expect([...browser.tabs.keys()]).toEqual(["preexisting"]);
    expect(browser.socketClosed).toBe(true);
  });

  it("cleans up its tab on timeout too", async () => {
    const result = await login({ timeoutMs: 40 });
    expect(result.success).toBe(false);
    expect([...browser.tabs.keys()]).toEqual(["preexisting"]);
    expect(browser.socketClosed).toBe(true);
  });

  it("offers the account's existing unexpired LinkedIn cookies to the remote browser", async () => {
    await login({
      timeoutMs: 30,
      existingCookieJar: {
        cookies: [
          { key: "bcookie", value: "keep", domain: "linkedin.com", path: "/", secure: true },
          { key: "old", value: "x", domain: "linkedin.com", expires: "2001-01-01T00:00:00.000Z" },
          { key: "foreign", value: "x", domain: "example.com" },
        ],
      },
    });
    const injected = browser.calls.find((c) => c.method === "Storage.setCookies")?.params.cookies;
    expect(injected).toEqual([
      {
        name: "bcookie",
        value: "keep",
        domain: ".linkedin.com",
        path: "/",
        secure: true,
        httpOnly: false,
      },
    ]);
  });

  it("captures the Sales Navigator seat by visiting /sales/ in its own tab", async () => {
    browser.onCommand = (method) => {
      if (method === "Target.attachToTarget") browser.logIn();
      if (method === "Page.navigate") {
        browser.cookies.push({ name: "li_a", value: "SEAT", domain: ".www.linkedin.com" });
      }
    };
    const result = await login({ salesnav: true });

    expect(names(result.cookieJar)).toEqual(["JSESSIONID", "li_a", "li_at"]);
    const nav = browser.calls.find((c) => c.method === "Page.navigate");
    expect(nav?.params.url).toContain("linkedin.com/sales/");
    expect(nav?.sessionId).toBe("session-tab-1");
  });

  it("an account without a Sales Navigator seat still logs in", async () => {
    browser.onCommand = (method) => {
      if (method === "Target.attachToTarget") browser.logIn();
    };
    const result = await login({ salesnav: true });
    expect(result.success).toBe(true);
    expect(names(result.cookieJar)).toEqual(["JSESSIONID", "li_at"]);
  });

  it("warns that the account proxy is not applied to a remote browser", async () => {
    await login({ timeoutMs: 30, proxy: { host: "proxy.example", port: 8080, password: "pw" } });
    expect(logged()).toMatch(/proxy\.example:8080 is NOT applied to a remote browser/);
  });

  it("reports an unreachable endpoint without leaking the key in its URL", async () => {
    const result = await login({
      connect: async () => {
        throw new Error("WebSocket connection failed");
      },
    });
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/Could not attach to the remote browser/);
    expect(`${result.error}${logged()}`).not.toContain("SECRET");
  });

  it("fails cleanly if the remote browser goes away mid-login", async () => {
    browser.onCommand = (method) => {
      if (method === "Target.attachToTarget") browser.drop();
    };
    const result = await login();
    expect(result).toMatchObject({ success: false });
    expect(result.error).toMatch(/remote browser disconnected/);
  });
});

describe("CDP endpoint handling", () => {
  it("uses ws:// and wss:// endpoints as given", async () => {
    const url = "wss://connect.remote-browser.example/?apiKey=K&sessionId=S";
    expect(await resolveWsEndpoint(url)).toBe(url);
  });

  it("resolves an http endpoint via /json/version, keeping the host it was given", async () => {
    const fetchJson = vi.fn().mockResolvedValue({
      webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/browser/abc",
    });
    expect(await resolveWsEndpoint("https://tunnel.example:8443", fetchJson)).toBe(
      "wss://tunnel.example:8443/devtools/browser/abc"
    );
    expect(fetchJson).toHaveBeenCalledWith("https://tunnel.example:8443/json/version");
  });

  it("rejects an endpoint that is not CDP", async () => {
    await expect(resolveWsEndpoint("http://127.0.0.1:9222", async () => ({}))).rejects.toThrow(
      /webSocketDebuggerUrl/
    );
  });

  it("redactEndpoint drops the query string, where API keys live", () => {
    expect(redactEndpoint("wss://connect.example/path?apiKey=SECRET")).toBe(
      "wss://connect.example/path?…"
    );
    expect(redactEndpoint("not a url")).toBe("<remote browser>");
  });
});
