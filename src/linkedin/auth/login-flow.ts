/**
 * Login flows.
 *
 * `allman login` needs exactly one thing from a login: a LinkedIn cookie jar
 * (plus, optionally, who it belongs to — the API can answer that afterwards).
 * How the cookies were obtained is not the CLI's business, so the command
 * talks to this interface and never to a browser:
 *
 *   local    launch headed Chromium here, through the account proxy  (default)
 *   remote   attach over CDP to a browser running anywhere (no        --cdp-url
 *            Playwright, nothing installed or launched locally)
 *   cookies  import cookies produced by any other login flow          --cookies
 *
 * Adding a flow = returning another `LoginFlow` from `selectLoginFlow`.
 */

import { readFile } from "node:fs/promises";
import type { ProxyConfig } from "../../store/types.js";
import type { AuthResult } from "./playwright-auth.js";

export type LoginFlowName = "local" | "remote" | "cookies";

export interface LoginFlow {
  name: LoginFlowName;
  /**
   * Whether this flow's own traffic goes through the account proxy.
   * `local` does; `remote` uses its provider's network; `cookies` makes none.
   */
  usesAccountProxy: boolean;
  run(): Promise<AuthResult>;
}

export interface LoginFlowOptions {
  /** `--cookies <file>` (or `-` for stdin). */
  cookies?: string;
  /** `--cdp-url <url>` / ALLMAN_CDP_URL. */
  cdpUrl?: string;
  /** Effective account proxy (new `--proxy`, else the saved one). */
  proxy?: ProxyConfig;
  existingCookieJar?: object | null;
  salesnav?: boolean;
  /** Injected for tests. */
  readStdin?: () => Promise<string>;
}

export function selectLoginFlow(options: LoginFlowOptions): LoginFlow {
  const cdpUrl = options.cdpUrl ?? (process.env.ALLMAN_CDP_URL || undefined);

  if (options.cookies && options.cdpUrl) {
    throw new Error("Use either --cookies or --cdp-url, not both.");
  }

  if (options.cookies) {
    const source = options.cookies;
    return {
      name: "cookies",
      usesAccountProxy: false,
      run: async () => {
        const { importCookies } = await import("./cookie-import.js");
        const text =
          source === "-"
            ? await (options.readStdin ?? readStdin)()
            : await readFile(source, "utf8").catch((err: Error) => {
                throw new Error(`Could not read cookie file "${source}": ${err.message}`);
              });
        return importCookies(text);
      },
    };
  }

  if (cdpUrl) {
    if (!/^(wss?|https?):\/\//i.test(cdpUrl)) {
      throw new Error("--cdp-url must be a ws://, wss://, http:// or https:// CDP endpoint.");
    }
    return {
      name: "remote",
      usesAccountProxy: false,
      run: async () => {
        const { runCdpLogin } = await import("./cdp-login.js");
        return runCdpLogin({
          cdpUrl,
          proxy: options.proxy,
          existingCookieJar: options.existingCookieJar,
          salesnav: options.salesnav,
        });
      },
    };
  }

  return {
    name: "local",
    usesAccountProxy: true,
    run: async () => {
      const { runLogin } = await import("./playwright-auth.js");
      return runLogin({
        proxy: options.proxy,
        existingCookieJar: options.existingCookieJar,
        salesnav: options.salesnav,
      });
    },
  };
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk as Buffer));
  return Buffer.concat(chunks).toString("utf8");
}
