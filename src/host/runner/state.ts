import { mkdir, open, readFile, rename } from "node:fs/promises";
import path from "node:path";
import { isPublicKey, publicKeyOf } from "../protocol/keys";
import { isNodeId, isRunnerPanelUrl } from "../protocol/messages";

/**
 * What a runner keeps: its private key (made on the node, never sent) and
 * what enrollment gave it: its node, the panel's address and pinned key, and
 * the highest generation of the panel it has seen. In a volume of its own.
 */

export const DEFAULT_STATE_DIR = "/var/lib/aethera-runner";
const KEY_FILE = "runner-key.pem";
const STATE_FILE = "state.json";

export function stateDir(): string {
  return process.env.AETHERA_RUNNER_STATE || DEFAULT_STATE_DIR;
}

/** Other addresses of the panel a runner keeps, at most. */
export const OTHER_URLS_MAX = 4;

export interface RunnerState {
  nodeId: string;
  nodeName: string;
  /** Where the panel is: https, or the panel's address in its own Docker network (INTERNAL_PANEL_URL). */
  panelUrl: string;
  panelPublicKey: string;
  panelId: string;
  highestGeneration: number;
  enrolledAt: string;
  /** The highest order id taken, with its generation: none at or below it is carried out. */
  lastOrder?: { generation: number; id: number };
  /**
   * The panel's last address announcement taken (at first, the enrollment):
   * one that is not newer is refused.
   */
  lastAnnouncement?: { generation: number; issuedAt: number };
  /**
   * Other addresses of the panel, newest first: ones it announced, and the
   * one the runner talked to before it switched. Tried when `panelUrl` stops
   * answering (runner.ts). Each once, none of them `panelUrl`.
   */
  otherUrls?: string[];
}

function isPair(value: unknown, a: string, b: string): boolean {
  if (value === undefined) return true;
  const o = value as Record<string, unknown> | null;
  return !!o && typeof o === "object" && Number.isSafeInteger(o[a]) && Number.isSafeInteger(o[b]);
}

function isOtherUrls(value: unknown, panelUrl: string): boolean {
  if (value === undefined) return true;
  return (
    Array.isArray(value) &&
    value.length <= OTHER_URLS_MAX &&
    value.every((url) => isRunnerPanelUrl(url) && url !== panelUrl) &&
    new Set(value).size === value.length
  );
}

function isState(value: unknown): value is RunnerState {
  const s = value as RunnerState | null;
  return (
    !!s &&
    isNodeId(s.nodeId) &&
    typeof s.nodeName === "string" &&
    isRunnerPanelUrl(s.panelUrl) &&
    isPublicKey(s.panelPublicKey) &&
    typeof s.panelId === "string" &&
    Number.isSafeInteger(s.highestGeneration) &&
    s.highestGeneration >= 1 &&
    typeof s.enrolledAt === "string" &&
    isPair(s.lastOrder, "generation", "id") &&
    isPair(s.lastAnnouncement, "generation", "issuedAt") &&
    isOtherUrls(s.otherUrls, s.panelUrl)
  );
}

export async function loadState(dir: string): Promise<RunnerState | null> {
  let text: string;
  try {
    text = await readFile(path.join(dir, STATE_FILE), "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
  const parsed: unknown = JSON.parse(text);
  if (!isState(parsed)) throw new Error(`${path.join(dir, STATE_FILE)} is damaged`);
  return parsed;
}

/**
 * So that a folder's entries (a rename, a new file) survive a power loss.
 * A system that cannot sync a folder (Windows) leaves it out.
 */
async function syncFolder(dir: string): Promise<void> {
  let folder;
  try {
    folder = await open(dir, "r");
  } catch {
    return;
  }
  try {
    await folder.sync();
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "EINVAL" && code !== "EPERM" && code !== "EISDIR" && code !== "EBADF") throw err;
  } finally {
    await folder.close();
  }
}

/**
 * Written whole or not at all, and on disk before it replaces the state
 * before it: after a power loss the file holds one or the other, never a
 * name without its data.
 */
export async function saveState(dir: string, state: RunnerState): Promise<void> {
  if (!isState(state)) throw new Error("Not a runner state");
  await writeWhole(dir, STATE_FILE, `${JSON.stringify(state, null, 2)}\n`);
}

/** A file of the state directory, written whole or not at all (see saveState). */
export async function writeWhole(dir: string, name: string, text: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const tmp = path.join(dir, `${name}.${process.pid}.tmp`);
  const file = await open(tmp, "w", 0o600);
  try {
    await file.writeFile(text);
    await file.sync();
  } finally {
    await file.close();
  }
  await replace(tmp, path.join(dir, name));
  await syncFolder(dir);
}

/**
 * Windows refuses to replace a file while another process has it open (a
 * reader of the state, a virus scanner): tried again for up to two seconds,
 * after pauses of random length, so as not to keep meeting a reader that
 * comes back at a steady pace. Elsewhere such an error is a real one and is
 * not waited on.
 */
async function replace(from: string, to: string): Promise<void> {
  const until = Date.now() + 2000;
  for (;;) {
    try {
      await rename(from, to);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      const busy = code === "EPERM" || code === "EACCES" || code === "EBUSY";
      if (process.platform !== "win32" || !busy || Date.now() > until) throw err;
      await new Promise((resolve) => setTimeout(resolve, 1 + Math.floor(Math.random() * 20)));
    }
  }
}

/**
 * The state of a running runner. A change is made at once, and saved after
 * every change before it, each whole: the file never goes back to an older
 * state.
 */
export class StateStore {
  private saving: Promise<void> = Promise.resolve();

  constructor(
    private readonly dir: string,
    private current: RunnerState,
  ) {}

  get state(): RunnerState {
    return this.current;
  }

  /** Resolves once every change asked for so far is on disk (or failed). */
  async settled(): Promise<void> {
    for (let at = this.saving; ; at = this.saving) {
      await at;
      if (at === this.saving) return;
    }
  }

  /** Resolves once this change is on disk. */
  update(change: (state: RunnerState) => RunnerState): Promise<void> {
    this.current = change(this.current);
    const snapshot = this.current;
    const saved = this.saving.then(() => saveState(this.dir, snapshot));
    this.saving = saved.catch(() => {});
    return saved;
  }
}

export async function loadKey(dir: string): Promise<string | null> {
  try {
    return await readFile(path.join(dir, KEY_FILE), "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

/** Stores a new private key, readable by root only. Refuses to replace one. */
export async function storeKey(dir: string, privateKeyPem: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const file = await open(path.join(dir, KEY_FILE), "wx", 0o600);
  try {
    await file.writeFile(privateKeyPem);
    await file.sync();
  } finally {
    await file.close();
  }
  await syncFolder(dir);
}

export function publicKeyOfState(privateKeyPem: string | null): string | null {
  return privateKeyPem ? publicKeyOf(privateKeyPem) : null;
}
