/**
 * The name of a CloudNet service (#59) as the panel's addresses have it:
 * its task, a splitter and a number ("Lobby-1"). What a browser sends is
 * taken in this form only, and is then looked up in the one network of the
 * address: the form alone says nothing about whether there is such a service.
 *
 * Pure, and it imports nothing: the pages use it as well.
 */

/**
 * CloudNet takes letters, digits and ._-* for a task's name; the splitter is
 * "-" unless a task says otherwise, so a few more plain signs are taken. The
 * number at the end keeps "." and ".." out.
 */
const SERVICE_NAME = /^[A-Za-z0-9._*#~+=@-]{1,119}[0-9]$/;

export function isServiceName(v: unknown): v is string {
  return typeof v === "string" && SERVICE_NAME.test(v);
}

/** The name in a segment of an address, escaped (a page gets it so) or not; null for anything that is not one. */
export function serviceNameOf(segment: unknown): string | null {
  if (typeof segment !== "string" || segment.length > 400) return null;
  let name = segment;
  try {
    name = decodeURIComponent(segment);
  } catch {
    // A lone %: no name has one, so the form refuses it.
  }
  return isServiceName(name) ? name : null;
}

/** The page of a service. */
export function serviceHref(networkKey: string, name: string): string {
  return `/networks/${networkKey}/services/${encodeURIComponent(name)}`;
}

/** What a service's name adds to its task's: the splitter and CloudNet's number. null when the name is not one of this task. */
export function numberOf(task: string, name: string): { splitter: string; number: number } | null {
  const rest = name.startsWith(task) ? /^([^0-9]+)([0-9]{1,9})$/.exec(name.slice(task.length)) : null;
  return rest && { splitter: rest[1], number: Number(rest[2]) };
}

/** Whether `name` is one CloudNet gives a service of `task`: the task's name, its splitter (which may be nothing), and a number. */
export function fitsTask(task: string, name: string): boolean {
  return task !== "" && name.startsWith(task) && /^[^0-9]*[0-9]+$/.test(name.slice(task.length));
}

/**
 * The number CloudNet gives the next service of a task: the lowest from 1 on
 * that none of them has. There is no way to ask it for another. null when a
 * name does not tell its number.
 */
export function nextNumber(task: string, names: readonly string[]): number | null {
  const taken = new Set(names.map((name) => numberOf(task, name)?.number));
  if (taken.has(undefined)) return null;
  let next = 1;
  while (taken.has(next)) next++;
  return next;
}
