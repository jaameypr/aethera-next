// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup, act } from "@testing-library/react";
import { NetworkWizard } from "@/components/networks/network-wizard";

/**
 * The testing library's own asks again by setInterval, which is faked here: it
 * would see nothing that changes without the page changing, such as the focus.
 */
async function waitFor(check: () => void): Promise<void> {
  const end = Date.now() + 5_000;
  for (;;) {
    try {
      return check();
    } catch (error) {
      if (Date.now() >= end) throw error;
    }
    await act(() => new Promise<void>((resolve) => setTimeout(resolve, 20)));
  }
}

// The create-network wizard: name and key, the first node, its command (shown
// once), and a wait until the node is online.

vi.mock("@/context/locale-context", async () => {
  const i18n = await vi.importActual<typeof import("@/lib/i18n/index")>("@/lib/i18n/index");
  const t = i18n.buildT(i18n.getTranslations("en"));
  return { useLocale: () => ({ locale: "en", t, setLocale: vi.fn(), isPending: false }) };
});

type Route = (init?: RequestInit) => { status: number; body: unknown };
let routes: Record<string, Route>;
let calls: { key: string; body?: unknown }[];
let nodeRow: { id: string; name: string; state: string; online: boolean; cloudnetVersion: string | null } | null;
let commands = 0;

