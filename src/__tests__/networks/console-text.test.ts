import { describe, it, expect } from "vitest";
import { CONSOLE_LINE_MAX, CONSOLE_LINES_MAX, consoleAnswer, newConsoleLines, sanitizeConsoleLine } from "@/lib/networks/console-text";

// What CloudNet prints holds text of players and plugins: a line leaves the
// server as plain text only, of a bounded length. And what is new in a
// window of log lines is found by its overlap with the window before.

describe("a console line", () => {
  it.each([
    ["\u001b[32mDone\u001b[0m", "Done"],
    ["a\u001b]0;t\u0007b", "ab"],
    ["a\u001b]8;;http://evil\u001b\\b", "ab"],
    ["a\u009b31mb", "ab"],
    ["a\u001bPq1;2\u001b\\b", "ab"],
    ["a\u0000b\u0007c", "abc"],
    ["a\tb", "a\tb"],
    ["<img src=x onerror=alert(1)>", "<img src=x onerror=alert(1)>"],
    ["{\"a\": \"b\"}", "{\"a\": \"b\"}"],
    ["line\r\n", "line"],
    ["one\u2028two\u2029three", "onetwothree"],
    ["\u202Egnirts\u202C", "gnirts"],
    ["zero\u200Bwidth\uFEFF", "zerowidth"],
    ["Größe ✓ 日本", "Größe ✓ 日本"],
  ])("%j is shown as %j", (line, shown) => {
    expect(sanitizeConsoleLine(line)).toBe(shown);
  });

  it("is what the node's log shows, without its colours", () => {
    const logged =
      "\u001b[1;30m[\u001b[1;37m15.12 05:07:13.536\u001b[1;30m]\u001b[0;39m\u001b[0;39m\u001b[0;39m \u001b[1;30m\u001b[0;32mINFO \u001b[1;30m:\u001b[0;39m\u001b[0;39m The scope global:admin was added\n";
    expect(sanitizeConsoleLine(logged)).toBe("[15.12 05:07:13.536] INFO : The scope global:admin was added");
  });

  it("keeps what follows an escape that never ends: nobody hides the rest of a line with one", () => {
    expect(sanitizeConsoleLine("Steve\u001b]0;x left the game")).toBe("Steve]0;x left the game");
    expect(sanitizeConsoleLine("Steve\u001bP left the game")).toBe("SteveP left the game");
    expect(sanitizeConsoleLine("Steve\u001b")).toBe("Steve");
  });

  it("has at most 4096 characters, the last one an ellipsis, and no half of a pair", () => {
    expect(CONSOLE_LINE_MAX).toBe(4096);
    expect(sanitizeConsoleLine("x".repeat(4096))).toBe("x".repeat(4096));
    const cut = sanitizeConsoleLine("x".repeat(5000));
    expect(cut).toHaveLength(4096);
    expect(cut.endsWith("x…")).toBe(true);
    const pair = sanitizeConsoleLine(`${"x".repeat(4094)}😀${"y".repeat(10)}`);
    expect(pair).toBe(`${"x".repeat(4094)}…`);
  });

  it("is empty for what is not a text", () => {
    for (const v of [42, null, undefined, {}, ["a"]]) expect(sanitizeConsoleLine(v)).toBe("");
  });

  it("takes a hostile line of many escapes in no time", () => {
    const started = performance.now();
    for (const piece of ["\u001b[", "\u001b]", "\u001b]0;\u001b", "\u001bP", "\u001b[0;0;0", "\u009d"]) {
      sanitizeConsoleLine(piece.repeat(150_000));
    }
    expect(performance.now() - started).toBeLessThan(5_000);
  });
});

describe("the answer of a command", () => {
  it("is plain text, and says nothing of a cut when there was none", () => {
    expect(consoleAnswer(["\u001b[32mLobby\u001b[0m", "x".repeat(CONSOLE_LINE_MAX)])).toEqual({
      lines: ["Lobby", "x".repeat(CONSOLE_LINE_MAX)],
      cut: false,
    });
    expect(consoleAnswer([])).toEqual({ lines: [], cut: false });
    // An ellipsis of CloudNet's own is no cut.
    expect(consoleAnswer(["and so on\u2026"]).cut).toBe(false);
  });

  it("says when lines were left out, or the end of one", () => {
    const many = consoleAnswer(Array.from({ length: CONSOLE_LINES_MAX + 1 }, (_, i) => `${i}`));
    expect(many.lines).toHaveLength(CONSOLE_LINES_MAX);
    expect(many.cut).toBe(true);
    const long = consoleAnswer(["short", "x".repeat(CONSOLE_LINE_MAX + 1)]);
    expect(long.lines[1]).toHaveLength(CONSOLE_LINE_MAX);
    expect(long.cut).toBe(true);
    // Only what is left as text counts: escapes do not make a line long.
    expect(consoleAnswer(["\u001b[0m".repeat(2000)]).cut).toBe(false);
  });
});

describe("the new lines of a window", () => {
  it.each([
    [[], ["a", "b"], { added: ["a", "b"], gap: false }],
    [["a", "b", "c"], ["b", "c", "d"], { added: ["d"], gap: false }],
    [["a", "b"], ["a", "b"], { added: [], gap: false }],
    [["a", "b"], ["x", "y"], { added: ["x", "y"], gap: true }],
    [["a", "a"], ["a", "a", "b"], { added: ["b"], gap: false }],
    [["x"], [], { added: [], gap: false }],
    [[], [], { added: [], gap: false }],
    [["a", "b", "c"], ["c"], { added: [], gap: false }],
  ])("after %j, %j brings %j", (prev, next, want) => {
    expect(newConsoleLines(prev, next)).toEqual(want);
  });

  it("is bounded by what an answer holds", () => {
    expect(CONSOLE_LINES_MAX).toBe(512);
    const same = Array.from({ length: CONSOLE_LINES_MAX }, () => "same");
    expect(newConsoleLines(same, [...same.slice(1), "new"])).toEqual({ added: ["new"], gap: false });
  });
});
