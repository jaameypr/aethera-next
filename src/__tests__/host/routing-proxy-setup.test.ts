import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chown, lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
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

/** The NeoForge mod's file as the mod writes it: with its comments, and its defaults. */
const NEOFORGE_OWN = [
  "#HAProxyCompat configuration",
  "[general]",
  "\t#Master switch. Set to false to disable all handler injection.",
  "\tenabled = true",
  "\t#When true, every connection must present a valid PROXY header from a trusted",
  "\t#proxy; connections without one are kicked with kick_message.",
  "\trequire_proxy_protocol = true",
  "\t#Add your reverse proxy's address, e.g. \"10.0.0.5/32\".",
  "\ttrusted_proxies = [\"127.0.0.1/32\", \"::1/128\"]",
  "\tlog_connections = false",
  "\t#Message shown to clients that connect directly when require_proxy_protocol is true.",
  "\tkick_message = \"This server requires a proxy connection.\"",
  "",
].join("\n");

/** Each setting of a TOML file of plain sections and one-line values, by its full key: what stands above a section has none. */
function settingsOf(toml: string): Record<string, string> {
  const settings: Record<string, string> = {};
  let section = "";
  for (const line of toml.split("\n").map((l) => l.trim())) {
    if (line === "" || line.startsWith("#")) continue;
    const header = /^\[([\w.]+)\]$/.exec(line);
    if (header) {
      section = `${header[1]}.`;
      continue;
    }
    const at = line.indexOf("=");
    if (at < 1) throw new Error(`Not a TOML line: ${line}`);
    settings[section + line.slice(0, at).trim()] = line.slice(at + 1).trim();
  }
  return settings;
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
      `[general]\ntrusted_proxies = ["${ROUTER}/32", "127.0.0.1/32", "::1/128"]\nrequire_proxy_protocol = true\n`,
    );
  });

  // The mod reads its settings as general.<key> (each release since 1.0.0).
  // NeoForge throws away a key it does not know and puts the mod's default in
  // for one that is missing: the router is then not trusted, and nobody gets in.
  it("puts every NeoForge setting in the section the mod reads, none above it", async () => {
    await writeProxySetup(server, "neoforge", ROUTER);
    expect(settingsOf(await read("neoforge"))).toEqual({
      "general.trusted_proxies": `["${ROUTER}/32", "127.0.0.1/32", "::1/128"]`,
      "general.require_proxy_protocol": "true",
    });
  });

  it("writes the NeoForge file anew over one the mod reset to its defaults", async () => {
    await seed("neoforge", NEOFORGE_OWN);
    await writeProxySetup(server, "neoforge", ROUTER);
    expect(settingsOf(await read("neoforge"))["general.trusted_proxies"]).toContain(`"${ROUTER}/32"`);
  });

  it("turns the switch off in the NeoForge file as the mod itself writes it, and changes nothing else", async () => {
    await seed("neoforge", NEOFORGE_OWN);
    await turnProxyOff(server, "neoforge");
    const text = await read("neoforge");
    expect(settingsOf(text)["general.require_proxy_protocol"]).toBe("false");
    expect(text).toBe(
      NEOFORGE_OWN.replace("\trequire_proxy_protocol = true\n", "\trequire_proxy_protocol = false\n"),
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
      `[general]\ntrusted_proxies = ["${ROUTER}/32", "127.0.0.1/32", "::1/128"]\nrequire_proxy_protocol = false\n`,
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

// Run as root on Linux: the runner does. Without the owner of the server's
// folder on config/, Paper (uid 1000 in itzg's image) cannot write its config
// there and crash-loops.
describe.skipIf(process.getuid?.() !== 0)("PROXY setup files of a host that runs as root", () => {
  it.each(["paper", "fabric", "neoforge"] as const)(
    "gives config/ and config/%s to the owner of the server's folder",
    async (kind) => {
      await chown(server, 1000, 1000);
      await writeProxySetup(server, kind, ROUTER);
      for (const made of [path.join(server, "config"), config(kind)]) {
        const { uid, gid } = await lstat(made);
        expect({ made, uid, gid }).toEqual({ made, uid: 1000, gid: 1000 });
      }
    },
  );
});

describe("PROXY setup files a tenant made large or broken", () => {
  const CAP = 32 * 1024;

  it.each(["paper", "fabric", "neoforge"] as const)(
    "refuses to read a %s file larger than 32 KiB, says so plainly, and leaves the file as it was",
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
          message: `config/${FILES[kind]} is larger than 32 KiB: the host does not read it. Make it smaller or delete it, then start the server again.`,
        });
      }
      expect(await read(kind)).toBe(big);
    },
  );

  it("takes a paper-global.yml of exactly 32 KiB", async () => {
    await seed("paper", `${"#".repeat(CAP - 1)}\n`);
    await writeProxySetup(server, "paper", ROUTER);
    expect(await read("paper")).toMatch(/proxies:\n\s+proxy-protocol: true/);
  });

  it.each(["fabric", "neoforge"] as const)("writes a %s file larger than 32 KiB over when the switch goes on", async (kind) => {
    await seed(kind, `${"#".repeat(CAP)}\n`);
    await writeProxySetup(server, kind, ROUTER);
    expect(await read(kind)).toContain(ROUTER);
  });

  const SCALE = 16;
  const ROUNDS = 7;
  /**
   * The most a step may grow from a sixteenth of the cap to the cap: 2.5 times
   * what linear work gives. Measured on one machine, the edits as they are grew
   * 15 to 21 times (without the file's reading and writing), yaml's check of
   * each key against every earlier one 78 to 82 times; the NeoForge file's look
   * 1.3 times line by line, its old regex 88 times.
   */
  const LINEAR = 2.5 * SCALE;

  /**
   * How long `step` takes on files made at the cap, at a sixteenth of it, and
   * at 1/256 of it (`tiny`: little more than opening, reading and writing a
   * file). Each is the best of a few runs, taken in turns in the same run, so
   * that a loaded machine slows them alike: their ratios hold where the time
   * itself does not. Each run writes its file first, outside the time taken.
   */
  async function growth(
    kind: ProxyKind,
    step: () => Promise<unknown>,
    make: (bytes: number) => string,
  ): Promise<{ tiny: number; small: number; big: number }> {
    const texts = { tiny: make(CAP / (SCALE * SCALE)), small: make(CAP / SCALE), big: make(CAP) };
    const best = { tiny: Infinity, small: Infinity, big: Infinity };
    for (let round = 0; round < ROUNDS; round++) {
      for (const size of ["tiny", "small", "big"] as const) {
        await seed(kind, texts[size]);
        const started = performance.now();
        await step();
        best[size] = Math.min(best[size], performance.now() - started);
      }
    }
    return best;
  }

  it("looks through a NeoForge file of blank lines in time that grows linearly with its size", { timeout: 60_000 }, async () => {
    const blank = (bytes: number) => "\n".repeat(bytes);
    const { small, big } = await growth("neoforge", () => turnProxyOff(server, "neoforge"), blank);
    // Line by line its time is mostly the file's reading and writing, at both
    // sizes, so the plain ratio is taken (net of that, it is noise). The old
    // regex, whose \s* ran across lines, took over 500 ms at the cap.
    expect(big / small).toBeLessThan(LINEAR);
    expect(await read("neoforge")).toBe(blank(CAP));
  });

  /** A file of head, then as many items as fit, then tail: at most `cap` bytes (ASCII). */
  function upTo(cap: number, head: string, item: (i: number) => string, tail: string): string {
    let body = "";
    for (let i = 0; ; i++) {
      const next = item(i);
      if (head.length + body.length + next.length + tail.length > cap) break;
      body += next;
    }
    return head + body + tail;
  }

  it.each([
    ["proxies: {k0, k1, …}", (cap: number) => upTo(cap, "proxies: {", (i) => `k${i}, `, "x}\n")],
    ["k0:\\nk1:\\n…", (cap: number) => upTo(cap, "", (i) => `k${i}:\n`, "")],
    ["{a, a, a, …}", (cap: number) => upTo(cap, "{", () => "a, ", "a}\n")],
  ])(
    "edits a hostile paper-global.yml of short keys right at the cap (%s) in time that grows linearly with its size",
    { timeout: 60_000 },
    async (_shape, make) => {
      expect(Buffer.byteLength(make(CAP))).toBeGreaterThan(CAP - 16);
      expect(Buffer.byteLength(make(CAP))).toBeLessThanOrEqual(CAP);
      for (const step of [() => writeProxySetup(server, "paper", ROUTER), () => turnProxyOff(server, "paper")]) {
        const { tiny, small, big } = await growth("paper", step, make);
        // Net of the file's reading and writing (`tiny`), the same at every size.
        // A floor of 1 ms: below it the small run is all noise, not a size to grow from.
        expect((big - tiny) / Math.max(small - tiny, 1)).toBeLessThan(LINEAR);
      }
    },
  );

  it.each([
    ["4096 [", "[".repeat(4096)],
    ["a full file of [", "[".repeat(CAP)],
    ["a full file of - ", "- ".repeat(CAP / 2)],
    ["33 [ under a key", `x: ${"[".repeat(33)}${"]".repeat(33)}\n`],
  ])("refuses a paper-global.yml nested too deep (%s) before yaml composes it, every time", async (_shape, text) => {
    await seed("paper", text);
    // yaml composes by recursion: about a thousand levels run out of stack, and
    // a later parse could then end the whole process. So this runs it often.
    for (let round = 0; round < 5; round++) {
      for (const step of [() => writeProxySetup(server, "paper", ROUTER), () => turnProxyOff(server, "paper")]) {
        await expect(step()).rejects.toMatchObject({
          message:
            "config/paper-global.yml is nested more than 32 levels deep: the host does not read it. Fix or delete the file, then start the server again.",
        });
      }
    }
    expect(await read("paper")).toBe(text);
  });

  it("edits a paper-global.yml nested 32 levels deep", async () => {
    await seed("paper", `x: ${"[".repeat(32)}${"]".repeat(32)}\n`);
    await writeProxySetup(server, "paper", ROUTER);
    expect(await read("paper")).toMatch(/proxies:\n\s+proxy-protocol: true/);
  });

  it("edits a paper-global.yml that holds another key twice, and keeps both", async () => {
    const text = "chunk-system:\n  io-threads: 1\nchunk-system:\n  io-threads: 2\nproxies:\n  proxy-protocol: false\n";
    await seed("paper", text);
    await writeProxySetup(server, "paper", ROUTER);
    expect(await read("paper")).toBe(text.replace("proxy-protocol: false", "proxy-protocol: true"));
  });

  it.each([
    ["proxies", "proxies:\n  proxy-protocol: false\nother: 1\nproxies:\n  velocity: {}\n"],
    ["proxies.proxy-protocol", "proxies:\n  proxy-protocol: false\n  proxy-protocol: true\n"],
  ])("refuses a paper-global.yml that holds %s twice, and leaves it as it was", async (key, text) => {
    await seed("paper", text);
    for (const step of [() => writeProxySetup(server, "paper", ROUTER), () => turnProxyOff(server, "paper")]) {
      await expect(step()).rejects.toMatchObject({
        message: `config/paper-global.yml holds ${key} more than once: the host cannot tell which one Paper uses. Fix or delete the file, then start the server again.`,
      });
    }
    expect(await read("paper")).toBe(text);
  });

  it.each([
    ["a list at the top", "- a\n- b\n"],
    ["text at the top", "just text\n"],
    ["proxies that is a list", "proxies:\n  - a\n"],
    ["proxies that is empty", "proxies:\n"],
    ["proxies that is text", "proxies: on\n"],
  ])("says plainly what to fix in a paper-global.yml with %s, and leaves it as it was", async (_shape, text) => {
    await seed("paper", text);
    for (const step of [() => writeProxySetup(server, "paper", ROUTER), () => turnProxyOff(server, "paper")]) {
      await expect(step()).rejects.toMatchObject({
        message:
          "config/paper-global.yml must be a map of settings with proxies a map in it: the host cannot set proxies.proxy-protocol there. Fix or delete the file, then start the server again.",
      });
    }
    expect(await read("paper")).toBe(text);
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
