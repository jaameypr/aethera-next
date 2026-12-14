import { execFile } from "node:child_process";
import type { PortSpec } from "../../protocol/cloudnet";

/**
 * What the root helper does to the machine: the only module of the CloudNet
 * runner that starts a process. Each call runs one program by its absolute
 * path with a fixed argv, whose only variable part is a port number and tcp
 * or udp, checked here once more. No shell, a plain environment, and a
 * timeout. What the program prints is captured, never passed on: the
 * helper's stdout is the runner's socket, which gets its one answer line
 * only.
 */

export interface HelperSystem {
  ufwAllow(s: PortSpec): Promise<void>;
  ufwDelete(s: PortSpec): Promise<void>;
  restartCloudnet(): Promise<void>;
}

export const UFW = "/usr/sbin/ufw";
export const SYSTEMCTL = "/usr/bin/systemctl";
/** Marks the rules the helper adds (`ufw status` shows it). */
const RULE_COMMENT = "aethera-port";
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

/** The last words a program printed, on one line. */
function said(stderr: unknown, stdout: unknown): string {
  const text = `${String(stderr ?? "")}\n${String(stdout ?? "")}`.replace(/\s+/g, " ").trim();
  return text.length > SAID_MAX ? `…${text.slice(-SAID_MAX)}` : text;
}

function run(file: string, args: string[]): Promise<void> {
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
        if (!err) return resolve();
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

export function realSystem(): HelperSystem {
  return {
    async ufwAllow(s) {
      await run(UFW, ["allow", rule(s), "comment", RULE_COMMENT]);
    },
    async ufwDelete(s) {
      // Deletes the rule for v4 and v6, with or without its comment (spike S7).
      await run(UFW, ["delete", "allow", rule(s)]);
    },
    async restartCloudnet() {
      // Not waited for: CloudNet takes seconds to come up, the runner is told it restarts.
      await run(SYSTEMCTL, ["restart", "--no-block", "cloudnet.service"]);
    },
  };
}
