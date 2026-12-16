import type { TFunction } from "@/lib/i18n/index";
import { UploadError, uploadErrorText } from "@/lib/utils/upload-chunked";

/** The texts for the refusals of the template routes, by their code: the API's own text is English and is never shown. */
const TEXTS: Readonly<Record<string, string>> = {
  NODE_OFFLINE: "errors.nodeOffline",
  HOST_UNREACHABLE: "errors.nodeOffline",
  NODE_NOT_FOUND: "errors.nodeNotFound",
  RUNNER_TOO_OLD: "errors.runnerTooOld",
  CLOUDNET_UNREACHABLE: "errors.cloudnetAway",
  REST_AUTH_FAILED: "errors.restLogin",
  CLOUDNET_ANSWER: "errors.cloudnetAnswer",
  TEMPLATE_NOT_FOUND: "errors.templateNotFound",
  TEMPLATE_EXISTS: "errors.templateExists",
  STORAGE_NOT_FOUND: "errors.storageNotFound",
  TEMPLATE_NAME_INVALID: "errors.templateName",
  TEMPLATE_PACK_FAILED: "errors.packFailed",
  PATH_INVALID: "errors.pathInvalid",
  NOT_FOUND: "errors.notFound",
  FILE_EXISTS: "errors.fileExists",
  TOO_LARGE: "errors.tooLarge",
  TREE_TOO_LARGE: "errors.treeTooLarge",
  FOLDER_TOO_LARGE: "errors.folderTooLarge",
  TRANSFER_BUSY: "errors.transferBusy",
  OTHER_NODE_BUSY: "errors.otherNodeBusy",
  NO_OTHER_NODE: "errors.noOtherNode",
  STORAGE_SHARED: "errors.storageShared",
  REVOKED_NOT_SHUT_OUT: "errors.revokedNotShutOut",
  STRANGE_NODE: "errors.strangeNode",
  PEERS_UNKNOWN: "errors.peersUnknown",
  NODE_BUSY: "errors.busy",
  REFUSED: "errors.busy",
  NO_DISK_ROOM: "errors.noDiskRoom",
  FILE_CUT_OFF: "errors.fileCutOff",
  NETWORK_NOT_FOUND: "errors.forbidden",
  NETWORK_FORBIDDEN: "errors.forbidden",
  MAINTENANCE: "errors.maintenance",
  ZIP_UNREADABLE: "zip.unreadable",
  ZIP_NAME: "zip.name",
  ZIP_LINK: "zip.link",
  ZIP_ENCRYPTED: "zip.encrypted",
  ZIP_METHOD: "zip.method",
  ZIP_TWICE: "zip.twice",
  ZIP_ENTRIES: "zip.entries",
  ZIP_TOO_LARGE: "zip.tooLarge",
  ZIP_FILE_TOO_LARGE: "zip.fileTooLarge",
  ZIP_RATIO: "zip.bomb",
  ZIP_OVERLAP: "zip.bomb",
  ZIP_SIZE_MISMATCH: "zip.bomb",
};

/** The codes a text is written for. */
export const KNOWN_TEMPLATE_CODES: readonly string[] = Object.keys(TEXTS);

export function templateErrorText(code: unknown, t: TFunction, fallback = t("networkTemplates.errors.generic")): string {
  return typeof code === "string" && Object.hasOwn(TEXTS, code) ? t(`networkTemplates.${TEXTS[code]}`) : fallback;
}

/** The same for a refusal's whole body, which for a template with links says on which node, and where they are. */
export function templateRefusalText(body: unknown, t: TFunction): string {
  const { code, node, links, more } = (body ?? {}) as { code?: unknown; node?: unknown; links?: unknown; more?: unknown };
  if (typeof node === "string") {
    if (code === "TEMPLATE_LINKS_UNKNOWN") return t("networkTemplates.errors.linksUnknown", { node });
    if (code === "TEMPLATE_HAS_LINKS" && Array.isArray(links)) {
      return t("networkTemplates.errors.hasLinks", { node, links: [...links, ...(more === true ? ["…"] : [])].join(", ") });
    }
  }
  return templateErrorText(code, t);
}

/** What ended an upload for a template, in the user's language: a text only the panel has in English is not shown. */
export function templateUploadText(err: unknown, t: TFunction, fallback: string): string {
  if (!(err instanceof UploadError)) return fallback;
  const known = err.kind === "refused" ? templateErrorText(err.code, t, "") : "";
  if (known) return known;
  const text = uploadErrorText(err, t, fallback);
  return text === err.message ? fallback : text;
}
