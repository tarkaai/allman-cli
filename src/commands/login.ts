import { buildApiClient } from "../linkedin/api/client.js";
import { loadCookieJar } from "../linkedin/api/cookies.js";
import { getMyProfile, getProfileUrnBySlug } from "../linkedin/api/endpoints/profiles.js";
import { describeProxy, parseProxySpec } from "../linkedin/api/proxy.js";
import { loadSession } from "../linkedin/api/session.js";
import { type LoginFlow, selectLoginFlow } from "../linkedin/auth/login-flow.js";
import type { AuthResult } from "../linkedin/auth/playwright-auth.js";
import { resolveStorePath, Store } from "../store/index.js";
import type { ProxyConfig } from "../store/types.js";
import * as output from "../utils/output.js";
import { fetchOwnProfile } from "./whoami.js";

export interface LoginOptions {
  account?: string;
  store?: string;
  /** `--proxy <spec>` sets the account proxy; `--no-proxy` (false) removes it. */
  proxy?: string | false;
  /** Attach to a remote browser over CDP instead of launching one locally. */
  cdpUrl?: string;
  /** Import cookies from a file (`-` = stdin) instead of using a browser. */
  cookies?: string;
  /**
   * `--new-account`: this login adds an account that is not in the store yet.
   * It therefore has no saved proxy to honour — none is borrowed from the
   * store's other accounts, and the "name the account" refusal does not apply.
   * (Front-ends use this for their "Add account" action.)
   */
  newAccount?: boolean;
  json?: boolean;
  /** Warm + capture the Sales Navigator seat cookie during login. Default true;
   *  set false (via --no-salesnav) to skip the optional SalesNav visit. */
  salesnav?: boolean;
}

