/**
 * Per-account proxy — the single place that turns an account's `config.json`
 * proxy into something a network path can use.
 *
 * Every path that carries the account's session must go through here:
 *   - axios calls (API client, realtime stream + heartbeat, media download,
 *     attachment upload)                         → `proxyTransport()`
 *   - Playwright browsers (login, queryId capture) → `toPlaywrightProxy()`
 *
 * Rules:
 *   - A configured proxy is never bypassed. If it is unreachable the request
 *     fails with a PROXY_ERROR naming the proxy; nothing falls back to a direct
 *     connection.
 *   - TLS to LinkedIn is verified end-to-end through the CONNECT tunnel.
 *   - `proxy: false` is set on the axios config so HTTP(S)_PROXY environment
 *     variables can't re-route or double-proxy a request that already has an
 *     account proxy.
 *
 * Why https-proxy-agent rather than `tunnel`: Bun (the runtime the CLI ships
 * on) ignores a custom agent's socket factory and only honours an agent's
 * `.proxy` URL. A `tunnel` agent therefore connected DIRECTLY under Bun.
 * `HttpsProxyAgent` exposes `.proxy` and works on both Bun and Node — covered
 * by tests/unit/proxy-transport.test.ts and scripts/proxy-smoke.ts (Bun).
 */

import type { AxiosRequestConfig } from "axios";
import { HttpsProxyAgent } from "https-proxy-agent";
import type { ProxyConfig } from "../../store/types.js";

export const PROXY_FORMAT_HELP =
  "Expected host:port, host:port:username:password, or http://[username:password@]host:port";

/**
 * Parse a `--proxy` value. Accepts:
 *   host:port
 *   host:port:username:password      (password may itself contain colons)
 *   [ipv6]:port[:username:password]
 *   http://[username:password@]host:port
 *
 * Throws with a human-readable message on anything else.
 */
export function parseProxySpec(spec: string): ProxyConfig {
  const raw = spec.trim();
  if (!raw) throw new Error(`Invalid proxy: empty value. ${PROXY_FORMAT_HELP}`);

  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      throw new Error(`Invalid proxy URL "${redactSpec(raw)}". ${PROXY_FORMAT_HELP}`);
    }
    if (url.protocol !== "http:") {
      throw new Error(
        `Unsupported proxy scheme "${url.protocol.replace(":", "")}" — only HTTP (CONNECT) proxies are supported.`
      );
    }
    if (!url.port) throw new Error(`Invalid proxy: missing port. ${PROXY_FORMAT_HELP}`);
    return build(
      url.hostname.replace(/^\[|\]$/g, ""),
      url.port,
      url.username ? decodeURIComponent(url.username) : undefined,
      url.password ? decodeURIComponent(url.password) : undefined
    );
  }

  let host: string;
  let rest: string;
  if (raw.startsWith("[")) {
    const end = raw.indexOf("]");
    if (end < 0 || raw[end + 1] !== ":") {
      throw new Error(`Invalid proxy "${redactSpec(raw)}". ${PROXY_FORMAT_HELP}`);
    }
    host = raw.slice(1, end);
    rest = raw.slice(end + 2);
  } else {
    const idx = raw.indexOf(":");
    if (idx <= 0) throw new Error(`Invalid proxy "${redactSpec(raw)}". ${PROXY_FORMAT_HELP}`);
    host = raw.slice(0, idx);
    rest = raw.slice(idx + 1);
  }

  const [port, username, ...passwordParts] = rest.split(":");
  // The password is everything after the third colon, so it may contain colons.
  const password = passwordParts.length > 0 ? passwordParts.join(":") : undefined;
  if (username !== undefined && (username === "" || !password)) {
    throw new Error(`Invalid proxy: username and password must be given together.`);
  }
  return build(host, port ?? "", username, password);
}

