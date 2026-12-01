/**
 * Mock-proxy harness for the per-account proxy regression suite.
 *
 * No vitest imports — the same scenarios run in-process under vitest (Node)
 * and standalone under Bun (`bun scripts/proxy-smoke.ts`), because the CLI
 * ships on Bun and the two runtimes treat proxy agents differently: the bug
 * this guards against (a proxied request silently connecting directly) only
 * ever happened on Bun.
 *
 * Nothing here touches LinkedIn. A local HTTP server plays the proxy and
 * records CONNECT requests; a local TCP listener plays "the direct route" and
 * records any connection that bypassed the proxy. No live account is needed.
 */

import http from "node:http";
import net from "node:net";
import { buildApiClient, type LinkedInApiClient } from "../../src/linkedin/api/client.js";
import { downloadMedia } from "../../src/linkedin/api/endpoints/media.js";
import { uploadBytes } from "../../src/linkedin/api/endpoints/media-upload.js";
import { SseClient } from "../../src/linkedin/realtime/sse-client.js";
import type { AccountRecord } from "../../src/store/types.js";

export interface ProxyRig {
  proxyPort: number;
  /** `https://127.0.0.1:<port>` — a target that records any direct connection. */
  targetOrigin: string;
  targetHostPort: string;
  /** CONNECT requests the proxy received: target + Proxy-Authorization. */
  connects: Array<{ target: string; auth: string | null }>;
  /** Connections that reached the target WITHOUT going through the proxy. */
  directHits: () => number;
  reset: () => void;
  stopProxy: () => Promise<void>;
  close: () => Promise<void>;
}

export async function startProxyRig(): Promise<ProxyRig> {
  let direct = 0;
  const connects: ProxyRig["connects"] = [];

  const target = net.createServer((socket) => {
    direct += 1;
    socket.destroy();
  });
  await new Promise<void>((r) => target.listen(0, "127.0.0.1", r));

  const proxy = http.createServer((_req, res) => {
    res.statusCode = 400;
    res.end();
  });
  proxy.on("connect", (req, socket) => {
    connects.push({
      target: req.url ?? "",
      auth: (req.headers["proxy-authorization"] as string | undefined) ?? null,
    });
    // Refuse the tunnel: the request provably went to the proxy, and nothing
    // is forwarded anywhere.
    socket.end("HTTP/1.1 502 Bad Gateway\r\ncontent-length: 0\r\n\r\n");
  });
  await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", r));

  const targetPort = (target.address() as net.AddressInfo).port;
  let proxyOpen = true;
  const stopProxy = async () => {
    if (!proxyOpen) return;
    proxyOpen = false;
    proxy.closeAllConnections?.();
    await new Promise<void>((r) => proxy.close(() => r()));
  };

  return {
    proxyPort: (proxy.address() as net.AddressInfo).port,
    targetOrigin: `https://127.0.0.1:${targetPort}`,
    targetHostPort: `127.0.0.1:${targetPort}`,
    connects,
    directHits: () => direct,
    reset: () => {
      direct = 0;
      connects.length = 0;
    },
    stopProxy,
    close: async () => {
      await stopProxy();
      await new Promise<void>((r) => target.close(() => r()));
    },
  };
}

const ACCOUNT: AccountRecord = {
  urn: "urn:li:fsd_profile:ACoSYNTH0000000000000000000000000PROXY",
  profileSlug: "synthetic-proxy",
  name: "Synthetic Proxy",
  headline: null,
  profileUrl: null,
  imageUrl: null,
  userType: null,
  networkSize: null,
  status: "authenticated",
  cookieJar: null,
  cookiesUpdatedAt: null,
  lastSyncAt: null,
} as unknown as AccountRecord;

export const PROXY_USER = "synthetic-user";
export const PROXY_PASS = "p:ss/w@rd"; // colon, slash and @ must survive encoding

export function proxiedClient(rig: ProxyRig): LinkedInApiClient {
  return buildApiClient(ACCOUNT, async () => {}, {
    host: "127.0.0.1",
    port: rig.proxyPort,
    username: PROXY_USER,
    password: PROXY_PASS,
  });
}

