import type { TFunction } from "@/lib/i18n/index";
import { networkErrorText, type FailedBody } from "../error-text";

/**
 * The texts for what the routes of a service refuse (#59), by code, in the
 * user's language: the routes' own text is English and is never shown.
 */
const CODE_KEYS: Readonly<Record<string, string>> = {
  SERVICE_GONE: "networkServices.errors.gone",
  SERVICE_BUSY: "networkServices.errors.busy",
  SERVICE_STOPPING: "networkServices.errors.stopping",
  SERVICE_NO_STOP_COMMAND: "networkServices.errors.noStopCommand",
  SERVICE_NOT_RUNNING: "networkServices.errors.notRunning",
  SERVICE_NOT_NEXT: "networkServices.errors.notNext",
  SERVICE_OTHER_NODE: "networkServices.errors.otherNode",
  SERVICE_NOT_STARTED: "networkServices.errors.notStarted",
  SERVICE_NO_RESTART: "networkServices.errors.noRestart",
  NODE_OFFLINE: "networkServices.errors.nodeOffline",
  HOST_UNREACHABLE: "networkServices.errors.nodeOffline",
  CLOUDNET_UNREACHABLE: "networkServices.errors.cloudnetAway",
  CLOUDNET_ANSWER: "networkServices.errors.cloudnet",
  RUNNER_TOO_OLD: "networkServices.errors.runnerTooOld",
  REST_AUTH_FAILED: "networkServices.errors.restLogin",
  COMMAND_INVALID: "networkServices.errors.commandInvalid",
  COMMAND_LIMIT: "networkServices.errors.commandLimit",
  "COMMAND_REFUSED:lines": "networkServices.errors.commandLines",
  "COMMAND_REFUSED:cloudnet": "networkServices.errors.commandCloudnet",
};

/** The codes a text is written for. */
export const KNOWN_SERVICE_CODES: readonly string[] = Object.keys(CODE_KEYS);

export function serviceErrorText(body: FailedBody | null | undefined, t: TFunction, fallback: string): string {
  const code = typeof body?.code === "string" ? body.code : "";
  const key = [`${code}:${String(body?.reason)}`, code].find((k) => Object.hasOwn(CODE_KEYS, k));
  return key ? t(CODE_KEYS[key]) : networkErrorText(body, t, fallback);
}
