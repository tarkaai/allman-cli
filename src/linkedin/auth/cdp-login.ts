/**
 * Login flow: a remote browser, driven over the Chrome DevTools Protocol.
 *
 * The browser already exists somewhere else — a hosted provider (Browserbase,
 * Browserless, Steel, …) or any Chromium-family browser started with
 * `--remote-debugging-port`. The CLI installs and launches nothing: it opens a
 * tab on the LinkedIn login page, the user completes login in that browser's
 * own window / live view, and the CLI reads the session cookies back out.
 *
 * Deliberately NOT Playwright:
 *   - it keeps this flow independent of any locally installed browser, and
 *   - Playwright's `connectOverCDP` does not work on Bun (its bundled `ws`
 *     client never completes the handshake), and Bun is the runtime the CLI
 *     ships on. The platform `WebSocket` works on both Bun and Node ≥ 22.
 *
 * Only a handful of CDP methods are used, all browser-level or flat-session:
 *   Storage.setCookies / Storage.getCookies, Target.createTarget /
 *   attachToTarget / getTargets / closeTarget, Page.navigate.
 *
 * The remote browser's network path belongs to its provider: the account
 * proxy is NOT applied here. Configure the same proxy with the provider so
 * the login and later API calls share an IP.
 */

import type { ProxyConfig } from "../../store/types.js";
import * as output from "../../utils/output.js";
import {
  cookiesFromPlaywright,
  isAuthenticated,
  type PlaywrightCookie,
  serializeCookieJar,
} from "../api/cookies.js";
import { describeProxy } from "../api/proxy.js";
import type { AuthResult } from "./playwright-auth.js";

const LOGIN_URL = "https://www.linkedin.com/login";
const SALESNAV_URL = "https://www.linkedin.com/sales/?trk=d_flagship3_nav";
const LOGGED_IN_URL = /^https:\/\/([a-z0-9-]+\.)?linkedin\.com\/(feed|in\/|messaging|sales\/)/;
const SALESNAV_SEAT_COOKIE = "li_a";

// ---------------------------------------------------------------------------
// Transport
// ---------------------------------------------------------------------------

/** The slice of a WebSocket this flow needs — injectable so tests need no browser. */
export interface CdpSocket {
  send(data: string): void;
  close(): void;
  onMessage(handler: (data: string) => void): void;
  onClose(handler: () => void): void;
}

export type CdpConnect = (wsUrl: string) => Promise<CdpSocket>;

interface PlatformWebSocket {
  send(data: string): void;
  close(): void;
  addEventListener(type: string, listener: (event: { data?: unknown }) => void): void;
}

const connectPlatformWebSocket: CdpConnect = (wsUrl) =>
  new Promise((resolve, reject) => {
    const Ctor = (globalThis as { WebSocket?: new (url: string) => PlatformWebSocket }).WebSocket;
    if (!Ctor) {
      reject(new Error("this runtime has no WebSocket (needs Bun, or Node 22+)"));
      return;
    }
    const ws = new Ctor(wsUrl);
    let opened = false;
    ws.addEventListener("open", () => {
      opened = true;
      resolve({
        send: (data) => ws.send(data),
        close: () => ws.close(),
        onMessage: (handler) =>
          ws.addEventListener("message", (event) => handler(String(event.data))),
        onClose: (handler) => ws.addEventListener("close", () => handler()),
      });
    });
    ws.addEventListener("error", () => {
      if (!opened) reject(new Error("WebSocket connection failed"));
    });
    ws.addEventListener("close", () => {
      if (!opened) reject(new Error("WebSocket closed before it opened"));
    });
  });

/** Minimal JSON-RPC over a CDP socket. */
class CdpSession {
  private nextId = 1;
  private readonly pending = new Map<
    number,
    { resolve: (value: Record<string, unknown>) => void; reject: (err: Error) => void }
  >();
  closed = false;

  constructor(private readonly socket: CdpSocket) {
    socket.onMessage((data) => {
      let msg: { id?: number; result?: Record<string, unknown>; error?: { message?: string } };
      try {
        msg = JSON.parse(data);
      } catch {
        return;
      }
      if (typeof msg.id !== "number") return; // an event — unused
      const waiter = this.pending.get(msg.id);
      if (!waiter) return;
      this.pending.delete(msg.id);
      if (msg.error) waiter.reject(new Error(msg.error.message ?? "CDP error"));
      else waiter.resolve(msg.result ?? {});
    });
    socket.onClose(() => {
      this.closed = true;
      for (const waiter of this.pending.values()) {
        waiter.reject(new Error("remote browser disconnected"));
      }
      this.pending.clear();
    });
  }

  send(
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string
  ): Promise<Record<string, unknown>> {
    if (this.closed) return Promise.reject(new Error("remote browser disconnected"));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }

  close(): void {
    this.socket.close();
  }
}

// ---------------------------------------------------------------------------
// Endpoint handling
// ---------------------------------------------------------------------------

