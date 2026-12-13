/**
 * The names and limits of a node's firewall, which the node runner and the
 * firewall's sync on the node both keep: the runner writes the list of
 * published ports, the sync (put on the node by the installer the panel
 * serves) reads it and writes its status next to it. No imports: it is
 * bundled into the panel and into the node runner.
 */

/** The folder in the runner's data directory that the runner and the sync share. */
export const FIREWALL_DIR = ".aethera-firewall";
/** The list of published ports, written by the runner. */
export const PORTS_FILE = "ports.json";
/** What the sync did last, written by the sync. */
export const STATUS_FILE = "status.json";

/** Entries the list of ports holds at most. */
export const FIREWALL_PORTS_MAX = 512;
/** Bytes the list of ports, and the status, are at most. */
export const FIREWALL_FILE_MAX_BYTES = 64 * 1024;
/** SSH ports the status names at most. */
export const FIREWALL_SSH_PORTS_MAX = 16;
/** Characters of the status's error at most, counted as JavaScript counts them (UTF-16). */
export const FIREWALL_ERROR_MAX = 1024;

/** The container port of a server's RCON when its RCON_PORT sets none: never on the list. */
export const RCON_PORT_DEFAULT = 25575;
