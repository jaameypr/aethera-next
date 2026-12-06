/**
 * Which images a server's container may run: itzg/minecraft-server with any
 * tag or digest, and the repositories a list adds (AETHERA_ALLOWED_IMAGES,
 * comma-separated: on the panel for new servers, on a node in its runner's
 * own environment). Shared by the panel and a node's guard.
 */

export const DEFAULT_SERVER_IMAGE = "itzg/minecraft-server";

/** A repository: registry (with port), path; no tag, no digest. */
const REPOSITORY = /^[a-z0-9]+(?:[._:/-][a-z0-9]+)*$/;

/** The repository of an image reference: without digest or tag, and Docker Hub's own prefix left out. */
export function imageRepository(reference: string): string {
  let ref = reference.trim().toLowerCase();
  const at = ref.indexOf("@");
  if (at !== -1) ref = ref.slice(0, at);
  const slash = ref.lastIndexOf("/");
  const colon = ref.lastIndexOf(":");
  if (colon > slash) ref = ref.slice(0, colon);
  for (const hub of ["docker.io/", "index.docker.io/", "registry-1.docker.io/"]) {
    if (ref.startsWith(hub)) {
      ref = ref.slice(hub.length);
      break;
    }
  }
  if (ref.startsWith("library/")) ref = ref.slice("library/".length);
  return ref;
}

/** The repositories of a comma-separated list; anything that is not a plain repository is left out. */
export function parseAllowedImages(text: string | undefined): string[] {
  if (!text) return [];
  const out: string[] = [];
  for (const part of text.split(",")) {
    const value = part.trim().toLowerCase();
    if (!value || value.length > 256 || !REPOSITORY.test(value)) continue;
    const repository = imageRepository(value);
    if (!out.includes(repository)) out.push(repository);
  }
  return out;
}

export function isAllowedImage(reference: string, extra: readonly string[]): boolean {
  const repository = imageRepository(reference);
  return repository === DEFAULT_SERVER_IMAGE || extra.includes(repository);
}
