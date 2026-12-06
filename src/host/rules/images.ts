/**
 * Which images a server's container may run: itzg/minecraft-server with any
 * tag or digest, and the repositories a list adds (AETHERA_ALLOWED_IMAGES,
 * comma-separated: on the panel for new servers, on a node in its runner's
 * own environment). Shared by the panel and a node's guard.
 */

export const DEFAULT_SERVER_IMAGE = "itzg/minecraft-server";

/**
 * An image reference as Docker reads it, and nothing a shell or a flag could
 * make use of: lowercase registry and path, a tag, a digest only as sha256.
 * Nothing is trimmed or folded before the check: Docker reads a first part
 * with an uppercase letter as a registry host.
 */
export const IMAGE_REFERENCE = /^[a-z0-9]+(?:[._/:-][a-z0-9]+)*(?:@sha256:[a-f0-9]{64})?$/;
/** The longest image a server's container is made from. */
export const IMAGE_MAX_LENGTH = 256;
/** The longest reference to pull: an image and its tag. */
export const IMAGE_REFERENCE_MAX_LENGTH = 300;

export function isImageReference(value: unknown, max = IMAGE_REFERENCE_MAX_LENGTH): value is string {
  return typeof value === "string" && value.length <= max && IMAGE_REFERENCE.test(value);
}

/** A repository: registry (with port), path; no tag, no digest. */
const REPOSITORY = /^[a-z0-9]+(?:[._:/-][a-z0-9]+)*$/;

/**
 * The repository of an image reference (one isImageReference takes): without
 * digest or tag, and Docker Hub's own prefix left out.
 */
export function imageRepository(reference: string): string {
  let ref = reference;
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

/**
 * The repositories of a comma-separated list; anything that is not a plain
 * repository (an uppercase letter included) is left out, not folded.
 */
export function parseAllowedImages(text: string | undefined): string[] {
  if (!text) return [];
  const out: string[] = [];
  for (const part of text.split(",")) {
    const value = part.trim();
    if (!value || value.length > 256 || !REPOSITORY.test(value)) continue;
    const repository = imageRepository(value);
    if (!out.includes(repository)) out.push(repository);
  }
  return out;
}

/** Whether a reference is one Docker reads as it is, of itzg/minecraft-server or a repository of `extra`. */
export function isAllowedImage(reference: string, extra: readonly string[]): boolean {
  if (!isImageReference(reference)) return false;
  const repository = imageRepository(reference);
  return repository === DEFAULT_SERVER_IMAGE || extra.includes(repository);
}
