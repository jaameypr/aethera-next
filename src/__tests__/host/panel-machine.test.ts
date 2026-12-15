import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { sha256Hex } from "@/host/protocol/codec";
import { LOCAL_PROOF_LABEL, LOCAL_PROOF_VOLUME, localProofText } from "@/host/rules/local-node";

// How the panel tells its own machine: by the Docker it runs in. A node that
// says it is there proves it with a volume only that Docker's owner can make.

const docker = {
  info: vi.fn(),
  getVolume: vi.fn(),
};
const getDockerClient = vi.fn(async () => docker);
vi.mock("@/lib/docker/orchestrator", () => ({ getDockerClient }));

const NONCE = "n".repeat(43);
const TOKEN = "t".repeat(43);
const proof = (nonce = NONCE, token = TOKEN) => sha256Hex(localProofText(nonce, token));

/** The volumes there are, with their labels. */
function volumes(there: Record<string, Record<string, string> | null>) {
  docker.getVolume.mockImplementation((name: string) => ({
    inspect: async () => {
      if (!(name in there)) throw Object.assign(new Error("no such volume"), { statusCode: 404 });
      return { Name: name, Labels: there[name] };
    },
  }));
}

/** A fresh module: what it found out is kept for the process. */
async function hosts() {
  vi.resetModules();
  return import("@/lib/hosts");
}

beforeEach(() => {
  docker.info.mockReset().mockResolvedValue({ ID: "engine-one" });
  docker.getVolume.mockReset();
  getDockerClient.mockReset().mockImplementation(async () => docker);
});

afterEach(() => {
  vi.useRealTimers();
  delete process.env.AETHERA_LOCAL_HOST;
});

describe("the id of the panel's Docker", () => {
  it("is asked once and kept", async () => {
    const { panelEngineId } = await hosts();
    expect(await panelEngineId()).toBe("engine-one");
    expect(await panelEngineId()).toBe("engine-one");
    expect(docker.info).toHaveBeenCalledTimes(1);
  });

  it("is null while Docker does not answer, and that is not kept", async () => {
    const { panelEngineId } = await hosts();
    docker.info.mockRejectedValueOnce(new Error("socket hang up"));
    expect(await panelEngineId()).toBeNull();
    getDockerClient.mockRejectedValueOnce(new Error("no socket"));
    expect(await panelEngineId()).toBeNull();
    expect(await panelEngineId()).toBe("engine-one");
  });

  it.each([[{}], [{ ID: "" }], [{ ID: 7 }], [{ ID: "x".repeat(129) }], [null]])("is null for %j", async (info) => {
    const { panelEngineId } = await hosts();
    docker.info.mockResolvedValue(info);
    expect(await panelEngineId()).toBeNull();
  });

  it("is null once the time is up", async () => {
    vi.useFakeTimers();
    const { panelEngineId } = await hosts();
    docker.info.mockReturnValue(new Promise(() => {}));
    const asked = panelEngineId();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await asked).toBeNull();
  });

  it("is there when the panel's machine takes no servers", async () => {
    process.env.AETHERA_LOCAL_HOST = "off";
    const { panelEngineId } = await hosts();
    expect(await panelEngineId()).toBe("engine-one");
  });
});

describe("the proof of being on the panel's machine", () => {
  it("is the volume with the hash of this nonce and this token", async () => {
    const { isPanelMachine } = await hosts();
    volumes({ [LOCAL_PROOF_VOLUME]: { [LOCAL_PROOF_LABEL]: proof() } });
    expect(await isPanelMachine(NONCE, TOKEN)).toBe(true);
  });

  it.each([
    ["there is no volume", {}],
    ["the volume has no labels", { [LOCAL_PROOF_VOLUME]: null }],
    ["the volume has another label", { [LOCAL_PROOF_VOLUME]: { "aethera.other": proof() } }],
    ["the label is of another nonce", { [LOCAL_PROOF_VOLUME]: { [LOCAL_PROOF_LABEL]: proof("x".repeat(43)) } }],
    ["the label is of another token", { [LOCAL_PROOF_VOLUME]: { [LOCAL_PROOF_LABEL]: proof(NONCE, "x".repeat(43)) } }],
    ["the label is no hash", { [LOCAL_PROOF_VOLUME]: { [LOCAL_PROOF_LABEL]: "yes" } }],
    ["the label is empty", { [LOCAL_PROOF_VOLUME]: { [LOCAL_PROOF_LABEL]: "" } }],
    ["the hash is on another volume", { "other-volume": { [LOCAL_PROOF_LABEL]: proof() } }],
  ])("is none when %s", async (_what, there) => {
    const { isPanelMachine } = await hosts();
    volumes(there);
    expect(await isPanelMachine(NONCE, TOKEN)).toBe(false);
  });

  it("is none when Docker does not answer", async () => {
    vi.useFakeTimers();
    const { isPanelMachine } = await hosts();
    docker.getVolume.mockReturnValue({ inspect: () => new Promise(() => {}) });
    const asked = isPanelMachine(NONCE, TOKEN);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await asked).toBe(false);
    getDockerClient.mockRejectedValueOnce(new Error("no socket"));
    expect(await isPanelMachine(NONCE, TOKEN)).toBe(false);
  });
});
