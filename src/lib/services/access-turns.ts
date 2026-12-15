import "server-only";

// A change of who may do what is a check and a write (or a few), and what the
// check read must still be so when it is written. The writes carry that as
// their condition, which refuses a change that came between: then it is asked
// again, and whoever keeps changing their own record could keep someone else's
// change of it from ever going through. So such changes wait for each other
// instead: the check and the write of one, then those of the next, in the
// order they came. The panel is one process, so these are all of them; the
// conditions stay, for a write that comes past here.

declare global {
  /** The end of the last change of each key. On globalThis: actions and routes may each have a copy of this module. */
  var aetheraAccessTurns: Map<string, Promise<void>> | undefined;
}

const turns = () => (globalThis.aetheraAccessTurns ??= new Map());

/**
 * Runs `work` once the changes of `key` that came before it are done. Only a
 * check and its writes: no mail, no hashing, nothing that takes long. Never
 * from within another turn of the same key: it would wait for itself.
 */
function inTurn<T>(key: string, work: () => Promise<T>): Promise<T> {
  const run = (turns().get(key) ?? Promise.resolve()).then(work);
  const tail = run.then(
    () => {},
    () => {},
  );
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
  return inTurn("accounts", work);
}

/** A change to a project's members, with the server access that goes with it. */
export function changingMembers<T>(projectKey: string, work: () => Promise<T>): Promise<T> {
  return inTurn(`members:${projectKey}`, work);
}
