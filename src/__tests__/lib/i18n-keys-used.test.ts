import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { buildT, de, en } from "@/lib/i18n";

// A key the page asks for that neither locale has is shown as the key itself
// (servers.overview.updateTitle in the version-update prompt, #23). The
// parity check cannot see that: it only compares the two locales. This looks
// at the keys the code asks for, wherever it names one whole.

const SRC = path.resolve(__dirname, "../..");
const LOCALES = path.join(SRC, "lib", "i18n", "locales");

/** The TypeScript files of the panel and its pages, without the tests and the locales. */
function sources(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const at = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== "__tests__" && entry.name !== "node_modules" && at !== LOCALES) sources(at, out);
    } else if (/\.tsx?$/.test(entry.name)) {
      out.push(at);
    }
  }
  return out;
}

/** A call of a translation function with a key written out whole: t("a.b"), tc('a.b.c'). */
const CALL = /\bt[a-zA-Z]?\(\s*(["'])([A-Za-z][\w-]*(?:\.[\w-]+)+)\1/g;

/** Whether `key` leads to a text in `dict`. */
function has(dict: unknown, key: string): boolean {
  let value: unknown = dict;
  for (const part of key.split(".")) {
    if (value === null || typeof value !== "object" || !Object.hasOwn(value, part)) return false;
    value = (value as Record<string, unknown>)[part];
  }
  return typeof value === "string";
}

describe("the keys the code asks for", () => {
  it("are found", () => {
    expect(sources(SRC).length).toBeGreaterThan(100);
  });

  it("all have a text in English and in German", () => {
    const missing: string[] = [];
    let asked = 0;
    for (const file of sources(SRC)) {
      const text = readFileSync(file, "utf8");
      for (const match of text.matchAll(CALL)) {
        const key = match[2];
        asked++;
        const line = text.slice(0, match.index).split("\n").length;
        for (const [name, dict] of [["en", en], ["de", de]] as const) {
          if (!has(dict, key)) missing.push(`${path.relative(SRC, file)}:${line} ${key} (${name})`);
        }
      }
    }
    expect(asked).toBeGreaterThan(1000);
    expect(missing).toEqual([]);
  });

  it("say the version-update prompt in words, not in keys (#23)", () => {
    for (const dict of [en, de]) {
      const t = buildT(dict);
      for (const key of ["updateTitle", "updateDesc", "updateCancel", "updateKeep", "updateConfirm"]) {
        const said = t(`servers.overview.${key}`, { current: "1.20.4", latest: "1.21.1" });
        expect(said).not.toBe(`servers.overview.${key}`);
        expect(said).not.toMatch(/\{\w+\}/);
      }
    }
  });
});
