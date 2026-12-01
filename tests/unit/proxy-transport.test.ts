/**
 * Per-account proxy coverage (issue #58).
 *
 * Every network path that carries an account's cookies must go through that
 * account's proxy, and must FAIL — naming the proxy — when the proxy is
 * unavailable, never fall back to a direct connection.
 *
 * Runs against a local mock proxy (tests/support/proxy-harness.ts): no network,
 * no live account. The scenarios run twice — here on Node, and again in a Bun
 * subprocess, because the shipped binary runs on Bun and that is where a proxy
 * agent was once silently ignored.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, test, vi } from "vitest";
import {
  checkNoProxyRefused,
  checkProxied,
  checkProxyDown,
  PROXY_PATHS,
  type ProxyRig,
  proxiedClient,
  runPath,
  startProxyRig,
} from "../support/proxy-harness.js";

const root = resolve(import.meta.dirname, "../..");

describe("per-account proxy: proxy reachable", () => {
  let rig: ProxyRig;
  beforeAll(async () => {
    rig = await startProxyRig();
  });
  afterAll(() => rig.close());

  it.each(
    PROXY_PATHS.map((p) => [p.name, p] as const)
  )("%s goes through the proxy", async (_n, path) => {
    expect(checkProxied(await runPath(path, rig))).toEqual([]);
  });
});

describe("per-account proxy: proxy unavailable", () => {
  let rig: ProxyRig;
  beforeAll(async () => {
    rig = await startProxyRig();
    await rig.stopProxy();
  });
  afterAll(() => rig.close());

  it.each(
    PROXY_PATHS.map((p) => [p.name, p] as const)
  )("%s fails clearly and does not connect directly", async (_n, path) => {
    expect(checkProxyDown(await runPath(path, rig), rig.proxyPort)).toEqual([]);
  });

  it("the API client reports PROXY_ERROR", async () => {
    const client = proxiedClient(rig);
    await expect(
      client.request({ method: "GET", url: `${rig.targetOrigin}/x`, timeout: 5000 })
    ).rejects.toMatchObject({ name: "LinkedInError", code: "PROXY_ERROR" });
    expect(rig.directHits()).toBe(0);
  });
});

describe("per-account proxy: the proxy refuses the tunnel", () => {
  let rig: ProxyRig;
  beforeAll(async () => {
    rig = await startProxyRig();
  });
  afterAll(() => rig.close());

  // Each of these, read as LinkedIn's answer, sends the user after the wrong
  // problem ("session expired — run allman login", "LinkedIn rate limit hit").
  it.each([
    [401, /refused to connect/],
    [403, /refused to connect/],
    [429, /refused to connect/],
    [502, /refused to connect/],
    [407, /rejected the credentials/],
  ])("CONNECT answered with %i is reported as the proxy's refusal, not LinkedIn's", async (status, message) => {
    rig.reset();
    rig.setConnect(status);
    const err = await proxiedClient(rig)
      .request({ method: "GET", url: `${rig.targetOrigin}/voyager/api/me`, timeout: 5000 })
      .then(
        () => null,
        (e: Error & { code?: string }) => e
      );

    expect(err).toMatchObject({ name: "LinkedInError", code: "PROXY_ERROR" });
    expect(err?.message).toMatch(message);
    expect(err?.message).toContain(`127.0.0.1:${rig.proxyPort}`);
    expect(err?.message).not.toMatch(/session expired|rate limit/i);
    expect(rig.directHits()).toBe(0);
  });

  it("a status the proxy tunnels fine is left as LinkedIn's", async () => {
    const { proxyStatusFailure } = await import("@/linkedin/api/proxy.js");
    const proxy = { host: "proxy.example", port: 8080 };
    const tunnels = async () => 200;
    expect(await proxyStatusFailure(proxy, 401, "https://www.linkedin.com/x", tunnels)).toBeNull();
    // could not ask the proxy → don't guess
    expect(
      await proxyStatusFailure(proxy, 403, "https://www.linkedin.com/x", async () => null)
    ).toBeNull();
  });

  it("success and 304 never trigger a probe", async () => {
    const { proxyStatusFailure } = await import("@/linkedin/api/proxy.js");
    const probe = vi.fn();
    const proxy = { host: "proxy.example", port: 8080 };
    expect(await proxyStatusFailure(proxy, 200, "https://www.linkedin.com/x", probe)).toBeNull();
    expect(await proxyStatusFailure(proxy, 304, "https://www.linkedin.com/x", probe)).toBeNull();
    expect(probe).not.toHaveBeenCalled();
  });
});

describe("per-account proxy: NO_PROXY cannot exempt LinkedIn", () => {
  let rig: ProxyRig;
  beforeAll(async () => {
    rig = await startProxyRig();
  });
  afterAll(() => rig.close());
  afterEach(() => {
    delete process.env.NO_PROXY;
    delete process.env.no_proxy;
  });

  it.each(
    PROXY_PATHS.map((p) => [p.name, p] as const)
  )("%s refuses to send when NO_PROXY covers the target", async (_n, path) => {
    process.env.NO_PROXY = "localhost,127.0.0.1";
    expect(checkNoProxyRefused(await runPath(path, rig))).toEqual([]);
  });

  it("matches the ways NO_PROXY can name linkedin.com, and nothing else", async () => {
    const { noProxyMatch } = await import("@/linkedin/api/proxy.js");
    const host = "www.linkedin.com";
    for (const value of [
      "*",
      "linkedin.com",
      ".linkedin.com",
      "*.linkedin.com",
      "www.linkedin.com:443",
      "a.example, LinkedIn.com",
    ]) {
      expect(noProxyMatch(host, { NO_PROXY: value }), value).not.toBeNull();
    }
    expect(noProxyMatch(host, { no_proxy: ".linkedin.com" })).not.toBeNull();
    for (const value of [
      "",
      "localhost,127.0.0.1",
      "notlinkedin.com",
      "linkedin.com.example",
      "10.0.0.0/8",
      ".internal",
    ]) {
      expect(noProxyMatch(host, { NO_PROXY: value }), value).toBeNull();
    }
    expect(noProxyMatch("10.1.2.3", { NO_PROXY: "10.0.0.0/8" })).not.toBeNull();
    // IPv6 literals: bare, bracketed, bracketed with a port
    for (const value of ["::1", "[::1]", "[::1]:8443"]) {
      expect(noProxyMatch("[::1]", { NO_PROXY: value }), value).not.toBeNull();
    }
    expect(noProxyMatch("[::1]", { NO_PROXY: "[::2]" })).toBeNull();
  });

  it("an account without a proxy is unaffected by NO_PROXY", async () => {
    const { proxyTransport } = await import("@/linkedin/api/proxy.js");
    process.env.NO_PROXY = "*";
    expect(proxyTransport(undefined, "https://www.linkedin.com/x")).toEqual({});
  });
});

/** A throwaway self-signed certificate for localhost, or null without openssl. */
function selfSignedCert(): { dir: string; keyPath: string; certPath: string } | null {
  const dir = mkdtempSync(join(tmpdir(), "allman-proxy-tls-"));
  const keyPath = join(dir, "key.pem");
  const certPath = join(dir, "cert.pem");
  const made = spawnSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-days",
      "2",
      "-subj",
      "/CN=localhost",
      "-addext",
      "subjectAltName=DNS:localhost,IP:127.0.0.1",
      "-keyout",
      keyPath,
      "-out",
      certPath,
    ],
    { encoding: "utf8" }
  );
  return made.status === 0 ? { dir, keyPath, certPath } : null;
}

