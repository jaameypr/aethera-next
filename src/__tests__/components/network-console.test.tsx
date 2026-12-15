// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, cleanup, createEvent, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { COMMAND_MAX, NetworkConsole } from "@/components/networks/network-console";
import { CONSOLE_COMMAND_MAX } from "@/host/protocol/cloudnet";

// The console tab of a network: the node's live log as plain text, one
// command line at a time, and hints that fill the input and never send.

const stream = vi.hoisted(() => ({
  url: null as string | null,
  urls: [] as (string | null)[],
  events: [] as string[],
  onEvent: (_event: string, _data: unknown): void => {},
}));
vi.mock("@/lib/hooks/use-event-stream", () => ({
  useEventStream: (url: string | null, o: { events?: string[]; onEvent: (event: string, data: unknown) => void }) => {
    if (stream.url !== url) stream.urls.push(url);
    stream.url = url;
    stream.events = o.events ?? [];
    stream.onEvent = o.onEvent;
    return { connected: url !== null, restart: () => {} };
  },
}));
vi.mock("@/context/locale-context", async () => {
  const i18n = await vi.importActual<typeof import("@/lib/i18n/index")>("@/lib/i18n/index");
  const t = i18n.buildT(i18n.getTranslations("en"));
  return { useLocale: () => ({ locale: "en", t, setLocale: vi.fn(), isPending: false }) };
});

/** jsdom's storage, or (as on Node 26's jsdom) none at all. */
let stored: Map<string, string>;
function giveStorage(storage: unknown) {
  Object.defineProperty(window, "localStorage", { configurable: true, writable: true, value: storage });
}
const storageBefore = Object.getOwnPropertyDescriptor(window, "localStorage");

let answer: { status: number; body: unknown } | (() => Promise<Response>);
const fetched = vi.fn();

beforeEach(() => {
  stream.url = null;
  stream.urls = [];
  stored = new Map();
  giveStorage({
    getItem: (k: string) => stored.get(k) ?? null,
    setItem: (k: string, v: string) => void stored.set(k, v),
    removeItem: (k: string) => void stored.delete(k),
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
  if (storageBefore) Object.defineProperty(window, "localStorage", storageBefore);
});

const NODE = { id: "n1", name: "cn1", online: true };
const show = (nodes = [NODE]) => render(<NetworkConsole networkKey="lobby" nodes={nodes} />);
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
    expect(stream.events).toEqual(["snapshot", "lines", "state", "end"]);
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
    answer = { status: 200, body: { kind: "lines", lines: ["Starting to create 10 services for Lobby"], note: "create-many" } };
    show();
    type("create by Lobby 10");
    enter();
    await screen.findByText(/CloudNet is creating the services/);
    expect(rows()[1]).toBe("Starting to create 10 services for Lobby");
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
    [404, { code: "NODE_NOT_FOUND" }, /no longer in this network/],
    [503, { error: "<b>The panel is in maintenance</b>" }, /^<b>The panel is in maintenance<\/b>$/],
    [500, {}, /^The command could not be sent\.$/],
  ])("refused with %i %j says why", async (status, body, text) => {
    answer = { status, body };
    show();
    type("tasks list");
    enter();
    await waitFor(() => expect(rows().at(-1)).toMatch(text));
    expect(input().disabled).toBe(false);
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
  it("is browsed with the arrow keys, and kept in the browser per network, 100 at most", async () => {
    stored.set("aethera:cloudnet-history:lobby", JSON.stringify([...Array.from({ length: 100 }, (_, i) => `old ${i}`)]));
    show();
    type("tasks list");
    enter();
    await waitFor(() => expect(JSON.parse(stored.get("aethera:cloudnet-history:lobby")!)).toHaveLength(100));
    expect(JSON.parse(stored.get("aethera:cloudnet-history:lobby")!).at(-1)).toBe("tasks list");
    fireEvent.keyDown(input(), { key: "ArrowUp" });
    expect(input().value).toBe("tasks list");
    fireEvent.keyDown(input(), { key: "ArrowUp" });
    expect(input().value).toBe("old 99");
    fireEvent.keyDown(input(), { key: "ArrowDown" });
    fireEvent.keyDown(input(), { key: "ArrowDown" });
    expect(input().value).toBe("");
  });

  it.each([
    ["none", undefined],
    ["one that throws", { getItem: () => { throw new Error("denied"); }, setItem: () => { throw new Error("full"); } }],
    ["one with something else in it", { getItem: () => '{"a":1}', setItem: () => {} }],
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
    [403, "NETWORK_FORBIDDEN"],
    [404, "NETWORK_NOT_FOUND"],
    [401, undefined],
  ])("gone by the answer to a command (%i): the same", async (status, code) => {
    answer = { status, body: { error: "no", code } };
    show();
    type("tasks list");
    enter();
    await screen.findByText(/You no longer have access/);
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

  it("is chosen when there are more than one; its console starts empty", () => {
    show([{ id: "n0", name: "cn0", online: false }, NODE, { id: "n2", name: "cn2", online: true }]);
    const select = screen.getByRole("combobox") as HTMLSelectElement;
    expect([...select.options].map((o) => o.textContent)).toEqual(["cn0 (offline)", "cn1", "cn2"]);
    // The first one online.
    expect(stream.url).toBe("/api/networks/lobby/console/stream?node=n1");
    event("snapshot", { lines: ["from cn1"] });
    fireEvent.change(select, { target: { value: "n2" } });
    expect(stream.url).toBe("/api/networks/lobby/console/stream?node=n2");
    expect(screen.queryByText("from cn1")).toBeNull();
  });

  it("is not chosen when there is one, and missed when there is none", () => {
    show();
    expect(screen.queryByRole("combobox")).toBeNull();
    cleanup();
    stream.urls = [];
    show([]);
    expect(screen.getByText(/no active node/)).toBeTruthy();
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(stream.urls).toEqual([]);
  });
});
