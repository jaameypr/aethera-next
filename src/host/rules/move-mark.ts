/**
 * How a host says that a folder is not a move's (local/move-marker.ts): the
 * words of its refusal, which the panel matches on, as a runner sends them
 * on as they are. Kept here, where the panel may read them too.
 */

/** The start of the refusal of a folder that is not the move's. */
export const NOT_THE_MOVES_FOLDER = "The folder is not this move's: ";

/** Why a folder is not the move's, after NOT_THE_MOVES_FOLDER. */
export const WHY_NOT_THE_MOVES_FOLDER = {
  "no-folder": "it is not there",
  "not-a-folder": "it is not a folder",
  missing: "it holds no mark of a move",
  "not-plain": "its mark of a move is not a plain file",
  "too-large": "its mark of a move is larger than a mark can be",
  invalid: "its mark of a move is not one",
  "other-move": "it is marked for another move",
  "other-server": "its mark names another server",
} as const;

/**
 * The reasons after which the folder is the server's own but has lost the
 * move's mark (taken out by hand, by a plugin, or with an older backup put
 * back): a plain file of the mark's name, or none, which marking the folder
 * again replaces. A mark that names another server, or a link or a folder
 * of the mark's name, is not among them.
 */
const MARK_LOST: readonly string[] = [
  WHY_NOT_THE_MOVES_FOLDER.missing,
  WHY_NOT_THE_MOVES_FOLDER["too-large"],
  WHY_NOT_THE_MOVES_FOLDER.invalid,
  WHY_NOT_THE_MOVES_FOLDER["other-move"],
];

/** Whether a host's refusal says the folder lost the move's mark (MARK_LOST). */
export function saysMarkLost(message: string): boolean {
  return message.startsWith(NOT_THE_MOVES_FOLDER) && MARK_LOST.includes(message.slice(NOT_THE_MOVES_FOLDER.length));
}
