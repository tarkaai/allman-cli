/**
 * LinkedIn Voyager API client.
 *
 * Handles:
 *   - Constructing the full set of LinkedIn-required headers
 *   - Cookie injection and post-response cookie merging
 *   - Per-account HTTP proxy (see proxy.ts — never bypassed once configured)
 *   - 401/403/429 error detection
 *   - Persisting updated cookies back to the store after each response
 *
 * Reference:
 *   monorepo/lib/services/.../linkedin-api-services.ts
 *   allman/api/src/services/api/linkedin-api-client.ts
 */

import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import axios, { type AxiosRequestConfig, type AxiosResponse } from "axios";
import type { CookieJar } from "tough-cookie";
import type { AccountRecord, ProxyConfig } from "../../store/types.js";
import * as output from "../../utils/output.js";
import type { RateLimiter } from "../../utils/rate-limiter.js";
import {
  buildCookieHeader,
  getCsrfToken,
  loadCookieJar,
  mergeCookies,
  newCookieJar,
} from "./cookies.js";
import { proxyFailure, proxyStatusFailure, proxyTransport } from "./proxy.js";

// ---------------------------------------------------------------------------
// VCR recording (enabled when ALLMAN_VCR=record)
// ---------------------------------------------------------------------------

const IS_RECORD_MODE = process.env.ALLMAN_VCR === "record";
const VCR_DIR = process.env.ALLMAN_VCR_DIR ?? join(process.cwd(), "tests", "fixtures");

