/**
 * Login flow: import an existing LinkedIn session's cookies.
 *
 * This is the browser-agnostic escape hatch. Any login flow that can hand over
 * cookies works — a hosted browser provider's API, a browser extension export,
 * Safari/Firefox dev tools, another automation stack — with no Playwright and
 * no Chromium on this machine.
 *
 * Accepted inputs (auto-detected):
 *   - JSON array of cookies: Playwright / Puppeteer / CDP `Network.getCookies` /
 *     browser-extension exports (`name`, `value`, `domain`, `path`,
 *     `expires` | `expirationDate`, …)
 *   - JSON object with a `cookies` array: Playwright `storageState`, or
 *     allman's own COOKIES.json / tough-cookie jar (`key` instead of `name`)
 *   - Netscape `cookies.txt` (curl, yt-dlp, "Get cookies.txt" extensions)
 *   - A raw `Cookie:` header value: `li_at=…; JSESSIONID="ajax:…"`
 *
 * Only linkedin.com cookies are kept. `li_at` and `JSESSIONID` are required.
 * Who the session belongs to is resolved afterwards via the API (login.ts).
 */

import {
  cookiesFromPlaywright,
  type PlaywrightCookie,
  serializeCookieJar,
} from "../api/cookies.js";
import type { AuthResult } from "./playwright-auth.js";

const REQUIRED = ["li_at", "JSESSIONID"] as const;

/** Parse cookie text in any supported format into Playwright-shaped cookies. */
export function parseCookieInput(text: string): PlaywrightCookie[] {
  const trimmed = text.trim();
  if (!trimmed) throw new Error("Cookie input is empty.");

  if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch (err) {
      throw new Error(`Cookie input looks like JSON but does not parse: ${(err as Error).message}`);
    }
    const list = Array.isArray(parsed) ? parsed : (parsed as { cookies?: unknown } | null)?.cookies;
    if (!Array.isArray(list)) {
      throw new Error(
        'Cookie JSON must be an array of cookies or an object with a "cookies" array.'
      );
    }
    return list.map(fromJsonCookie).filter((c): c is PlaywrightCookie => c !== null);
  }

  // Netscape cookies.txt: 7 tab-separated fields per line.
  if (trimmed.split("\n").some((line) => line.split("\t").length >= 7)) {
    return trimmed
      .split("\n")
      .map(fromNetscapeLine)
      .filter((c): c is PlaywrightCookie => c !== null);
  }

  // Raw Cookie header.
  return trimmed
    .replace(/^cookie:\s*/i, "")
    .split(";")
    .map((pair) => {
      const idx = pair.indexOf("=");
      if (idx <= 0) return null;
      return {
        name: pair.slice(0, idx).trim(),
        value: pair.slice(idx + 1).trim(),
        domain: ".www.linkedin.com",
        path: "/",
        secure: true,
      } satisfies PlaywrightCookie;
    })
    .filter((c): c is NonNullable<typeof c> => c !== null && c.name.length > 0);
}

function fromJsonCookie(raw: unknown): PlaywrightCookie | null {
  if (!raw || typeof raw !== "object") return null;
  const c = raw as Record<string, unknown>;
  const name = (c.name ?? c.key) as string | undefined;
  const value = c.value as string | undefined;
  if (typeof name !== "string" || typeof value !== "string") return null;
  return {
    name,
    value,
    domain: typeof c.domain === "string" && c.domain ? c.domain : ".www.linkedin.com",
    path: typeof c.path === "string" ? c.path : "/",
    expires: toEpochSeconds(c.expires ?? c.expirationDate ?? c.expiry),
    httpOnly: c.httpOnly === true,
    secure: c.secure !== false,
    sameSite: typeof c.sameSite === "string" ? c.sameSite : undefined,
  };
}

function fromNetscapeLine(line: string): PlaywrightCookie | null {
  let l = line.trim();
  let httpOnly = false;
  if (l.startsWith("#HttpOnly_")) {
    httpOnly = true;
    l = l.slice("#HttpOnly_".length);
  } else if (!l || l.startsWith("#")) {
    return null;
  }
  const f = l.split("\t");
  if (f.length < 7) return null;
  return {
    domain: f[0] ?? "",
    path: f[2] || "/",
    secure: (f[3] ?? "").toUpperCase() === "TRUE",
    expires: toEpochSeconds(f[4]),
    name: f[5] ?? "",
    value: f.slice(6).join("\t"),
    httpOnly,
  };
}

/** Normalize the many `expires` spellings to epoch seconds (undefined = session). */
function toEpochSeconds(value: unknown): number | undefined {
  if (value === undefined || value === null || value === "" || value === "Infinity") {
    return undefined;
  }
  if (typeof value === "string" && !/^-?\d+(\.\d+)?$/.test(value)) {
    const ms = Date.parse(value);
    return Number.isNaN(ms) ? undefined : Math.floor(ms / 1000);
  }
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return undefined;
  // Milliseconds if it is implausibly large for seconds.
  return Math.floor(n > 1e11 ? n / 1000 : n);
}

/** Build a login result from imported cookie text. */
export async function importCookies(text: string): Promise<AuthResult> {
  const fail = (error: string): AuthResult => ({
    success: false,
    profileUrn: null,
    name: null,
    headline: null,
    profileUrl: null,
    imageUrl: null,
    cookieJar: {},
    error,
  });

  let cookies: PlaywrightCookie[];
  try {
    cookies = parseCookieInput(text);
  } catch (err) {
    return fail((err as Error).message);
  }

  const now = Date.now() / 1000;
  const live = cookies.filter(
    (c) => /(^|\.)linkedin\.com$/i.test(c.domain) && (c.expires === undefined || c.expires > now)
  );
  const missing = REQUIRED.filter((name) => !live.some((c) => c.name === name && c.value));
  if (missing.length > 0) {
    return fail(
      `The imported cookies have no unexpired ${missing.join(" or ")} for linkedin.com — ` +
        "that is not a logged-in LinkedIn session."
    );
  }

  const jar = await cookiesFromPlaywright(live);
  return {
    success: true,
    profileUrn: null,
    name: null,
    headline: null,
    profileUrl: null,
    imageUrl: null,
    cookieJar: serializeCookieJar(jar),
  };
}