/** Connect URLs often embed an API key in the query string — never print it. */
export function redactEndpoint(url: string): string {
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.host}${u.pathname}${u.search ? "?…" : ""}`;
  } catch {
    return "<remote browser>";
  }
}

/**
 * ws(s):// endpoints are used as given. For http(s):// (e.g.
 * `http://127.0.0.1:9222`) ask the browser for its WebSocket URL, keeping the
 * host we were given — browsers behind a tunnel report their internal address.
 */
export async function resolveWsEndpoint(
  cdpUrl: string,
  fetchJson: (url: string) => Promise<unknown> = defaultFetchJson
): Promise<string> {
  if (/^wss?:\/\//i.test(cdpUrl)) return cdpUrl;
  const base = new URL(cdpUrl);
  const versionUrl = new URL(base.href);
  versionUrl.pathname = `${base.pathname.replace(/\/$/, "")}/json/version`;
  const info = (await fetchJson(versionUrl.href)) as { webSocketDebuggerUrl?: string } | null;
  if (!info?.webSocketDebuggerUrl) {
    throw new Error("endpoint did not return a webSocketDebuggerUrl (is it a CDP endpoint?)");
  }
  const ws = new URL(info.webSocketDebuggerUrl);
  ws.protocol = base.protocol === "https:" ? "wss:" : "ws:";
  ws.host = base.host;
  return ws.href;
}

async function defaultFetchJson(url: string): Promise<unknown> {
  // Talks to the browser's debugging endpoint, never to LinkedIn, and carries
  // no account cookies — so it is not subject to the account proxy.
  const response = await fetch(url, { signal: AbortSignal.timeout(15_000) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

// ---------------------------------------------------------------------------
// The flow
// ---------------------------------------------------------------------------

export interface CdpLoginOptions {
  /** ws(s):// or http(s):// CDP endpoint. */
  cdpUrl: string;
  existingCookieJar?: object | null;
  salesnav?: boolean;
  /** Only used to warn that it is not applied to the remote browser. */
  proxy?: ProxyConfig;
  /** Overrides for tests. */
  connect?: CdpConnect;
  fetchJson?: (url: string) => Promise<unknown>;
  timeoutMs?: number;
  pollMs?: number;
  salesnavTimeoutMs?: number;
}

interface CdpCookie {
  name: string;
  value: string;
  domain: string;
  path?: string;
  expires?: number;
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: string;
}

function failure(error: string): AuthResult {
  return {
    success: false,
    profileUrn: null,
    name: null,
    headline: null,
    profileUrl: null,
    imageUrl: null,
    cookieJar: {},
    error,
  };
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function runCdpLogin(options: CdpLoginOptions): Promise<AuthResult> {
  const where = redactEndpoint(options.cdpUrl);
  const timeoutMs =
    options.timeoutMs ?? Number.parseInt(process.env.LOGIN_TIMEOUT_MS ?? "300000", 10);
  const pollMs = options.pollMs ?? 1000;

  output.info(`Attaching to remote browser at ${where}...`);
  let cdp: CdpSession;
  try {
    const wsUrl = await resolveWsEndpoint(options.cdpUrl, options.fetchJson);
    cdp = new CdpSession(await (options.connect ?? connectPlatformWebSocket)(wsUrl));
  } catch (err) {
    return failure(`Could not attach to the remote browser at ${where}: ${(err as Error).message}`);
  }

  if (options.proxy) {
    output.warn(
      `The account proxy ${describeProxy(options.proxy)} is NOT applied to a remote browser — ` +
        "its network path is set by the browser provider. Configure the same proxy there so " +
        "login and API calls share an IP."
    );
  }

  let targetId: string | null = null;
  try {
    // Offer the existing session first — LinkedIn may skip the login form.
    const known = existingCookies(options.existingCookieJar);
    if (known.length > 0) {
      await cdp.send("Storage.setCookies", { cookies: known }).catch((err: Error) => {
        output.debug(`Could not inject existing cookies: ${err.message}`);
      });
    }

    const created = await cdp.send("Target.createTarget", { url: LOGIN_URL });
    targetId = created.targetId as string;
    const attached = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
    const sessionId = attached.sessionId as string;

    output.info(
      "Complete the LinkedIn login in the remote browser (its window or live view). " +
        `Waiting up to ${Math.max(1, Math.round(timeoutMs / 60000))} minute(s)...`
    );

    // Logged in = a session cookie exists AND some tab has landed on a
    // logged-in LinkedIn page. Any tab counts: the user may log in wherever
    // the provider's UI put them.
    const deadline = Date.now() + timeoutMs;
    let cookies: CdpCookie[] = [];
    let loggedIn = false;
    while (Date.now() < deadline) {
      cookies = await getLinkedInCookies(cdp);
      if (hasSession(cookies) && (await anyTabMatches(cdp, LOGGED_IN_URL))) {
        loggedIn = true;
        break;
      }
      await sleep(pollMs);
    }
    if (!loggedIn) {
      return failure(`Login timed out after ${Math.round(timeoutMs / 1000)}s. Please try again.`);
    }
    output.success("Login detected — extracting session...");

    if (options.salesnav !== false) {
      cookies = await warmSalesNavSeat(cdp, sessionId, targetId, {
        timeoutMs: options.salesnavTimeoutMs ?? 30_000,
        pollMs,
      });
    }

    const jar = await cookiesFromPlaywright(cookies as PlaywrightCookie[]);
    if (!(await isAuthenticated(jar))) {
      return failure("Authentication appeared to succeed but session cookies are missing.");
    }
    // Who this is gets resolved through the API afterwards (login.ts).
    return {
      success: true,
      profileUrn: null,
      name: null,
      headline: null,
      profileUrl: null,
      imageUrl: null,
      cookieJar: serializeCookieJar(jar),
    };
  } catch (err) {
    return failure(`Remote browser login failed: ${(err as Error).message}`);
  } finally {
    // Leave the browser as we found it: close only our tab, then detach.
    if (targetId && !cdp.closed) {
      await cdp.send("Target.closeTarget", { targetId }).catch(() => {});
    }
    cdp.close();
  }
}

async function getLinkedInCookies(cdp: CdpSession): Promise<CdpCookie[]> {
  const result = await cdp.send("Storage.getCookies");
  const all = (result.cookies as CdpCookie[] | undefined) ?? [];
  return all.filter((c) => c.domain?.includes("linkedin.com"));
}

function hasSession(cookies: CdpCookie[]): boolean {
  return ["li_at", "JSESSIONID"].every((name) => cookies.some((c) => c.name === name && c.value));
}

async function tabUrls(cdp: CdpSession): Promise<Array<{ targetId: string; url: string }>> {
  const result = await cdp.send("Target.getTargets");
  const infos =
    (result.targetInfos as Array<{ targetId: string; type: string; url: string }> | undefined) ??
    [];
  return infos.filter((t) => t.type === "page");
}

async function anyTabMatches(cdp: CdpSession, pattern: RegExp): Promise<boolean> {
  return (await tabUrls(cdp)).some((t) => pattern.test(t.url));
}

/**
 * Visit Sales Navigator in our tab so its SPA sets the seat cookie (`li_a`).
 * Best-effort and optional, exactly like the local flow: accounts without a
 * seat time out or get bounced, and login carries on.
 */
async function warmSalesNavSeat(
  cdp: CdpSession,
  sessionId: string,
  targetId: string,
  timing: { timeoutMs: number; pollMs: number }
): Promise<CdpCookie[]> {
  output.info("Checking for a Sales Navigator seat (optional)...");
  let cookies = await getLinkedInCookies(cdp);
  try {
    await cdp.send("Page.navigate", { url: SALESNAV_URL }, sessionId);
    const deadline = Date.now() + timing.timeoutMs;
    while (Date.now() < deadline) {
      cookies = await getLinkedInCookies(cdp);
      if (cookies.some((c) => c.name === SALESNAV_SEAT_COOKIE)) {
        output.success("Sales Navigator seat captured.");
        return cookies;
      }
      const url = (await tabUrls(cdp)).find((t) => t.targetId === targetId)?.url ?? "";
      if (/\/(feed|premium|checkpoint)\b/.test(url) && !/\/sales\//.test(url)) break;
      await sleep(timing.pollMs);
    }
    output.info(
      "No Sales Navigator seat detected — skipping (connections-of will need --salesnav off)."
    );
  } catch (err) {
    output.debug(`Sales Navigator warm-up skipped: ${(err as Error).message}`);
  }
  return cookies;
}

/** Stored (tough-cookie) jar → CDP `Storage.setCookies` params. */
function existingCookies(jar: object | null | undefined): Array<Record<string, unknown>> {
  const stored = (jar as { cookies?: Array<Record<string, unknown>> } | null)?.cookies;
  if (!Array.isArray(stored)) return [];
  const now = Date.now();
  const sameSiteMap: Record<string, string> = { strict: "Strict", lax: "Lax", none: "None" };
  return stored.flatMap((c) => {
    const domain = (c.domain as string | undefined) ?? "";
    if (!domain.includes("linkedin.com") || typeof c.key !== "string") return [];
    const expiresMs =
      c.expires && c.expires !== "Infinity" ? new Date(c.expires as string).getTime() : null;
    if (expiresMs !== null && expiresMs <= now) return [];
    const sameSite = sameSiteMap[String(c.sameSite ?? "").toLowerCase()];
    return [
      {
        name: c.key,
        value: (c.value as string | undefined) ?? "",
        domain: domain.startsWith(".") ? domain : `.${domain}`,
        path: (c.path as string | undefined) ?? "/",
        secure: c.secure === true,
        httpOnly: c.httpOnly === true,
        ...(expiresMs !== null ? { expires: Math.floor(expiresMs / 1000) } : {}),
        ...(sameSite ? { sameSite } : {}),
      },
    ];
  });
}
