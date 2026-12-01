/**
 * LinkedIn URL / slug utilities.
 *
 * A "slug" is the path segment from a LinkedIn profile URL, e.g.:
 *   https://www.linkedin.com/in/sarah-chen/ → "sarah-chen"
 *
 * Slugs are used as directory names in the file store:
 *   .allman/contacts/sarah-chen/RECORD.json
 *   .allman/conversations/sarah-chen/RECORD.json
 */

/**
 * A LinkedIn profile URL, anchored: optional scheme, any linkedin.com
 * subdomain, then `/in/<segment>`. The segment is captured WHOLE — up to the
 * next `/`, `?`, `#` or the end — and validated afterwards, so a slug we don't
 * understand is refused instead of silently cut short (`/in/josé-garcia` used
 * to come back as `jos`, which can be somebody else).
 */
const LINKEDIN_PROFILE_PATTERN =
  /^(?:https?:\/\/)?(?:[a-z0-9-]+\.)*linkedin\.com\/in\/([^/?#\s]*)/i;

/** Letters, digits and combining marks in any script, plus `-` and `_`. */
const SLUG_PATTERN = /^[\p{L}\p{N}\p{M}_-]{1,200}$/u;

/**
 * The one canonical form of a LinkedIn public identifier, used wherever a slug
 * becomes a lookup key, a comparison, or a file name in the store:
 * percent-decoded, Unicode NFC, lowercased. Returns null for anything that is
 * not a whole, well-formed slug (empty, a path, dots, spaces, bad escapes…),
 * so callers never act on a guess.
 */
export function normalizeSlug(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  let s = raw.trim();
  if (s.includes("%")) {
    try {
      s = decodeURIComponent(s);
    } catch {
      return null;
    }
  }
  s = s.normalize("NFC").toLowerCase();
  return SLUG_PATTERN.test(s) ? s : null;
}

/**
 * Extract the profile slug from a LinkedIn profile URL, or normalize the input
 * if it is already a bare slug. The result is always `normalizeSlug`-canonical.
 *
 * Throws if the input is neither: a non-LinkedIn URL, or a LinkedIn URL / bare
 * word whose slug is not well-formed. Never returns a truncated slug.
 */
export function slugFromUrl(input: string): string {
  const trimmed = input.trim();
  // A bare slug has no slashes and no dots (a dot suggests a domain).
  const candidate =
    !trimmed.includes("/") && !trimmed.includes(".")
      ? trimmed
      : trimmed.match(LINKEDIN_PROFILE_PATTERN)?.[1];
  const slug = normalizeSlug(candidate);
  if (!slug) {
    throw new Error(
      `Could not extract a LinkedIn profile slug from: "${input}". ` +
        `Expected a URL like https://linkedin.com/in/sarah-chen or just "sarah-chen".`
    );
  }
  return slug;
}

/** Return true if the input is a LinkedIn profile URL with a well-formed slug. */
export function isLinkedInUrl(input: string): boolean {
  return slugFromLinkedInUrl(input) !== null;
}

/** Build a full LinkedIn profile URL from a slug. */
export function urlFromSlug(slug: string): string {
  return `https://www.linkedin.com/in/${slug}/`;
}

/**
 * Sanitize a string for use as a filesystem directory name.
 * Lowercases, replaces spaces and slashes with dashes, strips other special chars.
 */
export function sanitizeSlug(name: string): string {
  return name
    .toLowerCase()
    .replace(/[\s/\\]+/g, "-")
    .replace(/[^a-z0-9_-]/g, "")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
}

/**
 * Build a conversation slug:
 * - 1:1: use the contact's profile slug
 * - Group: sanitize the conversation title, prefix with "group-"
 */
export function conversationSlug(title: string, isGroup: boolean): string {
  const base = sanitizeSlug(title);
  return isGroup ? `group-${base}` : base;
}

/**
 * Extract a LinkedIn profile slug from a profile URL.
 * Returns null if it is not a profile URL or the slug is not well-formed.
 */
export function slugFromLinkedInUrl(url: string): string | null {
  return normalizeSlug(url.trim().match(LINKEDIN_PROFILE_PATTERN)?.[1]);
}
