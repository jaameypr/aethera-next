import { AsyncResource } from "node:async_hooks";

/**
 * A change that comes while another one stands between its check and its
 * write: call `hold` there, from a mocked call. It lets `change` land first.
 * Where the held change has the turn `key` (see access-turns), `change` can
 * only wait for it, so `hold` ends once it stands in line. Either way the two
 * meet in the same order every time; no clock is involved.
 *
 * Made before the held change starts: `change` runs outside of it, as another
 * request would. `landed` ends once `change` has, with its result.
 */
export function landing<T>(key: string, change: () => Promise<T>) {
  let settled = false;
  let result: Promise<T> | null = null;
  const line = () => globalThis.aetheraAccessTurns?.get(key);

  const hold = AsyncResource.bind(async () => {
    if (result) return;
    const held = line();
    result = change();
    const over = result.then(
      () => void (settled = true),
      () => void (settled = true),
    );
    if (!held) return over;
    while (!settled && line() === held) await new Promise((r) => setImmediate(r));
  }) as () => Promise<void>;

  const landed = async () => {
    if (!result) throw new Error("the held change never came to where the other one was to land");
    return result;
  };
  return { hold, landed };
}
