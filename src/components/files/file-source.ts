/**
 * What the file manager (file-manager.tsx) shows and changes, whatever is
 * behind it: the folder of a Docker server (server-file-source.ts), a
 * template of a CloudNet network, the folder of a static service. A source
 * speaks to its own routes and knows its own refusals; the manager knows
 * neither.
 *
 * Paths are relative to the source's folder, with `/` between the names; ""
 * is the folder itself. They come from the listing or from the manager's
 * user: the panel (and the node behind it) checks each one again.
 *
 * A method that fails throws an Error whose message is shown as it is, as
 * plain text in the user's language where the source knows the refusal. An
 * Error without a message is said in the manager's own words.
 */

/** A file or a folder as a source lists it. */
export interface FileEntry {
  name: string;
  path: string;
  isDirectory: boolean;
  size: number;
  modifiedAt: string;
  /** What a folder holds. None: it has not been read (`listsByFolder`). */
  children?: FileEntry[];
  /** A folder not all of whose entries are listed. */
  truncated?: boolean;
}

/** What a source can do: the manager offers nothing else. */
export interface FileSourceAbilities {
  /** Move an entry, or give it another name: `move`. */
  move: boolean;
  /** An empty file made here, by `write` with the version NO_FILE. */
  makeFile: boolean;
  /** An empty folder: `makeFolder`. */
  makeFolder: boolean;
  /** A folder with all it holds: `remove`. */
  removeFolder: boolean;
  /** A folder as one zip: `download`. */
  downloadFolder: boolean;
  /** The words for that, where it is no zip. */
  downloadFolderAs?: string;
  upload: boolean;
  /**
   * `list` gives one folder's own entries, and a folder is read when it is
   * opened. Otherwise `list("")` gives the whole tree at once.
   */
  listsByFolder: boolean;
}

/** A text file as it was read. */
export interface FileText {
  content: string;
  /**
   * What the file was when it was read, for `write` to compare with. None
   * where the source cannot tell: the last save then wins.
   */
  version?: string;
}

export interface FileUploadOptions {
  /** Ends the upload while it is on its way (an UploadError "cancelled"). */
  signal: AbortSignal;
  /** The id of an upload of this file that stopped (UploadStoppedError): it goes on from where it did. */
  goOn?: string;
  /** How much of the file has been sent, from 0 to 100. */
  onProgress: (percent: number) => void;
  /** The file is all there and is put in place: it cannot be taken back any more. */
  onAccepted: () => void;
  /** How far putting it in place is, from 0 to 100. */
  onFinishing: (percent: number) => void;
}

/** The version of a file that is not there: `write` with it makes the file, and changes none that is. */
export const NO_FILE = "none";

export interface FileSource {
  /** Which folder this is: the manager reads anew when it changes. */
  readonly key: string;
  readonly can: FileSourceAbilities;
  /** Rows shown of one folder (and of a search) until more are asked for; without it, all of them. */
  readonly rowsAtOnce?: number;
  /** Said before a folder is deleted and once it is, where that does not do all the words "deleted" say. */
  readonly folderDelete?: { ask: (path: string) => string; done: string };
  /** Said besides when somebody drops a folder, which no source takes: how its files get here all at once, where that is possible. */
  readonly folderDropHint?: string;

  /** The entries of `folder`: all below it too, unless `can.listsByFolder`. */
  list(folder: string): Promise<FileEntry[]>;
  /** A file for the editor. Throws a FileNotOpenedError for one the editor does not take. */
  read(path: string): Promise<FileText>;
  /**
   * Writes a file whole, and makes it where there is none. `seen` is the
   * version the edit began with: where the file is another one by now,
   * nothing is written and a FileChangedError is thrown. Without it the file
   * is replaced whatever it is. Answers the version it has now, if known.
   */
  write(path: string, content: string, seen?: string): Promise<{ version?: string }>;
  remove(path: string, isDirectory: boolean): Promise<void>;
  /**
   * Uploads a file to `path`, replacing one that is there. Fails with an
   * UploadError (upload-chunked.ts) when it was cancelled, and with an
   * UploadStoppedError when it can go on.
   */
  upload(path: string, file: File, options: FileUploadOptions): Promise<void>;
  /**
   * Where the browser gets the file (a folder: its zip) from. Asks first
   * whether the download may start, as a browser shows nothing of a refusal.
   */
  download(path: string, isDirectory: boolean): Promise<{ url: string; filename: string }>;
  /** Only where `can.makeFolder`. */
  makeFolder?(path: string): Promise<void>;
  /** Only where `can.move`. */
  move?(from: string, to: string): Promise<void>;
}

/** The editor does not take this file: the manager offers it as a download instead. */
export class FileNotOpenedError extends Error {
  constructor(readonly reason: "too-large" | "not-text") {
    super(reason);
    this.name = "FileNotOpenedError";
  }
}

/**
 * An upload stopped at the panel's full disk, which keeps what arrived: the
 * manager offers to go on with it, or lets go of it (discardStopped).
 */
export class UploadStoppedError extends Error {
  constructor(
    message: string,
    readonly uploadId: string,
  ) {
    super(message);
    this.name = "UploadStoppedError";
  }
}

/** Someone else saved the file since it was read: nothing was written. */
export class FileChangedError extends Error {
  constructor() {
    super("The file changed since it was read");
    this.name = "FileChangedError";
  }
}

/** The names of a path, each encoded for an address, the slashes between them kept. */
export function encodePath(path: string): string {
  return path.split("/").map(encodeURIComponent).join("/");
}

/** The folder an entry is in; "" for one at the top. */
export function folderOf(path: string): string {
  return path.split("/").slice(0, -1).join("/");
}
