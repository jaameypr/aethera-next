import { describe, it, expect, vi, beforeEach } from "vitest";
import type { ReactElement } from "react";

// The project page shows the project's members and what each may do on each
// server: for who is in the project (its owner and members), as GET
// /api/projects/[key] answers. Everyone else finds no such page. The members
// panel is told who is the owner, who alone makes or changes admins.

const OWNER = "65f0000000000000000000a1";
const ADMIN = "65f0000000000000000000a2";
const VIEWER = "65f0000000000000000000a3";
const STRANGER = "65f0000000000000000000a4";

const session = vi.hoisted(() => ({ userId: "" }));
const getMembersWithUsernames = vi.hoisted(() => vi.fn(async () => []));
vi.mock("next/navigation", () => ({ notFound: () => { throw new Error("not found"); } }));
vi.mock("@/lib/auth/guards", () => ({ requireSession: async () => ({ userId: session.userId, roles: [] }) }));
vi.mock("@/lib/services/project.service", () => ({
  getProject: async () => ({
    key: "proj",
    name: "Proj",
    owner: { toString: () => OWNER },
    members: [
      { userId: { toString: () => ADMIN }, role: "admin" },
      { userId: { toString: () => VIEWER }, role: "viewer" },
    ],
  }),
  getMembersWithUsernames,
}));
vi.mock("@/lib/services/server.service", () => ({ listServers: async () => [] }));
vi.mock("@/lib/services/blueprint.service", () => ({ listBlueprints: async () => [] }));
vi.mock("@/lib/db/connection", () => ({ connectDB: async () => undefined }));
vi.mock("@/lib/db/models/user", () => ({
  UserModel: { findById: () => ({ select: () => ({ lean: async () => ({ username: "owner" }) }) }) },
}));
vi.mock("@/lib/nodes/node.service", () => ({ nodeViews: async () => new Map() }));
vi.mock("@/lib/i18n/server", () => ({ getServerT: async () => ({ t: (key: string) => key }) }));
vi.mock("@/components/projects/ProjectServerSection", () => ({ ProjectServerSection: () => null }));
vi.mock("@/components/projects/ProjectMembersPanel", () => ({ ProjectMembersPanel: () => null }));
vi.mock("@/components/projects/DeleteProjectSection", () => ({ DeleteProjectSection: () => null }));
vi.mock("@/components/layout/page-header", () => ({ PageHeader: () => null }));

import ProjectDetailPage from "@/app/(app)/projects/[key]/page";
import { ProjectMembersPanel } from "@/components/projects/ProjectMembersPanel";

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

const render = () => ProjectDetailPage({ params: Promise.resolve({ key: "proj" }) });

beforeEach(() => {
  getMembersWithUsernames.mockClear();
});

describe("the project page", () => {
  it("is not found for someone who is not in the project, and reads none of its members", async () => {
    session.userId = STRANGER;

    await expect(render()).rejects.toThrow("not found");
    expect(getMembersWithUsernames).not.toHaveBeenCalled();
  });

  it.each([
    ["the owner", OWNER, { isAdmin: true, isOwner: true, selfId: OWNER }],
    ["an admin", ADMIN, { isAdmin: true, isOwner: false, selfId: ADMIN }],
    ["a viewer", VIEWER, { isAdmin: false, isOwner: false }],
  ])("tells the members panel what %s may do", async (_who, userId, may) => {
    session.userId = userId;

    const panel = find(await render(), ProjectMembersPanel)[0];
    expect(panel?.props).toMatchObject(may);
  });
});
