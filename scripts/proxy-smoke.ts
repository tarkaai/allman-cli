/**
 * Per-account proxy smoke test on the runtime the CLI actually ships on.
 *
 *   bun scripts/proxy-smoke.ts
 *
 * vitest runs on Node; the compiled binary runs on Bun, and Bun handles proxy
 * agents differently (it ignored the old `tunnel` agent and connected
 * directly). This runs the exact scenarios from tests/unit/proxy-transport.test.ts
 * against a local mock proxy under Bun. No network, no account.
 */

import { readFileSync } from "node:fs";
import {
  checkNoProxyRefused,
  checkProxied,
  checkProxyDown,
  PROXY_PATHS,
  proxiedClient,
  runPath,
  startProxyRig,
} from "../tests/support/proxy-harness.ts";

const runtime = typeof Bun !== "undefined" ? `bun ${Bun.version}` : `node ${process.version}`;
const failures: string[] = [];
const finish = (what: string): never => {
  if (failures.length > 0) {
    console.error(`proxy smoke FAILED on ${runtime}:\n  ${failures.join("\n  ")}`);
    process.exit(1);
  }
  console.log(`proxy smoke ok on ${runtime}: ${what}`);
  process.exit(0);
};

// Mode 1 — NO_PROXY in the environment. This runtime would bypass the proxy
// for the target and cannot be told not to, so every path must refuse to send.
// (Read before startProxyRig, which clears it from process.env for the checks.)
const inheritedNoProxy = process.env.NO_PROXY ?? process.env.no_proxy;
if (process.env.ALLMAN_SMOKE_MODE === "no-proxy-env") {
  if (!inheritedNoProxy) throw new Error("no-proxy-env mode needs NO_PROXY set");
  const rig = await startProxyRig();
  process.env.NO_PROXY = inheritedNoProxy; // what the client's check must see
  for (const path of PROXY_PATHS) {
    for (const p of checkNoProxyRefused(await runPath(path, rig))) {
      failures.push(`[NO_PROXY=${inheritedNoProxy}] ${path.name}: ${p}`);
    }
  }
  await rig.close();
  finish(`${PROXY_PATHS.length} paths refuse to send when NO_PROXY would bypass the proxy`);
}

// Mode 2 — a real tunnel to a TLS target whose CA this process trusts
// (NODE_EXTRA_CA_CERTS): the request and its cookies arrive, only via the proxy.
if (process.env.ALLMAN_SMOKE_MODE === "tunnel") {
  const rig = await startProxyRig({
    key: readFileSync(process.env.ALLMAN_SMOKE_TLS_KEY as string, "utf8"),
    cert: readFileSync(process.env.ALLMAN_SMOKE_TLS_CERT as string, "utf8"),
  });
  rig.setConnect("tunnel");
  const url = `https://localhost:${rig.targetHostPort.split(":")[1]}/voyager/api/me`;
  try {
    const body = await proxiedClient(rig).request<{ ok?: boolean }>({ method: "GET", url });
    if (body?.ok !== true) failures.push(`unexpected body ${JSON.stringify(body)}`);
  } catch (err) {
    failures.push(`request through the tunnel failed: ${(err as Error).message}`);
  }
  if (rig.directHits() > 0) failures.push(`${rig.directHits()} direct connection(s)`);
  if (rig.connects.length !== 1) failures.push(`expected 1 CONNECT, saw ${rig.connects.length}`);
  if (!rig.tunnelled[0]?.cookie?.includes("li_at=SYNTH-SESSION")) {
    failures.push(`session cookie did not arrive through the tunnel: ${rig.tunnelled[0]?.cookie}`);
  }
  await rig.close();
  finish("request and session cookie delivered through a verified TLS tunnel");
}

// Default mode — every path, proxy up (refusing) then down.
const rig = await startProxyRig();

for (const path of PROXY_PATHS) {
  const problems = checkProxied(await runPath(path, rig));
  for (const p of problems) failures.push(`[proxy up] ${path.name}: ${p}`);
}
await rig.stopProxy();
for (const path of PROXY_PATHS) {
  const problems = checkProxyDown(await runPath(path, rig), rig.proxyPort);
  for (const p of problems) failures.push(`[proxy down] ${path.name}: ${p}`);
}
await rig.close();
finish(`${PROXY_PATHS.length} paths, proxy up + down`);
