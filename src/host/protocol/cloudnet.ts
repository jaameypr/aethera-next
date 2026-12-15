import { HostError } from "../errors";
import { amount, fail, finite, list, object, whole } from "./check";

/**
 * What the panel may ask of a CloudNet runner, and what it answers (the
 * CloudNet orders of messages.ts). Checked by the runner before it acts and
 * by the panel when it reads an answer: exact fields, types and ranges.
 *
 * The REST relay hands the panel CloudNet's own REST API on the node, with
 * the runner's REST user (global admin): a method and a path the relay
 * allows (RELAY_ALLOWED), a query and a JSON body, never a header. What it
 * grants is CloudNet admin, and CloudNet admin is code execution as the
 * user `cloudnet` (its node config names the java every service starts, a
 * module is a jar it loads). So the path list is no boundary against a
 * panel that is taken over; the boundaries are elsewhere:
 *   - the relay reaches http://127.0.0.1:<restPort> only (rest.ts), and
 *     CloudNet's REST and node ports are never opened;
 *   - CloudNet runs as its own user, `cloudnet`, which is neither root nor
 *     the runner's;
 *   - ufw changes only through the root helper and its port rules.
 * The list keeps the relay to what the panel's pages use, so that a new
 * endpoint of a later module-rest is refused until it is reviewed.
 *
 * Pure: it is bundled into the panel and into the CloudNet runner.
 */

export const RELAY_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;
export type RelayMethod = (typeof RELAY_METHODS)[number];
/** A relayed body as JSON, and a relayed answer's body: less than this many bytes, and at most this many. */
export const RELAY_BODY_MAX = 1_048_576;
export const RELAY_PATH_MAX = 2048;
/** Entries of a relayed call's query. */
export const RELAY_QUERY_MAX = 32;

/** CloudNet's node listener and its REST API: on 127.0.0.1 only, and never opened. */
export const CLOUDNET_NODE_PORT = 1410;
export const CLOUDNET_REST_PORT = 2812;
/** Kept free for the network between CloudNet nodes (clusters). */
export const WIREGUARD_PORT = 51820;
/** The proxy's port when the install names none: open from the install on, and fixed. */
export const PROXY_PORT_DEFAULT = 25565;
/**
 * The name every node's CloudNet has for the address a proxy listens on to be
 * reached from outside (`ipAliases` in its config). The node itself stays on
 * 127.0.0.1, so only a task that is given this name is reachable: a proxy's.
 */
export const PUBLIC_ADDRESS_NAME = "public";
/** Ports the panel may have opened on a CloudNet node at once. */
export const OPEN_PORTS_MAX = 64;
/** Every port below this is refused. */
export const PORT_MIN = 1024;

const QUERY_NAME = /^[A-Za-z0-9_.-]{1,64}$/;
const QUERY_VALUE_MAX = 1024;
const CONTENT_TYPE_MAX = 256;
/** CloudNet's version as the installer pinned it. */
const CLOUDNET_VERSION_MAX = 64;
/** The SSH ports and the proxy a list names as fixed. */
const FIXED_PORTS_MAX = 17;

/** Every character but control, format, private-use and unassigned ones (and no line break). */
function isPrintable(value: string): boolean {
  return !/\p{C}/u.test(value);
}

/** The CloudNet version a runner says it runs: printable, 1 to 64 characters. */
export function isCloudnetVersion(value: unknown): value is string {
  return typeof value === "string" && value.length >= 1 && value.length <= CLOUDNET_VERSION_MAX && isPrintable(value);
}

// ---------------------------------------------------------------------------
// A command of the node's console (#57)
// ---------------------------------------------------------------------------

/** Characters of a console command, at most. */
export const CONSOLE_COMMAND_MAX = 1024;

/** A node's uniqueId in its cluster, as the command path names it: one plain path segment. */
export const CLOUDNET_NODE_ID = /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,63}$/;

/**
 * The console words of CloudNet's REST module: its one root, which has no
 * alias (`help` of CloudNet 4.0.0-RC17 with module-rest 0.5.1).
 */
export const REST_COMMAND_WORDS: readonly string[] = ["rest"];

/** CloudNet's command on a proxy, with its alias: typed into the proxy's own console, it runs a command of the node. */
const PROXY_COMMAND_WORDS: readonly string[] = ["cloudnet", "cloud"];
/** What `service <name> …` takes before a line for that service's console, with its alias. */
const SERVICE_COMMAND_WORDS: readonly string[] = ["command", "cmd"];

/**
 * Whether CloudNet may read `typed` as the console word `word` (given in
 * lower case). It compares without case the Java way, where U+017F counts as
 * an S, so lower case alone would let `re\u017Ft` through as another word.
 * Compatibility forms (fullwidth letters, ligatures) count as well: stricter
 * than CloudNet, and no real command is written in them.
 */
function isConsoleWord(typed: string, word: string): boolean {
  const plain = typed.normalize("NFKC");
  return (
    plain.toLowerCase() === word ||
    typed.toUpperCase() === word.toUpperCase() ||
    plain.toUpperCase().toLowerCase() === word
  );
}

/**
 * The words of a command as CloudNet splits it, each in one plain form for a
 * comparison (isConsoleWord's). White space of any kind separates them: it
 * trims and splits on all of Unicode's. Leading slashes are dropped, as the
 * in-game form of a command has one (CloudNet itself knows no such command).
 */
export function consoleWords(command: string): string[] {
  return splitCommand(command).map((word) => word.normalize("NFKC").toUpperCase().toLowerCase());
}

/** The words of a command as they were typed, split the same way. */
export function splitCommand(command: string): string[] {
  return command
    .replace(/^[\s/]+/u, "")
    .split(/\s+/u)
    .filter((word) => word !== "");
}

