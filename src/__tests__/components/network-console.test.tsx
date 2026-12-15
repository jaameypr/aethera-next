// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, cleanup, createEvent, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { COMMAND_MAX, NetworkConsole } from "@/components/networks/network-console";
import { insertIntoConsole } from "@/components/networks/console-insert";
import { CONSOLE_COMMAND_MAX } from "@/host/protocol/cloudnet";

// The console tab of a network: the node's live log as plain text, one
// command line at a time, and hints that fill the input and never send.

interface Opened {
  url: string | null;
  events?: string[];
  onEvent: (event: string, data: unknown) => void;
}
/** The stream of each console on the page (one per node looked at); `url` and `onEvent` are the open one's. */
const stream = vi.hoisted(() => ({
  all: new Map<object, Opened>(),
  get open(): Opened | undefined {
    return [...this.all.values()].find((s) => s.url !== null);
  },
  get url(): string | null {
    return this.open?.url ?? null;
  },
  onEvent(event: string, data: unknown) {
    (this.open ?? [...this.all.values()][0]).onEvent(event, data);
  },
}));
vi.mock("@/lib/hooks/use-event-stream", async () => {
  const { useState } = await import("react");
  return {
    useEventStream: (url: string | null, o: Omit<Opened, "url">) => {
      const [me] = useState(() => ({}));
      stream.all.set(me, { url, ...o });
      return { connected: url !== null, restart: () => {} };
    },
  };
});
vi.mock("@/context/locale-context", async () => {
  const i18n = await vi.importActual<typeof import("@/lib/i18n/index")>("@/lib/i18n/index");
  const t = i18n.buildT(i18n.getTranslations("en"));
  return { useLocale: () => ({ locale: "en", t, setLocale: vi.fn(), isPending: false }) };
});

/** The tab's storage, a stand-in. */
let stored: Map<string, string>;
function giveStorage(storage: unknown) {
  Object.defineProperty(window, "sessionStorage", { configurable: true, writable: true, value: storage });
}
const storageBefore = Object.getOwnPropertyDescriptor(window, "sessionStorage");
const HISTORY = "aethera:cloudnet-history:u1:lobby";

let answer: { status: number; body: unknown } | (() => Promise<Response>);
const fetched = vi.fn();

beforeEach(() => {
  stream.all.clear();
  stored = new Map();
  giveStorage({
    getItem: (k: string) => stored.get(k) ?? null,
    setItem: (k: string, v: string) => void stored.set(k, v),
    removeItem: (k: string) => void stored.delete(k),
    key: (i: number) => [...stored.keys()][i] ?? null,
    get length() {
      return stored.size;
    },
  });
  answer = { status: 200, body: { kind: "lines", lines: [] } };
  fetched.mockReset();
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    fetched(String(input), init);
    if (typeof answer === "function") return answer();
    const { status, body } = answer;
    return { ok: status < 300, status, json: async () => body } as Response;
  }) as typeof fetch;
});
afterEach(() => {
  cleanup();
  if (storageBefore) Object.defineProperty(window, "sessionStorage", storageBefore);
});

const NODE = { id: "n1", name: "cn1", online: true };
const show = (nodes = [NODE], canManageNodes = true) =>
  render(<NetworkConsole networkKey="lobby" nodes={nodes} userId="u1" canManageNodes={canManageNodes} />);
const input = () => screen.getByRole("textbox") as HTMLInputElement;
const type = (text: string) => fireEvent.change(input(), { target: { value: text } });
const enter = () => fireEvent.submit(input().form!);
const event = (name: string, data: unknown) => act(() => stream.onEvent(name, data));
const rows = () => [...screen.getByRole("log").children].map((row) => row.textContent);
function paste(text: string): boolean {
  const e = createEvent.paste(input(), { clipboardData: { getData: () => text } });
  fireEvent(input(), e);
  return e.defaultPrevented;
}

