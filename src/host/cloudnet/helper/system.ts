import { execFile } from "node:child_process";
import { lstat } from "node:fs/promises";
import type { PortSpec } from "../../protocol/cloudnet";
import { readSmall } from "../config";

/**
 * What the root helper does to the machine: the only module of the CloudNet
 * runner that starts a process. Each call runs one program by its absolute
 * path with a fixed argv, whose only variable part is a port number and tcp
 * or udp, checked here once more. No shell, a plain environment, and a
 * timeout. What the program prints is captured, never passed on: the
 * helper's stdout is the runner's socket, which gets its one answer line
 * only. It reads ufw's own rule files, to see whose a rule is.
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
 * ufw keeps apart from `allow <port>/<proto>`.
 */
const APP_TUPLE = /^### tuple ### (?:\S+ ){6}(?!comment=)\S+ (?!comment=)\S+ (?:in|out)\S*(?: comment=[0-9a-f]*)?$/;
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
export function run(file: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      {
        timeout: PROGRAM_TIMEOUT_MS,
        // Nothing of the helper's own environment: the panel's typings name variables a node never has.
        env: ENV as NodeJS.ProcessEnv,
        encoding: "utf8",
        maxBuffer: OUTPUT_MAX_BYTES,
        windowsHide: true,
      },
      (err: Error | null, stdout: string, stderr: string) => {
        if (!err) return resolve(stdout);
        // A number: the exit code; a text: why it did not start (ENOENT).
        const e = err as Error & { code?: unknown; killed?: boolean; signal?: string | null };
        const words = said(stderr, stdout);
        const why = e.killed
          ? `it did not end within ${PROGRAM_TIMEOUT_MS / 1000} s`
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