/**
 * Whether the command is one of CloudNet's REST module (`rest user …`),
 * which creates and deletes REST users and their scopes. Also where a proxy
 * would hand it to the node: `cloudnet rest …` (or `cloud`) at the start of
 * the line, or at the start of one for a service's console (`service Proxy-1
 * command cloudnet rest …`). In another place the two words are a text, such
 * as a chat message, and no command.
 *
 * This is defence in depth, not a boundary: it keeps a REST user from being
 * made by mistake, or by somebody who only knows the plain way. Who may use
 * this console runs code on the node as the user `cloudnet`: a task names
 * the java its services start, templates hold plugins, and either can make a
 * REST user, by CloudNet's driver or in its database, without a command that
 * is seen here. Nor does this see a proxy's alias for the command, another
 * plugin that runs commands, or a wrapper around one. What does hold is the
 * split of the users on the node (the runner is not `cloudnet`), that every
 * command is logged, and that the relay takes no path but RELAY_ALLOWED's.
 */
export function isRestCommand(command: string): boolean {
  const words = splitCommand(command);
  const isOneOf = (typed: string | undefined, known: readonly string[]) =>
    typed !== undefined && known.some((word) => isConsoleWord(typed, word));
  if (isOneOf(words[0], REST_COMMAND_WORDS)) return true;
  // A service's console may take its line with a slash or in quotes.
  const bare = words.map((word) => word.replace(/^["'/]+|["']+$/g, ""));
  return bare.some(
    (word, at) =>
      isOneOf(word, PROXY_COMMAND_WORDS) &&
      isOneOf(bare[at + 1], REST_COMMAND_WORDS) &&
      (at === 0 || isOneOf(bare[at - 1], SERVICE_COMMAND_WORDS)),
  );
}

/**
 * Why `command` is not one plain line, or null: a text of 1 to
 * CONSOLE_COMMAND_MAX characters, on one line and of visible characters only
 * (no control, format, private-use or unassigned one, no line or paragraph
 * separator), not blank. The text says nothing of the command itself: it
 * travels as a refusal and is logged.
 */
function commandLineProblem(command: unknown): string | null {
  if (typeof command !== "string") return "The command is not a text";
  if (command.length < 1 || command.length > CONSOLE_COMMAND_MAX) {
    return `A command has 1 to ${CONSOLE_COMMAND_MAX} characters`;
  }
  if (/[\p{C}\p{Zl}\p{Zp}]/u.test(command)) return "A command is one line without control or invisible characters";
  if (command.trim() === "") return "The command is blank";
  return null;
}

/** Why `command` is not one the node's console is given, or null: no plain line, or one of the REST module. */
export function consoleCommandProblem(command: unknown): string | null {
  const problem = commandLineProblem(command);
  if (problem) return problem;
  if (isRestCommand(command as string)) return "The commands of CloudNet's REST module are not taken from the panel";
  return null;
}

/**
 * Whether a line for a service's console is CloudNet's own command on a
 * proxy (`cloudnet …`, or `cloud`): it runs a command of the node, as the
 * node's console does, for whoever can type it there. The console of a
 * service is for people who may not use the node's, so it does not take it,
 * on a server neither. Defence in depth, not a boundary: a plugin may know
 * other names for it.
 */
export function isCloudnetCommand(command: string): boolean {
  const first = command.split(/\s+/u).map((word) => word.replace(/^["'/]+|["']+$/g, "")).find((word) => word !== "");
  // `plugin:command` is the same command.
  const name = first?.slice(first.lastIndexOf(":") + 1);
  return name !== undefined && PROXY_COMMAND_WORDS.some((word) => isConsoleWord(name, word));
}

/**
 * Why `command` is not one a service's console is given (#59), or null: no
 * plain line, or CloudNet's own command. CloudNet writes it to the service's
 * input as it is, where each line of it would run as a command.
 */
export function serviceCommandProblem(command: unknown): string | null {
  const problem = commandLineProblem(command);
  if (problem) return problem;
  if (isCloudnetCommand(command as string)) return "CloudNet's own command is not taken in a service's console";
  return null;
}

/** CloudNet's id of one run of a service (a UUID in lower case), as the paths below take it: never its name, which the next one may have. */
export const SERVICE_ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
/** A task's name, as CloudNet takes it. */
export const TASK_NAME = /^[A-Za-z0-9._*-]{1,128}$/;
/**
 * What a service's lifecycle can be set to. Not `restart`, which module-rest
 * has too: CloudNet answers it as done also for a service that it deletes
 * when it stops, and which is gone then. The panel stops it, and starts it.
 */
export const SERVICE_TARGETS: readonly string[] = ["start", "stop"];

/** The path of the service `id` (SERVICE_ID), or of one thing below it. */
export function servicePath(id: string, what?: "logLines" | "lifecycle" | "command"): string {
  if (typeof id !== "string" || !SERVICE_ID.test(id)) fail("Not the id of a service");
  return `/api/v3/service/${id}${what ? `/${what}` : ""}`;
}
/** Where a service is made of a task. */
export const CREATE_SERVICE_PATH = "/api/v3/service/create/taskName";

/** The path of the command endpoint of the node `nodeId` (its uniqueId in the cluster). */
export function consoleCommandPath(nodeId: string): string {
  if (typeof nodeId !== "string" || !CLOUDNET_NODE_ID.test(nodeId)) fail("Not the id of a CloudNet node");
  return `/api/v3/cluster/${nodeId}/command`;
}

/** The path that lets the node `nodeId` of the cluster start no new services, or start them again (#63). */
export function drainPath(nodeId: string): string {
  if (typeof nodeId !== "string" || !CLOUDNET_NODE_ID.test(nodeId)) fail("Not the id of a CloudNet node");
  return `/api/v3/cluster/${nodeId}/drain`;
}

// ---------------------------------------------------------------------------
// Players of the network (#62)
// ---------------------------------------------------------------------------

/** A player's id as the panel sends it: the UUID in lower case, with its hyphens. */
export const PLAYER_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** A CloudNet service's name, as the `target` of a send names it: one plain word, Task-1. */
export const CLOUDNET_SERVICE_NAME = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/;
/** Characters of a kick reason, at most. */
export const KICK_REASON_MAX = 100;
/** What CloudNet gets for a kick the user gave no reason for (its endpoint needs one). */
export const KICK_REASON_DEFAULT = "You were removed from the network.";
/**
 * What a reason may not hold. CloudNet reads the text with Bungee's legacy
 * and JSON forms: a section sign or an ampersand makes a colour or a style,
 * a brace or bracket at the start a whole JSON component (click events
 * included), angle brackets and a backslash are markup of other kinds, and a
 * quote has no use in a plain line.
 */
const KICK_REASON_FORBIDDEN = /[\u00a7&<>{}\[\]\\"]/u;

/**
 * Why `reason` is not a kick reason, or null: a text of 1 to KICK_REASON_MAX
 * characters on one line, of visible characters only, with no formatting
 * (see KICK_REASON_FORBIDDEN) and not blank. Never a second command: a
 * line break or any control character is refused.
 */
export function kickReasonProblem(reason: unknown): string | null {
  if (typeof reason !== "string") return "The reason is not a text";
  if (reason.length < 1 || reason.length > KICK_REASON_MAX) return `A reason has 1 to ${KICK_REASON_MAX} characters`;
  if (/[\p{C}\p{Zl}\p{Zp}]/u.test(reason)) return "A reason is one line without control or invisible characters";
  if (KICK_REASON_FORBIDDEN.test(reason)) return "A reason is plain text: no colour codes, markup or quotes";
  if (reason.trim() === "") return "The reason is blank";
  return null;
}

/** The path of a player's kick endpoint. */
export function playerKickPath(playerId: string): string {
  if (typeof playerId !== "string" || !PLAYER_ID.test(playerId)) fail("Not the id of a player");
  return `/api/v3/player/online/${playerId}/kick`;
}

/** The path of the endpoint that sends a player to a service; the service is its query `target`. */
export function playerSendPath(playerId: string): string {
  if (typeof playerId !== "string" || !PLAYER_ID.test(playerId)) fail("Not the id of a player");
  return `/api/v3/player/online/${playerId}/connectService`;
}

// ---------------------------------------------------------------------------
// Templates (#60)
// ---------------------------------------------------------------------------

/**
 * A template's storage, prefix and name: one plain path segment each, as the
 * relay's paths have them. CloudNet checks none of them (it resolves
 * `<storage>/<prefix>/<name>/<path>` as it is, so a `..` or an absolute path
 * would leave the template); this form and templateFileProblem's are what
 * keeps a call inside it, on the panel and again on the runner.
 */
const TEMPLATE_PART = /^[A-Za-z0-9_-][A-Za-z0-9_.~-]{0,63}$/;
/** Characters of a path inside a template: what a value of the relay's query may have. */
export const TEMPLATE_FILE_PATH_MAX = QUERY_VALUE_MAX;
/** Bytes of one name in it: what a Linux file system takes. */
const FILE_NAME_MAX_BYTES = 255;

export interface TemplateRef {
  storage: string;
  prefix: string;
  name: string;
}

export function isTemplatePart(value: unknown): value is string {
  return typeof value === "string" && TEMPLATE_PART.test(value);
}

/** The path of a template's endpoint: `rest` is "" for the template itself, or "file/info" and the like. */
export function templatePath(t: TemplateRef, rest = ""): string {
  if (!isTemplatePart(t.storage) || !isTemplatePart(t.prefix) || !isTemplatePart(t.name)) fail("Not a template");
  return `/api/v3/template/${t.storage}/${t.prefix}/${t.name}${rest ? `/${rest}` : ""}`;
}

/**
 * Why `path` does not name a file or folder inside a template, or null:
 * names with `/` between them, none of them empty (so it is not absolute),
 * `.` or `..`, and no backslash, control, format or line separator
 * character.
 */
export function templateFileProblem(path: unknown): string | null {
  if (typeof path !== "string") return "The path is not a text";
  if (path.length < 1 || path.length > TEMPLATE_FILE_PATH_MAX) return `A path has 1 to ${TEMPLATE_FILE_PATH_MAX} characters`;
  if (/[\p{C}\p{Zl}\p{Zp}]/u.test(path)) return "A path has no control or invisible characters";
  if (path.includes("\\")) return "A path has no backslash";
  for (const name of path.split("/")) {
    if (name === "") return "A path is relative and has no empty part";
    if (name === "." || name === "..") return "A path has no . or .. in it";
    if (Buffer.byteLength(name) > FILE_NAME_MAX_BYTES) return `A name has at most ${FILE_NAME_MAX_BYTES} bytes`;
  }
  return null;
}

/** A file in a template, whole: the most that is sent to one. */
export const TEMPLATE_UPLOAD_MAX_BYTES = 1024 * 1024 * 1024;
/** A file of a template, or a template as a zip: the most that is fetched. */
export const TEMPLATE_DOWNLOAD_MAX_BYTES = 2 * 1024 * 1024 * 1024;
/** The list of all files of a template, as CloudNet's JSON: what the largest the panel shows takes (FILE_TREE_MAX_ENTRIES). */
export const TEMPLATE_LIST_MAX_BYTES = 10 * 1024 * 1024;

const TEMPLATE = "\\/api\\/v3\\/template\\/[A-Za-z0-9_-][A-Za-z0-9_.~-]{0,63}\\/[A-Za-z0-9_-][A-Za-z0-9_.~-]{0,63}\\/[A-Za-z0-9_-][A-Za-z0-9_.~-]{0,63}";
/** The endpoint `rest` of any template, and nothing below it. */
function ofTemplate(rest = ""): RegExp {
  return new RegExp(`^${TEMPLATE}${rest ? `\\/${rest.replaceAll("/", "\\/")}` : ""}$`);
}

// ---------------------------------------------------------------------------
// The REST relay
// ---------------------------------------------------------------------------

export interface RestCall {
  method: RelayMethod;
  /** Under /api/v3/: a pair of RELAY_ALLOWED with the method (relayCallProblem). */
  path: string;
  query: Record<string, string>;
  /** Sent as JSON; none for a GET. */
  body?: unknown;
}

const RELAY_PATH = /^\/api\/v3(\/[A-Za-z0-9_~-][A-Za-z0-9_.~-]*)+$/;

/**
 * The calls the relay makes, as (method, path) pairs: every other one is
 * refused (PATH_REFUSED) before anything is sent. Checked against the
 * routes of module-rest 0.5.1 (V3HttpHandlerNode, V3HttpHandlerCluster).
 * Pairs are added one by one, each reviewed.
 *
 *   GET  /api/v3/node                     the node's info, its uniqueId in it
 *   GET  /api/v3/node/ping                a ping, with no body worth reading
 *   GET  /api/v3/node/logLines            the last log lines (#57), which
 *                                         hold no credentials, at any level
 *   POST /api/v3/cluster/<node>/command   one line for the node's console
 *                                         (#57)
 *   PATCH /api/v3/cluster/<node>/drain    no new services on that node of the
 *                                         cluster, or again (`draining`, a
 *                                         query of true or false; no body)
 *                                         (#63)
 *   GET  /api/v3/cluster                  the cluster's nodes (#58), connected
 *                                         or not, draining or not (#63)
 *   GET  /api/v3/service                  the cluster's services (#58)
 *   GET  /api/v3/task                     the tasks (#58)
 *   GET  /api/v3/player/online            the players online, 25 at most
 *                                         (#58)
 *   POST /api/v3/player/online/<uuid>/kick
 *                                         kicks one online player (#62); the
 *                                         player is a UUID in checked form
 *   POST /api/v3/player/online/<uuid>/connectService
 *                                         sends one online player to a
 *                                         service, named by the query
 *                                         `target` (#62)
 *   GET  /api/v3/service/<id>             one service (#59)
 *   GET  /api/v3/service/<id>/logLines    the last lines of its console (#59)
 *   PATCH /api/v3/service/<id>/lifecycle  starts or stops it, and nothing
 *                                         else (#59)
 *   POST /api/v3/service/<id>/command     one line for its console (#59)
 *   POST /api/v3/service/create/taskName  makes and starts the next service
 *                                         of a task (#59): CloudNet forgets
 *                                         a static service when the node
 *                                         restarts, and this is how it
 *                                         comes back
 *   GET  /api/v3/templateStorage          the names of the template storages
 *   GET  /api/v3/templateStorage/<storage>/templates
 *                                         the templates of one
 *   POST <template>/create                an empty template (#60); <template>
 *                                         is /api/v3/template/<storage>/
 *                                         <prefix>/<name>
 *   DELETE <template>                     the template with all it holds
 *   GET  <template>/exists                whether it is there
 *   POST <template>/directory/create      an empty folder in it
 *   GET  <template>/file/exists           whether a file or folder is there
 *   DELETE <template>/file                one file (CloudNet removes no folder)
 *
 * The answers of the four of #58, and of those of #59 that name a service,
 * hold more than the panel's pages need:
 * passwords in environment variables and Java options, players' addresses.
 * module-rest has no narrower ones, so the runner takes that out before they
 * leave the node (leftOutOf), and what plugins say that the panel does not
 * read (KEPT_PROPERTIES).
 *
 * What a template holds is code the node runs: changing it is
 * network.templates. Its files themselves go as bytes, by orders of their
 * own (BULK_PATHS). The template pairs take no body, and only the query
 * QUERY_RULES names, so no path in one leaves its template.
 *
 * The command pair has a rule for its body (BODY_RULES), which parseRestCall
 * applies on both sides: exactly `{"command": <text>}`, and the text one
 * consoleCommandProblem finds nothing wrong with. So the runner refuses a
 * plain command of the REST module by itself, whatever the panel sends:
 * defence in depth, not a boundary, as this console is code execution as
 * `cloudnet` (isRestCommand says what it does not see).
 *
 * The three pairs of #59 that change something have their rules there too:
 * the lifecycle is one of SERVICE_TARGETS, a command one line that
 * serviceCommandProblem finds nothing wrong with, and a new service nothing
 * but the name of its task.
 *
 * A pair that changes something takes no query but the one its rule names
 * (QUERY_RULES); without a rule, none.
 *
 * Never allowed, whatever a later feature wants (module-rest 0.5.1):
 *   - auth*, user*, module/cloudnet-rest*: CloudNet's tokens and REST users;
 *   - database*: the node's databases hold the REST users
 *     (cloudnet_rest_users), their hashes, and let them be written or
 *     cleared;
 *   - module/* writes (load, unload, uninstall, config) and module/reload:
 *     a module is a jar the node runs;
 *   - PUT node/config: the java every service starts, the listeners, the
 *     IP whitelist;
 *   - cluster itself with POST, PUT and DELETE: the node would connect out
 *     to another host;
 *   - serviceVersion/load and serviceVersion/install: the node fetches any
 *     URL (SSRF from the node);
 *   - DELETE service/<id> and service/<id>/deleteFiles: the second removes
 *     the files of a static service;
 *   - service/create/serviceConfig and service/create/task: their body names
 *     the java and its options, code on the node.
 */
export type RelayPairs = ReadonlyArray<readonly [RelayMethod, RegExp]>;

export const RELAY_ALLOWED: RelayPairs = [
  ["GET", /^\/api\/v3\/node$/],
  ["GET", /^\/api\/v3\/node\/ping$/],
  ["GET", /^\/api\/v3\/node\/logLines$/],
  ["POST", /^\/api\/v3\/cluster\/[A-Za-z0-9_-][A-Za-z0-9_.-]{0,63}\/command$/],
  ["GET", /^\/api\/v3\/cluster$/],
  ["PATCH", /^\/api\/v3\/cluster\/[A-Za-z0-9_-][A-Za-z0-9_.-]{0,63}\/drain$/],
  ["GET", /^\/api\/v3\/service$/],
  ["GET", /^\/api\/v3\/task$/],
  ["GET", /^\/api\/v3\/player\/online$/],
  ["POST", /^\/api\/v3\/player\/online\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/kick$/],
  ["POST", /^\/api\/v3\/player\/online\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/connectService$/],
  ["GET", /^\/api\/v3\/service\/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/],
  ["GET", /^\/api\/v3\/service\/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}\/logLines$/],
  ["PATCH", /^\/api\/v3\/service\/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}\/lifecycle$/],
  ["POST", /^\/api\/v3\/service\/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}\/command$/],
  ["POST", /^\/api\/v3\/service\/create\/taskName$/],
  ["GET", /^\/api\/v3\/templateStorage$/],
  ["GET", /^\/api\/v3\/templateStorage\/[A-Za-z0-9_-][A-Za-z0-9_.~-]{0,63}\/templates$/],
  ["POST", ofTemplate("create")],
  ["DELETE", ofTemplate()],
  ["GET", ofTemplate("exists")],
  ["POST", ofTemplate("directory/create")],
  ["GET", ofTemplate("file/exists")],
  ["DELETE", ofTemplate("file")],
];

/**
 * The fields the runner takes out of an answer, at any depth, by method and
 * path: where a task or a service may carry a password (its variables, Java
 * options, parameters and download addresses), a player's address, and the
 * list of every thread of a process, most of an answer's size.
 */
const CONFIGURATION: ReadonlySet<string> = new Set([
  "environmentVariables", "jvmOptions", "processParameters", "includes", "deployments", "threads",
]);
const LEFT_OUT: ReadonlyArray<readonly [RelayMethod, RegExp, ReadonlySet<string>]> = [
  ["GET", /^\/api\/v3\/(cluster|service|task)$/, CONFIGURATION],
  ["GET", /^\/api\/v3\/service\/[^/]+$/, CONFIGURATION],
  ["POST", /^\/api\/v3\/service\/create\/taskName$/, CONFIGURATION],
  [
    "GET",
    /^\/api\/v3\/player\/online$/,
    new Set(["address", "listener", "xBoxId", "lastNetworkPlayerProxyInfo", "onlineProperties"]),
  ],
];
/**
 * In these answers, all that goes on of an object named `properties`: what a
 * plugin has its service or a player say, in any size and shape. These are
 * the names the panel reads, and they go on as single values only.
 */
export const KEPT_PROPERTIES: ReadonlySet<string> = new Set([
  "isJavaProxy", "isPeProxy", "Online", "State", "Motd", "Extra", "Online-Count", "Max-Players",
]);
/** Bytes of CloudNet's answer the runner goes through to take fields out; what is left is RELAY_BODY_MAX at most. */
export const RELAY_WHOLE_MAX = 16 * 1_048_576;

/** The fields the runner takes out of the answer to this call; null: it goes as it is. */
export function leftOutOf(method: string, path: string): ReadonlySet<string> | null {
  return LEFT_OUT.find(([one, pattern]) => one === method && pattern.test(path))?.[2] ?? null;
}

/**
 * What the body of a pair must be, by method and path: each rule throws a
 * ProtocolError for any other (for no body at all too). Kept apart from
 * RELAY_ALLOWED and written out in full, so that a pair added later gets no
 * rule, and no exception from one, by accident.
 */
const BODY_RULES: ReadonlyArray<readonly [RelayMethod, RegExp, (body: unknown) => void]> = [
  [
    "POST",
    /^\/api\/v3\/cluster\/[^/]+\/command$/,
    (body) => {
      const problem = consoleCommandProblem(object(body, ["command"]).command);
      if (problem) fail(problem);
    },
  ],
  ["PATCH", /^\/api\/v3\/service\/[^/]+\/lifecycle$/, noBody],
  [
    "POST",
    /^\/api\/v3\/service\/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}\/command$/,
    (body) => {
      const problem = serviceCommandProblem(object(body, ["command"]).command);
      if (problem) fail(problem);
    },
  ],
  [
    "POST",
    /^\/api\/v3\/service\/create\/taskName$/,
    (body) => {
      const { taskName } = object(body, ["taskName"]);
      if (typeof taskName !== "string" || !TASK_NAME.test(taskName)) fail("Not the name of a task");
    },
  ],
  [
    "POST",
    /^\/api\/v3\/player\/online\/[^/]+\/kick$/,
    (body) => {
      const problem = kickReasonProblem(object(body, ["kickMessage"]).kickMessage);
      if (problem) fail(problem);
    },
  ],
  [
    "POST",
    /^\/api\/v3\/player\/online\/[^/]+\/connectService$/,
    (body) => {
      // The target is in the query; a body would be ignored by CloudNet, so none is taken.
      if (body !== undefined) fail("A send takes no body");
    },
  ],
  ["PATCH", /^\/api\/v3\/cluster\/[^/]+\/drain$/, noBody],
  ["POST", ofTemplate("create"), noBody],
  ["DELETE", ofTemplate(), noBody],
  ["POST", ofTemplate("directory/create"), noBody],
  ["DELETE", ofTemplate("file"), noBody],
];

function noBody(body: unknown): void {
  if (body !== undefined) fail("This call carries no body");
}

/** A query of exactly these names. */
function queryOf(query: Record<string, string>, names: string[]): void {
  object(query, names);
}

/** A query of one `path`, in its checked form. */
function pathQuery(query: Record<string, string>): void {
  queryOf(query, ["path"]);
  const problem = templateFileProblem(query.path);
  if (problem) fail(problem);
}

/** A query of one `name`, with one of `values`. */
function oneOf(name: string, values: readonly string[]): (query: Record<string, string>) => void {
  return (query) => {
    queryOf(query, [name]);
    if (!values.includes(query[name])) fail(`Not a value for ${name}`);
  };
}

/**
 * What the query of a pair must be, as BODY_RULES for a body. CloudNet
 * resolves a path in it as it stands, so each is checked here. A pair that
 * changes something and has no rule here takes no query at all; a GET without
 * one takes any.
 */
const QUERY_RULES: ReadonlyArray<readonly [RelayMethod, RegExp, (query: Record<string, string>) => void]> = [
  ["PATCH", /^\/api\/v3\/cluster\/[^/]+\/drain$/, oneOf("draining", ["true", "false"])],
  ["PATCH", /^\/api\/v3\/service\/[^/]+\/lifecycle$/, oneOf("target", SERVICE_TARGETS)],
  // A service is made to be started.
  ["POST", /^\/api\/v3\/service\/create\/taskName$/, oneOf("start", ["true"])],
  ["GET", ofTemplate("exists"), (q) => queryOf(q, [])],
  ["POST", ofTemplate("directory/create"), pathQuery],
  ["GET", ofTemplate("file/exists"), pathQuery],
  ["DELETE", ofTemplate("file"), pathQuery],
  [
    "POST",
    /^\/api\/v3\/player\/online\/[^/]+\/connectService$/,
    (query) => {
      const names = Object.keys(query);
      if (names.length !== 1 || names[0] !== "target" || !CLOUDNET_SERVICE_NAME.test(query.target)) {
        fail("A send takes the query target=<service name> and no other");
      }
    },
  ],
];

/** For tests only: other pairs than RELAY_ALLOWED, to reach the rules for a body. */
export interface RelayCheckOptions {
  allowed?: RelayPairs;
}

/**
 * Why the relay does not take `path` with any method, or null if some
 * allowed pair names it. First the path's form: under /api/v3/, plain
 * segments (no `%`, no dot segment, no query or fragment, no backslash), at
 * most RELAY_PATH_MAX characters. Then RELAY_ALLOWED.
 */
export function relayPathProblem(path: string, o: RelayCheckOptions = {}): string | null {
  const allowed = o.allowed ?? RELAY_ALLOWED;
  if (typeof path !== "string") return "The path is not a text";
  if (path.length > RELAY_PATH_MAX) return `The path is longer than ${RELAY_PATH_MAX} characters`;
  if (!RELAY_PATH.test(path)) return "The path is not one under /api/v3/ of plain segments";
  const segments = path.split("/").slice(3);
  if (segments.some((segment) => segment === "." || segment === "..")) return "The path holds a dot segment";
  if (!allowed.some(([, pattern]) => pattern.test(path))) return "The relay does not take this path";
  return null;
}

/** Why the relay does not make the call `method` `path`, or null if RELAY_ALLOWED names the pair. */
export function relayCallProblem(method: string, path: string, o: RelayCheckOptions = {}): string | null {
  const problem = relayPathProblem(path, o);
  if (problem) return problem;
  if (!(o.allowed ?? RELAY_ALLOWED).some(([one, pattern]) => one === method && pattern.test(path))) {
    return `The relay does not take ${String(method).slice(0, 16)} for this path`;
  }
  return null;
}

function query(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail("Not a query");
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length > RELAY_QUERY_MAX) fail(`A query of more than ${RELAY_QUERY_MAX} entries`);
  for (const [name, v] of entries) {
    if (!QUERY_NAME.test(name)) fail("Not a name in the query");
    if (typeof v !== "string" || v.length > QUERY_VALUE_MAX || !isPrintable(v)) fail("Not a value in the query");
  }
  // Own properties whatever their names (fromEntries defines, it does not assign).
  return Object.fromEntries(entries) as Record<string, string>;
}

/** The bytes of `body` as the relay sends it (JSON). */
export function relayBodyBytes(body: unknown): number {
  const json = JSON.stringify(body);
  if (typeof json !== "string") fail("Not a body that can be sent as JSON");
  return Buffer.byteLength(json);
}

/**
 * A call for the relay. Throws a ProtocolError for one that is malformed or
 * whose body or query is not what its pair takes (BODY_RULES), a HostError
 * PATH_REFUSED for a path the relay does not take, and a HostError TOO_LARGE
 * for a body of RELAY_BODY_MAX bytes or more.
 */
export function parseRestCall(v: unknown, o: RelayCheckOptions = {}): RestCall {
  const c = object(v, ["method", "path", "query"], ["body"]);
  if (typeof c.method !== "string" || !(RELAY_METHODS as readonly string[]).includes(c.method)) {
    fail("Not a method the relay takes");
  }
  if (typeof c.path !== "string") fail("Not a path");
  const problem = relayCallProblem(c.method, c.path, o);
  if (problem) throw new HostError("PATH_REFUSED", problem);
  const call: RestCall = { method: c.method as RelayMethod, path: c.path, query: query(c.query) };
  if (c.body !== undefined) {
    if (call.method === "GET") fail("A GET carries no body");
    if (relayBodyBytes(c.body) >= RELAY_BODY_MAX) {
      throw new HostError("TOO_LARGE", `The body is larger than the relay takes (${RELAY_BODY_MAX} bytes)`);
    }
    call.body = c.body;
  }
  for (const [method, pattern, check] of BODY_RULES) {
    if (method === call.method && pattern.test(call.path)) check(call.body);
  }
  const rules = QUERY_RULES.filter(([method, pattern]) => method === call.method && pattern.test(call.path));
  for (const [, , check] of rules) check(call.query);
  if (rules.length === 0 && call.method !== "GET") queryOf(call.query, []);
  return call;
}

/** What CloudNet answered, as it answered it (but for leftOutOf): its status (a redirect too, never followed), its type and its body. */
export interface RestAnswer {
  status: number;
  contentType: string | null;
  body: string;
}

export function parseRestAnswer(value: unknown): RestAnswer {
  const o = object(value, ["status", "contentType", "body"]);
  const status = whole(o.status, 100, 599, "an HTTP status");
  let contentType: string | null = null;
  if (o.contentType !== null) {
    if (typeof o.contentType !== "string" || o.contentType.length > CONTENT_TYPE_MAX || !isPrintable(o.contentType)) {
      fail("Not a content type");
    }
    contentType = o.contentType;
  }
  if (typeof o.body !== "string" || o.body.length > RELAY_BODY_MAX) fail("Not a body the relay answers");
  return { status, contentType, body: o.body };
}

// ---------------------------------------------------------------------------
// Bytes to and from CloudNet's REST API (#60)
// ---------------------------------------------------------------------------

/**
 * What goes as bytes, each way, with its query: the files of templates, and
 * nothing else. The bytes move as a transfer (pieces of bounded size, each
 * with its checksum: transfer.ts on both sides), never in an order.
 *
 *   cloudnet.restUpload    POST <template>/file/create     a file, whole
 *   cloudnet.restDownload  GET  <template>/file/download   a file
 *                          GET  <template>/download        all of it as a zip
 *                          GET  <template>/directory/list  the list of all its
 *                                                          files, as JSON
 *
 * <template>/deploy, which unpacks a zip, is not here: CloudNet takes a body
 * of 5 MiB at most, held whole in memory, and answers 204 also for a zip it
 * could not read. The panel unpacks a zip itself and sends its files.
 */
const BULK_PATHS: Record<"up" | "down", ReadonlyArray<readonly [RegExp, (query: Record<string, string>) => void]>> = {
  up: [[ofTemplate("file/create"), pathQuery]],
  down: [
    [ofTemplate("file/download"), pathQuery],
    [ofTemplate("download"), (q) => queryOf(q, [])],
    [
      ofTemplate("directory/list"),
      (q) => {
        queryOf(q, ["deep"]);
        // Without it CloudNet leaves the folders out.
        if (q.deep !== "true") fail("Not a list of all files");
      },
    ],
  ],
};

/** A transfer's id, as the panel names it in an order. */
const TRANSFER_ID = /^[A-Za-z0-9_-]{22}$/;

export interface BulkDownload {
  path: string;
  query: Record<string, string>;
  /** Where the bytes go: a transfer the panel opened. */
  transfer: string;
}

export interface BulkUpload extends BulkDownload {
  /** Bytes of the file: exactly as many come. */
  size: number;
}

function bulkCall(way: "up" | "down", c: Record<string, unknown>): BulkDownload {
  if (typeof c.path !== "string") fail("Not a path");
  const path = c.path;
  const rule = path.length <= RELAY_PATH_MAX ? BULK_PATHS[way].find(([pattern]) => pattern.test(path)) : undefined;
  if (!rule) throw new HostError("PATH_REFUSED", "The relay does not take this path");
  const q = query(c.query);
  rule[1](q);
  if (typeof c.transfer !== "string" || !TRANSFER_ID.test(c.transfer)) fail("Not a transfer");
  return { path, query: q, transfer: c.transfer };
}

/** What `cloudnet.restUpload` takes. Throws as parseRestCall does. */
export function parseBulkUpload(value: unknown): BulkUpload {
  const c = object(value, ["path", "query", "transfer", "size"]);
  const call = bulkCall("up", c);
  if (typeof c.size === "number" && c.size > TEMPLATE_UPLOAD_MAX_BYTES) {
    throw new HostError("TOO_LARGE", `A file in a template may have at most ${TEMPLATE_UPLOAD_MAX_BYTES} bytes`);
  }
  return { ...call, size: whole(c.size, 0, TEMPLATE_UPLOAD_MAX_BYTES, "a size") };
}

/** What `cloudnet.restDownload` takes. Throws as parseRestCall does. */
export function parseBulkDownload(value: unknown): BulkDownload {
  return bulkCall("down", object(value, ["path", "query", "transfer"]));
}

/** The most the bytes of a download may be, by its path. */
export function bulkDownloadMax(path: string): number {
  return path.endsWith("/directory/list") ? TEMPLATE_LIST_MAX_BYTES : TEMPLATE_DOWNLOAD_MAX_BYTES;
}

// ---------------------------------------------------------------------------
// The host, CloudNet's restart, the ports
// ---------------------------------------------------------------------------

export interface HostMetrics {
  cores: number;
  /** The load averages of 1, 5 and 15 minutes. */
  load: [number, number, number];
  memory: { total: number; available: number };
  /** The file system CloudNet's folder is on. */
  disk: { total: number; free: number };
  uptimeSeconds: number;
  /** Only on the panel's own machine (#64): the memory CloudNet has, and the most it may have. */
  ceiling?: { maxBytes: number; usedBytes: number };
  /** Only there too: the rules that keep CloudNet away from the panel. */
  walls?: WallsState;
}

/**
 * The rules around CloudNet on the panel's machine, which are loaded again
 * every half minute. kept: so it was a moment ago. failed: they could not be
 * loaded. unknown: nothing looked after them lately.
 */
export interface WallsState {
  state: "kept" | "failed" | "unknown";
  /** When they were last found gone or changed, in Unix seconds; null for never. */
  lostAt: number | null;
}

function parseWalls(value: unknown): { walls: WallsState } {
  const { state, lostAt } = object(value, ["state", "lostAt"]);
  if (state !== "kept" && state !== "failed" && state !== "unknown") fail("Not a state of the rules around CloudNet");
  return { walls: { state, lostAt: lostAt === null ? null : amount(lostAt, "a time") } };
}

function parseCeiling(value: unknown): { ceiling: NonNullable<HostMetrics["ceiling"]> } {
  const o = object(value, ["maxBytes", "usedBytes"]);
  return { ceiling: { maxBytes: amount(o.maxBytes, "a memory size"), usedBytes: amount(o.usedBytes, "a memory size") } };
}

export function parseHostMetrics(value: unknown): HostMetrics {
  const o = object(value, ["cores", "load", "memory", "disk", "uptimeSeconds"], ["ceiling", "walls"]);
  const cores = whole(o.cores, 1, 4096, "a number of cores");
  const loads = list(o.load, 3, "load averages");
  if (loads.length !== 3) fail("Not three load averages");
  const load = loads.map((one) => finite(one, 0, 1e6, "a load average")) as [number, number, number];
  const m = object(o.memory, ["total", "available"]);
  const memory = { total: amount(m.total, "a memory size"), available: amount(m.available, "a memory size") };
  if (memory.available > memory.total) fail("More memory available than there is");
  const d = object(o.disk, ["total", "free"]);
  const disk = { total: amount(d.total, "a disk size"), free: amount(d.free, "a disk size") };
  if (disk.free > disk.total) fail("More free than there is");
  return {
    cores,
    load,
    memory,
    disk,
    uptimeSeconds: amount(o.uptimeSeconds, "an uptime"),
    ...(o.ceiling !== undefined ? parseCeiling(o.ceiling) : {}),
    ...(o.walls !== undefined ? parseWalls(o.walls) : {}),
  };
}

/** What `cloudnet.restart` answers: the helper restarts CloudNet; it is not waited for. */
export function parseRestartAnswer(value: unknown): { state: "restarting" } {
  const o = object(value, ["state"]);
  if (o.state !== "restarting") fail("Not a restart state");
  return { state: "restarting" };
}

/** What `cloudnet.update` answers: the new runner is in place, and the helper restarts it (its end: `node.version`). */
export function parseUpdatingAnswer(value: unknown): { state: "updating" } {
  const o = object(value, ["state"]);
  if (o.state !== "updating") fail("Not an update state");
  return { state: "updating" };
}

export interface PortSpec {
  port: number;
  proto: "tcp" | "udp";
}

export function parsePortSpec(value: unknown): PortSpec {
  const o = object(value, ["port", "proto"]);
  const port = whole(o.port, 1, 65535, "a port");
  if (o.proto !== "tcp" && o.proto !== "udp") fail("Not tcp or udp");
  return { port, proto: o.proto };
}

/** The ports open on a CloudNet node: those the panel opened, and those that stay open (SSH's and the proxy's). */
export interface PortList {
  opened: PortSpec[];
  fixed: (PortSpec & { reason: "ssh" | "proxy" })[];
  /** Only on the panel's own machine (#64), where nothing is opened or closed from the panel. */
  local?: LocalPortUse;
}

/** What CloudNet uses of the panel's machine: the ports kept for it, and those it listens on besides. */
export interface LocalPortUse {
  proxyPort: number;
  servicePorts: [from: number, to: number];
  /** The address the panel's router reaches a proxy at (Docker's bridge); null where Docker has none. */
  proxyAddress: string | null;
  /** Tcp ports, sorted, OUTSIDE_PORTS_MAX at most. */
  outside: number[];
}

/** Ports outside CloudNet's a list names at most. */
export const OUTSIDE_PORTS_MAX = 64;
const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/;

function parseLocalPortUse(value: unknown): LocalPortUse {
  const o = object(value, ["proxyPort", "servicePorts", "proxyAddress", "outside"]);
  const range = list(o.servicePorts, 2, "ports of a range").map((one) => whole(one, 1, 65535, "a port"));
  if (range.length !== 2 || range[0] > range[1]) fail("Not a range of ports");
  if (o.proxyAddress !== null && (typeof o.proxyAddress !== "string" || !IPV4.test(o.proxyAddress))) fail("Not an address");
  return {
    proxyPort: whole(o.proxyPort, 1, 65535, "a port"),
    servicePorts: [range[0], range[1]],
    proxyAddress: o.proxyAddress as string | null,
    outside: list(o.outside, OUTSIDE_PORTS_MAX, "ports").map((one) => whole(one, 1, 65535, "a port")),
  };
}

export function parsePortList(value: unknown): PortList {
  const o = object(value, ["opened", "fixed"], ["local"]);
  const opened = list(o.opened, OPEN_PORTS_MAX, "opened ports").map(parsePortSpec);
  const fixed = list(o.fixed, FIXED_PORTS_MAX, "fixed ports").map((one): PortList["fixed"][number] => {
    const f = object(one, ["port", "proto", "reason"]);
    const reason = f.reason;
    if (reason !== "ssh" && reason !== "proxy") fail("Not why a port is fixed");
    return { ...parsePortSpec({ port: f.port, proto: f.proto }), reason };
  });
  return { opened, fixed, ...(o.local !== undefined ? { local: parseLocalPortUse(o.local) } : {}) };
}