/** Every network path that carries an account's cookies via axios. */
export const PROXY_PATHS: Array<{
  name: string;
  /** Where the proxy should be asked to CONNECT. */
  target: (rig: ProxyRig) => string;
  run: (client: LinkedInApiClient, rig: ProxyRig) => Promise<unknown>;
}> = [
  {
    name: "api request (sync, send, read, search, …)",
    target: (rig) => rig.targetHostPort,
    run: (client, rig) =>
      client.request({ method: "GET", url: `${rig.targetOrigin}/voyager/api/me`, timeout: 5000 }),
  },
  {
    name: "media download",
    target: (rig) => rig.targetHostPort,
    run: (client, rig) => downloadMedia(client, `${rig.targetOrigin}/dms/prv/synthetic`),
  },
  {
    name: "attachment upload",
    target: (rig) => rig.targetHostPort,
    run: (client, rig) =>
      uploadBytes(
        client,
        { singleUploadUrl: `${rig.targetOrigin}/upload`, singleUploadHeaders: {} } as never,
        Buffer.from("synthetic"),
        "text/plain"
      ),
  },
  {
    name: "listen event stream",
    target: (rig) => rig.targetHostPort,
    run: async (client, rig) => {
      const sse = new SseClient(client, "ACoSYNTH", {
        maxReconnectAttempts: 1,
        origin: rig.targetOrigin,
      });
      for await (const event of sse.connect()) {
        const error = (event.raw as { error?: string } | undefined)?.error;
        if (error) throw new Error(error);
      }
    },
  },
  {
    name: "listen heartbeat",
    target: (rig) => rig.targetHostPort,
    run: (client, rig) => {
      const sse = new SseClient(client, "ACoSYNTH", { origin: rig.targetOrigin });
      return (
        sse as unknown as { sendHeartbeat: (id: string, first: boolean) => Promise<void> }
      ).sendHeartbeat("synthetic-connection", true);
    },
  },
];

export interface PathOutcome {
  name: string;
  expectedTarget: string;
  connects: ProxyRig["connects"];
  directHits: number;
  error: string | null;
}

/** Run one path and report what the proxy and the direct route each saw. */
export async function runPath(
  path: (typeof PROXY_PATHS)[number],
  rig: ProxyRig
): Promise<PathOutcome> {
  rig.reset();
  let error: string | null = null;
  try {
    await path.run(proxiedClient(rig), rig);
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
  }
  // Give a stray direct connection a moment to land before counting.
  await new Promise((r) => setTimeout(r, 50));
  return {
    name: path.name,
    expectedTarget: path.target(rig),
    connects: [...rig.connects],
    directHits: rig.directHits(),
    error,
  };
}

export const EXPECTED_AUTH = `Basic ${Buffer.from(`${PROXY_USER}:${PROXY_PASS}`).toString("base64")}`;

/** Problems with an outcome while the proxy is UP (empty = pass). */
export function checkProxied(o: PathOutcome): string[] {
  const problems: string[] = [];
  if (o.directHits > 0) problems.push(`${o.directHits} direct connection(s) bypassed the proxy`);
  if (o.connects.length === 0) problems.push("the proxy never received a CONNECT");
  for (const c of o.connects) {
    if (c.target !== o.expectedTarget)
      problems.push(`CONNECT to ${c.target}, expected ${o.expectedTarget}`);
    if (c.auth !== EXPECTED_AUTH) problems.push(`wrong Proxy-Authorization: ${c.auth}`);
  }
  return problems;
}

/** Problems with an outcome while the proxy is DOWN (empty = pass). */
export function checkProxyDown(o: PathOutcome, proxyPort: number): string[] {
  const problems: string[] = [];
  if (o.directHits > 0)
    problems.push(`${o.directHits} direct connection(s) made after the proxy failed`);
  if (!o.error) problems.push("no error was raised");
  else {
    if (!o.error.includes(`127.0.0.1:${proxyPort}`))
      problems.push(`error does not name the proxy: ${o.error}`);
    if (!o.error.includes("Not retried over a direct connection"))
      problems.push(`error does not say there was no direct fallback: ${o.error}`);
    if (o.error.includes(PROXY_PASS) || o.error.includes(encodeURIComponent(PROXY_PASS)))
      problems.push("error leaks the proxy password");
  }
  return problems;
}