describe("the node's output", () => {
  it("is asked for from the node's stream, by the events it sends", () => {
    show();
    expect(stream.url).toBe("/api/networks/lobby/console/stream?node=n1");
    expect(stream.open?.events).toEqual(["snapshot", "lines", "state", "end"]);
  });

  it("is text: markup in it stays what it is", () => {
    const { container } = show();
    event("snapshot", { lines: ["<img src=x onerror=alert(1)>"] });
    expect(screen.getByText("<img src=x onerror=alert(1)>")).toBeTruthy();
    event("lines", { lines: ["<script>alert(2)</script>"], gap: false });
    expect(screen.getByText("<script>alert(2)</script>")).toBeTruthy();
    expect(container.querySelector("img, script")).toBeNull();
  });

  it("goes on after a new connection without its lines twice, and says when some were missed", () => {
    show();
    event("snapshot", { lines: ["a", "b"] });
    event("lines", { lines: ["c"], gap: false });
    event("snapshot", { lines: ["b", "c", "d"] });
    expect(rows()).toEqual(["a", "b", "c", "d"]);
    event("snapshot", { lines: ["x"] });
    event("lines", { lines: ["y"], gap: true });
    expect(rows()).toEqual(["a", "b", "c", "d", "Some lines were missed here.", "x", "Some lines were missed here.", "y"]);
  });

  it("is not kept without end, and takes nothing that is not a line", () => {
    show();
    for (let i = 0; i < 6; i++) {
      event("lines", { lines: Array.from({ length: 500 }, (_, j) => `line ${i}-${j}`), gap: false });
    }
    expect(rows().length).toBeLessThanOrEqual(1000);
    expect(rows().at(-1)).toBe("line 5-499");
    const before = rows().length;
    for (const odd of [undefined, null, "x", {}, { lines: "x" }, { lines: [5, null, { a: 1 }] }]) {
      event("lines", odd);
      event("snapshot", odd);
      event("state", odd);
      event("end", odd);
    }
    expect(rows().length).toBe(before);
  });
});

