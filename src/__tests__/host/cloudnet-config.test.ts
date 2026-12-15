import { describe, it, expect, beforeEach, afterEach } from "vitest";
import os from "node:os";
import path from "node:path";
import { chmod, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import {
  CLOUDNET_CONFIG_PATH,
  REST_CREDENTIALS_FILE,
  loadCloudnetConfig,
  loadRestCredentials,
  parseCloudnetConfig,
  saveCloudnetVersion,
} from "@/host/cloudnet/config";

// What a CloudNet runner is told by its install: /etc/aethera-runner/
// cloudnet.json, exact fields, root's to write; and the REST credentials in
// its own state folder, its alone to read (0600).

const CONFIG = {
  cloudnetDir: "/opt/cloudnet",
  restUrl: "http://127.0.0.1:2812",
  cloudnetVersion: "4.0.0-RC17",
  proxyPort: 25565,
  sshPorts: [22],
  nodePort: 1410,
  restPort: 2812,
  wireguardPort: 51820,
  eulaAcceptedAt: "2026-12-13T10:00:00Z",
};

const linux = process.platform === "linux";
let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "aethera-cloudnet-config-"));
});

afterEach(async () => {
  delete process.env.AETHERA_CLOUDNET_CONFIG;
  await rm(dir, { recursive: true, force: true });
});

