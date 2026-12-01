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

import {
  checkProxied,
  checkProxyDown,
  PROXY_PATHS,
  runPath,
  startProxyRig,
} from "../tests/support/proxy-harness.ts";

const rig = await startProxyRig();
const failures: string[] = [];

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

const runtime = typeof Bun !== "undefined" ? `bun ${Bun.version}` : `node ${process.version}`;
if (failures.length > 0) {
  console.error(`proxy smoke FAILED on ${runtime}:\n  ${failures.join("\n  ")}`);
  process.exit(1);
}
console.log(`proxy smoke ok on ${runtime}: ${PROXY_PATHS.length} paths, proxy up + down`);
process.exit(0);
