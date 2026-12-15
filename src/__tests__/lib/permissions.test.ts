import { describe, it, expect } from "vitest";
import { decidingPermission, hasPermission } from "@/lib/permissions";

// Creating a project had two names: "project.create" (the permission list,
// its presets, POST /api/projects) and "projects.create" (the project pages
// and the create service). "project.create" is the one; an entry saved under
// the old name is read as it, wherever a permission is checked.

const allow = (name: string, value?: number) => ({ name, allow: true, ...(value === undefined ? {} : { value }) });
const deny = (name: string) => ({ name, allow: false });

describe("the old name projects.create", () => {
  it("grants project.create, from a role or from the user", () => {
    expect(hasPermission([], [allow("projects.create")], "project.create")).toBe(true);
    expect(hasPermission([allow("projects.create")], [], "project.create")).toBe(true);
  });

  it("is still answered when asked for by that name", () => {
    expect(hasPermission([], [allow("project.create")], "projects.create")).toBe(true);
  });

  it("is overridden on the user like any other entry, in either direction", () => {
    expect(hasPermission([deny("project.create")], [allow("projects.create")], "project.create")).toBe(false);
    expect(hasPermission([deny("projects.create")], [allow("project.create")], "project.create")).toBe(false);
    expect(hasPermission([allow("projects.create")], [deny("project.create")], "project.create")).toBe(true);
  });

  it("keeps the limit its entry names", () => {
    expect(decidingPermission([], [allow("projects.create", 3)], "project.create")).toEqual({
      name: "project.create",
      allow: true,
      value: 3,
    });
  });
});

describe("which entry decides", () => {
  it("is the exact one, then \"*\", then the closest scoped wildcard", () => {
    expect(decidingPermission([], [allow("*"), deny("project.create")], "project.create")?.allow).toBe(false);
    expect(decidingPermission([], [allow("project.*")], "project.create")?.name).toBe("project.*");
    expect(decidingPermission([], [allow("*")], "project.create")?.name).toBe("*");
    expect(decidingPermission([], [allow("admin.users")], "project.create")).toBeNull();
    expect(hasPermission([], [], "project.create")).toBe(false);
  });
});

describe("the old name and the new one on the same level", () => {
  // Saved side by side, they were two permissions: neither overrides the
  // other by where it stands in the list, and a denial of either holds.
  it("deny, whichever comes first, on the user", () => {
    expect(hasPermission([allow("project.create"), deny("projects.create")], [], "project.create")).toBe(false);
    expect(hasPermission([deny("projects.create"), allow("project.create")], [], "project.create")).toBe(false);
  });

  it("deny, whichever comes first, across roles", () => {
    expect(hasPermission([], [allow("projects.create"), deny("project.create")], "project.create")).toBe(false);
    expect(hasPermission([], [deny("project.create"), allow("projects.create")], "project.create")).toBe(false);
  });

  it("deny while either ends in a denial, also after entries of the other", () => {
    const [A, B] = ["project.create", "projects.create"];
    expect(hasPermission([], [deny(A), deny(B), allow(A)], A)).toBe(false);
    expect(hasPermission([deny(B), deny(A), allow(B)], [], A)).toBe(false);
    // Each ends in an allow: nothing is denied any more.
    expect(hasPermission([], [deny(A), deny(B), allow(A), allow(B)], A)).toBe(true);
  });

  it("still lets a later entry of the same name win, as before", () => {
    expect(hasPermission([], [deny("project.create"), allow("project.create")], "project.create")).toBe(true);
  });
});