function added() {
  commands += 1;
  return {
    status: 201,
    body: {
      nodeId: "65f0000000000000000000a1",
      nodeName: "lobby-net-1",
      expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
      command: `curl -fsSL https://panel/install.sh | sudo bash -s -- --role cloudnet --token tok${commands}`,
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  calls = [];
  commands = 0;
  nodeRow = { id: "65f0000000000000000000a1", name: "lobby-net-1", state: "pending", online: false, cloudnetVersion: null };
  routes = {
    "POST /api/networks": () => ({ status: 201, body: { key: "lobby-net" } }),
    "POST /api/networks/lobby-net/nodes": added,
    "GET /api/networks/lobby-net/nodes": () => ({
      status: 200,
      body: { nodes: nodeRow ? [nodeRow] : [], canManage: true, setup: { ready: true } },
    }),
  };
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const key = `${init?.method ?? "GET"} ${String(input)}`;
    calls.push({ key, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    const route = routes[key];
    const { status, body } = route ? route(init) : { status: 404, body: { error: "Not found" } };
    return { ok: status < 300, status, json: async () => body } as Response;
  }) as unknown as typeof fetch;
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const READY = { ready: true } as const;

async function toStep2() {
  fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Lobby Net" } });
  fireEvent.click(screen.getByRole("button", { name: "Create network" }));
  await screen.findByLabelText("Node name");
}

async function toStep3() {
  await toStep2();
  fireEvent.click(screen.getByRole("button", { name: "Create command" }));
  await screen.findByTestId("install-command");
}

async function tick() {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(2000);
  });
}

describe("the create-network wizard", () => {
  it("suggests the key from the name, and posts the network", async () => {
    render(<NetworkWizard canAddNode setup={READY} />);
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Lobby Net" } });
    expect((screen.getByLabelText("Key") as HTMLInputElement).value).toBe("lobby-net");
    fireEvent.click(screen.getByRole("button", { name: "Create network" }));
    await screen.findByLabelText("Node name");
    expect(calls.find((c) => c.key === "POST /api/networks")?.body).toEqual({
      name: "Lobby Net",
      key: "lobby-net",
      description: "",
    });
  });

  it("states the key rule for an invalid key, and does not post it", () => {
    render(<NetworkWizard canAddNode setup={READY} />);
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Lobby" } });
    fireEvent.change(screen.getByLabelText("Key"), { target: { value: "Not A Key" } });
    expect(screen.getByText(/2 to 32 lower-case letters and digits/)).toBeTruthy();
    expect((screen.getByRole("button", { name: "Create network" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("defaults the first node's name and proxy port, and posts them", async () => {
    render(<NetworkWizard canAddNode setup={READY} />);
    await toStep2();
    expect((screen.getByLabelText("Node name") as HTMLInputElement).value).toBe("lobby-net-1");
    expect((screen.getByLabelText("Proxy port") as HTMLInputElement).value).toBe("25565");
    fireEvent.click(screen.getByRole("button", { name: "Create command" }));
    await screen.findByTestId("install-command");
    expect(calls.find((c) => c.key === "POST /api/networks/lobby-net/nodes")?.body).toEqual({
      name: "lobby-net-1",
      proxyPort: 25565,
    });
  });

  it("shows the command with its expiry and the EULA note", async () => {
    render(<NetworkWizard canAddNode setup={READY} />);
    await toStep3();
    expect(screen.getByTestId("install-command").textContent).toContain("--role cloudnet --token tok1");
    expect(screen.getByText(/It works once, for 15 minutes \(until /)).toBeTruthy();
    expect(screen.getByText("The install asks you to accept the Minecraft EULA.")).toBeTruthy();
  });

  it("waits: from waiting through enrolled to online, then offers the network", async () => {
    render(<NetworkWizard canAddNode setup={READY} />);
    await toStep3();
    expect(screen.getByText("Waiting for the node to connect…")).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Open network" })).toBeNull();

    nodeRow = { ...nodeRow!, state: "active", online: false };
    await tick();
    await waitFor(() => expect(screen.getByText("The node connected and is starting CloudNet…")).toBeTruthy());

    nodeRow = { ...nodeRow!, online: true };
    await tick();
    await waitFor(() => expect(screen.getByText("Node lobby-net-1 is online.")).toBeTruthy());
    expect(screen.getByRole("link", { name: "Open network" }).getAttribute("href")).toBe("/networks/lobby-net/nodes");

    // It stopped asking.
    const asked = calls.filter((c) => c.key === "GET /api/networks/lobby-net/nodes").length;
    await tick();
    await tick();
    expect(calls.filter((c) => c.key === "GET /api/networks/lobby-net/nodes").length).toBe(asked);
  });

  it("asks for a new command with the same name, and shows the new one", async () => {
    render(<NetworkWizard canAddNode setup={READY} />);
    await toStep3();
    fireEvent.click(screen.getByRole("button", { name: "New command" }));
    await waitFor(() => expect(screen.getByTestId("install-command").textContent).toContain("--token tok2"));
    const posts = calls.filter((c) => c.key === "POST /api/networks/lobby-net/nodes");
    expect(posts).toHaveLength(2);
    expect(posts[1].body).toEqual({ name: "lobby-net-1", proxyPort: 25565 });
  });

  it("stops after the network for who may not add a node, and says whom to ask", async () => {
    render(<NetworkWizard canAddNode={false} setup={READY} />);
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Lobby Net" } });
    fireEvent.click(screen.getByRole("button", { name: "Create network" }));
    await screen.findByText(/ask a node admin to add its first node/);
    expect(screen.getByRole("link", { name: "Open network" }).getAttribute("href")).toBe("/networks/lobby-net/nodes");
    expect(calls.some((c) => c.key.startsWith("POST /api/networks/lobby-net/nodes"))).toBe(false);
    expect(screen.queryByLabelText("Node name")).toBeNull();
  });

  it("says why when the panel cannot add CloudNet nodes yet, with no node step", async () => {
    render(<NetworkWizard canAddNode setup={{ ready: false, reason: "no-cloudnet-runner" }} />);
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Lobby Net" } });
    fireEvent.click(screen.getByRole("button", { name: "Create network" }));
    await screen.findByText("This panel was built without the CloudNet runner of its version.");
    expect(screen.queryByLabelText("Node name")).toBeNull();
    expect(screen.getByRole("link", { name: "Open network" })).toBeTruthy();
  });

  it("shows a key that is taken at the key field and stays on step 1", async () => {
    routes["POST /api/networks"] = () => ({
      status: 409,
      body: { error: "A network with this key exists", code: "NETWORK_KEY_TAKEN" },
    });
    render(<NetworkWizard canAddNode setup={READY} />);
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Lobby Net" } });
    fireEvent.click(screen.getByRole("button", { name: "Create network" }));
    await screen.findByText("A network with this key exists already. Pick another key.");
    expect(screen.getByLabelText("Key")).toBeTruthy();
    expect(screen.queryByLabelText("Node name")).toBeNull();
  });

  it("says a node refusal in words, and shows a code it does not know as a generic text", async () => {
    render(<NetworkWizard canAddNode setup={READY} />);
    await toStep2();
    routes["POST /api/networks/lobby-net/nodes"] = () => ({
      status: 409,
      body: { error: "This network has a node; more come with clusters", code: "NETWORK_HAS_NODE" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create command" }));
    await screen.findByText(/This network has a node already, or one that still waits for its install/);
    routes["POST /api/networks/lobby-net/nodes"] = () => ({ status: 409, body: { error: "Raw English", code: "SOMETHING_NEW" } });
    fireEvent.click(screen.getByRole("button", { name: "Create command" }));
    await screen.findByText("The node could not be added.");
    expect(screen.queryByText(/SOMETHING_NEW|Raw English/)).toBeNull();
  });

  it("does not suggest a reserved key, and says why", () => {
    render(<NetworkWizard canAddNode setup={READY} />);
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "New" } });
    expect((screen.getByLabelText("Key") as HTMLInputElement).value).toBe("");
    expect(screen.getByText(/“new” is reserved/)).toBeTruthy();
    expect((screen.getByRole("button", { name: "Create network" }) as HTMLButtonElement).disabled).toBe(true);
    // A longer name is fine again.
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "New York" } });
    expect((screen.getByLabelText("Key") as HTMLInputElement).value).toBe("new-york");
    expect(screen.queryByText(/is reserved/)).toBeNull();
  });

  it("refuses a reserved key that is typed, and posts nothing", () => {
    render(<NetworkWizard canAddNode setup={READY} />);
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Lobby" } });
    fireEvent.change(screen.getByLabelText("Key"), { target: { value: "new" } });
    expect(screen.getByText(/“new” is reserved/)).toBeTruthy();
    expect((screen.getByRole("button", { name: "Create network" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.submit(screen.getByLabelText("Key").closest("form")!);
    expect(calls).toHaveLength(0);
  });

  it("keeps filling the key from the name until the key is edited, and again once it is cleared", () => {
    render(<NetworkWizard canAddNode setup={READY} />);
    const key = () => (screen.getByLabelText("Key") as HTMLInputElement).value;
    const name = (value: string) => fireEvent.change(screen.getByLabelText("Name"), { target: { value } });
    name("Lobby");
    name("Lobby Net");
    expect(key()).toBe("lobby-net");
    // A key that is the name's own is not "edited": the name goes on filling it.
    fireEvent.change(screen.getByLabelText("Key"), { target: { value: "lobby-net" } });
    name("Lobby Net 2");
    expect(key()).toBe("lobby-net-2");
    // A key of its own is kept.
    fireEvent.change(screen.getByLabelText("Key"), { target: { value: "hub" } });
    name("Other");
    expect(key()).toBe("hub");
    // Cleared, it is left empty, and follows the name again with the next letter of it.
    fireEvent.change(screen.getByLabelText("Key"), { target: { value: "" } });
    expect(key()).toBe("");
    name("Other net");
    expect(key()).toBe("other-net");
  });

  it("moves focus to the new step's heading, and announces the step", async () => {
    render(<NetworkWizard canAddNode setup={READY} />);
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Lobby Net" } });
    fireEvent.click(screen.getByRole("button", { name: "Create network" }));
    const heading = await screen.findByRole("heading", { name: "Add the first node" });
    await waitFor(() => expect(document.activeElement).toBe(heading));
    expect(screen.getByRole("status").textContent).toBe("Step 2 of 3: First node");
    fireEvent.click(screen.getByRole("button", { name: "Create command" }));
    const install = await screen.findByRole("heading", { name: "Run this on the new machine" });
    await waitFor(() => expect(document.activeElement).toBe(install));
    expect(screen.getByRole("status").textContent).toBe("Step 3 of 3: Install");
  });

  describe("when the key is taken", () => {
    const taken = () => ({ status: 409, body: { error: "A network with this key exists", code: "NETWORK_KEY_TAKEN" } });

    it("links to the network if the user can open it", async () => {
      routes["POST /api/networks"] = taken;
      routes["GET /api/networks"] = () => ({
        status: 200,
        body: { networks: [{ id: "n1", key: "lobby-net", name: "Lobby Net", description: "", role: "admin" }], canCreate: true },
      });
      render(<NetworkWizard canAddNode setup={READY} />);
      fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Lobby Net" } });
      fireEvent.click(screen.getByRole("button", { name: "Create network" }));
      const link = await screen.findByRole("link", { name: "Open the network lobby-net" });
      expect(link.getAttribute("href")).toBe("/networks/lobby-net/nodes");
    });

    it("says nothing more if the user cannot open it", async () => {
      routes["POST /api/networks"] = taken;
      routes["GET /api/networks"] = () => ({ status: 200, body: { networks: [], canCreate: true } });
      render(<NetworkWizard canAddNode setup={READY} />);
      fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Lobby Net" } });
      fireEvent.click(screen.getByRole("button", { name: "Create network" }));
      await screen.findByText("A network with this key exists already. Pick another key.");
      await waitFor(() => expect(calls.some((c) => c.key === "GET /api/networks")).toBe(true));
      expect(screen.queryByRole("link", { name: /Open the network/ })).toBeNull();
    });
  });
});
