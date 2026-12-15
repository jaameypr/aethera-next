import { describe, beforeAll, afterAll } from "vitest";
import { LIVE_MACHINE, startLiveNetwork, type LiveNetwork } from "./harness/live-network";

// The panel's CloudNet features against a real CloudNet: it makes a network
// that runs (harness/live-network.ts: one machine, the real install, a proxy,
// a static and a rotating game mode), and runs the rows of the live state
// (#58), the services (#59), the players (#62) and the files and backups of
// static services (#60, #61) on it, one file after the other, and at the end
// those where several of them meet (network-whole.docker.test.ts). Opt in: it
// downloads Java, CloudNet, Velocity and Paper, and takes about an hour; it
// needs 8 GB of disk and 3 GB of memory.
//
//   NODES_TEST_LIVE=1 npx vitest run src/__tests__/nodes/network-live.docker.test.ts
//
// With NODES_TEST_LIVE_KEEP=<folder> the machine and the panel's database
// stay for the next run with it, which then begins with the rows; -t takes
// one file's rows, or one row.

const ENABLED = process.env.NODES_TEST_LIVE === "1";
// Each file looks for its own switch while it is read.
if (ENABLED) for (const rows of ["STATE", "SERVICES", "PLAYERS", "DISK", "WHOLE"]) process.env[`NODES_TEST_${rows}`] = "1";

const MINUTE = 60_000;

describe.skipIf(!ENABLED)("a network that runs", () => {
  let live: LiveNetwork | undefined;
  /** What a file's rows begin with: these services run, and no other one is in CloudNet's list. */
  const beginWith = (...services: string[]) => beforeAll(() => live!.running(services), 8 * MINUTE);

  beforeAll(async () => {
    live = await startLiveNetwork();
    process.env.NODES_TEST_STATE_NETWORK = live.networkId;
    process.env.NODES_TEST_STATE_MACHINE = LIVE_MACHINE.name;
    process.env.NODES_TEST_PLAYERS_NETWORK = live.networkKey;
    process.env.NODES_TEST_PLAYERS_USER = live.owner;
    process.env.NODES_TEST_PLAYERS_PROXY = live.proxy;
  }, 60 * MINUTE);

  afterAll(() => live?.stop(), 3 * MINUTE);

  describe("#58", async () => {
    beginWith();
    await import("./network-state.docker.test");
  });
  describe("#59", async () => {
    beginWith();
    await import("./network-services.docker.test");
  });
  describe("#62", async () => {
    beginWith("Proxy-1", "Lobby-1", "Survival-1");
    await import("./network-players.docker.test");
  });
  describe("#60 and #61", async () => {
    beginWith();
    await import("./network-disk.docker.test");
  });
  describe("all of them", async () => {
    beginWith("Proxy-1", "Lobby-1", "Survival-1");
    await import("./network-whole.docker.test");
  });
});
