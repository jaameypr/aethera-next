import "server-only";

import { connectDB } from "@/lib/db/connection";
import { NodeModel } from "@/lib/db/models/node";
import { ServerModel, type IServer } from "@/lib/db/models/server";
import { serverEnvFromDoc } from "@/lib/docker/helpers";
import { EnvKeysError } from "@/lib/api/errors";
import { LOCAL_HOST_ID } from "@/lib/hosts";
import { assertProxyKindKnown } from "@/lib/routing/proxy";
import { reserveForStart } from "@/lib/services/start-ports";
import {
  AUTOPAUSE_HARDENED,
  AUTOPAUSE_HARDENED_TEXT,
  AUTOPAUSE_KEY,
  enablesAutopause,
  serverHardening,
} from "@/host/rules/hardening";

/**
 * Server hardening and the image's autopause, as the panel keeps them apart
 * before a host is asked (the host refuses the container all the same, see
 * host/local/containers.ts).
 *
 * A server's own env is no way out of hardening: a server whose env turns
 * autopause on is not made unhardened on a hardened host, nor started there
 * with both (its knockd would fail, and the server would never pause). It is
 * refused, saying how to fix it: remove ENABLE_AUTOPAUSE. Checked on the env
 * the server's container gets (serverEnvFromDoc), so a key that came another
 * way (a server type, a pack) is refused as well.
 */

/**
 * Whether the host makes servers' containers hardened: the panel's machine by
 * the panel's own AETHERA_SERVER_HARDENING, a node by what its runner said
 * last (`node.hardening`). Null when that is not known: a runner from before
 * the order, or one that has not been asked yet.
 */
export async function hostHardens(host: string | null | undefined): Promise<boolean | null> {
  if (!host || host === LOCAL_HOST_ID) return serverHardening();
  await connectDB();
  const node = await NodeModel.findById(host).select("serverHardening").lean<{ serverHardening?: boolean }>();
  return typeof node?.serverHardening === "boolean" ? node.serverHardening : null;
}

/** 409 AUTOPAUSE_HARDENED, naming the key, for the page to say it in the user's language. */
export function autopauseHardenedError(): EnvKeysError {
  return new EnvKeysError(AUTOPAUSE_HARDENED_TEXT, AUTOPAUSE_HARDENED, [AUTOPAUSE_KEY], 409);
}

/** Whether the env the server's container gets turns the image's autopause on. */
export function serverEnablesAutopause(server: Partial<IServer>): boolean {
  return enablesAutopause(serverEnvFromDoc(server as IServer));
}

/**
 * Whether the server is refused on its host: the host hardens, and the
 * server's env turns autopause on. False when the host's setting is not known.
 */
export async function autopauseRefused(server: Partial<IServer>): Promise<boolean> {
  if ((await hostHardens(server.host)) !== true) return false;
  return serverEnablesAutopause(server);
}

/**
 * Refuses (409 AUTOPAUSE_HARDENED) a server with autopause on a host that
 * hardens: as it would be written (a create, a save of its env, a move to
 * `host`) or as it is (a start).
 */
export async function assertNoAutopauseWhenHardened(server: Partial<IServer>, host = server.host): Promise<void> {
  if (await autopauseRefused({ ...server, host })) throw autopauseHardenedError();
}

/**
 * Refuses the start of a server, by its id (a start, a restart, a rebuild):
 * one whose env turns autopause on while its host hardens (409
 * AUTOPAUSE_HARDENED), and one that would publish a game port another server
 * reserves (409 PORT_RESERVED); an RCON port another server reserves is
 * replaced by a free one. Before anything is claimed: a running server keeps
 * running as it is. Nothing for a server that is not there, or that moves
 * (the caller says so).
 */
export async function assertStartAllowed(serverId: string): Promise<void> {
  await connectDB();
  const server = await ServerModel.findById(serverId).lean<IServer>();
  if (!server) return;
  await assertNoAutopauseWhenHardened(server);
  // The deploy refuses a PROXY kind it cannot tell too (#93): said now, before the 202 and before anything is stopped or backed up.
  assertProxyKindKnown(server);
  if (!server.move) await reserveForStart(serverId);
}