function vcrKey(method: string, url: string, params?: Record<string, string>): string {
  const urlObj = new URL(url.startsWith("http") ? url : `https://www.linkedin.com${url}`);
  const pathSlug = urlObj.pathname
    .replace(/^\//, "")
    .replace(/\//g, "_")
    .replace(/[^a-zA-Z0-9_-]/g, "");
  const queryId = params?.queryId ?? urlObj.searchParams.get("queryId");
  const querySlug = queryId ? `_${queryId.replace(/\./g, "_").replace(/[^a-zA-Z0-9_]/g, "")}` : "";
  return `${method.toUpperCase()}_${pathSlug}${querySlug}`;
}

async function recordFixture(
  method: string,
  url: string,
  params: Record<string, string> | undefined,
  response: AxiosResponse
): Promise<void> {
  const key = vcrKey(method, url, params);
  const fixture = {
    request: { method: method.toUpperCase(), url, params },
    response: {
      status: response.status,
      headers: Object.fromEntries(
        Object.entries(response.headers as Record<string, unknown>).filter(
          ([k]) => !["set-cookie", "cookie"].includes(k.toLowerCase())
        )
      ),
      data: response.data,
    },
  };
  await mkdir(VCR_DIR, { recursive: true });
  const path = join(VCR_DIR, `${key}.json`);
  await writeFile(path, `${JSON.stringify(fixture, null, 2)}\n`, "utf8");
  output.debug(`[VCR] Saved fixture: ${key}.json`);
}

// ---------------------------------------------------------------------------
// LinkedIn standard headers
// Pulled from: https://github.com/beeper/linkedin (originally)
// Verified against: monorepo/lib/services/.../linkedin-api-services.ts
// ---------------------------------------------------------------------------

const LI_TRACK = JSON.stringify({
  clientVersion: "1.13.8751",
  mpVersion: "1.13.8751",
  osName: "web",
  timezoneOffset: -5,
  timezone: "America/New York",
  deviceFormFactor: "DESKTOP",
  mpName: "voyager-web",
  displayDensity: 1,
  displayWidth: 2560,
  displayHeight: 1440,
});

const LI_RECIPE_MAP = JSON.stringify({
  inAppAlertsTopic: "com.linkedin.voyager.dash.deco.identity.notifications.InAppAlert-51",
  professionalEventsTopic: "com.linkedin.voyager.dash.deco.events.ProfessionalEventDetailPage-53",
  topCardLiveVideoTopic: "com.linkedin.voyager.dash.deco.video.TopCardLiveVideo-9",
});

const FALLBACK_HEADERS = {
  "accept-language": "en-US,en;q=0.9",
  "x-li-lang": "en_US",
  "x-restli-protocol-version": "2.0.0",
  "x-li-track": LI_TRACK,
  "x-li-recipe-accept": "application/vnd.linkedin.normalized+json+2.1",
  "x-li-recipe-map": LI_RECIPE_MAP,
  "x-li-page-instance": "urn:li:page:feed_index_index;bcfe9fd6-239a-49e9-af15-44b7e5895eaa",
  authority: "www.linkedin.com",
  referer: "https://www.linkedin.com/feed/",
  accept: "application/vnd.linkedin.normalized+json+2.1",
  "content-type": "application/json",
  "user-agent":
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
  "sec-ch-ua": '"Not_A Brand";v="8", "Chromium";v="120"',
  "sec-ch-ua-mobile": "?0",
  "sec-ch-ua-platform": '"Linux"',
  "sec-fetch-dest": "empty",
  "sec-fetch-mode": "cors",
  "sec-fetch-site": "same-origin",
};

// ---------------------------------------------------------------------------
// Error types
// ---------------------------------------------------------------------------

export class LinkedInError extends Error {
  constructor(
    message: string,
    public readonly code: LinkedInErrorCode,
    public readonly statusCode?: number
  ) {
    super(message);
    this.name = "LinkedInError";
  }
}

export type LinkedInErrorCode =
  | "UNAUTHENTICATED"
  | "FORBIDDEN"
  | "RATE_LIMITED"
  | "NOT_CONNECTED"
  | "MESSAGING_BLOCKED"
  | "PREMIUM_REQUIRED"
  | "SERVER_ERROR"
  | "NETWORK_ERROR"
  | "PROXY_ERROR"
  | "UNKNOWN";

// ---------------------------------------------------------------------------
// Cookie persistence callback
// ---------------------------------------------------------------------------

/**
 * Called after a response carried Set-Cookie headers. Receives the client's
 * in-memory jar (already updated) AND the raw Set-Cookie headers, so the
 * persistence layer can merge just those cookies into whatever is on disk
 * instead of overwriting the file with this process's snapshot.
 */
export type CookiePersistFn = (updatedJar: CookieJar, setCookieHeaders: string[]) => Promise<void>;
export type RateStatePersistFn = (lastMessageSentAt: number) => Promise<void>;

// ---------------------------------------------------------------------------
// API Client
// ---------------------------------------------------------------------------

export interface ApiClientOptions {
  /** Account record for cookie loading. */
  account: AccountRecord;
  /** Called after every response to persist updated cookies. */
  onCookieUpdate?: CookiePersistFn;
  /** Rate limiter enforced before every outbound message send. */
  rateLimiter?: RateLimiter;
  /** Called after acquiring a send slot to persist the timestamp. */
  onRateStateUpdate?: RateStatePersistFn;
  /** Proxy configuration (from account config). */
  proxy?: ProxyConfig;
}

export interface ApiRequestOptions {
  method: "GET" | "POST" | "PUT" | "DELETE" | "PATCH";
  url: string;
  params?: Record<string, string>;
  data?: unknown;
  /** Additional headers merged over the defaults. */
  headers?: Record<string, string>;
  /** For SSE stream responses. */
  responseType?: "json" | "stream";
  /** Timeout in ms. 0 = no timeout. */
  timeout?: number;
}

const MESSAGES_ENDPOINT = "/voyagerMessagingDashMessengerMessages";

export class LinkedInApiClient {
  private jar: CookieJar;
  private readonly onCookieUpdate?: CookiePersistFn;
  private readonly rateLimiter?: RateLimiter;
  private readonly onRateStateUpdate?: RateStatePersistFn;
  private readonly proxy?: ProxyConfig;

  constructor(options: ApiClientOptions) {
    this.jar = loadCookieJar(options.account);
    this.onCookieUpdate = options.onCookieUpdate;
    this.rateLimiter = options.rateLimiter;
    this.onRateStateUpdate = options.onRateStateUpdate;
    this.proxy = options.proxy;
  }

  /** Replace the internal cookie jar (e.g. after login). */
  updateJar(jar: CookieJar): void {
    this.jar = jar;
  }

  /** The account's proxy, if any. Paths that don't go through `request()`
   *  (realtime stream, media, uploads) must route through it as well. */
  getProxy(): ProxyConfig | undefined {
    return this.proxy;
  }

  /**
   * Axios config fragment that sends a request to `url` over this account's
   * network path. Spread it into EVERY axios call made with this account's
   * cookies — a call without it leaves the session exposed on the machine's
   * own IP. Throws (ProxyError) rather than return a config that the
   * environment would cause to bypass the proxy.
   */
  transportConfig(url: string): Pick<AxiosRequestConfig, "httpsAgent" | "httpAgent" | "proxy"> {
    return proxyTransport(this.proxy, url);
  }

  /** transportConfig for request(): proxy refusals become LinkedInError. */
  private requestTransport(url: string): ReturnType<LinkedInApiClient["transportConfig"]> {
    try {
      return this.transportConfig(url);
    } catch (err) {
      throw new LinkedInError((err as Error).message, "PROXY_ERROR");
    }
  }

  /**
   * Turn a failure from a raw axios call made with `transportConfig()` into
   * the error to throw: on a proxied account it names the proxy (and says the
   * call was not retried directly); otherwise the original error.
   */
  transportError(err: unknown): unknown {
    return this.proxy ? proxyFailure(this.proxy, err) : err;
  }

  /**
   * For an error status on a raw axios call: the error to throw if it was the
   * account proxy that answered (refused tunnel, bad credentials) rather than
   * LinkedIn — otherwise null. Never a cost on success or without a proxy.
   */
  async transportStatusError(status: number, url: string): Promise<Error | null> {
    return this.proxy ? proxyStatusFailure(this.proxy, status, url) : null;
  }

  /** Return a copy of the current cookie jar (for inspection). */
  getJar(): CookieJar {
    return this.jar;
  }

  async request<T = unknown>(options: ApiRequestOptions): Promise<T> {
    // Enforce rate limit on outbound message sends
    if (options.method === "POST" && options.url.includes(MESSAGES_ENDPOINT) && this.rateLimiter) {
      await this.rateLimiter.acquire();
      if (this.onRateStateUpdate) {
        await this.onRateStateUpdate(Date.now());
      }
    }

    const cookieHeader = await buildCookieHeader(this.jar);
    const csrfToken = (await getCsrfToken(this.jar)) ?? "";

    const headers: Record<string, string> = {
      ...FALLBACK_HEADERS,
      cookie: cookieHeader,
      "csrf-token": csrfToken,
      ...options.headers,
    };

    const axiosConfig: AxiosRequestConfig = {
      method: options.method,
      url: options.url,
      headers,
      params: options.params,
      data: options.data,
      responseType: options.responseType ?? "json",
      timeout: options.timeout ?? 30_000,
      // Prevent axios from following redirects automatically (detect LinkedIn's
      // login redirect when cookies expire)
      maxRedirects: 0,
      validateStatus: (status) => status < 400,
      ...this.requestTransport(options.url),
    };

    let response: AxiosResponse;
    try {
      response = await axios(axiosConfig);
    } catch (err: unknown) {
      const axiosErr = err as {
        response?: AxiosResponse;
        code?: string;
        message?: string;
      };
      if (axiosErr.response) {
        response = axiosErr.response;
      } else if (this.proxy) {
        throw new LinkedInError(proxyFailure(this.proxy, err).message, "PROXY_ERROR");
      } else {
        throw new LinkedInError(`Network error: ${axiosErr.message ?? "unknown"}`, "NETWORK_ERROR");
      }
    }

    if (this.proxy) {
      // Before reading an error status as LinkedIn's, rule out the proxy.
      const proxyErr = await proxyStatusFailure(this.proxy, response.status, options.url);
      if (proxyErr) throw new LinkedInError(proxyErr.message, "PROXY_ERROR", response.status);
    }

    // Handle error status codes — includes 3xx redirects (LinkedIn 302s on session
    // expiry must throw, not silently return empty JSON).
    if (response.status >= 300 && response.status !== 304) {
      this.handleErrorResponse(response);
    }

    // Merge Set-Cookie headers into jar and persist
    const setCookieHeaders = this.extractSetCookieHeaders(response);
    if (setCookieHeaders.length > 0) {
      await mergeCookies(this.jar, setCookieHeaders);
      if (this.onCookieUpdate) {
        await this.onCookieUpdate(this.jar, setCookieHeaders);
      }
    }

    output.debug(`${options.method} ${options.url} → ${response.status}`);

    // Save fixture for VCR replay in tests
    if (IS_RECORD_MODE) {
      recordFixture(options.method, options.url, options.params, response).catch(() => {});
    }

    return response.data as T;
  }

  private handleErrorResponse(response: AxiosResponse): never {
    const status = response.status;

    if (status === 401 || status === 302) {
      throw new LinkedInError(
        "LinkedIn session expired. Run `allman login` to re-authenticate.",
        "UNAUTHENTICATED",
        status
      );
    }

    if (status === 403) {
      // Check if it's a messaging restriction
      const body = JSON.stringify(response.data ?? "");
      if (body.includes("NOT_CONNECTED")) {
        throw new LinkedInError(
          "You are not connected with this person on LinkedIn.",
          "NOT_CONNECTED",
          403
        );
      }
      if (body.includes("MESSAGING_BLOCKED")) {
        throw new LinkedInError(
          "This person has restricted who can message them.",
          "MESSAGING_BLOCKED",
          403
        );
      }
      if (body.includes("PREMIUM") || body.includes("INMAIL")) {
        throw new LinkedInError(
          "Sending to this person requires LinkedIn Premium (InMail).",
          "PREMIUM_REQUIRED",
          403
        );
      }
      throw new LinkedInError("Access forbidden (403).", "FORBIDDEN", 403);
    }

    if (status === 429) {
      throw new LinkedInError(
        "LinkedIn rate limit hit. Wait 60s before retrying.",
        "RATE_LIMITED",
        429
      );
    }

    throw new LinkedInError(`LinkedIn API error: HTTP ${status}`, "UNKNOWN", status);
  }

  private extractSetCookieHeaders(response: AxiosResponse): string[] {
    const raw = response.headers["set-cookie"];
    if (!raw) return [];
    if (Array.isArray(raw)) return raw;
    return [raw];
  }
}

/**
 * Build an API client for an account, with automatic cookie persistence.
 * The `persistCookies` callback is called whenever cookies are updated.
 */
export function buildApiClient(
  account: AccountRecord,
  persistCookies: CookiePersistFn,
  proxy?: ProxyConfig,
  rateLimiter?: RateLimiter,
  persistRateState?: RateStatePersistFn
): LinkedInApiClient {
  return new LinkedInApiClient({
    account,
    onCookieUpdate: persistCookies,
    proxy,
    rateLimiter,
    onRateStateUpdate: persistRateState,
  });
}

/** Build an empty API client with no account (for testing). */
export function buildEmptyApiClient(): LinkedInApiClient {
  return new LinkedInApiClient({
    account: {
      urn: null,
      profileSlug: null,
      name: null,
      headline: null,
      profileUrl: null,
      imageUrl: null,
      userType: null,
      networkSize: null,
      status: "unauthenticated",
      cookieJar: null,
      cookiesUpdatedAt: null,
      lastSyncAt: null,
    },
  });
}

export { newCookieJar };