const tlsMaterial = selfSignedCert();

// File-level: the Bun tunnel test further down needs the certificate too.
afterAll(() => {
  if (tlsMaterial) rmSync(tlsMaterial.dir, { recursive: true, force: true });
});

describe("per-account proxy: TLS through the tunnel", () => {
  test.runIf(tlsMaterial !== null)(
    "an untrusted certificate behind the proxy is rejected — the session is never sent",
    async () => {
      const tls = tlsMaterial as NonNullable<typeof tlsMaterial>;
      const rig = await startProxyRig({
        key: readFileSync(tls.keyPath, "utf8"),
        cert: readFileSync(tls.certPath, "utf8"),
      });
      rig.setConnect("tunnel");
      try {
        const err = await proxiedClient(rig)
          .request({ method: "GET", url: `${rig.targetOrigin}/voyager/api/me`, timeout: 5000 })
          .then(
            () => null,
            (e: Error) => e
          );
        expect(err?.message).toMatch(/self.signed|certificate/i);
        expect(rig.connects).toHaveLength(1); // the tunnel was opened…
        expect(rig.tunnelled).toEqual([]); // …but no request (or cookie) crossed it
        expect(rig.directHits()).toBe(0);
      } finally {
        await rig.close();
      }
    }
  );
});

const bun = spawnSync("bun", ["--version"], { encoding: "utf8" });

