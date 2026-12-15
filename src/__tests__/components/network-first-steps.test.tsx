// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

// The first steps of a network: the single commands of CloudNet's console
// that make a proxy and a lobby, each with a button that puts it into the
// console's input and never sends it; shown beside the console only where
// the network was really read and has no service.

const { push, getNetworkState, lang } = vi.hoisted(() => ({
  push: vi.fn(),
  getNetworkState: vi.fn(),
  lang: { value: "en" as "en" | "de" },
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push, replace: vi.fn(), refresh: vi.fn() }) }));
vi.mock("@/lib/networks/network-state", () => ({ getNetworkState }));
vi.mock("@/context/locale-context", async () => {
  const i18n = await vi.importActual<typeof import("@/lib/i18n/index")>("@/lib/i18n/index");
  return {
    useLocale: () => ({ locale: lang.value, t: i18n.buildT(i18n.getTranslations(lang.value)), setLocale: vi.fn(), isPending: false }),
  };
});

import { consoleCommandProblem } from "@/host/protocol/cloudnet";
import { INSERT_WAIT_MS, takeConsoleInserts } from "@/components/networks/console-insert";
import { FirstStepsWhenEmpty } from "@/components/networks/first-steps-when-empty";
import { NetworkFirstSteps } from "@/components/networks/network-first-steps";
import { consoleNoteFor, dialogHintFor } from "@/lib/networks/console-dialogs";
import { FIRST_STEPS, LOCAL_PROXY_PORT_COMMAND, onlyOnPanelMachine, PROXY_PORT_COMMAND } from "@/lib/networks/first-steps";
import { EMPTY_NETWORK_STATE } from "@/lib/networks/state-types";

const COMMANDS: string[] = FIRST_STEPS.flatMap((part) => part.steps.map((step) => step.command));
const show = (canUseConsole = true) => render(<NetworkFirstSteps networkKey="lobby" canUseConsole={canUseConsole} />);

beforeEach(() => {
  lang.value = "en";
  push.mockReset();
  getNetworkState.mockReset();
  globalThis.fetch = vi.fn() as unknown as typeof fetch;
});
afterEach(() => {
  cleanup();
  // Takes what a test left waiting.
  takeConsoleInserts("lobby", () => {})();
});

describe("the commands", () => {
  it("are ones the console takes, each a single line and no dialog", () => {
    for (const command of [...COMMANDS, PROXY_PORT_COMMAND, LOCAL_PROXY_PORT_COMMAND]) {
      expect(consoleCommandProblem(command), command).toBeNull();
      expect(dialogHintFor(command), command).toBeNull();
    }
  });

  it("give the public address to the proxy alone", () => {
    const tasks = [{ name: "Proxy", kind: "proxy" }, { name: "Lobby", kind: "server" }] as const;
    expect(COMMANDS.filter((command) => /hostaddress/i.test(command))).toEqual(["tasks task Proxy set hostAddress public"]);
    for (const command of COMMANDS) expect(consoleNoteFor(command, tasks)?.id, command).not.toBe("public-server");
  });

  it("come in the order that works: task, template, version, and the start once all is there", () => {
    const at = (start: string) => {
      const found = COMMANDS.findIndex((command) => command.startsWith(start));
      expect(found, start).toBeGreaterThanOrEqual(0);
      return found;
    };
    for (const task of ["Proxy", "Lobby"]) {
      const order = [`tasks create ${task}`, `template create local:${task}/default`, `version installtemplate local:${task}/default`, `tasks task ${task} set minServiceCount`].map(at);
      expect(order).toEqual([...order].sort((a, b) => a - b));
    }
    expect(COMMANDS.slice(-2).every((command) => command.includes("minServiceCount"))).toBe(true);
  });
});

