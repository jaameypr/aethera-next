import { describe, it, expect, vi, beforeEach } from "vitest";
import type { ReactElement } from "react";

// Admin → System. It opens for `admin.system` and `admin.users` as before, and
// for `nodes.manage`, whose routing card is on it. Someone with `nodes.manage`
// alone gets that card only: nothing of the system is read for them or sent
// to their browser.

const user = vi.hoisted(() => ({ permissions: [] as { name: string; allow: boolean }[], enabled: true }));
const host = vi.hoisted(() => ({
  system: {
    health: vi.fn(async () => ({ daemon: "connected", circuit: "closed", activeStreams: 0, pendingOperations: 0 })),
    memory: vi.fn(async () => ({ total: 8, free: 4 })),
  },
  containers: { list: vi.fn(async () => [{ id: "c1", name: "secret-container", state: "running" }]) },
}));
const nodes = vi.hoisted(() => ({
  listNodes: vi.fn(async () => [{ id: "n1", name: "berlin", state: "active", online: true, capacity: null, serverCount: 1 }]),
  localHostRow: vi.fn(async () => ({ id: "local", capacity: null, serverCount: 2, switchedOff: false })),
}));
const sharedFolderNames = vi.hoisted(() => vi.fn(async (): Promise<unknown[]> => []));
const serversWithoutFolderKey = vi.hoisted(() => vi.fn(async (): Promise<unknown[]> => []));
const getMaintenanceNotice = vi.hoisted(() => vi.fn(() => null));

vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new Error(`redirect ${to}`);
  },
}));
vi.mock("@/lib/auth/guards", () => ({ requireSession: async () => ({ userId: "u1" }) }));
vi.mock("@/lib/services/user.service", () => ({
  getUserById: async () => ({ _id: "u1", roles: [], permissions: user.permissions, enabled: user.enabled }),
}));
vi.mock("@/lib/services/role.service", () => ({ listAllRoles: async () => [] }));
vi.mock("@/lib/hosts", () => ({ getLocalHost: () => host, LOCAL_HOST_ID: "local" }));
vi.mock("@/lib/nodes/node.service", () => nodes);
vi.mock("@/lib/services/server-folders.service", () => ({ sharedFolderNames, serversWithoutFolderKey }));
vi.mock("@/lib/services/maintenance", () => ({ getMaintenanceNotice }));
vi.mock("@/lib/i18n/server", () => ({ getServerT: async () => ({ t: (key: string) => key }) }));
vi.mock("@/components/layout/page-header", () => ({ PageHeader: () => null }));
vi.mock("@/components/admin/admin-dashboard", () => ({ AdminDashboardClient: () => null }));

import AdminDashboardPage from "@/app/(app)/admin/page";
import AdminLayout from "@/app/(app)/admin/layout";
import { AdminDashboardClient } from "@/components/admin/admin-dashboard";

/** Every element of a tree (props and children) of the given component. */
function find(node: unknown, type: unknown, out: ReactElement[] = []): ReactElement[] {
  if (Array.isArray(node)) {
    for (const child of node) find(child, type, out);
  } else if (node && typeof node === "object" && "props" in node) {
    const element = node as ReactElement<Record<string, unknown>>;
    if (element.type === type) out.push(element);
    for (const value of Object.values(element.props)) find(value, type, out);
  }
  return out;
}

async function dashboardProps() {
  const tree = await AdminDashboardPage();
  const found = find(tree, AdminDashboardClient);
  expect(found).toHaveLength(1);
  return found[0].props as Record<string, unknown>;
}

const allow = (...names: string[]) => names.map((name) => ({ name, allow: true }));

beforeEach(() => {
  vi.clearAllMocks();
  user.enabled = true;
});

