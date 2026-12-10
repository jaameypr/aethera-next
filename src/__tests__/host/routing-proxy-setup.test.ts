import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { turnProxyOff, writeProxySetup } from "@/host/routing/proxy-setup";
import type { ProxyKind } from "@/host/types";

const ROUTER = "10.213.0.2";
const FILES: Record<ProxyKind, string> = {
  paper: "paper-global.yml",
  fabric: "proxy_protocol_support.json",
  neoforge: "haproxycompat-common.toml",
};

let base: string;
let server: string;
let outside: string;

beforeEach(async () => {
  base = await mkdtemp(path.join(os.tmpdir(), "proxy-setup-"));
  server = path.join(base, "server");
  outside = path.join(base, "outside");
  await mkdir(server);
  await mkdir(outside);
});
afterEach(() => rm(base, { recursive: true, force: true }));

const config = (kind: ProxyKind) => path.join(server, "config", FILES[kind]);
const read = (kind: ProxyKind) => readFile(config(kind), "utf-8");
async function seed(kind: ProxyKind, text: string) {
  await mkdir(path.join(server, "config"), { recursive: true });
  await writeFile(config(kind), text);
}

describe("PROXY setup files", () => {
  it("turns proxy-protocol on in an existing paper-global.yml and keeps its comments and keys", async () => {
    await seed("paper", "# keep me\nproxies:\n  velocity:\n    enabled: false # note\n  proxy-protocol: false\nother: 1\n");
    await writeProxySetup(server, "paper", ROUTER);
    expect(await read("paper")).toBe(
      "# keep me\nproxies:\n  velocity:\n    enabled: false # note\n  proxy-protocol: true\nother: 1\n",
    );
  });

  it("adds proxies.proxy-protocol to a paper-global.yml that has no proxies section", async () => {
    await seed("paper", "# c\nother: 1\n");
    await writeProxySetup(server, "paper", ROUTER);
    const text = await read("paper");
    expect(text).toContain("# c");
    expect(text).toContain("other: 1");
    expect(text).toMatch(/proxies:\n\s+proxy-protocol: true/);
  });

  it("writes a minimal paper-global.yml when there is none", async () => {
    await writeProxySetup(server, "paper", ROUTER);
    expect(await read("paper")).toBe("proxies:\n  proxy-protocol: true\n");
  });

  it("writes the Fabric and NeoForge files exactly", async () => {
    await writeProxySetup(server, "fabric", ROUTER);
    await writeProxySetup(server, "neoforge", ROUTER);
    expect(await read("fabric")).toBe(
      JSON.stringify(
        { enableProxyProtocol: true, proxyServerIPs: [ROUTER], directAccessIPs: ["127.0.0.1", "::1"] },
        null,
        2,
      ) + "\n",
    );
    expect(await read("neoforge")).toBe(
      `trusted_proxies = ["${ROUTER}/32", "127.0.0.1/32", "::1/128"]\nrequire_proxy_protocol = true\n`,
    );
  });

  it("turns each kind off and keeps the rest of its file; a missing file stays missing", async () => {
    await seed("paper", "# c\nproxies:\n  proxy-protocol: true\nother: 1\n");
    await turnProxyOff(server, "paper");
    expect(await read("paper")).toBe("# c\nproxies:\n  proxy-protocol: false\nother: 1\n");

    await writeProxySetup(server, "fabric", ROUTER);
    await turnProxyOff(server, "fabric");
    expect(JSON.parse(await read("fabric"))).toEqual({
      enableProxyProtocol: false,
      proxyServerIPs: [ROUTER],
      directAccessIPs: ["127.0.0.1", "::1"],
    });

    await writeProxySetup(server, "neoforge", ROUTER);
    await turnProxyOff(server, "neoforge");
    expect(await read("neoforge")).toBe(
      `trusted_proxies = ["${ROUTER}/32", "127.0.0.1/32", "::1/128"]\nrequire_proxy_protocol = false\n`,
    );

    const empty = path.join(base, "empty");
    await mkdir(empty);
    for (const kind of ["paper", "fabric", "neoforge"] as const) await turnProxyOff(empty, kind);
    expect(await readdir(empty)).toEqual([]);
  });

  it.each(["paper", "fabric", "neoforge"] as const)(
    "never writes through a link at config/ or at the file (%s)",
    async (kind) => {
      // A link at config/.
      await symlink(outside, path.join(server, "config"), "dir").catch(() => null);
      if ((await readdir(server)).includes("config")) {
        await expect(writeProxySetup(server, kind, ROUTER)).rejects.toThrow();
        await expect(turnProxyOff(server, kind)).rejects.toThrow();
        expect(await readdir(outside)).toEqual([]);
        await rm(path.join(server, "config"), { force: true, recursive: true });
      }

      // A link at the file.
      await mkdir(path.join(server, "config"));
      const target = path.join(outside, "secret.txt");
      await writeFile(target, "secret");
      await symlink(target, config(kind), "file").catch(() => null);
      if ((await readdir(path.join(server, "config"))).includes(FILES[kind])) {
        await expect(writeProxySetup(server, kind, ROUTER)).rejects.toThrow();
        await expect(turnProxyOff(server, kind)).rejects.toThrow();
        expect(await readFile(target, "utf-8")).toBe("secret");
      }
    },
  );
});