export async function loginCommand(options: LoginOptions): Promise<void> {
  const storePath = resolveStorePath(options.store);
  const store = new Store({ path: storePath });
  await store.init();

  // Parse proxy config if provided
  let proxyConfig: ProxyConfig | undefined;
  const removeProxy = options.proxy === false;
  if (typeof options.proxy === "string") {
    try {
      proxyConfig = parseProxySpec(options.proxy);
    } catch (err) {
      output.error((err as Error).message, 1);
      return;
    }
  }

  // Check for existing account to inject cookies (re-auth flow)
  // If --account is provided, try resolving it to an existing profile ID
  let existingCookieJar: object | null = null;
  let existingProfileId: string | null = null;
  let existingSlug: string | null = null;

  // Which account the user means: --account, else $ALLMAN_ACCOUNT (the same
  // default every other command honours). Only --account may create an alias.
  const namedAccount = options.account ?? (process.env.ALLMAN_ACCOUNT || undefined);

  if (options.newAccount && options.account && (await store.accounts.resolveId(options.account))) {
    output.error(
      `--new-account was given, but "${options.account}" is already an account in this store. ` +
        "Drop --new-account to re-authenticate it.",
      1
    );
    return;
  }

  // --new-account: nothing in the store (or $ALLMAN_ACCOUNT) describes this login.
  if (namedAccount && !(options.newAccount && !options.account)) {
    const resolved = await store.accounts.resolveId(namedAccount);
    if (resolved) {
      existingProfileId = resolved;
      const existing = await store.accounts.read(resolved);
      existingCookieJar = existing?.cookieJar ?? null;
      existingSlug = existing?.profileSlug ?? null;
      if (existingCookieJar) {
        output.info(`Re-authenticating existing account (${namedAccount})...`);
      }
    }
  }

  // The proxy this login runs under: a new --proxy, else the one already saved
  // for the account being re-authenticated (unless --no-proxy clears it). The
  // browser, the identity lookups below, and every later API call share it.
  //
  // With no account named and exactly one account in the store, that account
  // is the default everywhere else in the CLI (`start` relies on it), so its
  // proxy is the one to use. This borrows only its proxy: its cookies are not
  // injected and its identity is not assumed.
  let proxyAccountId = existingProfileId;
  if (!proxyAccountId && !namedAccount && !options.newAccount) {
    const all = await store.accounts.list();
    if (all.length === 1) proxyAccountId = all[0] ?? null;
  }
  let effectiveProxy = proxyConfig;
  if (!effectiveProxy && !removeProxy && proxyAccountId) {
    effectiveProxy = (await store.accounts.readConfig(proxyAccountId)).proxy;
  }

  // Without --account or --proxy we cannot know which account is logging in
  // until after its session has been used for an identity lookup — which would
  // go out directly. If this store has proxied accounts, that could be one of
  // them, so ask instead of guessing.
  if (!effectiveProxy && !removeProxy && !namedAccount && !options.newAccount) {
    const proxied = await proxiedAccounts(store);
    if (proxied.length > 0) {
      output.error(
        `This store has ${proxied.length === 1 ? "an account" : "accounts"} with a saved proxy ` +
          `(${proxied.join(", ")}). Say which account you are logging in to so its proxy is used ` +
          "from the first request: `allman login --account <slug>` (or set ALLMAN_ACCOUNT). To add an account " +
          "that is not in this store yet, pass `--new-account` (with `--proxy <host:port>` to give it a proxy).",
        1
      );
      return;
    }
  }

  let flow: LoginFlow;
  try {
    flow = selectLoginFlow({
      cookies: options.cookies,
      cdpUrl: options.cdpUrl,
      proxy: effectiveProxy,
      existingCookieJar,
      salesnav: options.salesnav !== false,
    });
  } catch (err) {
    output.error((err as Error).message, 1);
    return;
  }

  output.info("This tool accesses your LinkedIn account on your behalf using your own");
  output.info("credentials. You are responsible for compliance with LinkedIn's Terms of Service.");
  output.info("All data stays on your machine — nothing is sent to Tarka or any third party.");
  output.info("");

  let result: AuthResult;
  try {
    result = await flow.run();
  } catch (err) {
    output.error(`Login failed: ${(err as Error).message}`, 1);
    return;
  }

  if (!result.success) {
    output.error(`Login failed: ${result.error ?? "unknown error"}`, 1);
    return;
  }

  // Extract profile ID from the URN
  let profileId = result.profileUrn?.replace("urn:li:fsd_profile:", "") ?? null;

  // Extract profile slug from the URL (e.g. "jamie-rivera" from linkedin.com/in/jamie-rivera)
  let profileSlug = result.profileUrl?.match(/linkedin\.com\/in\/([^/?]+)/)?.[1] ?? null;

  // The browser flow can miss the profile id (no voyagerIdentityDashProfiles
  // response to sniff, no /in/ redirect). The session is still good, so identify
  // it via the API before giving up — throwing away a captured session (and its
  // Sales Navigator seat) just to retry the browser dance is the worse outcome.
  const tempClient = () => buildTempClient(result, effectiveProxy);

  // 1. Slug known → look the URN up by slug.
  if (!profileId && profileSlug) {
    output.info(`Fetching profile URN for "${profileSlug}" via API...`);
    try {
      const fetchedUrn = await getProfileUrnBySlug(tempClient(), profileSlug);
      if (fetchedUrn) {
        profileId = fetchedUrn.replace("urn:li:fsd_profile:", "");
      }
    } catch (err) {
      output.debug(`API URN lookup failed: ${String(err)}`);
    }
  }

  // 2. Ask LinkedIn who the session belongs to (voyager/api/me).
  if (!profileId) {
    output.info(
      flow.name === "cookies"
        ? "Identifying the imported session via the API..."
        : "Browser didn't expose the profile ID — identifying the session via the API..."
    );
    let me: Awaited<ReturnType<typeof getMyProfile>>;
    try {
      me = await getMyProfile(tempClient());
    } catch (err) {
      // The proxy failed; nothing was learned about the session. Don't guess.
      output.error(`Login failed: ${(err as Error).message}`, 1);
      return;
    }
    if (me) {
      profileId = me.urn.replace("urn:li:fsd_profile:", "");
      if (!profileSlug && me.publicIdentifier) profileSlug = me.publicIdentifier;
      output.debug(`Identified session via /me: ${profileId}`);
    }
  }

  // 3. Re-auth of a named existing account → assume it's the same person,
  //    unless the browser showed a different person's slug: then the session
  //    must not be filed under that account at all.
  if (
    !profileId &&
    existingProfileId &&
    profileSlug &&
    existingSlug &&
    profileSlug !== existingSlug
  ) {
    output.error(
      `The browser session belongs to "${profileSlug}", not to the existing account ` +
        `"${namedAccount}" (${existingSlug}). Nothing was written — log in again without ` +
        `--account, or with the account that matches.`,
      1
    );
    return;
  }
  // The cookie and remote flows carry no identity of their own: if LinkedIn
  // would not say whose session this is, filing it under the named account
  // would be a guess (the cookies may be someone else's, or expired).
  if (!profileId && existingProfileId && flow.name !== "local") {
    output.error(
      `LinkedIn did not confirm who this session belongs to, so it was not saved to ` +
        `"${namedAccount}". The cookies may be expired or belong to another account.` +
        (effectiveProxy
          ? ` (The lookup went through the account proxy ${describeProxy(effectiveProxy)}.)`
          : ""),
      1
    );
    return;
  }
  if (!profileId && existingProfileId) {
    output.warn(
      `Could not confirm the profile ID from LinkedIn; assuming it is the existing account ` +
        `"${namedAccount}" (${existingProfileId.slice(0, 12)}…). Run \`allman status\` to verify.`
    );
    profileId = existingProfileId;
  }

  if (!profileId) {
    output.error(
      "Could not determine LinkedIn profile ID. Try logging in again." +
        (effectiveProxy
          ? ` (Identity lookups go through the account proxy ${describeProxy(effectiveProxy)} — check it is reachable; run with --debug for details.)`
          : ""),
      1
    );
    return;
  }

  const profileUrn = `urn:li:fsd_profile:${profileId}`;

  // Save account record
  await store.accounts.write(
    profileId,
    {
      urn: profileUrn,
      profileSlug,
      name: result.name,
      headline: result.headline,
      profileUrl: result.profileUrl,
      imageUrl: result.imageUrl,
      userType: null,
      networkSize: null,
      status: "authenticated",
      cookieJar: result.cookieJar,
      cookiesUpdatedAt: new Date().toISOString(),
      lastSyncAt: null,
    },
    `login: ${profileId.slice(0, 12)}`
  );

  // Save / remove the proxy. Merge into the existing config — rate limits and
  // the git remote live in the same file and must survive a re-login.
  const savedConfig = await store.accounts.readConfig(profileId);
  if (proxyConfig) {
    await store.accounts.writeConfig(profileId, { ...savedConfig, proxy: proxyConfig });
    output.info(`Proxy configured: ${describeProxy(proxyConfig)}`);
  } else if (removeProxy && savedConfig.proxy) {
    const { proxy: _removed, ...rest } = savedConfig;
    await store.accounts.writeConfig(profileId, rest);
    output.info("Proxy removed — this account now connects directly.");
  } else if (savedConfig.proxy && !effectiveProxy) {
    // --account named a different (unproxied or new) account than the one the
    // session turned out to belong to, so this login ran without its proxy.
    output.warn(
      `This account has a saved proxy (${describeProxy(savedConfig.proxy)}) but this login did not ` +
        `use it${flow.usesAccountProxy ? " (login browser and identity lookup went direct)" : " (the identity lookup went direct)"}. ` +
        "Pass this account's own slug to --account when re-authenticating."
    );
  }

  // Create symlinks
  if (profileSlug) {
    await store.accounts.createAlias(profileSlug, profileId);
    output.debug(`Created symlink: ${profileSlug} → ${profileId}`);
  }
  // If --account alias was given and differs from the profile slug, create it too
  if (options.account && options.account !== profileSlug) {
    await store.accounts.createAlias(options.account, profileId);
    output.debug(`Created alias: ${options.account} → ${profileId}`);
  }

  // The browser capture often misses the name/photo; fill them from the API.
  let name = result.name;
  let slug = profileSlug;
  try {
    const session = await loadSession(store, profileId);
    const own = await fetchOwnProfile(session.apiClient, profileId);
    if (own) {
      await store.accounts.update(profileId, own, `account: profile ${profileId.slice(0, 12)}`);
      if (own.profileSlug && own.profileSlug !== profileSlug) {
        await store.accounts.createAlias(own.profileSlug, profileId);
      }
      name = own.name ?? name;
      slug = own.profileSlug ?? slug;
    }
  } catch (err) {
    output.debug(`own profile fetch failed: ${String(err)}`);
  }

  await store.git.flush();

  if (options.json) {
    output.printData({
      profileId,
      profileSlug: slug,
      status: "authenticated",
      name,
      storePath,
    });
  } else {
    output.success(`Logged in as: ${name ?? slug ?? profileId}`);
    output.info(`  Profile ID: ${profileId}`);
    if (slug) output.info(`  Slug:       ${slug}`);
    output.info(`  Store:      ${storePath}`);
  }
}

/** Slugs (or ids) of accounts in the store that have a saved proxy. */
async function proxiedAccounts(store: Store): Promise<string[]> {
  const names: string[] = [];
  for (const id of await store.accounts.list()) {
    if (!(await store.accounts.readConfig(id)).proxy) continue;
    names.push((await store.accounts.readAuth(id))?.profileSlug ?? id);
  }
  return names;
}

/**
 * An API client wired to the cookies the browser just captured, for the
 * identity lookups that run before the account record exists.
 */
function buildTempClient(result: AuthResult, proxy: ProxyConfig | undefined) {
  const tempRecord = {
    urn: null,
    profileSlug: null,
    name: result.name,
    headline: result.headline,
    profileUrl: result.profileUrl,
    imageUrl: result.imageUrl,
    userType: null as null,
    networkSize: null,
    status: "authenticated" as const,
    cookieJar: result.cookieJar,
    cookiesUpdatedAt: new Date().toISOString(),
    lastSyncAt: null,
  };
  const apiClient = buildApiClient(tempRecord, async () => {}, proxy);
  apiClient.updateJar(loadCookieJar(tempRecord));
  return apiClient;
}