describe("a command", () => {
  it("is sent with Enter as one line, shown with its answer, and no line of the log", async () => {
    answer = { status: 200, body: { kind: "lines", lines: ["| Name |", "<b>Lobby</b>"] } };
    const { container } = show();
    type("tasks list");
    enter();
    await screen.findByText("| Name |");
    expect(fetched).toHaveBeenCalledTimes(1);
    const [url, init] = fetched.mock.calls[0];
    expect(url).toBe("/api/networks/lobby/console");
    expect(init.method).toBe("POST");
    expect(init.body).toBe(JSON.stringify({ nodeId: "n1", command: "tasks list" }));
    expect(rows()).toEqual(["> tasks list", "| Name |", "<b>Lobby</b>"]);
    expect(container.querySelector("b")).toBeNull();
    expect(input().value).toBe("");
  });

  it("is sent once, and a blank one not at all", async () => {
    let finish!: (r: Response) => void;
    answer = () => new Promise((resolve) => (finish = resolve));
    show();
    type("   ");
    enter();
    expect(fetched).not.toHaveBeenCalled();
    type("tasks list");
    enter();
    type("service list");
    enter();
    expect(fetched).toHaveBeenCalledTimes(1);
    expect(input().value).toBe("service list");
    await act(async () => finish({ ok: true, status: 200, json: async () => ({ kind: "lines", lines: [] }) } as Response));
    enter();
    expect(fetched).toHaveBeenCalledTimes(2);
  });

  it("is no longer than the panel takes", () => {
    show();
    expect(COMMAND_MAX).toBe(CONSOLE_COMMAND_MAX);
    expect(input().maxLength).toBe(1024);
  });

  it("without an answer says so, and `clear` empties the view", async () => {
    show();
    type("modules reload");
    enter();
    await screen.findByText("CloudNet answered without any output.");
    type("clear");
    enter();
    await waitFor(() => expect(rows()).toEqual([]));
  });

  it("that only works on the node's own console is explained", async () => {
    const refusal = "DriverCommandSource is not allowed to execute that command. Must be of type ConsoleCommandSource";
    answer = { status: 200, body: { kind: "lines", lines: [refusal] } };
    show();
    type("modules install x");
    enter();
    await screen.findByText(refusal);
    expect(screen.getByText("This command only works on the node's own console, not from the panel.")).toBeTruthy();
  });

  it("that makes many services has a note under its answer", async () => {
    answer = { status: 200, body: { kind: "lines", lines: ["Starting to create 10 services for Lobby"], note: { id: "create-many", suggestions: [] } } };
    show();
    type("create by Lobby 10");
    enter();
    await screen.findByText(/CloudNet is creating the services/);
    expect(rows()[1]).toBe("Starting to create 10 services for Lobby");
  });

  it("that leaves something to do has a note whose command goes into the input, and is not sent", async () => {
    const next = "tasks task Proxy set hostAddress public";
    answer = { status: 200, body: { kind: "lines", lines: [], note: { id: "proxy-task", suggestions: [next] } } };
    show();
    type("tasks create Proxy VELOCITY");
    enter();
    await screen.findByText(/Players can only reach a proxy from outside/);
    // The note stands for the answer that was not there.
    expect(screen.queryByText("CloudNet answered without any output.")).toBeNull();
    fetched.mockClear();
    fireEvent.click(screen.getByRole("button", { name: `Insert ${next}` }));
    expect((screen.getByLabelText("Console command") as HTMLInputElement).value).toBe(next);
    expect(fetched).not.toHaveBeenCalled();
  });

  it("gets no note the page has no text for, nor anything but text in one", async () => {
    answer = { status: 200, body: { kind: "lines", lines: ["one"], note: { id: "constructor", suggestions: ["x"] } } };
    show();
    type("a");
    enter();
    await screen.findByText("one");
    expect(screen.queryByRole("button", { name: "Insert x" })).toBeNull();
    answer = { status: 200, body: { kind: "lines", lines: ["two"], note: { id: "install-runs", suggestions: [{ toString: "x" }] } } };
    type("b");
    enter();
    await screen.findByText(/The download goes on in the background/);
    expect(screen.queryAllByRole("button", { name: /^Insert/ })).toEqual([]);
  });

  it("from the first steps goes into the input of its network's console, and is not sent", async () => {
    show();
    fetched.mockClear();
    let taken: boolean[] = [];
    act(() => {
      taken = [insertIntoConsole("other", "tasks delete X"), insertIntoConsole("lobby", "tasks create Proxy VELOCITY")];
    });
    expect(taken).toEqual([false, true]);
    const input = screen.getByLabelText("Console command") as HTMLInputElement;
    expect(input.value).toBe("tasks create Proxy VELOCITY");
    expect(document.activeElement).toBe(input);
    expect(fetched).not.toHaveBeenCalled();
  });

  it("whose answer was cut says so, and one that was not says nothing", async () => {
    answer = { status: 200, body: { kind: "lines", lines: ["first"], cut: true } };
    show();
    type("version list");
    enter();
    await screen.findByText(/The answer was too long/);
    expect(rows().slice(0, 2)).toEqual(["> version list", "first"]);
    answer = { status: 200, body: { kind: "lines", lines: ["second"] } };
    type("me");
    enter();
    await screen.findByText("second");
    expect(screen.getAllByText(/The answer was too long/)).toHaveLength(1);
  });

  it("is shown with what cannot be seen in it written out", async () => {
    answer = { status: 400, body: { code: "COMMAND_REFUSED", reason: "lines" } };
    show();
    type("tasks\u200B list\u202E");
    enter();
    await screen.findByText(/one plain line/);
    expect(rows()[0]).toBe("> tasks\\u{200b} list\\u{202e}");
  });

  it("whose end is not known says that it may still run", async () => {
    answer = { status: 200, body: { kind: "unknown" } };
    show();
    type("tasks list");
    enter();
    await screen.findByText(/may still be running/);
  });

  it.each([
    [400, { code: "COMMAND_REFUSED", reason: "rest" }, /REST users/],
    [400, { code: "COMMAND_REFUSED", reason: "lines" }, /one plain line/],
    [400, { code: "COMMAND_INVALID" }, /1 to 1024 characters/],
    [409, { code: "COMMAND_BUSY" }, /still waiting for an answer/],
    [409, { code: "NODE_OFFLINE" }, /offline/],
    [409, { code: "RUNNER_TOO_OLD" }, /Update it under Admin/],
    [429, { code: "COMMAND_LIMIT", error: "RAW" }, /Too many commands/],
    [503, { code: "MAINTENANCE", error: "RAW" }, /The panel is in maintenance/],
    [400, { code: "REFUSED", error: "RAW" }, /runner did not take the command/],
    [409, { code: "REST_AUTH_FAILED", error: "RAW" }, /does not accept the runner's login/],
    [409, { code: "WRONG_ROLE", error: "RAW" }, /is not a CloudNet node/],
    [502, { code: "CLOUDNET_ANSWER", error: "RAW", answered: { status: 500, said: "<b>boom</b>" } }, /^CloudNet answered with an error \(500\): <b>boom<\/b>$/],
    [502, { code: "CLOUDNET_ANSWER", error: "RAW", answered: { status: 500, said: "" } }, /^CloudNet answered with an error \(500\)\.$/],
    [502, { code: "CLOUDNET_ANSWER", error: "RAW" }, /in a way the panel does not understand/],
    // A code the page has no text for: its own words, never the server's English.
    [503, { code: "SOMETHING_NEW", error: "RAW" }, /^The command could not be sent \(SOMETHING_NEW\)\.$/],
    [503, { code: "<b>odd</b>", error: "RAW" }, /^The command could not be sent\.$/],
    [500, { error: "RAW" }, /^The command could not be sent\.$/],
  ])("refused with %i %j says why, in the panel's own words", async (status, body, text) => {
    answer = { status, body };
    show();
    type("tasks list");
    enter();
    await waitFor(() => expect(rows().at(-1)).toMatch(text));
    expect(rows().join()).not.toContain("RAW");
    expect(input().disabled).toBe(false);
    // It did not run: the text is there again, to change it or to send it once more.
    expect(input().value).toBe("tasks list");
  });

  it("that was refused does not write over what was typed meanwhile", async () => {
    let finish!: (r: Response) => void;
    answer = () => new Promise((resolve) => (finish = resolve));
    show();
    type("tasks list");
    enter();
    type("service list");
    await act(async () => finish({ ok: false, status: 409, json: async () => ({ code: "COMMAND_BUSY" }) } as Response));
    expect(input().value).toBe("service list");
  });

  it("whose node is gone ends that node's console, and no other right", async () => {
    answer = { status: 404, body: { code: "NODE_NOT_FOUND" } };
    show();
    type("tasks list");
    enter();
    await screen.findByText(/removed from this network or revoked/);
    expect(input().disabled).toBe(true);
    expect(stream.url).toBeNull();
    expect(screen.queryByText(/no longer have access/)).toBeNull();
  });

  it("is said with whom to ask, to who may not manage nodes", async () => {
    answer = { status: 409, body: { code: "RUNNER_TOO_OLD" } };
    show([NODE], false);
    type("tasks list");
    enter();
    await waitFor(() => expect(rows().at(-1)).toMatch(/Ask someone who manages the panel's nodes/));
    expect(rows().at(-1)).not.toMatch(/Admin/);
    answer = { status: 200, body: { kind: "hint", hint: { id: "shutdown", suggestions: [] } } };
    type("exit");
    enter();
    await waitFor(() => expect(rows().at(-1)).toMatch(/ask someone who manages the panel's nodes/));
    expect(rows().at(-1)).not.toMatch(/Admin/);
    event("state", { reachable: false, code: "RUNNER_TOO_OLD" });
    expect(screen.getByRole("status").textContent).toMatch(/Ask someone who manages the panel's nodes/);
  });

  it("that did not reach the panel says so, and the next one can be sent", async () => {
    answer = () => Promise.reject(new TypeError("Failed to fetch"));
    show();
    type("tasks list");
    enter();
    await screen.findByText(/The panel did not answer/);
    type("again");
    enter();
    expect(fetched).toHaveBeenCalledTimes(2);
    await waitFor(() => expect(screen.getAllByText(/The panel did not answer/)).toHaveLength(2));
  });
});

describe("a hint", () => {
  it("is shown instead of an answer; Insert fills the input and sends nothing", async () => {
    answer = {
      status: 200,
      body: { kind: "hint", hint: { id: "tasks-setup", suggestions: ["tasks create <name> <environment>", "tasks task <name> set startPort <port>"] } },
    };
    show();
    type("tasks setup");
    enter();
    await screen.findByText(/asks questions/);
    const insert = screen.getAllByRole("button", { name: /^Insert/ });
    expect(insert).toHaveLength(2);
    fireEvent.click(insert[0]);
    expect(input().value).toBe("tasks create <name> <environment>");
    expect(document.activeElement).toBe(input());
    expect(fetched).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["shutdown", /Restart CloudNet/],
    ["confirm", /Nothing waits/],
  ])("for %s has nothing to insert", async (id, text) => {
    answer = { status: 200, body: { kind: "hint", hint: { id, suggestions: [] } } };
    show();
    type("x");
    enter();
    await screen.findByText(text);
    expect(screen.queryByRole("button", { name: /^Insert/ })).toBeNull();
  });
});

describe("a paste", () => {
  it("of several lines inserts the first one only, sends nothing, and says so", () => {
    show();
    expect(paste("\n  \ntasks list\r\ntasks setup\rme\n")).toBe(true);
    expect(input().value).toBe("tasks list");
    expect(fetched).not.toHaveBeenCalled();
    expect(screen.getByText("Only the first of the 3 pasted lines was inserted: the console takes one command at a time.")).toBeTruthy();
  });

  it("goes where the cursor is, and is no longer than a command", () => {
    show();
    type("tasks  now");
    input().setSelectionRange(6, 6);
    paste("list\nme");
    expect(input().value).toBe("tasks list now");
    type("");
    paste(`${"x".repeat(2000)}\nme`);
    expect(input().value).toHaveLength(1024);
  });

  it("of one line is the browser's own; one line with its line break loses nothing and says nothing", () => {
    show();
    expect(paste("tasks list")).toBe(false);
    expect(paste("tasks list\n")).toBe(true);
    expect(input().value).toBe("tasks list");
    expect(screen.queryByText(/pasted lines/)).toBeNull();
  });
});

describe("the history", () => {
  it("is browsed with the arrow keys, and kept in the tab per user and network, 100 at most", async () => {
    stored.set(HISTORY, JSON.stringify([...Array.from({ length: 100 }, (_, i) => `old ${i}`)]));
    show();
    type("tasks list");
    enter();
    await waitFor(() => expect(JSON.parse(stored.get(HISTORY)!).at(-1)).toBe("tasks list"));
    expect(JSON.parse(stored.get(HISTORY)!)).toHaveLength(100);
    fireEvent.keyDown(input(), { key: "ArrowUp" });
    expect(input().value).toBe("tasks list");
    fireEvent.keyDown(input(), { key: "ArrowUp" });
    expect(input().value).toBe("old 99");
    fireEvent.keyDown(input(), { key: "ArrowDown" });
    fireEvent.keyDown(input(), { key: "ArrowDown" });
    expect(input().value).toBe("");
  });

  it.each<[string, unknown]>([
    ["none", undefined],
    ["one that throws", { getItem: () => { throw new Error("denied"); }, setItem: () => { throw new Error("full"); }, get length() { throw new Error("denied"); } }],
    ["one with something else in it", { length: 1, key: () => "x", getItem: () => '{"a":1}', setItem: () => {} }],
  ])("works with a browser storage that is %s", async (_what, storage) => {
    giveStorage(storage);
    answer = { status: 200, body: { kind: "lines", lines: ["fine"] } };
    show();
    type("tasks list");
    enter();
    await screen.findByText("fine");
    fireEvent.keyDown(input(), { key: "ArrowUp" });
    expect(input().value).toBe("tasks list");
  });

  it("never holds a command that was refused: it may have a password in it", async () => {
    stored.set(HISTORY, JSON.stringify(["tasks list"]));
    answer = { status: 400, body: { code: "COMMAND_REFUSED", reason: "rest" } };
    show();
    type("rest user create bob s3cret");
    enter();
    await screen.findByText(/REST users/);
    answer = { status: 200, body: { kind: "lines", lines: ["fine"] } };
    type("me");
    enter();
    await screen.findByText("fine");
    expect(JSON.parse(stored.get(HISTORY)!)).toEqual(["tasks list", "me"]);
    expect([...stored.values()].join()).not.toContain("s3cret");
    fireEvent.keyDown(input(), { key: "ArrowUp" });
    fireEvent.keyDown(input(), { key: "ArrowUp" });
    expect(input().value).toBe("tasks list");
  });

  it("of somebody else who used this tab before is neither shown nor kept", () => {
    stored.set("aethera:cloudnet-history:u2:lobby", JSON.stringify(["their command"]));
    stored.set("another:key", "stays");
    show();
    fireEvent.keyDown(input(), { key: "ArrowUp" });
    expect(input().value).toBe("");
    expect([...stored.keys()]).toEqual(["another:key"]);
  });
});

describe("the right to the console", () => {
  it("gone while it is open: the stream is let go, the input is off, and it says so", () => {
    show();
    event("snapshot", { lines: ["a"] });
    event("end", { reason: "access" });
    expect(screen.getByText(/You no longer have access/)).toBeTruthy();
    expect(input().disabled).toBe(true);
    expect(stream.url).toBeNull();
  });

  it("stays when the stream ends for another reason", () => {
    show();
    event("end", { reason: "The client reads too slowly" });
    expect(stream.url).not.toBeNull();
    expect(input().disabled).toBe(false);
  });

  it.each([
    [403, "NETWORK_FORBIDDEN", /You no longer have access/],
    [404, "NETWORK_NOT_FOUND", /You no longer have access/],
    [401, undefined, /Your login has ended/],
  ])("gone by the answer to a command (%i): the same", async (status, code, text) => {
    answer = { status, body: { error: "no", code } };
    show();
    type("tasks list");
    enter();
    await screen.findByText(text);
    expect(input().disabled).toBe(true);
    expect(stream.url).toBeNull();
  });
});

describe("a node", () => {
  it("that is offline takes no command, until its output arrives again", () => {
    show([{ ...NODE, online: false }]);
    expect(input().disabled).toBe(true);
    expect(screen.getByText(/The node is offline/)).toBeTruthy();
    event("snapshot", { lines: ["a"] });
    expect(input().disabled).toBe(false);
    expect(screen.queryByText(/The node is offline/)).toBeNull();
    event("state", { reachable: false, code: "HOST_UNREACHABLE" });
    expect(input().disabled).toBe(true);
    event("state", { reachable: true });
    expect(input().disabled).toBe(false);
  });

  it("that answers but whose CloudNet does not, or whose runner is too old, says which", () => {
    show();
    event("state", { reachable: false, code: "CLOUDNET_UNREACHABLE" });
    expect(screen.getByText(/CloudNet on the node does not answer/)).toBeTruthy();
    event("state", { reachable: false, code: "RUNNER_TOO_OLD" });
    expect(screen.getByText(/Update it under Admin/)).toBeTruthy();
    event("state", { reachable: false, code: "<b>ODD</b>" });
    expect(screen.getByText(/The console cannot be read right now/)).toBeTruthy();
  });

  it("that is left while a command runs keeps its answer, and its console, until it is looked at again", async () => {
    let finish!: (r: Response) => void;
    answer = () => new Promise((resolve) => (finish = resolve));
    show([NODE, { id: "n2", name: "cn2", online: true }]);
    event("snapshot", { lines: ["from cn1"] });
    type("tasks list");
    enter();
    const select = screen.getByRole("combobox");
    fireEvent.change(select, { target: { value: "n2" } });
    event("snapshot", { lines: ["from cn2"] });
    await act(async () => finish({ ok: true, status: 200, json: async () => ({ kind: "lines", lines: ["late"] }) } as Response));
    expect(rows()).toEqual(["from cn2"]);
    fireEvent.change(select, { target: { value: "n1" } });
    expect(stream.url).toBe("/api/networks/lobby/console/stream?node=n1");
    event("snapshot", { lines: ["from cn1", "more"] });
    expect(rows()).toEqual(["from cn1", "> tasks list", "late", "more"]);
    // One history for the network, whatever the node.
    fireEvent.change(select, { target: { value: "n2" } });
    fireEvent.keyDown(input(), { key: "ArrowUp" });
    expect(input().value).toBe("tasks list");
  });

  it("is chosen when there are more than one; its console starts empty", () => {
    show([{ id: "n0", name: "cn0", online: false }, NODE, { id: "n2", name: "cn2", online: true }]);
    const select = screen.getByRole("combobox") as HTMLSelectElement;
    expect([...select.options].map((o) => o.textContent)).toEqual(["cn0 (offline)", "cn1", "cn2"]);
    // The first one online.
    expect(stream.url).toBe("/api/networks/lobby/console/stream?node=n1");
    event("snapshot", { lines: ["from cn1"] });
    fireEvent.change(select, { target: { value: "n2" } });
    expect(stream.url).toBe("/api/networks/lobby/console/stream?node=n2");
    expect(rows()).toEqual([]);
    expect(screen.getByText("from cn1")).not.toBeVisible();
  });

  it("is not chosen when there is one, and missed when there is none", () => {
    show();
    expect(screen.queryByRole("combobox")).toBeNull();
    cleanup();
    stream.all.clear();
    show([]);
    expect(screen.getByText(/no active node/)).toBeTruthy();
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(stream.all.size).toBe(0);
  });
});
