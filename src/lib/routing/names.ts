/**
 * The name a server gets in its address when nobody chose one: its
 * identifier made into one DNS label (lower case; letters, digits and
 * hyphens only; no hyphen at either end; at most 63 characters). Client-safe.
 */
export function defaultRouteName(identifier: string): string {
  const label = identifier
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, "")
    .slice(0, 63)
    .replace(/^-+|-+$/g, "");
  return label || "server";
}