describe("per-account proxy on Bun (the shipped runtime)", () => {
  // A developer's NO_PROXY must not leak into the default / tunnel runs.
  const { NO_PROXY: _a, no_proxy: _b, ...cleanEnv } = process.env;
  const smoke = (env: Record<string, string>) =>
    spawnSync("bun", ["scripts/proxy-smoke.ts"], {
      cwd: root,
      encoding: "utf8",
      env: { ...cleanEnv, ...env },
    });

  test.runIf(bun.status === 0)(
    "all paths use the proxy and none falls back when it is down",
    () => {
      const run = smoke({});
      expect(`${run.stdout}${run.stderr}`).toContain("proxy smoke ok on bun");
      expect(run.status).toBe(0);
    },
    60_000
  );

  // Bun applies NO_PROXY itself and snapshots it at startup, so this can only
  // be exercised in a process that inherits it.
  test.runIf(bun.status === 0).each(["*", "127.0.0.1", ".linkedin.com,localhost,127.0.0.1"])(
    "with NO_PROXY=%s every path refuses to send rather than bypass the proxy",
    (value) => {
      const run = smoke({ ALLMAN_SMOKE_MODE: "no-proxy-env", NO_PROXY: value });
      expect(`${run.stdout}${run.stderr}`).toContain("proxy smoke ok on bun");
      expect(run.status).toBe(0);
    },
    60_000
  );

  test.runIf(bun.status === 0 && tlsMaterial !== null)(
    "a request and its session cookie are delivered through a verified TLS tunnel",
    () => {
      const tls = tlsMaterial as NonNullable<typeof tlsMaterial>;
      const run = smoke({
        ALLMAN_SMOKE_MODE: "tunnel",
        ALLMAN_SMOKE_TLS_KEY: tls.keyPath,
        ALLMAN_SMOKE_TLS_CERT: tls.certPath,
        NODE_EXTRA_CA_CERTS: tls.certPath,
      });
      expect(`${run.stdout}${run.stderr}`).toContain("proxy smoke ok on bun");
      expect(run.status).toBe(0);
    },
    60_000
  );
});

/**
 * Structural guard: a new raw axios call or browser launch that forgets the
 * account's network path would reintroduce the leak without failing any of the
 * behavioural tests above (they only know today's paths).
 */
describe("per-account proxy: no unproxied call sites", () => {
  const files = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const full = join(dir, name);
      return statSync(full).isDirectory() ? files(full) : full.endsWith(".ts") ? [full] : [];
    });
  const sources = files(join(root, "src")).map((file) => ({
    file: file.slice(root.length + 1),
    text: readFileSync(file, "utf8"),
  }));
  const count = (text: string, rx: RegExp) => (text.match(rx) ?? []).length;

  it("every raw axios call spreads transportConfig()", () => {
    const offenders = sources
      .filter((s) => /from "axios"/.test(s.text))
      .filter(
        (s) =>
          // `\s*` matters: prettier-style `await axios\n  .post(` is one call too
          count(s.text, /\baxios\s*(\.\s*(get|post|put|patch|delete|request|head))?\s*\(/g) >
          count(s.text, /\.\.\.[\w.]*(transportConfig|requestTransport)\(/g)
      )
      .map((s) => s.file);
    expect(offenders).toEqual([]);
  });

  it("the axios call counter sees multi-line calls (so the guard above is not vacuous)", () => {
    const sse = sources.find((s) => s.file === "src/linkedin/realtime/sse-client.ts");
    expect(
      count(sse?.text ?? "", /\baxios\s*(\.\s*(get|post|put|patch|delete|request|head))?\s*\(/g)
    ).toBe(2);
  });

  it("no network call uses global fetch (it cannot carry the account proxy on Node)", () => {
    // cdp-login.ts asks a remote browser's own debugging endpoint for its
    // WebSocket URL — not LinkedIn, and no account cookies.
    const allowed = ["src/linkedin/auth/cdp-login.ts"];
    const offenders = sources
      .filter((s) => !allowed.includes(s.file))
      .filter((s) => /(^|[^.\w])fetch\(/m.test(s.text))
      .map((s) => s.file);
    expect(offenders).toEqual([]);
  });

  it("every Playwright launch passes the account proxy", () => {
    const offenders = sources
      .filter((s) => /chromium\.launch\(/.test(s.text))
      .filter(
        (s) =>
          count(s.text, /chromium\.launch\(/g) >
          count(s.text, /\.\.\.\(proxy \? \{ proxy \} : \{\}\)/g)
      )
      .map((s) => s.file);
    expect(offenders).toEqual([]);
  });
});