describe("PROXY setup files a tenant made large or broken", () => {
  const CAP = 128 * 1024;

  it.each(["paper", "fabric", "neoforge"] as const)(
    "refuses to read a %s file larger than 128 KiB, says so plainly, and leaves the file as it was",
    async (kind) => {
      const big = `${"#".repeat(CAP)}\n`;
      await seed(kind, big);
      const steps = [() => turnProxyOff(server, kind)];
      // Fabric's and NeoForge's files are written whole when the switch goes on: never read then.
      if (kind === "paper") steps.push(() => writeProxySetup(server, kind, ROUTER));
      for (const step of steps) {
        await expect(step()).rejects.toMatchObject({
          name: "HostError",
          code: "TOO_LARGE",
          message: `config/${FILES[kind]} is larger than 128 KiB: the host does not read it. Make it smaller or delete it, then start the server again.`,
        });
      }
      expect(await read(kind)).toBe(big);
    },
  );

  it("takes a paper-global.yml of exactly 128 KiB", async () => {
    await seed("paper", `${"#".repeat(CAP - 1)}\n`);
    await writeProxySetup(server, "paper", ROUTER);
    expect(await read("paper")).toMatch(/proxies:\n\s+proxy-protocol: true/);
  });

  it.each(["fabric", "neoforge"] as const)("writes a %s file larger than 128 KiB over when the switch goes on", async (kind) => {
    await seed(kind, `${"#".repeat(CAP)}\n`);
    await writeProxySetup(server, kind, ROUTER);
    expect(await read(kind)).toContain(ROUTER);
  });

  it.each([64_000, CAP])("looks through %i blank lines of a NeoForge file in well under a second", async (lines) => {
    const blank = "\n".repeat(lines);
    await seed("neoforge", blank);
    const started = performance.now();
    await turnProxyOff(server, "neoforge");
    expect(performance.now() - started).toBeLessThan(500);
    expect(await read("neoforge")).toBe(blank);
  });

  it("turns only the first NeoForge switch off, and keeps comments, other lines and CRLF line ends", async () => {
    await seed(
      "neoforge",
      "# require_proxy_protocol = true\r\n\r\n  require_proxy_protocol\t= true  # on\r\nrequire_proxy_protocol = true\r\nx = 1\r\n",
    );
    await turnProxyOff(server, "neoforge");
    expect(await read("neoforge")).toBe(
      "# require_proxy_protocol = true\r\n\r\n  require_proxy_protocol\t= false  # on\r\nrequire_proxy_protocol = true\r\nx = 1\r\n",
    );
  });

  it("names a broken paper-global.yml in one line, and says what to do", async () => {
    await seed("paper", "proxies: [\n  a: b\n");
    const failed = await writeProxySetup(server, "paper", ROUTER).then(
      () => null,
      (err: Error) => err,
    );
    expect(failed?.message).toMatch(
      /^config\/paper-global\.yml is not valid YAML: [^\n]+\. Fix or delete the file, then start the server again\.$/,
    );
  });

  it("names a broken Fabric file, and says what to do", async () => {
    await seed("fabric", "{");
    await expect(turnProxyOff(server, "fabric")).rejects.toThrow(
      /^config\/proxy_protocol_support\.json is not valid JSON\. Fix or delete the file, then start the server again\.$/,
    );
  });
});
