// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor, fireEvent, cleanup, act } from "@testing-library/react";
import { NetworkWizard } from "@/components/networks/network-wizard";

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
    await screen.findByText("This network has a node already. More nodes come with clusters.");
    routes["POST /api/networks/lobby-net/nodes"] = () => ({ status: 409, body: { error: "Raw English", code: "SOMETHING_NEW" } });
    fireEvent.click(screen.getByRole("button", { name: "Create command" }));
    await screen.findByText("The node could not be added.");
    expect(screen.queryByText(/SOMETHING_NEW|Raw English/)).toBeNull();
  });
});
