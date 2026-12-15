import "server-only";

import { AsyncLocalStorage } from "node:async_hooks";

// A change of who may do what is a check and a write (or a few), and what the
// check read must still be so when it is written. The writes carry that as
// their condition, which refuses a change that came between: then it is asked
// again, and whoever keeps changing their own record could keep someone else's
// change of it from ever going through. So such changes wait for each other
// instead: the check and the write of one, then those of the next, in the
// order they came. The panel is one process, so these are all of them; the
// conditions stay, for a write that comes past here.
//
// The order of the two kinds: a change of accounts may take a project's
// members' turn, never the other way round, and nothing takes a second
// project's or the one it has already. Two changes that each wait for the
// other's turn, or one that waits for its own, would never end, and nor would
// any change after them: so whoever asks for a turn out of this order gets an
// error at once.

/** A turn that work has, and the one it was taken within. */
interface Held {
  key: string;
  within: Held | undefined;
  /** It is done: work of it that runs on has it no longer. */
  over: boolean;
}

declare global {
  // Both on globalThis: actions and routes may each have a copy of this module.
  /** The end of the last change of each key. */
  var aetheraAccessTurns: Map<string, Promise<void>> | undefined;
  /** The turn the running code has. */
  var aetheraAccessTurnHeld: AsyncLocalStorage<Held> | undefined;
}

const turns = () => (globalThis.aetheraAccessTurns ??= new Map());
const holding = () => (globalThis.aetheraAccessTurnHeld ??= new AsyncLocalStorage<Held>());

const ACCOUNTS = "accounts";

/**
 * Runs `work` once the changes of `key` that came before it are done. Only a
 * check and its writes: no mail, no hashing, nothing that takes long.
 */
async function inTurn<T>(key: string, work: () => Promise<T>): Promise<T> {
  let within = holding().getStore();
  while (within?.over) within = within.within;
  for (let held = within; held; held = held.within) {
    if (!held.over && (key === ACCOUNTS || held.key !== ACCOUNTS)) {
      throw new Error(`The turn "${key}" cannot be taken within the turn "${held.key}": it could wait for ever`);
    }
  }

  const held: Held = { key, within, over: false };
  const run = (turns().get(key) ?? Promise.resolve()).then(() => holding().run(held, work));
  const done = () => void (held.over = true);
  const tail = run.then(done, done);
  turns().set(key, tail);
  void tail.then(() => {
    if (turns().get(key) === tail) turns().delete(key);
  });
  return run;
}

/**
 * A change to an account or a role. One turn for all of them: what a change
 * may do depends on the account that makes it, on every role, on a role's
 * holders, and on who else holds everything.
 */
export function changingAccounts<T>(work: () => Promise<T>): Promise<T> {
  return inTurn(ACCOUNTS, work);
}

/**
 * A change to a project's members, or to who has access to one of its servers
 * (a new one's included): the one decides what may be done to the other.
 */
export function changingMembers<T>(projectKey: string, work: () => Promise<T>): Promise<T> {
  return inTurn(`members:${projectKey}`, work);
}