describe("Admin → System", () => {
  it("opens for nodes.manage alone, with the routing card only and nothing of the system", async () => {
    user.permissions = allow("nodes.manage");

    const props = await dashboardProps();

    expect(props).toMatchObject({ canViewSystem: false, canManageNodes: true });
    expect(props.canMovePanel ?? false).toBe(false);
    expect(props.data ?? null).toBeNull();
    expect(props.hosts ?? []).toEqual([]);
    expect(props.sharedFolders ?? []).toEqual([]);
    expect(props.maintenance ?? null).toBeNull();
    // Nothing of the system is read, so nothing of it can reach the browser.
    expect(host.system.health).not.toHaveBeenCalled();
    expect(host.system.memory).not.toHaveBeenCalled();
    expect(host.containers.list).not.toHaveBeenCalled();
    expect(nodes.listNodes).not.toHaveBeenCalled();
    expect(sharedFolderNames).not.toHaveBeenCalled();
    expect(serversWithoutFolderKey).not.toHaveBeenCalled();
    expect(JSON.stringify(props)).not.toContain("secret-container");
  });

  it("sends whoever may neither see the system nor manage nodes away", async () => {
    user.permissions = allow("admin.roles", "admin.mail");
    await expect(AdminDashboardPage()).rejects.toThrow("redirect /unauthorized");
    expect(host.containers.list).not.toHaveBeenCalled();
  });

  it("does not open for nodes.manage that is denied", async () => {
    user.permissions = [{ name: "*", allow: true }, { name: "nodes.manage", allow: false }, { name: "admin.system", allow: false }, { name: "admin.users", allow: false }];
    await expect(AdminDashboardPage()).rejects.toThrow("redirect /unauthorized");
  });

  it.each([["admin.system"], ["admin.users"]])("shows the system to %s as before", async (permission) => {
    user.permissions = allow(permission);

    const props = await dashboardProps();

    expect(props).toMatchObject({ canViewSystem: true, canManageNodes: false });
    expect(props.data).toMatchObject({ containerCount: { total: 1, running: 1 } });
    expect(host.containers.list).toHaveBeenCalled();
  });

  it.each([
    ["true", true],
    [undefined, false],
  ])("says whether this machine hardens its servers' containers (AETHERA_SERVER_HARDENING=%s)", async (value, hardens) => {
    const before = process.env.AETHERA_SERVER_HARDENING;
    if (value === undefined) delete process.env.AETHERA_SERVER_HARDENING;
    else process.env.AETHERA_SERVER_HARDENING = value;
    try {
      user.permissions = allow("admin.system");
      const props = await dashboardProps();
      expect(props.data).toMatchObject({ serverHardening: hardens });
    } finally {
      if (before === undefined) delete process.env.AETHERA_SERVER_HARDENING;
      else process.env.AETHERA_SERVER_HARDENING = before;
    }
  });

  it("gives a system admin the servers that share a folder name and those without their key, each with its page", async () => {
    user.permissions = allow("admin.system");
    sharedFolderNames.mockResolvedValueOnce([
      {
        host: "n1",
        folder: "a-b-c",
        servers: [
          { id: "s1", name: "One", projectKey: "a", identifier: "b-c", running: true },
          { id: "s2", name: "Two", projectKey: "a-b", identifier: "c", running: false },
        ],
      },
    ]);
    serversWithoutFolderKey.mockResolvedValueOnce([
      {
        host: "local",
        folder: "p-x",
        server: { id: "s3", name: "Three", projectKey: "p", identifier: "x", running: false },
        heldBy: { projectKey: "q", identifier: "y" },
      },
    ]);

    const props = await dashboardProps();

    expect(props.sharedFolders).toEqual([
      {
        hostName: "berlin",
        folder: "a-b-c",
        servers: [
          { name: "One", label: "a/b-c", href: "/projects/a/servers/s1", running: true },
          { name: "Two", label: "a-b/c", href: "/projects/a-b/servers/s2", running: false },
        ],
      },
    ]);
    expect(props.keylessServers).toEqual([
      {
        hostName: null,
        folder: "p-x",
        server: { name: "Three", label: "p/x", href: "/projects/p/servers/s3", running: false },
        heldBy: "q/y",
      },
    ]);
  });

  it("shows the system and the routing card to an admin who has both", async () => {
    user.permissions = allow("admin.system", "nodes.manage");

    const props = await dashboardProps();

    expect(props).toMatchObject({ canViewSystem: true, canManageNodes: true, canMovePanel: true });
  });

  it("says in its hosts that this machine is switched off (AETHERA_LOCAL_HOST=off)", async () => {
    user.permissions = allow("admin.system");
    nodes.localHostRow.mockResolvedValueOnce({ id: "local", capacity: null, serverCount: 0, switchedOff: true });

    const props = await dashboardProps();

    expect((props.hosts as { id: string; switchedOff?: boolean }[])[0]).toMatchObject({ id: "local", switchedOff: true });
  });
});

describe("the admin area", () => {
  // The layout lets in whoever may open one of its pages; each page checks its own permission again.
  it("lets nodes.manage alone through to Admin → System, with the routing card", async () => {
    user.permissions = allow("nodes.manage");

    const tree = await AdminLayout({ children: await AdminDashboardPage() });

    const found = find(tree, AdminDashboardClient);
    expect(found).toHaveLength(1);
    expect(found[0].props).toMatchObject({ canViewSystem: false, canManageNodes: true });
  });

  it.each([["admin.users"], ["admin.roles"], ["admin.system"]])("lets %s in as before", async (permission) => {
    user.permissions = allow(permission);
    await expect(AdminLayout({ children: null })).resolves.toBeDefined();
  });

  it.each([
    [[] as string[]],
    [["module.access"]],
    [["project.*", "files.manage"]],
    // No page belongs to admin.mail: let in, it found an empty area.
    [["admin.mail"]],
    [["admin.mail", "module.access"]],
  ])(
    "sends %j away",
    async (names) => {
      user.permissions = allow(...names);
      await expect(AdminLayout({ children: null })).rejects.toThrow("redirect /unauthorized");
    },
  );

  it("sends nodes.manage away when it is denied", async () => {
    user.permissions = [{ name: "*", allow: true }, ...["admin.users", "admin.roles", "admin.system", "admin.mail", "nodes.manage"].map((name) => ({ name, allow: false }))];
    await expect(AdminLayout({ children: null })).rejects.toThrow("redirect /unauthorized");
  });
});

describe("an account disabled while it was signed in", () => {
  it.each([
    ["the admin area", () => AdminLayout({ children: null })],
    ["Admin → System", () => AdminDashboardPage()],
  ])("is sent to the login from %s, with nothing read", async (_where, open) => {
    user.permissions = allow("*");
    user.enabled = false;

    await expect(open()).rejects.toThrow("redirect /login");
    expect(host.containers.list).not.toHaveBeenCalled();
  });
});
