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

import { connect } from "node:net";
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
    if ((url.pathname && url.pathname !== "/") || url.search || url.hash) {
      throw new Error(`Invalid proxy URL: a path or query is not supported. ${PROXY_FORMAT_HELP}`);
    }
    // `new URL` drops an explicit default port ("http://host:80" → port ""),
    // so an http proxy URL without a visible port means 80.
    const explicitPort = /:(\d+)\/?$/.exec(raw)?.[1];
    if (!url.port && !explicitPort) {
      throw new Error(`Invalid proxy: missing port. ${PROXY_FORMAT_HELP}`);
    }
    let username: string | undefined;
    let password: string | undefined;
    try {
      username = url.username ? decodeURIComponent(url.username) : undefined;
      password = url.password ? decodeURIComponent(url.password) : undefined;
    } catch {
      throw new Error("Invalid proxy URL: credentials are not valid percent-encoding.");
    }
    return build(
      url.hostname.replace(/^\[|\]$/g, ""),
      url.port || explicitPort || "",
      username,
      password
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
 * it. Call sites use `LinkedInApiClient.transportConfig(url)`, which wraps this.
 *
 * Throws ProxyError instead of returning a config if the environment would
 * make the runtime bypass the proxy for `requestUrl`.
 */
export function proxyTransport(
  proxy: ProxyConfig | undefined,
  requestUrl: string
): Pick<AxiosRequestConfig, "httpsAgent" | "httpAgent" | "proxy"> {
  if (!proxy) return {};
  assertNotBypassed(proxy, requestUrl);
  const agent = new HttpsProxyAgent(proxyUrl(proxy));
  return { httpsAgent: agent, httpAgent: agent, proxy: false };
}

/**
 * Would the environment's NO_PROXY exempt `host` from proxying?
 *
 * Bun applies NO_PROXY / no_proxy to the target host inside its own HTTP layer
 * — even when the request carries an explicit proxy agent, or its native
 * fetch is given a proxy option — and it snapshots the variable at startup, so it
 * cannot be cleared from inside the process. `NO_PROXY=*` (or `.linkedin.com`)
 * therefore sent a proxied account's cookies straight from the machine's IP
 * with nothing to show for it. We can't stop Bun doing that, so we refuse to
 * make the request at all (see `assertNotBypassed`).
 *
 * Returns the matching entry, or null. Deliberately errs towards "matches".
 */
export function noProxyMatch(
  host: string,
  env: Record<string, string | undefined> = process.env
): string | null {
  const target = host.replace(/^\[|\]$/g, "").toLowerCase();
  const isIp = /^[\d.]+$/.test(target) || target.includes(":");
  for (const raw of `${env.NO_PROXY ?? ""},${env.no_proxy ?? ""}`.split(",")) {
    const entry = raw.trim().toLowerCase();
    if (!entry) continue;
    if (entry === "*") return raw.trim();
    // CIDR / IP entries can only concern IP-literal targets; treat as a match there.
    if (entry.includes("/")) {
      if (isIp) return raw.trim();
      continue;
    }
    let name = entry.replace(/^\*?\./, "");
    if (name.startsWith("[")) {
      // [ipv6] or [ipv6]:port
      name = name.slice(1, name.indexOf("]") > 0 ? name.indexOf("]") : undefined);
    } else if (name.split(":").length === 2) {
      // host:port (more than one colon is a bare IPv6 address — leave it)
      name = name.replace(/:\d+$/, "");
    }
    if (!name) continue;
    if (target === name || target.endsWith(`.${name}`)) return raw.trim();
  }
  return null;
}

/**
 * Refuse a proxied request that the environment would route around the proxy.
 * Fails closed on every runtime, so behaviour does not depend on whether the
 * runtime happens to honour NO_PROXY.
 */
export function assertNotBypassed(
  proxy: ProxyConfig,
  requestUrl: string,
  env: Record<string, string | undefined> = process.env
): void {
  let host = "www.linkedin.com";
  try {
    host = new URL(requestUrl).hostname;
  } catch {
    // relative URL — LinkedIn default
  }
  const entry = noProxyMatch(host, env);
  if (entry) {
    throw new ProxyError(
      `The NO_PROXY environment variable ("${entry}") exempts ${host} from proxying, which would send ` +
        `this account's traffic around its proxy ${describeProxy(proxy)}. Request not sent. ` +
        "Unset NO_PROXY / no_proxy (or remove that entry) and try again."
    );
  }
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
 * Ask the proxy directly whether it will open a tunnel to `host:port`, and
 * return the HTTP status of its CONNECT reply (null if it could not be asked).
 *
 * Why: when a proxy refuses a tunnel (403 "destination blocked", 429 quota,
 * 502 upstream down, 407 bad credentials) the HTTP client hands that status
 * back as if it were the response. Read naively it becomes "LinkedIn session
 * expired — run allman login" or "LinkedIn rate limit hit", sending the user
 * after the wrong problem. Nothing in the response itself says who answered,
 * so on an error status we ask the proxy the same question again over a plain
 * socket: a non-2xx reply means the proxy is the one refusing.
 *
 * Only ever called on an error path. It opens (and immediately closes) at
 * most one tunnel and sends nothing through it.
 */
export function probeProxyConnect(
  proxy: ProxyConfig,
  host: string,
  port: number,
  timeoutMs = 3000
): Promise<number | null> {
  return new Promise((resolve) => {
    let settled = false;
    let buffer = "";
    const socket = connect({ host: proxy.host, port: proxy.port });
    const finish = (status: number | null) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(status);
    };
    socket.setTimeout(timeoutMs, () => finish(null));
    socket.on("error", () => finish(null));
    socket.on("close", () => finish(null));
    socket.on("connect", () => {
      const target = `${host.includes(":") ? `[${host}]` : host}:${port}`;
      const auth =
        proxy.username && proxy.password
          ? `Proxy-Authorization: Basic ${Buffer.from(`${proxy.username}:${proxy.password}`).toString("base64")}\r\n`
          : "";
      socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n${auth}\r\n`);
    });
    socket.on("data", (chunk) => {
      buffer += chunk.toString("latin1");
      const match = /^HTTP\/\d\.\d (\d{3})/.exec(buffer);
      if (match) finish(Number.parseInt(match[1] as string, 10));
      else if (buffer.length > 64) finish(null);
    });
  });
}

/**
 * Decide whether an error status on a proxied request came from the proxy
 * rather than from LinkedIn. Returns the error to throw, or null when the
 * proxy is tunnelling fine and the status is genuinely LinkedIn's.
 */
export async function proxyStatusFailure(
  proxy: ProxyConfig,
  status: number,
  requestUrl: string,
  probe: typeof probeProxyConnect = probeProxyConnect
): Promise<ProxyError | null> {
  if (status < 300 || status === 304) return null;
  let host = "www.linkedin.com";
  let port = 443;
  try {
    const url = new URL(requestUrl);
    host = url.hostname.replace(/^\[|\]$/g, "");
    port = url.port ? Number.parseInt(url.port, 10) : url.protocol === "http:" ? 80 : 443;
  } catch {
    // relative URL — LinkedIn default
  }
  const proxyStatus = status === 407 ? 407 : await probe(proxy, host, port);
  if (proxyStatus === null || (proxyStatus >= 200 && proxyStatus < 300)) return null;
  if (proxyStatus === 407) {
    return new ProxyError(
      `The account proxy ${describeProxy(proxy)} rejected the credentials (HTTP 407). ` +
        "Not retried over a direct connection. Update them with `allman login --proxy <host:port:user:pass>`."
    );
  }
  return new ProxyError(
    `The account proxy ${describeProxy(proxy)} refused to connect to ${host} (HTTP ${proxyStatus}) — ` +
      "this response most likely came from the proxy, not from LinkedIn, so check the proxy before re-logging in. " +
      "Not retried over a direct connection. Check the proxy's allow-list, quota and status."
  );
}