describe("the CloudNet config", () => {
  it("lives in /etc/aethera-runner, next to the REST credentials' name", () => {
    expect(CLOUDNET_CONFIG_PATH).toBe("/etc/aethera-runner/cloudnet.json");
    expect(REST_CREDENTIALS_FILE).toBe("cloudnet-rest.json");
  });

  it("takes exactly its fields", () => {
    expect(parseCloudnetConfig(CONFIG)).toEqual(CONFIG);
    expect(parseCloudnetConfig({ ...CONFIG, sshPorts: [22, 2222], eulaAcceptedAt: "2026-12-13T10:00:00.123Z" })).toMatchObject({
      sshPorts: [22, 2222],
    });
    expect(() => parseCloudnetConfig({ ...CONFIG, extra: 1 })).toThrow();
    for (const field of Object.keys(CONFIG)) {
      const { [field]: _left, ...missing } = CONFIG as Record<string, unknown>;
      void _left;
      expect(() => parseCloudnetConfig(missing), field).toThrow();
    }
    for (const bad of [null, [], "x", 1]) expect(() => parseCloudnetConfig(bad)).toThrow();
  });

  it.each([
    "http://10.0.0.1:2812",
    "https://127.0.0.1:2812",
    "http://127.0.0.1:2813",
    "http://localhost:2812",
    "http://127.0.0.1:2812/",
    "http://127.0.0.1:2812/api/v3",
    "http://user:pw@127.0.0.1:2812",
    "http://[::1]:2812",
    "http://0.0.0.0:2812",
  ])("refuses a restUrl of %s", (restUrl) => {
    expect(() => parseCloudnetConfig({ ...CONFIG, restUrl })).toThrow();
  });

  it("takes a restUrl only at its own restPort", () => {
    expect(parseCloudnetConfig({ ...CONFIG, restPort: 2900, restUrl: "http://127.0.0.1:2900" }).restUrl).toBe("http://127.0.0.1:2900");
    expect(() => parseCloudnetConfig({ ...CONFIG, restPort: 2900 })).toThrow();
  });

  it("takes 1 to 16 SSH ports, each once", () => {
    const ports = (n: number) => Array.from({ length: n }, (_, i) => 22 + i);
    expect(parseCloudnetConfig({ ...CONFIG, sshPorts: ports(16) }).sshPorts).toHaveLength(16);
    for (const sshPorts of [[], ports(17), [22, 22], ["22"], [22.5], [0], [65536], "22", null]) {
      expect(() => parseCloudnetConfig({ ...CONFIG, sshPorts }), JSON.stringify(sshPorts)).toThrow();
    }
  });

  it("takes every port as an integer from 1 to 65535, and no two of its ports the same", () => {
    for (const field of ["proxyPort", "nodePort", "restPort", "wireguardPort"]) {
      for (const value of [0, 65536, -1, 1.5, "1410", null]) {
        expect(() => parseCloudnetConfig({ ...CONFIG, [field]: value }), `${field} ${String(value)}`).toThrow();
      }
    }
    for (const clash of [
      { proxyPort: 22 },
      { proxyPort: 1410 },
      { proxyPort: 2812 },
      { proxyPort: 51820 },
      { nodePort: 2812 },
      { wireguardPort: 1410 },
      { sshPorts: [22, 1410] },
      { sshPorts: [51820] },
    ]) {
      expect(() => parseCloudnetConfig({ ...CONFIG, ...clash }), JSON.stringify(clash)).toThrow();
    }
  });

  it("takes the ports of services as a first and a last one from 1024 on, or none", () => {
    expect(parseCloudnetConfig(CONFIG)).not.toHaveProperty("servicePorts");
    expect(parseCloudnetConfig({ ...CONFIG, servicePorts: [44955, 65535] }).servicePorts).toEqual([44955, 65535]);
    for (const servicePorts of [[], [44955], [1023, 2000], [2000, 1999], [44955, 65536], [1, 2, 3], ["44955", "65535"], "44955:65535", null]) {
      expect(() => parseCloudnetConfig({ ...CONFIG, servicePorts }), JSON.stringify(servicePorts)).toThrow();
    }
  });

  it("takes a plain absolute folder, a printable version and a UTC time", () => {
    for (const cloudnetDir of ["opt/cloudnet", "/", "/opt/../etc", "/opt/./cloudnet", "/opt//cloudnet", "/opt/cloudnet/", "/opt/cloud net", "/opt/clöud", `/${"a".repeat(256)}`, 1]) {
      expect(() => parseCloudnetConfig({ ...CONFIG, cloudnetDir }), String(cloudnetDir)).toThrow();
    }
    for (const cloudnetVersion of ["", "x".repeat(65), "4.0\n", "‮4.0", 4]) {
      expect(() => parseCloudnetConfig({ ...CONFIG, cloudnetVersion }), JSON.stringify(cloudnetVersion)).toThrow();
    }
    for (const eulaAcceptedAt of ["2026-12-13", "2026-12-13T10:00:00+01:00", "2026-13-40T10:00:00Z", "yesterday", 0]) {
      expect(() => parseCloudnetConfig({ ...CONFIG, eulaAcceptedAt }), String(eulaAcceptedAt)).toThrow();
    }
  });

  it("says on the panel's machine what CloudNet may use there, and only there has it no SSH port", () => {
    const local = { servicePorts: [44955, 45954], memoryMaxMb: 4096, proxyAddress: "172.17.0.1" };
    const here = { ...CONFIG, proxyPort: 44950, servicePorts: [44955, 45954], local };
    expect(parseCloudnetConfig(here)).toEqual(here);
    // What the other nodes of its network may reach is the same range: an install before that named it once.
    const { servicePorts: _both, ...once } = here;
    expect(parseCloudnetConfig(once)).toEqual(here);
    for (const servicePorts of [[44955, 65535], [44955, 45953], [30000, 31000]]) {
      expect(() => parseCloudnetConfig({ ...here, servicePorts }), String(servicePorts)).toThrow(/named twice, and differ/);
    }
    expect(parseCloudnetConfig({ ...here, sshPorts: [] }).sshPorts).toEqual([]);
    expect(parseCloudnetConfig({ ...here, local: { ...local, proxyAddress: null } }).local?.proxyAddress).toBeNull();
    expect("local" in parseCloudnetConfig(CONFIG)).toBe(false);
    for (const bad of [
      null,
      {},
      { ...local, extra: 1 },
      { ...local, servicePorts: [44955] },
      { ...local, servicePorts: [44955, 45954, 45955] },
      { ...local, servicePorts: [45954, 44955] },
      { ...local, servicePorts: [44955, 44960] },
      { ...local, servicePorts: [30000, 31000] },
      { ...local, servicePorts: [44955, 48000] },
      { ...local, memoryMaxMb: 1535 },
      { ...local, memoryMaxMb: 2048.5 },
      { ...local, memoryMaxMb: "4096" },
      { ...local, proxyAddress: "" },
      { ...local, proxyAddress: "172.17.0.256" },
      { ...local, proxyAddress: "172.17.0" },
      { ...local, proxyAddress: "172.17.0.1\n" },
      { ...local, proxyAddress: "localhost" },
    ]) {
      expect(() => parseCloudnetConfig({ ...here, local: bad }), JSON.stringify(bad)).toThrow();
    }
    // Every other port stays out of the services' range.
    for (const clash of [{ proxyPort: 44960 }, { sshPorts: [45000] }, { wireguardPort: 45954 }]) {
      expect(() => parseCloudnetConfig({ ...here, ...clash }), JSON.stringify(clash)).toThrow();
    }
  });

  it("is read from the path given, or from AETHERA_CLOUDNET_CONFIG", async () => {
    const file = path.join(dir, "cloudnet.json");
    await writeFile(file, JSON.stringify(CONFIG), { mode: 0o644 });
    expect(await loadCloudnetConfig(file)).toEqual(CONFIG);
    process.env.AETHERA_CLOUDNET_CONFIG = file;
    expect(await loadCloudnetConfig()).toEqual(CONFIG);
  });

  it("refuses a file that is missing, not JSON, too large or not its fields", async () => {
    const file = path.join(dir, "cloudnet.json");
    await expect(loadCloudnetConfig(file)).rejects.toThrow(/cloudnet\.json/);
    await writeFile(file, "{not json", { mode: 0o644 });
    await expect(loadCloudnetConfig(file)).rejects.toThrow();
    await writeFile(file, JSON.stringify({ ...CONFIG, pad: "x".repeat(70_000) }), { mode: 0o644 });
    await expect(loadCloudnetConfig(file)).rejects.toThrow();
    await writeFile(file, JSON.stringify({ ...CONFIG, restUrl: "http://10.0.0.1:2812" }), { mode: 0o644 });
    await expect(loadCloudnetConfig(file)).rejects.toThrow();
  });

  it.skipIf(!linux)("refuses a config that another than its owner may write", async () => {
    const file = path.join(dir, "cloudnet.json");
    await writeFile(file, JSON.stringify(CONFIG));
    for (const mode of [0o664, 0o646, 0o666]) {
      await chmod(file, mode);
      await expect(loadCloudnetConfig(file), mode.toString(8)).rejects.toThrow(/write/);
    }
    await chmod(file, 0o644);
    expect(await loadCloudnetConfig(file)).toEqual(CONFIG);
  });
});

