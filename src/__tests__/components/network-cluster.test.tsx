// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor, fireEvent, cleanup, within } from "@testing-library/react";
import { toast } from "sonner";
import { NetworkNodesPanel } from "@/components/networks/network-nodes-panel";
import type { ClusterJobView, ClusterNodeView, ClusterView } from "@/lib/networks/cluster-types";

// The cluster in the Nodes tab (#63): what is said of each node, what stops
// before a person confirms it, and how a change under way is followed.

const language = vi.hoisted(() => ({ now: "en" as "en" | "de" }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ replace: vi.fn(), refresh: vi.fn(), push: vi.fn() }) }));
vi.mock("@/context/locale-context", async () => {
  const i18n = await vi.importActual<typeof import("@/lib/i18n/index")>("@/lib/i18n/index");
  return { useLocale: () => ({ locale: language.now, t: i18n.buildT(i18n.getTranslations(language.now)), setLocale: vi.fn(), isPending: false }) };
});
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), message: vi.fn() } }));
vi.mock("@/components/ui/dialog", () => ({
  Dialog: ({ open, children }: { open?: boolean; children: React.ReactNode }) => (open ? <>{children}</> : null),
  DialogContent: ({ children }: { children: React.ReactNode }) => <div role="dialog">{children}</div>,
  DialogHeader: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogFooter: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogDescription: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

const A = "65f0000000000000000000a1";
const B = "65f0000000000000000000b2";
const API = "/api/networks/lobby";

const place = (id: string, name: string, over: Partial<ClusterNodeView> = {}): ClusterNodeView => ({
  id,
  name,
  link: "connected",
  outdated: false,
  revoked: false,
  first: id === A,
  canConnect: false,
  address: null,
  endpoint: { host: id === A ? "203.0.113.1" : "2001:db8::2", port: 51820, set: false },
  local: null,
  ...over,
});
const job = (over: Partial<ClusterJobView>): ClusterJobView => ({
  id: "job-1",
  kind: "connect",
  nodeId: B,
  nodeName: "vm-b",
  step: "handshake",
  state: "running",
  waiting: false,
  startedAt: "2026-12-15T10:00:00.000Z",
  error: null,
  errorNodes: [],
  orphans: [],
  ...over,
});

let cluster: ClusterView;
let canManage: boolean;
let calls: { key: string; body?: unknown }[];
let answers: Record<string, { status: number; body: unknown }>;

beforeEach(() => {
  language.now = "en";
  canManage = true;
  calls = [];
  answers = {};
  cluster = { nodes: [place(A, "vm-a"), place(B, "vm-b")], job: null, reach: [], stillIn: [], split: null, leftover: [], loose: [], orphans: [], clustered: true, canStandalone: false, uninstall: "curl x | sudo sh -s -- --role cloudnet --uninstall" };
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const key = `${init?.method ?? "GET"} ${String(input)}`;
    calls.push({ key, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    const nodes = cluster.nodes.map(({ id, name }) => ({ id, name, state: "active", online: true, cloudnetVersion: null }));
    const fixed: Record<string, { status: number; body: unknown }> = {
      [`GET ${API}/nodes`]: { status: 200, body: { nodes, canManage, setup: { ready: true } } },
      [`GET ${API}/cluster`]: { status: 200, body: cluster },
    };
    const { status, body } = answers[key] ?? fixed[key] ?? { status: 202, body: { ok: true } };
    return { ok: status < 300, status, json: async () => body } as Response;
  }) as unknown as typeof fetch;
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const row = async (name: string) => {
  const rows = await screen.findAllByTestId("network-node-row");
  return within(rows.find((one) => within(one).queryByText(name))!);
};
const show = async () => {
  render(<NetworkNodesPanel networkKey="lobby" />);
  await screen.findAllByTestId("network-node-row");
  await waitFor(() => expect(calls.some((c) => c.key === `GET ${API}/cluster`)).toBe(true));
};
const sent = (key: string) => calls.filter((c) => c.key === key).map((c) => c.body);

describe("a network's cluster in the Nodes tab", () => {
  it("says each node's place, and nothing of clusters for a network of one node", async () => {
    cluster.nodes = [place(A, "vm-a", { address: "10.64.5.1" }), place(B, "vm-b", { link: "apart", outdated: true, canConnect: true })];
    await show();
    expect((await row("vm-a")).getByText("Connected")).toBeTruthy();
    expect((await row("vm-a")).getByText("First node")).toBeTruthy();
    expect((await row("vm-a")).getByText("10.64.5.1 in the cluster")).toBeTruthy();
    expect((await row("vm-b")).getByText("Not connected to the others")).toBeTruthy();
    expect(screen.getByText(/still have old addresses or CloudNet's old list of nodes: vm-b/)).toBeTruthy();
    expect(screen.getByText(/cluster push templates/)).toBeTruthy();
    cleanup();

    cluster.nodes = [place(A, "vm-a", { link: "alone" })];
    cluster.clustered = false;
    await show();
    expect(screen.queryByText("Runs on its own")).toBeNull();
    expect(screen.queryByText("First node")).toBeNull();
    expect(screen.queryByText(/cluster push templates/)).toBeNull();
    expect(screen.queryByRole("button", { name: /^Address/ })).toBeNull();
  });

  it("tells what to mind to who makes templates or connects nodes, and not to a viewer, who can do nothing about it", async () => {
    canManage = false;
    cluster.nodes = [place(A, "vm-a"), place(B, "vm-b")];
    await show();
    expect((await row("vm-a")).getByText("Connected")).toBeTruthy();
    expect(screen.queryByText(/cluster push templates/)).toBeNull();
    cleanup();
    render(<NetworkNodesPanel networkKey="lobby" canUseTemplates />);
    expect(await screen.findByText(/cluster push templates/)).toBeTruthy();
  });

  it("has no controls for who may not change nodes", async () => {
    canManage = false;
    cluster.nodes = [place(A, "vm-a"), place(B, "vm-b", { link: "draining" })];
    cluster.job = job({ kind: "remove", step: "drain", waiting: true });
    cluster.uninstall = null;
    await show();
    await screen.findByText("Removing vm-b");
    for (const name of [/Remove vm/, /Address vm/, /Connect vm/, /Keep the node/, /Do not wait/]) expect(screen.queryByRole("button", { name })).toBeNull();
  });

  it("says which CloudNets restart before it connects a node, and where the nodes reach each other", async () => {
    cluster.nodes = [place(A, "vm-a", { link: "alone" }), place(B, "vm-b", { link: "alone", canConnect: true })];
    cluster.clustered = false;
    await show();
    await screen.findByText(/vm-b runs on its own so far/);
    expect(screen.queryByRole("button", { name: "Connect vm-a" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Connect vm-b" }));
    const dialog = within(await screen.findByRole("dialog"));
    expect(dialog.getByText(/CloudNet restarts on vm-a and on vm-b\. Every service on both stops/)).toBeTruthy();
    expect(dialog.getByText("203.0.113.1:51820")).toBeTruthy();
    expect(dialog.getByText("[2001:db8::2]:51820")).toBeTruthy();
    expect(sent(`POST ${API}/nodes/${B}/connect`)).toEqual([]);

    answers[`POST ${API}/nodes/${B}/connect`] = { status: 409, body: { error: "English", code: "CLUSTER_SAME_ENDPOINT" } };
    fireEvent.click(dialog.getByRole("button", { name: "Connect and restart" }));
    expect((await dialog.findByRole("alert")).textContent).toMatch(/^Two nodes have the same address and port/);
    delete answers[`POST ${API}/nodes/${B}/connect`];
    fireEvent.click(dialog.getByRole("button", { name: "Connect and restart" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(sent(`POST ${API}/nodes/${B}/connect`)).toEqual([{ restart: true }, { restart: true }]);
  });

  it("says what it means for the panel's own machine before a node there is connected, and what its owner's firewall has to let in", async () => {
    const here = { local: { servicePorts: [44955, 45954] as const }, endpoint: null };
    cluster.nodes = [place(A, "vm-a", { link: "alone", ...here }), place(B, "vm-b", { link: "alone", canConnect: true })];
    cluster.clustered = false;
    await show();
    fireEvent.click(await screen.findByRole("button", { name: "Connect vm-b" }));
    const note = () => screen.getByTestId("panel-machine-note");
    expect(note().textContent).toMatch(/vm-a runs on the panel's own machine/);
    expect(note().textContent).toMatch(/Whoever takes over another node of this network can then run code on the panel's machine too, as CloudNet's user/);
    expect(note().textContent).toMatch(/It is not known where the other nodes reach vm-a/);
    // As narrow as it can be: the other nodes' addresses, and behind WireGuard its interface alone.
    expect(note().querySelector("code")!.textContent!.split("\n")).toEqual([
      "sudo ufw allow proto udp from 2001:db8::2 to any port 51820",
      "sudo ufw allow in on aethera0 proto tcp to any port 1410,44955:45954",
    ]);
    expect(note().textContent).toMatch(/TCP ports 1410, 44955-45954 on the interface aethera0/);
    cleanup();

    // In a cluster that runs, every other node of it.
    cluster.nodes = [
      place(A, "vm-a"),
      place(B, "vm-b"),
      place("65f0000000000000000000c3", "vm-c", { link: "alone", canConnect: true, ...here, endpoint: { host: "203.0.113.3", port: 51820, set: true } }),
    ];
    language.now = "de";
    await show();
    fireEvent.click(await screen.findByRole("button", { name: "Verbinden vm-c" }));
    expect(note().querySelector("code")!.textContent!.match(/from \S+/g)).toEqual(["from 203.0.113.1", "from 2001:db8::2"]);
    expect(note().textContent).toMatch(/kann dann auch auf der Maschine des Panels Code ausführen/);
    expect(note().textContent).not.toMatch(/nodes\.local|Es ist nicht bekannt/);
    cleanup();

    // Nothing of it where no node is there.
    language.now = "en";
    cluster.nodes = [place(A, "vm-a", { link: "alone" }), place(B, "vm-b", { link: "alone", canConnect: true })];
    await show();
    fireEvent.click(await screen.findByRole("button", { name: "Connect vm-b" }));
    expect(screen.queryByTestId("panel-machine-note")).toBeNull();
  });

  it("restarts only the new node's CloudNet in a cluster that runs", async () => {
    cluster.nodes = [place(A, "vm-a"), place(B, "vm-b"), place("65f0000000000000000000c3", "vm-c", { link: "alone", canConnect: true })];
    await show();
    fireEvent.click(await screen.findByRole("button", { name: "Connect vm-c" }));
    expect(within(await screen.findByRole("dialog")).getByText(/CloudNet restarts on vm-c, and every service on it stops\. The other nodes keep running/)).toBeTruthy();
  });

  it("shows the steps of a change under way, and lets nothing else begin", async () => {
    cluster.job = job({});
    await show();
    expect(await screen.findByText("Connecting vm-b")).toBeTruthy();
    expect(screen.getByText("Step 3 of 6")).toBeTruthy();
    const steps = screen.getAllByRole("listitem");
    expect(steps).toHaveLength(6);
    expect(steps[2].getAttribute("aria-current")).toBe("step");
    expect(steps[0].textContent).toContain("(done)");
    for (const name of ["Remove vm-a", "Remove vm-b", "Address vm-b"]) {
      expect((screen.getByRole("button", { name }) as HTMLButtonElement).disabled).toBe(true);
    }
  });

  it("says what failed, where, and that it can be started again", async () => {
    cluster.job = job({ state: "failed", error: "CLUSTER_NO_HANDSHAKE", errorNodes: ["vm-a", "vm-b"] });
    await show();
    expect(await screen.findByText("vm-b could not be connected")).toBeTruthy();
    expect(screen.getByText(/UDP port 51820/)).toBeTruthy();
    expect(screen.getByText("Nodes: vm-a, vm-b")).toBeTruthy();
    expect(screen.getByText(/You can start it again/)).toBeTruthy();
    expect(document.body.textContent).not.toContain("CLUSTER_");
    // What is true of any step: some of them stopped services, and none deletes a file.
    expect(document.body.textContent).not.toContain("Nothing is lost");
    expect(screen.getByText(/its services ended with it; the files of static services and the templates are still there/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Hide" }));
    expect(screen.queryByText("vm-b could not be connected")).toBeNull();
    await waitFor(() => expect(calls).toContainEqual({ key: `POST ${API}/cluster`, body: { action: "dismiss", job: "job-1" } }));
  });

  it("is hidden only here by who may not put it away for everyone", async () => {
    canManage = false;
    cluster.job = job({ state: "failed", error: "CLUSTER_RIGHT_LOST" });
    await show();
    expect(await screen.findByText(/may not manage this network's nodes any more/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Hide" }));
    expect(screen.queryByText("vm-b could not be connected")).toBeNull();
    expect(calls.filter((one) => one.key.startsWith("POST"))).toEqual([]);
  });

  it("names the tasks that only a removed node could run, with the commands, in the job and on the tab", async () => {
    const command = (task: string) => [`tasks task ${task} add node Node-1`, `tasks task ${task} remove node Node-2`];
    cluster.job = job({ kind: "remove", step: "record", state: "done", orphans: [{ task: "Survival", commands: command("Survival") }] });
    cluster.orphans = [{ task: "<b>odd</b>", commands: null }, ...["A", "B", "C", "D"].map((task) => ({ task, commands: command(task) }))];
    await show();
    expect(await screen.findByText(/start nowhere: Survival\. The files of the static ones are still on the old machine/)).toBeTruthy();
    expect(screen.getByText(/start nowhere: <b>odd<\/b>, A, B, C, D\./)).toBeTruthy();
    const said = screen.getAllByText(/^tasks task /).map((one) => one.textContent);
    expect(said).toEqual(["Survival", "A", "B", "C"].flatMap(command));
  });

  it("removes a node after a second click, and says whose files stay where they are", async () => {
    answers[`GET ${API}/nodes/${B}/removal`] = {
      status: 200,
      body: {
        services: [{ name: "Lobby-1", static: false, stopped: false }, { name: "Survival-1", static: true, stopped: true }],
        known: true,
        drains: true,
        online: true,
        backups: 7,
      },
    };
    await show();
    fireEvent.click(await screen.findByRole("button", { name: "Remove vm-b" }));
    const dialog = within(await screen.findByRole("dialog"));
    expect(await dialog.findByText("Survival-1")).toBeTruthy();
    expect(dialog.getByText("static, stopped")).toBeTruthy();
    expect(dialog.getByText(/files of static services stay on that machine/)).toBeTruthy();
    expect(dialog.getByText(/Backups of static services on this node: 7/)).toBeTruthy();
    const confirm = dialog.getByRole("button", { name: "Remove node" });
    fireEvent.click(confirm);
    expect(dialog.getByRole("alert").textContent).toMatch(/cannot be undone/);
    // Another choice asks anew.
    fireEvent.click(dialog.getByRole("radio", { name: /Stop them now/ }));
    expect(dialog.queryByRole("alert")).toBeNull();
    fireEvent.click(dialog.getByRole("radio", { name: /Wait until its services have ended/ }));
    fireEvent.click(confirm);
    expect(sent(`POST ${API}/nodes/${B}/removal`)).toEqual([]);
    fireEvent.click(confirm);
    await waitFor(() => expect(sent(`POST ${API}/nodes/${B}/removal`)).toEqual([{ action: "start", wait: true }]));
  });

  it("offers no wait where the services cannot go on elsewhere", async () => {
    cluster.nodes = [place(A, "vm-a", { link: "alone" })];
    answers[`GET ${API}/nodes/${A}/removal`] = {
      status: 200,
      body: { services: [{ name: "Lobby-1", static: false, stopped: false }], known: true, drains: false, online: true, backups: 0 },
    };
    await show();
    fireEvent.click(await screen.findByRole("button", { name: "Remove vm-a" }));
    const dialog = within(await screen.findByRole("dialog"));
    expect(await dialog.findByText(/its services stop at once/)).toBeTruthy();
    expect(dialog.queryByText(/Backups of static services/)).toBeNull();
    expect(dialog.getByText(/the network's only node/)).toBeTruthy();
    expect(dialog.queryByRole("radio")).toBeNull();
    const confirm = dialog.getByRole("button", { name: "Remove node" });
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    await waitFor(() => expect(sent(`POST ${API}/nodes/${A}/removal`)).toEqual([{ action: "start", wait: false }]));
  });

  it("can end the wait for services, or keep the node", async () => {
    cluster.job = job({ kind: "remove", step: "drain", waiting: true });
    await show();
    fireEvent.click(await screen.findByRole("button", { name: "Do not wait any longer" }));
    await waitFor(() => expect(sent(`POST ${API}/nodes/${B}/removal`)).toEqual([{ action: "now" }]));
    answers[`POST ${API}/nodes/${B}/removal`] = { status: 409, body: { code: "CLUSTER_NOT_REMOVING" } };
    await waitFor(() => expect((screen.getByRole("button", { name: "Keep the node" }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "Keep the node" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Nothing is waiting for this node's services any more."));
  });

  it("has the command for the machine of a removed node, and the nodes that still know it", async () => {
    cluster.nodes = [place(A, "vm-a", { outdated: true })];
    cluster.job = job({ kind: "remove", step: "record", state: "done", errorNodes: ["vm-a"] });
    await show();
    expect(await screen.findByText("vm-b was removed")).toBeTruthy();
    expect(screen.getByText("curl x | sudo sh -s -- --role cloudnet --uninstall")).toBeTruthy();
    expect(screen.getByText(/were away and still have it in their lists: vm-a/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Give them the new ones" }));
    await waitFor(() => expect(sent(`POST ${API}/cluster`)).toEqual([{ action: "apply" }]));
  });

  it("sets where a node is reached, and takes the panel's own finding back", async () => {
    cluster.nodes = [place(A, "vm-a"), place(B, "vm-b", { endpoint: { host: "198.51.100.1", port: 443, set: true } })];
    await show();
    fireEvent.click(await screen.findByRole("button", { name: "Address vm-b" }));
    const dialog = within(await screen.findByRole("dialog"));
    expect((dialog.getByLabelText("UDP port") as HTMLInputElement).value).toBe("443");
    fireEvent.change(dialog.getByLabelText("UDP port"), { target: { value: "70000" } });
    expect((dialog.getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(true);
    expect(dialog.getByText("A port from 1 to 65535.")).toBeTruthy();
    fireEvent.change(dialog.getByLabelText("UDP port"), { target: { value: "51821" } });
    fireEvent.change(dialog.getByLabelText("IP address"), { target: { value: " 198.51.100.2 " } });
    answers[`PUT ${API}/nodes/${B}/endpoint`] = { status: 200, body: { told: false } };
    fireEvent.click(dialog.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith(expect.stringMatching(/The cluster gets it once its nodes are back/)));
    fireEvent.click(await screen.findByRole("button", { name: "Address vm-b" }));
    fireEvent.click(await screen.findByRole("button", { name: "Use the address the panel sees" }));
    await waitFor(() => expect(sent(`PUT ${API}/nodes/${B}/endpoint`)).toEqual([{ host: "198.51.100.2", port: 51821 }, { host: null }]));
  });

  it("takes the last node back on its own only after it said that CloudNet restarts", async () => {
    cluster.nodes = [place(A, "vm-a")];
    cluster.clustered = false;
    cluster.canStandalone = true;
    await show();
    fireEvent.click(await screen.findByRole("button", { name: "Back to a single node" }));
    expect(within(await screen.findByRole("dialog")).getByText(/CloudNet restarts on it, and every service on it stops/)).toBeTruthy();
    expect(sent(`POST ${API}/cluster`)).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "Restart CloudNet" }));
    await waitFor(() => expect(sent(`POST ${API}/cluster`)).toEqual([{ action: "standalone", restart: true }]));
  });

  it("says who may still let a revoked node in, and that the others do not", async () => {
    cluster.nodes = [place(A, "vm-a"), place(B, "vm-b", { link: "apart", revoked: true })];
    cluster.stillIn = [
      { node: "vm-c", online: false, revoked: "vm-b" },
      { node: "<b>d</b>", online: true, revoked: "vm-b" },
    ];
    await show();
    expect(await screen.findByText("vm-c was away and may still let vm-b in. It is told as soon as it is back.")).toBeTruthy();
    expect(screen.getByText(/^<b>d<\/b> has not confirmed yet that it no longer lets vm-b in/)).toBeTruthy();
    expect(screen.getByText(/These nodes were revoked: vm-b\. The network's other nodes no longer let them in/)).toBeTruthy();
  });

  it("says that the cluster came apart, and has the button at the side that restarts", async () => {
    cluster.nodes = [place(A, "vm-a", { link: "apart" }), place(B, "vm-b", { link: "apart", canConnect: true })];
    cluster.split = { keep: ["vm-a"], restart: ["vm-b"] };
    await show();
    expect(await screen.findByText(/vm-a and vm-b both run, but without each other.*Connect vm-b again: its CloudNet restarts/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Connect vm-a" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Connect vm-b" }));
    const dialog = within(await screen.findByRole("dialog"));
    expect(dialog.getByText(/CloudNet restarts on vm-b, and every service on it stops/)).toBeTruthy();
    expect(dialog.getByText(/changed on vm-b while it was apart are replaced/)).toBeTruthy();
    expect(sent(`POST ${API}/nodes/${B}/connect`)).toEqual([]);
    fireEvent.click(dialog.getByRole("button", { name: "Connect and restart" }));
    await waitFor(() => expect(sent(`POST ${API}/nodes/${B}/connect`)).toEqual([{ restart: true }]));
  });

  it("names the tasks that came back with a node, as text, and how to delete one", async () => {
    cluster.leftover = [{ node: "vm-b", tasks: ["Old", "<b>x</b>"] }];
    await show();
    expect(await screen.findByText(/These tasks are on vm-b only: Old, <b>x<\/b>\./)).toBeTruthy();
    expect(screen.getByText("tasks delete OldTask")).toBeTruthy();
    expect(screen.getByText(/Tasks you deleted while a node was away can come back with it/)).toBeTruthy();
  });

  it("names the static tasks that are tied to no node, and how to tie one", async () => {
    cluster.loose = ["Survival", "<b>x</b>"];
    await show();
    expect(await screen.findByText(/tied to no node: Survival, <b>x<\/b>\./)).toBeTruthy();
    expect(screen.getByText("tasks task Survival add node Node-1")).toBeTruthy();
  });

  it("names the services the nodes do not reach, as text", async () => {
    cluster.reach = [
      { service: "<b>Open</b>-1", problem: "open" },
      { service: "Loop-1", problem: "loopback" },
      { service: "Low-1", problem: "port" },
      { service: "Low-2", problem: "port" },
    ];
    await show();
    expect(await screen.findByText(/outside the cluster: <b>Open<\/b>-1\./)).toBeTruthy();
    expect(screen.getByText(/listen on 127\.0\.0\.1, .*: Loop-1\./)).toBeTruthy();
    expect(screen.getByText(/: Low-1, Low-2\. Set the start port of their task to 44955/)).toBeTruthy();
    expect(document.querySelector("b")).toBeNull();
  });

  it("speaks German, with every step and no key left over", async () => {
    language.now = "de";
    cluster.nodes = [place(A, "vm-a", { link: "joining" }), place(B, "vm-b", { link: "unknown", outdated: true, revoked: true })];
    cluster.stillIn = [{ node: "vm-a", online: true, revoked: "vm-b" }, { node: "vm-c", online: false, revoked: "vm-b" }];
    cluster.split = { keep: ["vm-a"], restart: ["vm-b"] };
    cluster.leftover = [{ node: "vm-b", tasks: ["Old"] }];
    for (const [kind, step] of [["connect", "whole"], ["apply", "members"], ["remove", "record"], ["standalone", "tunnel"]] as const) {
      for (const state of ["running", "failed"] as const) {
        cluster.job = job({ kind, step, state, error: state === "failed" ? "CLUSTER_NOT_WHOLE" : null });
        await show();
        await screen.findByText(/vm-b (wird|konnte)|Die Nodes/, { selector: "p.font-medium" });
        expect(document.body.textContent).not.toMatch(/networkCluster\./);
        cleanup();
      }
    }
  });
});