function build(host: string, portStr: string, username?: string, password?: string): ProxyConfig {
  if (!host) throw new Error(`Invalid proxy: missing host. ${PROXY_FORMAT_HELP}`);
  if (!/^\d+$/.test(portStr)) {
    throw new Error(`Invalid proxy port "${portStr}". ${PROXY_FORMAT_HELP}`);
  }
  const port = Number.parseInt(portStr, 10);
  if (port < 1 || port > 65535) throw new Error(`Invalid proxy port "${portStr}" (1–65535).`);
  return {
    host,
    port,
    ...(username ? { username } : {}),
    ...(password ? { password } : {}),
  };
}

/** Never echo credentials back in an error message. */
function redactSpec(spec: string): string {
  return spec.replace(/\/\/[^@/]*@/, "//***@");
}

function hostForUrl(host: string): string {
  return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
}

/** `host:port` — safe for logs and error messages (no credentials). */
export function describeProxy(proxy: ProxyConfig): string {
  return `${hostForUrl(proxy.host)}:${proxy.port}`;
}

/** Full proxy URL including credentials. Never log this. */
export function proxyUrl(proxy: ProxyConfig): string {
  const auth =
    proxy.username && proxy.password
      ? `${encodeURIComponent(proxy.username)}:${encodeURIComponent(proxy.password)}@`
      : "";
  return `http://${auth}${hostForUrl(proxy.host)}:${proxy.port}`;
}

/**
 * Axios config fragment that routes a request through the account proxy.
 * Returns `{}` when the account has no proxy, so call sites can always spread
 * it. Call sites use `LinkedInApiClient.transportConfig()`, which wraps this.
 */
export function proxyTransport(
  proxy: ProxyConfig | undefined
): Pick<AxiosRequestConfig, "httpsAgent" | "httpAgent" | "proxy"> {
  if (!proxy) return {};
  const agent = new HttpsProxyAgent(proxyUrl(proxy));
  return { httpsAgent: agent, httpAgent: agent, proxy: false };
}

/** Playwright `launch({ proxy })` / `newContext({ proxy })` settings. */
export function toPlaywrightProxy(
  proxy: ProxyConfig | undefined
): { server: string; username?: string; password?: string } | undefined {
  if (!proxy) return undefined;
  return {
    server: `http://${describeProxy(proxy)}`,
    ...(proxy.username && proxy.password
      ? { username: proxy.username, password: proxy.password }
      : {}),
  };
}

/** Error raised when a request that must use the account proxy could not. */
export class ProxyError extends Error {
  readonly code = "PROXY_ERROR";
  constructor(message: string) {
    super(message);
    this.name = "ProxyError";
  }
}

/**
 * Explain a transport-level failure (no HTTP response) on a proxied request.
 * We can't always tell "proxy down" from "LinkedIn unreachable through the
 * proxy", so the message names the proxy and states the one thing that is
 * always true: the request was not retried directly.
 */
export function proxyFailure(proxy: ProxyConfig, err: unknown): ProxyError {
  const e = err as { code?: string; message?: string } | undefined;
  const detail = [e?.code, e?.message].filter(Boolean).join(" ") || "unknown error";
  return new ProxyError(
    `Could not reach LinkedIn through the account proxy ${describeProxy(proxy)} (${detail}). ` +
      "Not retried over a direct connection. Check the proxy, or change it with " +
      "`allman login --proxy <host:port>` (remove it with `--no-proxy`)."
  );
}

/**
 * A proxied request got an HTTP status that came from the proxy's CONNECT
 * handling rather than from LinkedIn. 407 is unambiguous. Returns null for
 * anything that should be treated as a normal LinkedIn response.
 */
export function proxyStatusFailure(proxy: ProxyConfig, status: number): ProxyError | null {
  if (status === 407) {
    return new ProxyError(
      `The account proxy ${describeProxy(proxy)} rejected the credentials (HTTP 407). ` +
        "Not retried over a direct connection. Update them with `allman login --proxy <host:port:user:pass>`."
    );
  }
  return null;
}