describe("the REST credentials", () => {
  const CREDENTIALS = { user: "aethera", password: "s3cret-Passw0rd" };

  async function credentials(value: unknown, mode = 0o600): Promise<void> {
    const file = path.join(dir, REST_CREDENTIALS_FILE);
    await writeFile(file, typeof value === "string" ? value : JSON.stringify(value), { mode });
    await chmod(file, mode);
  }

  it("are a user and a password, read from the state folder", async () => {
    await credentials(CREDENTIALS);
    expect(await loadRestCredentials(dir)).toEqual(CREDENTIALS);
  });

  it("refuse a user or password of another kind, and any other field", async () => {
    for (const bad of [
      { ...CREDENTIALS, user: "abc" },
      { ...CREDENTIALS, user: "a".repeat(17) },
      { ...CREDENTIALS, user: "aeth:era" },
      { ...CREDENTIALS, user: "aethéra" },
      { ...CREDENTIALS, password: "short" },
      { ...CREDENTIALS, password: "x".repeat(129) },
      { ...CREDENTIALS, password: "with\nbreak" },
      { ...CREDENTIALS, password: "with space" },
      { ...CREDENTIALS, password: 123456 },
      { ...CREDENTIALS, extra: 1 },
      { user: "aethera" },
      "not json",
    ]) {
      await credentials(bad);
      await expect(loadRestCredentials(dir), JSON.stringify(bad)).rejects.toThrow();
    }
  });

  it.skipIf(!linux)("are read only as the user's they are said to be of", async () => {
    await credentials(CREDENTIALS);
    expect(await loadRestCredentials(dir, process.getuid!())).toEqual(CREDENTIALS);
    await expect(loadRestCredentials(dir, process.getuid!() + 1)).rejects.toThrow(/does not belong/);
  });

  it("refuse a folder without them", async () => {
    await expect(loadRestCredentials(dir)).rejects.toThrow(/cloudnet-rest\.json/);
  });

  it.skipIf(!linux)("refuse a credentials file at mode 0644, or any mode but 0600", async () => {
    for (const mode of [0o644, 0o640, 0o604, 0o660, 0o400]) {
      await credentials(CREDENTIALS, mode);
      await expect(loadRestCredentials(dir), mode.toString(8)).rejects.toThrow(/0600/);
    }
  });

  it.skipIf(!linux)("refuse a link in place of the file", async () => {
    const real = path.join(dir, "real.json");
    await writeFile(real, JSON.stringify(CREDENTIALS), { mode: 0o600 });
    await symlink(real, path.join(dir, REST_CREDENTIALS_FILE));
    await expect(loadRestCredentials(dir)).rejects.toThrow();
  });
});

describe("CloudNet's version after an update", () => {
  it.skipIf(!linux)("is written into the config, and nothing else of it changes", async () => {
    const file = path.join(dir, "cloudnet.json");
    await writeFile(file, JSON.stringify(CONFIG));
    await chmod(file, 0o644);
    await saveCloudnetVersion(file, "4.0.0-RC18");
    expect(JSON.parse(await readFile(file, "utf-8"))).toEqual({ ...CONFIG, cloudnetVersion: "4.0.0-RC18" });
    await expect(saveCloudnetVersion(file, "")).rejects.toThrow();
    expect(await loadCloudnetConfig(file)).toEqual({ ...CONFIG, cloudnetVersion: "4.0.0-RC18" });
  });
});
