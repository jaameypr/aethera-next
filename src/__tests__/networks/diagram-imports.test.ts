import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync } from "fs";
import { join, relative, sep } from "path";

// The diagram library is large. It comes with the diagrams only, in a chunk
// of its own: no other page grows by it.

const SRC = join(process.cwd(), "src");
const DIR = "components/networks/diagram";
const posix = (path: string) => path.split(sep).join("/");
const files = (readdirSync(SRC, { recursive: true }) as string[])
  .filter((path) => /\.(ts|tsx)$/.test(path) && !posix(path).startsWith("__tests__/"))
  .map((path) => ({ path: posix(relative(SRC, join(SRC, path))), text: readFileSync(join(SRC, path), "utf-8") }));
const importing = (what: RegExp) => files.filter(({ text }) => what.test(text)).map(({ path }) => path).sort();

describe("the diagram library", () => {
  it("is imported by the renderer and the overview's layout alone", () => {
    expect(importing(/["']@xyflow\//)).toEqual([`${DIR}/canvas.tsx`]);
    expect(importing(/["']@dagrejs\//)).toEqual([`${DIR}/overview-picture.ts`]);
  });

  it("reaches a page only through the two chunks, which are loaded when they are needed", () => {
    expect(importing(/from ["'].*\/(canvas|overview-picture)["']/)).toEqual([`${DIR}/network-canvas.tsx`, `${DIR}/overview-canvas.tsx`]);
    expect(importing(/from ["'].*\/(network-canvas|overview-canvas)["']/)).toEqual([]);
    expect(importing(/import\(["'].*\/(network-canvas|overview-canvas)["']\)/)).toEqual([`${DIR}/network-diagram.tsx`, `${DIR}/nodes-overview.tsx`]);
  });
});

describe("the diagrams", () => {
  const mine = files.filter(({ path }) => path.startsWith(DIR));

  it("only show: nothing in them sends anything but a GET, or puts a text in as markup", () => {
    expect(mine.length).toBeGreaterThan(10);
    for (const { path, text } of mine) {
      expect(text, path).not.toMatch(/dangerouslySetInnerHTML|innerHTML/);
      expect(text, path).not.toMatch(/method:|use server|sendBeacon/);
    }
  });
});
