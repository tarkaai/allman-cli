/**
 * Shared symlink utility for the allman store.
 *
 * All code paths that create symlinks (sync, listen, login) go through here.
 * Ensures consistency: if a symlink already points to the correct target, no-op.
 * If it points elsewhere, that's a hard error (mapping conflict).
 */

import { access, mkdir, readlink, symlink, unlink } from "node:fs/promises";
import { join } from "node:path";

/**
 * An alias is a single file name inside `parentDir`. Slugs, ids and names that
 * come from LinkedIn or the command line must never be able to address
 * anything else, so every helper below refuses a name that is empty, `.`/`..`,
 * or contains a path separator or NUL.
 */
export function isSafeAliasName(alias: string): boolean {
  return (
    typeof alias === "string" &&
    alias.length > 0 &&
    alias !== "." &&
    alias !== ".." &&
    !/[/\\\0]/.test(alias)
  );
}

function assertSafeAliasName(alias: string): void {
  if (!isSafeAliasName(alias)) throw new Error(`Unsafe alias name: ${JSON.stringify(alias)}`);
}

/**
 * Ensure a directory exists for `id` inside `parentDir`.
 * Creates `{parentDir}/{id}/` if it doesn't exist.
 */
export async function ensureDir(parentDir: string, id: string): Promise<string> {
  const dir = join(parentDir, id);
  await mkdir(dir, { recursive: true });
  return dir;
}

/**
 * Create a symlink: `{parentDir}/{alias}` → `{target}`.
 *
 * - If alias already points to same target → no-op (idempotent)
 * - If alias points to different target → throws (mapping conflict)
 * - If alias doesn't exist → creates it
 */
export async function ensureAlias(parentDir: string, alias: string, target: string): Promise<void> {
  assertSafeAliasName(alias);
  const linkPath = join(parentDir, alias);

  try {
    const existing = await readlink(linkPath);
    if (existing === target) return; // idempotent

    throw new Error(
      `Alias conflict: "${alias}" already points to "${existing}" but expected "${target}". ` +
        `This indicates a mapping inconsistency in the store.`
    );
  } catch (err: unknown) {
    if (err instanceof Error && "code" in err && (err as NodeJS.ErrnoException).code === "ENOENT") {
      // Symlink doesn't exist — create it
      await symlink(target, linkPath);
      return;
    }
    // Re-throw conflict errors or unexpected errors
    throw err;
  }
}

/**
 * Create or update a symlink, overwriting if the target has changed.
 * Use this only when the target is expected to change (e.g., slug updated after resolution).
 */
export async function forceAlias(parentDir: string, alias: string, target: string): Promise<void> {
  assertSafeAliasName(alias);
  const linkPath = join(parentDir, alias);
  try {
    const existing = await readlink(linkPath);
    if (existing === target) return;
    await unlink(linkPath);
  } catch {
    // doesn't exist, fine
  }
  await symlink(target, linkPath);
}

/** Remove a symlink, but only while it still points at `target`. */
export async function removeAlias(parentDir: string, alias: string, target: string): Promise<void> {
  if (!isSafeAliasName(alias)) return;
  const linkPath = join(parentDir, alias);
  try {
    if ((await readlink(linkPath)) === target) await unlink(linkPath);
  } catch {
    // not a symlink, or already gone
  }
}

/**
 * Resolve an alias (symlink) or direct ID to the actual target.
 * Returns null if the alias doesn't exist and isn't a direct directory.
 */
export async function resolveAlias(parentDir: string, aliasOrId: string): Promise<string | null> {
  if (!isSafeAliasName(aliasOrId)) return null;
  const path = join(parentDir, aliasOrId);
  try {
    // Try symlink first
    return await readlink(path);
  } catch {
    // Not a symlink — check if it's a direct directory with a RECORD.json
    try {
      await access(join(path, "RECORD.json"));
      return aliasOrId;
    } catch {
      return null;
    }
  }
}
