import { execFile } from "node:child_process";
import { lstat } from "node:fs/promises";
import type { PortSpec } from "../../protocol/cloudnet";
import { readSmall } from "../config";
import type { CloudnetUpdateSystem } from "./cloudnet-update";

/**
 * What the root helper does to the machine: the only module of the CloudNet
 * runner that starts a process. Each call runs one program by its absolute
 * path with a fixed argv, whose only variable part is a port number and tcp
 * or udp, checked here once more. No shell, a plain environment, and a
 * timeout. What the program prints is captured, never passed on: the
 * helper's stdout is the runner's socket, which gets its one answer line
 * only. It reads ufw's own rule files, to see whose a rule is.
 *
 * An update of CloudNet (cloudnet-update.ts) also runs this executable
 * itself, as CloudNet's own user, for what is done in CloudNet's folder.
 */

/**
 * Whose the rules are that `ufw allow <port>/<proto>` would meet: none,
 * only the panel's (ours, by their comment), or another's (an owner's rule
 * by hand, or one ours does not look like).
 */
export type RuleOwner = "none" | "panel" | "other";

export interface HelperSystem {
  ufwAllow(s: PortSpec): Promise<void>;
  ufwDelete(s: PortSpec): Promise<void>;
  /** Whose the rules for `s` are, read from ufw's rule files (before an open). */
  existingRule(s: PortSpec): Promise<RuleOwner>;
  restartCloudnet(): Promise<void>;
  /** Restarts the runner's own unit, and waits until systemd has started it (an update, update.ts). */
  restartRunner(): Promise<void>;
}

/** The unit of an update of CloudNet (install-cloudnet.ts). */
export const CLOUDNET_UPDATE_UNIT = "aethera-cloudnet-update.service";
/**
 * A stop of CloudNet. Its unit ends it within minutes (CLOUDNET_STOP_SECONDS
 * of the install script); one an older script wrote gives it up to 15.
 */
export const CLOUDNET_STOP_MAX_MS = 16 * 60_000;
/** Copies of CloudNet's settings and its database, on a slow disk. */
const CLOUDNET_FILES_MAX_MS = 5 * 60_000;

export const UFW = "/usr/sbin/ufw";
export const SYSTEMCTL = "/usr/bin/systemctl";
/** Marks the rules the helper adds (`ufw status` shows it). */
const RULE_COMMENT = "aethera-port";
/**
 * ufw's lists of the rules it was told, IPv4 and IPv6: the tuples `ufw
 * allow` and `ufw delete` compare a rule with. Read, not `ufw status`: they
 * list the rules whether ufw is active or not (status lists none when it
 * is inactive), in a fixed form with the comment hex-encoded (no quoting,
 * no columns, no locale), and need no program run.
 */
export const UFW_RULE_FILES = ["/etc/ufw/user.rules", "/etc/ufw/user6.rules"];
/** Thousands of rules are a few hundred KiB. */
const RULE_FILE_MAX_BYTES = 1024 * 1024;
/** `### tuple ### <action> <proto> <dport> <dst> <sport> <src> <direction>[ comment=<hex>]`: a rule without an app. */
const TUPLE = /^### tuple ### (\S+) (\S+) (\S+) (\S+) (\S+) (\S+) (\S+)(?: comment=([0-9a-f]*))?$/;
/**
 * `### tuple ### <action> <proto> <dport> <dst> <sport> <src> <dapp> <sapp>
 * <direction>[ comment=<hex>]`: an app's rule (`ufw allow OpenSSH`), which
 * ufw keeps apart from `allow <port>/<proto>`. ufw writes this form only when
 * an app is set, so `- -` for both is another form (a future one), not an app.
 */
const APP_TUPLE = /^### tuple ### (?:\S+ ){6}(?!- - )(?!comment=)\S+ (?!comment=)\S+ (?:in|out)\S*(?: comment=[0-9a-f]*)?$/;
const ANYWHERE = new Set(["0.0.0.0/0", "::/0"]);
/** The most one run of ufw or systemctl takes before it is killed. */
export const PROGRAM_TIMEOUT_MS = 30_000;
const ENV: Record<string, string> = { PATH: "/usr/sbin:/usr/bin:/sbin:/bin", LC_ALL: "C" };
/** ufw and systemctl print a few lines; more is cut, not kept. */
const OUTPUT_MAX_BYTES = 64 * 1024;
/** What a failure names of the program's own words. */
const SAID_MAX = 300;

