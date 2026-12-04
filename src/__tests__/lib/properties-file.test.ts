import { describe, it, expect } from "vitest";
import { parseProperties, patchProperties } from "@/lib/minecraft/properties-file";

function asRecord(text: string): Record<string, string> {
  return Object.fromEntries(parseProperties(text).map((e) => [e.key, e.value]));
}

describe("reading server.properties", () => {
  it("returns every key in the order of the file", () => {
    const entries = parseProperties("motd=Hello\nmax-players=20\npvp=true\n");

    expect(entries).toEqual([
      { key: "motd", value: "Hello" },
      { key: "max-players", value: "20" },
      { key: "pvp", value: "true" },
    ]);
  });

  it("skips comments and blank lines", () => {
    const entries = parseProperties(
      "#Minecraft server properties\n#Mon Jan 01 00:00:00 UTC 2026\n\n! another comment\nmotd=Hello\n",
    );

    expect(entries).toEqual([{ key: "motd", value: "Hello" }]);
  });

  it("undoes the escapes Minecraft writes", () => {
    const props = asRecord(
      "resource-pack=https\\://example.com/pack.zip\nmotd=\\u00A7aGreen \\= good\\!\npath=C\\:\\\\mc\n",
    );

    expect(props["resource-pack"]).toBe("https://example.com/pack.zip");
    expect(props.motd).toBe("§aGreen = good!");
    expect(props.path).toBe("C:\\mc");
  });

  it("keeps a key that has no value", () => {
    expect(asRecord("level-seed=\nresource-pack-sha1=")).toEqual({
      "level-seed": "",
      "resource-pack-sha1": "",
    });
  });

  it("reads the last value when a key appears twice, at its first place", () => {
    const entries = parseProperties("pvp=true\nmotd=A\npvp=false\n");

    expect(entries).toEqual([
      { key: "pvp", value: "false" },
      { key: "motd", value: "A" },
    ]);
  });

  it("accepts ':' and blanks as the separator", () => {
    expect(asRecord("a : one\nb two\n  c=three\nd =  four")).toEqual({
      a: "one",
      b: "two",
      c: "three",
      d: "four",
    });
  });

  it("joins a value that continues on the next line", () => {
    expect(asRecord("motd=Hello \\\n    World\npvp=true")).toEqual({
      motd: "Hello World",
      pvp: "true",
    });
  });

  it("reads a file with Windows line endings", () => {
    expect(asRecord("motd=Hello\r\npvp=true\r\n")).toEqual({ motd: "Hello", pvp: "true" });
  });
});

describe("changing server.properties", () => {
  const FILE = [
    "#Minecraft server properties",
    "#Mon Jan 01 00:00:00 UTC 2026",
    "motd=A Minecraft Server",
    "",
    "# set by hand",
    "max-players=20",
    "pvp=true",
    "",
  ].join("\n");

  it("changes only the line of that key, and keeps comments and order", () => {
    const next = patchProperties(FILE, { "max-players": "50" });

    expect(next).toBe(FILE.replace("max-players=20", "max-players=50"));
  });

  it("appends a key the file does not have yet", () => {
    const next = patchProperties(FILE, { "view-distance": "12" });

    expect(next).toBe(`${FILE}view-distance=12\n`);
  });

  it("starts a new line first when the file does not end with one", () => {
    expect(patchProperties("pvp=true", { hardcore: "false" })).toBe(
      "pvp=true\nhardcore=false\n",
    );
  });

  it("writes values the way Java reads them back", () => {
    const next = patchProperties("", {
      "resource-pack": "https://example.com/pack.zip",
      motd: "§aGreen",
      path: "C:\\mc",
      padded: "  two blanks in front",
    });

    expect(next).toContain("resource-pack=https\\://example.com/pack.zip\n");
    expect(next).toContain("motd=\\u00A7aGreen\n");
    expect(next).toContain("path=C\\:\\\\mc\n");
    expect(next).toContain("padded=\\ \\ two blanks in front\n");
  });

  it("gives back every value exactly as it was set", () => {
    const values: Record<string, string> = {
      plain: "A Minecraft Server",
      url: "https://example.com/a?b=c#d",
      colours: "§6Gold §lbold",
      blanks: "  leading and trailing  ",
      backslash: "one\\two",
      lines: "first\nsecond\tthird",
      bang: "!important #not-a-comment",
      empty: "",
      umlauts: "Grüße aus Köln",
    };

    expect(asRecord(patchProperties("", values))).toEqual(values);
  });

  it("keeps Windows line endings", () => {
    const next = patchProperties("motd=Hello\r\npvp=true\r\n", { pvp: "false", hardcore: "true" });

    expect(next).toBe("motd=Hello\r\npvp=false\r\nhardcore=true\r\n");
  });

  it("changes every line of a key that appears twice", () => {
    expect(patchProperties("pvp=true\nmotd=A\npvp=true\n", { pvp: "false" })).toBe(
      "pvp=false\nmotd=A\npvp=false\n",
    );
  });

  it("replaces a value that continues over several lines as a whole", () => {
    expect(patchProperties("motd=Hello \\\n    World\npvp=true\n", { motd: "Short" })).toBe(
      "motd=Short\npvp=true\n",
    );
  });

  it("leaves the file alone when nothing is to change", () => {
    expect(patchProperties(FILE, {})).toBe(FILE);
  });
});