describe("the card", () => {
  it("shows each command once, in order, with what it is for, and says what must never be public", () => {
    show();
    expect(screen.getByRole("region", { name: "First steps: a proxy and a lobby" })).toBeTruthy();
    const shown = [...document.querySelectorAll("li code")].map((code) => code.textContent);
    expect(shown).toEqual(COMMANDS);
    expect(document.body.textContent).not.toContain("networkFirstSteps.");
    expect(screen.getByText(/Never give the address public to the lobby/)).toBeTruthy();
  });

  it("puts a command into the console on the page, and neither sends it nor leaves the page", () => {
    const taken: string[] = [];
    const end = takeConsoleInserts("lobby", (command) => taken.push(command));
    show();
    fireEvent.click(screen.getByRole("button", { name: `Insert ${COMMANDS[0]}` }));
    expect(taken).toEqual([COMMANDS[0]]);
    expect(push).not.toHaveBeenCalled();
    expect(globalThis.fetch).not.toHaveBeenCalled();
    end();
  });

  it("without a console on the page goes to it, which then takes the command once; the address holds none of it", () => {
    show();
    fireEvent.click(screen.getByRole("button", { name: `Insert ${COMMANDS[2]}` }));
    expect(push).toHaveBeenCalledWith("/networks/lobby/console");
    const taken: string[] = [];
    takeConsoleInserts("lobby", (command) => taken.push(command))();
    takeConsoleInserts("lobby", (command) => taken.push(command))();
    expect(taken).toEqual([COMMANDS[2]]);
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("does not leave a command waiting for a console that is opened much later", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      show();
      fireEvent.click(screen.getByRole("button", { name: `Insert ${COMMANDS[0]}` }));
      vi.setSystemTime(Date.now() + INSERT_WAIT_MS);
      const taken: string[] = [];
      takeConsoleInserts("lobby", (command) => taken.push(command))();
      expect(taken).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("never puts a command into another network's console", () => {
    show();
    fireEvent.click(screen.getByRole("button", { name: `Insert ${COMMANDS[0]}` }));
    const taken: string[] = [];
    takeConsoleInserts("other", (command) => taken.push(command))();
    takeConsoleInserts("lobby", (command) => taken.push(command))();
    expect(taken).toEqual([]);
  });

  it("on the panel's own machine, has the port the panel's router knocks on, and a hostname in place of an open port", () => {
    render(<NetworkFirstSteps networkKey="lobby" canUseConsole local />);
    const text = document.body.textContent!;
    expect(text).toContain("tasks task Proxy set startPort 44950");
    expect(text).not.toContain(PROXY_PORT_COMMAND);
    expect(text).toContain("Lets the panel's router reach the proxy.");
    expect(text).toContain("Then give the network a hostname on its Nodes tab");
    expect(text).not.toMatch(/from outside\.|at the node's address|networkFirstSteps\./);
    cleanup();
    lang.value = "de";
    render(<NetworkFirstSteps networkKey="lobby" canUseConsole local />);
    expect(document.body.textContent).not.toMatch(/networkFirstSteps\.|von außen|\bSie\b/);
    // With a node elsewhere, players come in through the proxy there.
    expect([[], [{ local: true }], [{ local: true }, { local: false }]].map(onlyOnPanelMachine)).toEqual([false, true, false]);
  });

  it("is not there for who may not use the console", () => {
    show(false);
    expect(document.body.textContent).toBe("");
  });

  it("speaks German, with du", () => {
    lang.value = "de";
    show();
    expect(screen.getByRole("region", { name: "Erste Schritte: ein Proxy und eine Lobby" })).toBeTruthy();
    expect(screen.getByRole("button", { name: `${COMMANDS[0]} einfügen` })).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/networkFirstSteps\.|\bSie\b|\bIhre?\b/);
  });
});

describe("beside the console", () => {
  const READ = { ...EMPTY_NETWORK_STATE, readAt: 1, stale: false };
  const beside = () => FirstStepsWhenEmpty({ networkId: "net1", networkKey: "lobby" });

  it("is the card of a network that was read and has no service", async () => {
    getNetworkState.mockResolvedValue(READ);
    render(await beside());
    expect(getNetworkState).toHaveBeenCalledWith("net1");
    expect(screen.getByRole("region")).toBeTruthy();
  });

  it("knows a network that runs on the panel's machine alone", async () => {
    getNetworkState.mockResolvedValue({ ...READ, nodes: [{ local: true }] });
    render(await beside());
    expect(document.body.textContent).toContain("tasks task Proxy set startPort 44950");
  });

  it.each([
    ["has a service", { services: [{ name: "Lobby-1" }] }],
    ["has a game mode without a service", { tasks: [{ name: "Lobby" }] }],
    ["was not read yet", { readAt: null }],
    ["is only known from before", { stale: true }],
    ["could not be read", { problem: "CLOUDNET_UNREACHABLE" }],
  ])("is nothing where the network %s", async (_what, change) => {
    getNetworkState.mockResolvedValue({ ...READ, ...change });
    expect(await beside()).toBeNull();
  });
});