function rule(s: PortSpec): string {
  const port = (s as { port: unknown }).port;
  const proto = (s as { proto: unknown }).proto;
  if (typeof port !== "number" || !Number.isSafeInteger(port) || port < 1 || port > 65535) {
    throw new Error("Not a port");
  }
  if (proto !== "tcp" && proto !== "udp") throw new Error("Not tcp or udp");
  return `${port}/${proto}`;
}

/**
 * Whose the rules for `s` are in ufw's rule files `texts`. A rule counts
 * when `ufw allow <port>/<proto>` would meet it: that protocol and port
 * alone, from and to anywhere, inbound on any interface, whatever its
 * action or comment (`ufw allow` updates both in place, and `ufw delete
 * allow` ignores the comment). It is the panel's when it is a plain allow with the
 * helper's comment; any other is another's. Rules for ranges, both
 * protocols, a source, an interface or an app are other rules to ufw, which
 * neither command touches. A rule line in any other form throws: what it
 * cannot read, it does not take for "none".
 */
export function ruleOwner(s: PortSpec, texts: readonly string[]): RuleOwner {
  const [port, proto] = rule(s).split("/");
  const ours = Buffer.from(RULE_COMMENT).toString("hex");
  let owner: RuleOwner = "none";
  for (const text of texts) {
    for (const raw of text.split("\n")) {
      const line = raw.trimEnd();
      if (!line.startsWith("### tuple ###")) continue;
      const m = TUPLE.exec(line);
      if (!m) {
        if (APP_TUPLE.test(line)) continue;
        // A form this helper does not know (another ufw): it cannot tell
        // whether the rule is one an open would take over, so it opens nothing.
        throw new Error("ufw's rules hold a rule in a form the helper does not know, so it cannot tell whose the port is");
      }
      const [, action, p, dport, dst, sport, src, direction, comment] = m;
      if (action.startsWith("route:")) continue;
      if (p !== proto || dport !== port || sport !== "any" || direction !== "in") continue;
      if (!ANYWHERE.has(dst) || !ANYWHERE.has(src)) continue;
      if (action !== "allow" || comment !== ours) return "other";
      owner = "panel";
    }
  }
  return owner;
}

/** The last words a program printed, on one line. */
function said(stderr: unknown, stdout: unknown): string {
  const text = `${String(stderr ?? "")}\n${String(stdout ?? "")}`.replace(/\s+/g, " ").trim();
  return text.length > SAID_MAX ? `…${text.slice(-SAID_MAX)}` : text;
}

/** Runs `file` with `args`, and nothing around them; resolves to what it printed. Also wireguard-system.ts's. */
export function run(file: string, args: string[], o: { timeoutMs?: number; uid?: number; gid?: number; maxBytes?: number } = {}): Promise<string> {
  const timeoutMs = o.timeoutMs ?? PROGRAM_TIMEOUT_MS;
  return new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      {
        timeout: timeoutMs,
        ...(o.uid !== undefined ? { uid: o.uid, gid: o.gid, cwd: "/" } : {}),
        // Nothing of the helper's own environment: the panel's typings name variables a node never has.
        env: ENV as NodeJS.ProcessEnv,
        encoding: "utf8",
        maxBuffer: o.maxBytes ?? OUTPUT_MAX_BYTES,
        windowsHide: true,
      },
      (err: Error | null, stdout: string, stderr: string) => {
        if (!err) return resolve(stdout);
        // A number: the exit code; a text: why it did not start (ENOENT).
        const e = err as Error & { code?: unknown; killed?: boolean; signal?: string | null };
        const words = said(stderr, stdout);
        const why = e.killed
          ? `it did not end within ${timeoutMs / 1000} s`
          : typeof e.code === "number"
            ? `it exited with ${e.code}`
            : e.signal
              ? `it ended on ${e.signal}`
              : typeof e.code === "string"
                ? `it did not start (${e.code})`
                : "it failed";
        reject(new Error(`${file} ${args.join(" ")}: ${why}${words ? `: ${words}` : ""}`));
      },
    );
  });
}

