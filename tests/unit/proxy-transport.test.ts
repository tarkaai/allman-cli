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
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it, test } from "vitest";
import {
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

describe("per-account proxy: rejected credentials", () => {
  it("HTTP 407 from the proxy is reported as a proxy error, not a LinkedIn one", async () => {
    const { proxyStatusFailure } = await import("@/linkedin/api/proxy.js");
    const err = proxyStatusFailure({ host: "proxy.example", port: 8080 }, 407);
    expect(err?.message).toContain("proxy.example:8080");
    expect(err?.message).toContain("407");
    expect(proxyStatusFailure({ host: "proxy.example", port: 8080 }, 403)).toBeNull();
  });
});

describe("per-account proxy: an account without a proxy", () => {
  it("adds nothing to the request config", async () => {
    const { proxyTransport } = await import("@/linkedin/api/proxy.js");
    expect(proxyTransport(undefined)).toEqual({});
  });
});

const bun = spawnSync("bun", ["--version"], { encoding: "utf8" });

describe("per-account proxy on Bun (the shipped runtime)", () => {
  test.runIf(bun.status === 0)(
    "all paths use the proxy and none falls back when it is down",
    () => {
      const run = spawnSync("bun", ["scripts/proxy-smoke.ts"], { cwd: root, encoding: "utf8" });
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
          count(s.text, /\baxios(\.(get|post|put|patch|delete|request))?\(/g) >
          count(s.text, /\.\.\.[\w.]*transportConfig\(\)/g)
      )
      .map((s) => s.file);
    expect(offenders).toEqual([]);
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
