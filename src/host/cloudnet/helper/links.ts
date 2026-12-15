import { readdir, readFile } from "node:fs/promises";
import { readSmall } from "../config";

/**
 * On the panel's own machine (#64) the rules around CloudNet tell Docker's
 * bridges from the machine's network by their names: docker0 and br-*. That
 * holds while no bridge of the owner's is called br-*, and no default route
 * leaves through one. The install script looks at both before it installs or
 * updates (cl_links); the helper does before an update the panel orders.
 *
 * Docker cannot be asked here, its socket is hidden from the helper: a br-*
 * interface is Docker's when it is named as Docker names one (br- and 12 hex
 * digits), or when root's install, which did ask, wrote it into BRIDGES_FILE.
 */

/** Root's, written by the install and its --update: the bridges' names, each in quotes. */
export const BRIDGES_FILE = "/etc/aethera-runner/bridges.nft";
const BRIDGES_MAX_BYTES = 256 * 1024;
const DOCKER_NAMED = /^br-[0-9a-f]{12}$/;
const COUNTS_AS_DOCKER = /^(docker0|br-.*)$/;

const RENAME = "If it is your own network's bridge, give it a name that does not start with br-, such as br0, then update again. Nothing was changed.";

const absent = (err: unknown) => (err as NodeJS.ErrnoException).code === "ENOENT";

/** The kernel's table `file`, a row of fields each; none where it has no such table (no IPv6). */
async function rows(file: string): Promise<string[][]> {
  try {
    const text = await readFile(file, "utf-8");
    return text.split("\n").map((line) => line.trim().split(/\s+/));
  } catch (err) {
    if (absent(err)) return [];
    throw err;
  }
}

/** Why the machine's links do not let an update happen, for the owner; null when they do. */
export async function linkProblem(o: { proc?: string; sys?: string; bridges?: string } = {}): Promise<string | null> {
  // Iface Destination Gateway Flags RefCnt Use Metric Mask …
  const v4 = (await rows(`${o.proc ?? "/proc/net"}/route`)).filter((r) => r[1] === "00000000" && r[7] === "00000000").map((r) => r[0]);
  // destination length source length next-hop metric refcnt use flags iface
  const v6 = (await rows(`${o.proc ?? "/proc/net"}/ipv6_route`)).filter((r) => /^0{32}$/.test(r[0]) && r[1] === "00").map((r) => r[9]);
  for (const [route, links] of [["default route", v4], ["IPv6 default route", v6]] as const) {
    const through = links.find((link) => COUNTS_AS_DOCKER.test(link));
    if (through) {
      return `This machine's ${route} leaves through ${through}, which counts as a bridge of Docker's: your network could not be told from the containers. ${RENAME}`;
    }
  }

  const odd = (await readdir(o.sys ?? "/sys/class/net")).filter((link) => link.startsWith("br-") && !DOCKER_NAMED.test(link));
  if (!odd.length) return null;
  const known = new Set([...(await readSmall(o.bridges ?? BRIDGES_FILE, BRIDGES_MAX_BYTES)).text.matchAll(/"([^"\n]+)"/g)].map((m) => m[1]));
  const foreign = odd.sort().find((link) => !known.has(link));
  if (!foreign) return null;
  return (
    `${foreign} is named like a bridge of Docker's, and the install knows no Docker network with it: your network could not be told from the containers. ` +
    `If a Docker network has it, run the install script's --role cloudnet --update on the machine. ${RENAME}`
  );
}
