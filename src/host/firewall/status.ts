import { FIREWALL_ERROR_MAX, FIREWALL_PORTS_MAX, FIREWALL_SSH_PORTS_MAX } from "../rules/firewall";
import type { FirewallState } from "../types";

/**
 * The status the node's firewall sync writes (`status.json`), checked: by the
 * runner when it reads the file, and by the panel when the runner answers
 * with it. Pure: it is bundled into the panel and into the node runner.
 */

/** A node whose firewall is not on: no status.json, or no folder for it. */
export const FIREWALL_OFF: FirewallState = { on: false, ports: [], sshPorts: [], appliedAt: null, error: null };

const FIELDS = ["on", "ports", "sshPorts", "appliedAt", "error"];
/** As the sync writes it: UTC, to the second. */
const APPLIED_AT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

/** An object with exactly these fields. */
function exactly(value: unknown, fields: string[]): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  return keys.length === fields.length && fields.every((field) => keys.includes(field));
}

function isPort(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 65535;
}

/**
 * The state, if the value is one: exactly its fields, at most 512 ports of
 * tcp or udp, at most 16 SSH ports, a time as the sync writes it, an error of
 * at most 1024 characters. In the error a line break becomes a space and any
 * other control character a "?". Null for anything else.
 */
export function checkFirewallState(value: unknown): FirewallState | null {
  if (!exactly(value, FIELDS)) return null;
  const { on, ports, sshPorts, appliedAt, error } = value;
  if (typeof on !== "boolean") return null;
  if (!Array.isArray(ports) || ports.length > FIREWALL_PORTS_MAX) return null;
  const checked: FirewallState["ports"] = [];
  for (const entry of ports as unknown[]) {
    if (!exactly(entry, ["port", "proto"]) || !isPort(entry.port)) return null;
    if (entry.proto !== "tcp" && entry.proto !== "udp") return null;
    checked.push({ port: entry.port, proto: entry.proto });
  }
  if (!Array.isArray(sshPorts) || sshPorts.length > FIREWALL_SSH_PORTS_MAX || !sshPorts.every(isPort)) return null;
  if (appliedAt !== null && (typeof appliedAt !== "string" || !APPLIED_AT.test(appliedAt))) return null;
  if (error !== null && (typeof error !== "string" || error.length > FIREWALL_ERROR_MAX)) return null;
  return {
    on,
    ports: checked,
    sshPorts: [...sshPorts],
    appliedAt,
    error: error === null ? null : error.replace(/[\n\r\v\f\u2028\u2029]/g, " ").replace(/\p{C}/gu, "?"),
  };
}
