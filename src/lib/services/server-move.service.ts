import "server-only";

/**
 * Moving a server to another host (design 6.7).
 *
 * The ten steps run from a record (ServerMove) that is written before each
 * step, so a restart of the panel finds where a move was:
 *
 *   1. the server is marked (server-move-gate refuses the user's actions)
 *   2. a running server is stopped the normal way, and that it ran is kept
 *   3. the source lists the folder with sizes and checksums
 *   4. it is sent through the panel into a folder of the move on the target
 *   5. the target lists what it got; any difference fails the move
 *   6. the same for each backup archive on the source
 *   7. the record is switched: the server's host (the one write the rest
 *      depends on), then each backup's host and path, rolled forward from
 *      the move's record if the panel stops in between (no transactions on
 *      a single MongoDB)
 *   8. the folder is put in place on the target; the source's container went
 *      with the stop; the source's folder and archives stay
 *   9. a server that ran is started on the target and must report running;
 *      if it does not, it goes back to the source and is started there
 *  10. only a user's confirmation removes what is left on the source
 *
 * Nothing on the source is removed before step 10. The source's folder is
 * set aside (".aethera-left-<move id>") once the server runs on the target,
 * and only that folder, and archives no record refers to, are removed on a
 * confirmation. Before it is listed, the folder gets the move's marker
 * (".aethera-move"), which goes with the copy: a host sets a folder aside
 * only when it carries the marker of that move, so a cleanup that waited
 * for a host never acts on a folder that became another server's.
 *
 * A move waits for its turn first (at most MOVES_PER_NODE per node copy at
 * a time), with the server still running. Past the switch it never goes
 * back for a host that is away: it waits until the host is back. Going back
 * after the folder was put in place sets the target's folder aside too, for
 * the same confirmation.
 */

// The move code is split by what each part does (server-move/); other code
// imports it from here.
export { moveTiming, movesDriven, forgetMoveDriver } from "./server-move/state";
export {
  MOVE_FAILED,
  NOT_THE_MOVES_FOLDER_TEXT,
  type MoveFailure,
  failureOf,
  MOVE_PENDING,
  MOVE_SAME_HOST,
  NOT_ENOUGH_DISK,
  MOVE_VERIFY_FAILED,
  PORT_NEEDED,
  ROUTED_SERVER_MOVE,
  MOVE_MARK_MISSING,
} from "./server-move/failures";
export { archiveReferenced } from "./server-move/hosts";
export { assertGamePort, movePreview } from "./server-move/routing";
export { awaitsConfirmation, leftOn } from "./server-move/record";
export { WARN_SECONDS_MAX, type MoveOptions, beginMove, requestMove } from "./server-move/begin";
export { driveMove } from "./server-move/drive";
export { listingDifference } from "./server-move/steps";
export { revertMove, NOTHING_TO_MARK, markMoveAgain } from "./server-move/going-back";
export { confirmMove, confirmOne } from "./server-move/confirmation";
export { NOTHING_TO_GIVE_UP, giveUpMove, giveUpWait } from "./server-move/give-up";
export { NO_TARGET_BACKUPS, keepTargetBackups, moveTargetBackups } from "./server-move/target-backups";
export { settleMoves, watchMoves } from "./server-move/settle";
export { activeMoveCount, movesAwaitingConfirmation, moveView } from "./server-move/view";
