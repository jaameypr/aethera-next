/**
 * The small checks every parser of what a runner sends is built from: exact
 * fields, types, lengths and ranges. Anything else is refused with a
 * ProtocolError, which the panel answers with 400.
 */

export class ProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProtocolError";
  }
}

export function fail(message: string): never {
  throw new ProtocolError(message);
}

/** An object with exactly these fields (the optional ones may be missing). */
export function object(value: unknown, required: string[], optional: string[] = []): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail("Not an object");
  const o = value as Record<string, unknown>;
  for (const key of Object.keys(o)) {
    if (!required.includes(key) && !optional.includes(key)) fail(`Unexpected field "${key}"`);
  }
  for (const key of required) if (!(key in o)) fail(`Missing field "${key}"`);
  return o;
}

export function text(value: unknown, max: number, what: string): string {
  if (typeof value !== "string" || value.length > max) fail(`Not ${what}`);
  return value;
}

export function optionalText(value: unknown, max: number, what: string): string | undefined {
  return value === undefined ? undefined : text(value, max, what);
}

export function bool(value: unknown, what: string): boolean {
  if (typeof value !== "boolean") fail(`Not ${what}`);
  return value;
}

export function whole(value: unknown, min: number, max: number, what: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) fail(`Not ${what}`);
  return value;
}

const BYTES_MAX = 2 ** 53;

/** A size or a count of bytes: a finite number from 0, rounded down. */
export function amount(value: unknown, what: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > BYTES_MAX) fail(`Not ${what}`);
  return Math.floor(value);
}

/** A finite number from `min` to `max`. */
export function finite(value: unknown, min: number, max: number, what: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) fail(`Not ${what}`);
  return value;
}

export function list(value: unknown, max: number, what: string): unknown[] {
  if (!Array.isArray(value) || value.length > max) fail(`Not a list of at most ${max} ${what}`);
  return value;
}

/** A map of names to texts, at most `max` entries, each name matching `name`, each value at most `valueMax`. */
export function stringRecord(
  value: unknown,
  options: { max: number; name: RegExp; valueMax: number; what: string },
): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail(`Not ${options.what}`);
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length > options.max) fail(`Too many entries in ${options.what}`);
  const out: Record<string, string> = {};
  for (const [key, v] of entries) {
    if (!options.name.test(key) || key.length > 256) fail(`Not a name in ${options.what}`);
    out[key] = text(v, options.valueMax, options.what);
  }
  return out;
}

/** A container id as Docker gives it: 12 to 64 hex characters. */
export const CONTAINER_ID = /^[a-f0-9]{12,64}$/;

export function containerId(value: unknown): string {
  if (typeof value !== "string" || !CONTAINER_ID.test(value)) fail("Not a container id");
  return value;
}