/** The text of each of `files` that is there. */
async function readRuleFiles(files: readonly string[]): Promise<string[]> {
  const texts: string[] = [];
  for (const file of files) {
    try {
      await lstat(file);
    } catch (err) {
      // IPv6 off, or ufw not installed: no rules there (and `ufw allow` will say so).
      if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw new Error(`ufw's rules cannot be read (${(err as NodeJS.ErrnoException).code ?? "error"})`);
    }
    try {
      texts.push((await readSmall(file, RULE_FILE_MAX_BYTES)).text);
    } catch (err) {
      throw new Error(`ufw's rules cannot be read: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return texts;
}

/** The machine as the helper changes it; `ruleFiles` for tests only. */
export function realSystem(o: { ruleFiles?: readonly string[] } = {}): HelperSystem {
  return {
    async ufwAllow(s) {
      await run(UFW, ["allow", rule(s), "comment", RULE_COMMENT]);
    },
    async ufwDelete(s) {
      // Deletes the rule for v4 and v6, with or without its comment (spike S7).
      await run(UFW, ["delete", "allow", rule(s)]);
    },
    async existingRule(s) {
      return ruleOwner(s, await readRuleFiles(o.ruleFiles ?? UFW_RULE_FILES));
    },
    async restartCloudnet() {
      // Not waited for: CloudNet takes seconds to come up, the runner is told it restarts.
      await run(SYSTEMCTL, ["restart", "--no-block", "cloudnet.service"]);
    },
    async restartRunner() {
      await run(SYSTEMCTL, ["restart", "aethera-runner.service"]);
    },
  };
}

/** Starts the unit that carries out an update of CloudNet (cloudnet-work.ts); nothing happens while it runs. */
export async function startCloudnetUpdateUnit(): Promise<void> {
  await run(SYSTEMCTL, ["start", "--no-block", CLOUDNET_UPDATE_UNIT]);
}

/** Has the disk `dir` is on hold all that was written to it: one call, where a folder has thousands of files. */
export async function syncDisk(dir: string): Promise<void> {
  await run("/usr/bin/sync", ["-f", dir], { timeoutMs: 60_000 });
}

/**
 * The machine as an update of CloudNet changes it. What it does in
 * `cloudnetDir` runs as that folder's owner, the user CloudNet runs as, with
 * none of root's rights (setuid by the kernel, no group kept): never when
 * that is root.
 */
export function cloudnetUpdateSystem(cloudnetDir: string, execPath: string = process.execPath): CloudnetUpdateSystem {
  const files = async (args: string[]) => {
    const info = await lstat(cloudnetDir);
    if (!info.isDirectory()) throw new Error("CloudNet's folder is not a folder");
    if (info.uid === 0 || info.gid === 0) throw new Error("CloudNet's folder belongs to root, not to CloudNet's own user");
    const at = `${execPath} cloudnet-files ${args.join(" ")}: `;
    return run(execPath, ["cloudnet-files", ...args], { timeoutMs: CLOUDNET_FILES_MAX_MS, uid: info.uid, gid: info.gid }).catch((err: Error) => {
      // Its words alone: the panel shows as much of a reason as fits, and the order is long.
      throw new Error(err.message.startsWith(at) ? err.message.slice(at.length) : err.message);
    });
  };
  /** What it printed, which is a process's of CloudNet's own user. */
  const list = (value: unknown) => {
    if (!Array.isArray(value) || !value.every((one) => typeof one === "string")) throw new Error("cloudnet-files did not answer as it does");
    return value.slice(0, 20).map((one: string) => one.slice(0, 300));
  };
  return {
    async stopCloudnet() {
      await run(SYSTEMCTL, ["stop", "cloudnet.service"], { timeoutMs: CLOUDNET_STOP_MAX_MS });
    },
    async startCloudnet() {
      await run(SYSTEMCTL, ["start", "cloudnet.service"]);
    },
    files: {
      async makeReady({ id, staged, files: placed }) {
        const said = JSON.parse(await files(["ready", cloudnetDir, id, staged, JSON.stringify(placed)])) as { no?: unknown; leftOut?: unknown } | null;
        return { no: typeof said?.no === "string" ? said.no : null, leftOut: list(said?.leftOut) };
      },
      async swapIn({ id, staged, files: placed }) {
        await files(["swap", cloudnetDir, id, staged, JSON.stringify(placed)]);
      },
      async swapBack({ id }) {
        return list(JSON.parse(await files(["back", cloudnetDir, id])));
      },
      async raiseStopTime() {
        return (await files(["stop-time", cloudnetDir])).trim() === "changed";
      },
    },
  };
}
