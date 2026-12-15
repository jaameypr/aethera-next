import type { TFunction } from "@/lib/i18n/index";
import { UploadError, uploadErrorText } from "@/lib/utils/upload-chunked";

/**
 * The texts for what the routes of a static service's files and backups
 * refuse (#60, #61), by code: the routes' own text is English and is never
 * shown, nor is a code without a text.
 */
const FILE_TEXTS: Readonly<Record<string, string>> = {
  HOST_UNREACHABLE: "nodeOffline",
  NODE_OFFLINE: "nodeOffline",
  NODE_NOT_FOUND: "nodeNotFound",
  SERVICE_NODE_UNKNOWN: "nodeUnknown",
  SERVICE_GONE: "serviceGone",
  RUNNER_TOO_OLD: "runnerTooOld",
  FILES_HELPER_MISSING: "helperMissing",
  HELPER_UNREACHABLE: "helperAway",
  CLOUDNET_UNREACHABLE: "cloudnetAway",
  REST_AUTH_FAILED: "restLogin",
  PATH_INVALID: "pathInvalid",
  PATH_REFUSED: "pathInvalid",
  NOT_FOUND: "notFound",
  LINK_REFUSED: "link",
  FILE_EXISTS: "fileExists",
  FILE_CHANGED: "fileChanged",
  NOT_TEXT: "notText",
  TOO_LARGE: "tooLarge",
  NO_DISK_ROOM: "noDiskRoom",
  BACKUP_BUSY: "backupBusy",
  NOT_ALL_REMOVED: "notAllRemoved",
  HELPER_BUSY: "refused",
  REFUSED: "refused",
  NODE_BUSY: "refused",
  NETWORK_NOT_FOUND: "forbidden",
  NETWORK_FORBIDDEN: "forbidden",
  MAINTENANCE: "maintenance",
};

/** Those of the backups that the files have not, or say otherwise. */
const BACKUP_TEXTS: Readonly<Record<string, string>> = {
  BACKUP_BUSY: "busy",
  HELPER_BUSY: "busy",
  FILES_CHANGING: "filesChanging",
  NODE_UPDATING: "nodeUpdating",
  NO_DISK_ROOM: "noDiskRoom",
  TOO_LARGE: "tooLarge",
  REFUSED: "refused",
  PATH_REFUSED: "nameRefused",
  INTERRUPTED: "interrupted",
  NOT_FOUND: "notFound",
  BACKUP_NOT_FOUND: "notFound",
  BACKUP_NOT_READY: "notReady",
  BACKUP_NODE_REMOVED: "nodeRemoved",
  BACKUP_ON_OTHER_NODE: "otherNode",
  BACKUP_CHANGED: "changed",
  SERVICE_GONE: "serviceGone",
  NETWORK_NOT_FOUND: "forbidden",
  NETWORK_FORBIDDEN: "forbidden",
};

/** The codes a text is written for. */
export const KNOWN_DISK_CODES: readonly string[] = [...new Set([...Object.keys(FILE_TEXTS), ...Object.keys(BACKUP_TEXTS)])];

const textOf = (texts: Readonly<Record<string, string>>, code: unknown) =>
  typeof code === "string" && Object.hasOwn(texts, code) ? texts[code] : null;

export function fileErrorText(code: unknown, t: TFunction, fallback = t("networkFiles.errors.generic")): string {
  const key = textOf(FILE_TEXTS, code);
  return key ? t(`networkFiles.errors.${key}`) : fallback;
}

export function backupErrorText(code: unknown, t: TFunction, fallback = t("networkBackups.errors.generic")): string {
  const key = textOf(BACKUP_TEXTS, code);
  return key ? t(`networkBackups.errors.${key}`) : fileErrorText(code, t, fallback);
}

/** The code of an answer that is not ok; undefined for none. */
export async function codeOf(res: Response | null): Promise<unknown> {
  return ((await res?.json().catch(() => null)) as { code?: unknown } | null | undefined)?.code;
}

/** What ended an upload to a service, in the user's language: a text only the panel has in English is not shown. */
export function fileUploadText(err: unknown, t: TFunction, fallback = t("networkFiles.errors.generic")): string {
  if (!(err instanceof UploadError)) return fallback;
  const known = err.kind === "refused" ? fileErrorText(err.code, t, "") : "";
  if (known) return known;
  const text = uploadErrorText(err, t, fallback);
  return text === err.message ? fallback : text;
}
