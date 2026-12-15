import mongoose from "mongoose";

/**
 * Ids that come from a request or a session (#57). Mongo casts an id in
 * upper-case hex to the same ObjectId as its lower-case text, so two texts
 * of one id can differ: every id is made canonical here, once, where it is
 * parsed, and ids are compared as ObjectIds (`.equals`), never as texts.
 */

const HEX24 = /^[0-9a-f]{24}$/i;

/**
 * The canonical text of an id (24 lower-case hex digits); null for anything
 * that is not 24 hex digits. ObjectId.isValid is not enough: it also takes
 * any text of 12 characters.
 */
export function canonicalId(v: unknown): string | null {
  return typeof v === "string" && HEX24.test(v) ? v.toLowerCase() : null;
}

/** The ObjectId of an id, parsed as canonicalId does; null for anything else. */
export function objectIdOf(v: unknown): mongoose.Types.ObjectId | null {
  const id = canonicalId(v);
  return id === null ? null : new mongoose.Types.ObjectId(id);
}
