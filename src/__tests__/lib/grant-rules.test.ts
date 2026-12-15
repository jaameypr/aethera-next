import { describe, it, expect } from "vitest";
import { gainsNotHeld, gainsOf, holdsMoreThan, NOTHING, type Held } from "@/lib/grant-rules";

// What a change to someone's permissions gives them, read the way the
// permissions are checked: who hands it out must hold it in full.

const allow = (name: string, value?: number) => ({ name, allow: true, ...(value === undefined ? {} : { value }) });
const deny = (name: string) => ({ name, allow: false });
const own = (...userPermissions: ReturnType<typeof allow>[]): Held => ({ userPermissions, rolePermissions: [] });
const byRole = (...rolePermissions: ReturnType<typeof allow>[]): Held => ({ userPermissions: [], rolePermissions });

const SUPER = byRole(allow("*"));
const ADMINISTRATOR = byRole(allow("admin.users"), allow("admin.system"), allow("project.*"));

describe("a denial taken away", () => {
  it("is a gain of what it denied", () => {
    const before = own(allow("*"), deny("admin.system"));
    const after = own(allow("*"));
    expect(gainsOf(before, after).map((g) => g.name)).toContain("admin.system");
  });

  it("is not held by who holds it denied themselves", () => {
    const self = own(allow("*"), deny("admin.system"));
    expect(gainsNotHeld(self, self, own(allow("*")))).not.toHaveLength(0);
  });

  it("through a role taken away, too", () => {
    // Roles "superadmin" and "no-system"; then "no-system" taken away.
    const before = byRole(allow("*"), deny("admin.system"));
    const after = byRole(allow("*"));
    expect(gainsNotHeld(before, before, after).map((g) => g.name)).toEqual(["admin.system"]);
  });

  it("is none where nothing allows what it denied", () => {
    expect(gainsOf(byRole(allow("admin.users"), deny("admin.system")), byRole(allow("admin.users")))).toEqual([]);
  });
});

describe("a limit", () => {
  it("raised or lifted is a gain", () => {
    expect(gainsOf(own(allow("project.create", 1)), own(allow("project.create", 5)))).toHaveLength(1);
    expect(gainsOf(own(allow("project.create", 1)), own(allow("project.create")))).toHaveLength(1);
    expect(gainsOf(own(allow("project.create", 5)), own(allow("project.create", 1)))).toHaveLength(0);
  });

  it("is held up to the giver's own", () => {
    const giver = own(allow("project.create", 2));
    expect(gainsNotHeld(giver, NOTHING, own(allow("project.create", 2)))).toHaveLength(0);
    expect(gainsNotHeld(giver, NOTHING, own(allow("project.create", 3)))).toHaveLength(1);
    expect(gainsNotHeld(giver, NOTHING, own(allow("project.create")))).toHaveLength(1);
  });

  it("under the old name counts as the new one's", () => {
    expect(gainsOf(own(allow("projects.create", 1)), own(allow("project.create", 9)))).toHaveLength(1);
  });
});

describe("a wildcard", () => {
  it("is held in full only without a denial under it", () => {
    expect(gainsNotHeld(ADMINISTRATOR, NOTHING, own(allow("project.*")))).toHaveLength(0);
    const narrowed = own(allow("project.*"), deny("project.delete"));
    expect(gainsNotHeld(narrowed, NOTHING, own(allow("project.*")))).not.toHaveLength(0);
  });

  it("is not held by who is limited themselves in something under it", () => {
    const limited = own(allow("project.*"), allow("project.create", 2));
    expect(gainsNotHeld(limited, NOTHING, own(allow("project.*"))).map((g) => g.name)).toEqual(["project.create"]);
    expect(gainsNotHeld(limited, NOTHING, own(allow("project.*"), allow("project.create", 2)))).toHaveLength(0);
    expect(gainsNotHeld(own(allow("*"), allow("project.create", 2)), NOTHING, own(allow("*")))).not.toHaveLength(0);
  });

  it("is not held by who has \"*\" denied", () => {
    const starred = own(allow("admin.users"), allow("project.*"), deny("*"));
    expect(gainsNotHeld(starred, NOTHING, own(allow("project.*")))).not.toHaveLength(0);
  });

  it("\"*\" is held by a superadmin only", () => {
    expect(gainsNotHeld(SUPER, NOTHING, own(allow("*")))).toHaveLength(0);
    expect(gainsNotHeld(ADMINISTRATOR, NOTHING, own(allow("*")))).not.toHaveLength(0);
  });
});

describe("who holds more", () => {
  it("is who is allowed something the other does not hold in full", () => {
    expect(holdsMoreThan(SUPER, ADMINISTRATOR)).toBe(true);
    expect(holdsMoreThan(own(allow("project.read")), ADMINISTRATOR)).toBe(false);
  });

  it("leaves out the grants of one object: they say who created what", () => {
    const creator = own(allow("project.read"), allow("server.read:65f0c0ffee0000000000abcd"), allow("project.read:mine"));
    expect(holdsMoreThan(creator, ADMINISTRATOR)).toBe(false);
  });

  it("but a grant of one object handed out is still to be held", () => {
    expect(gainsNotHeld(ADMINISTRATOR, NOTHING, own(allow("server.read:65f0c0ffee0000000000abcd")))).toHaveLength(1);
  });
});

describe("what stands for every name under a wildcard is no name anyone can enter", () => {
  const NUL = "\u0000";
  const MANAGER = own(allow("admin.users"));

  it("does not hide \"*\" behind a denial of it", () => {
    expect(gainsNotHeld(MANAGER, MANAGER, own(allow("admin.users"), allow("*"), deny(NUL)))).not.toHaveLength(0);
    expect(gainsNotHeld(MANAGER, NOTHING, byRole(allow("*"), deny(NUL)))).not.toHaveLength(0);
  });

  it("does not hide a wildcard of one scope behind a denial of it", () => {
    const after = own(allow("admin.users"), allow("project.*"), deny(`project.${NUL}`));
    expect(gainsNotHeld(MANAGER, MANAGER, after)).not.toHaveLength(0);
  });

  it("does not hide who holds more", () => {
    expect(holdsMoreThan(own(allow("*"), deny(NUL)), MANAGER)).toBe(true);
    expect(holdsMoreThan(byRole(allow("*"), deny(NUL)), MANAGER)).toBe(true);
  });

  it("does not make who holds it a holder of every name", () => {
    const odd = own(allow("admin.users"), allow(NUL));
    expect(holdsMoreThan(SUPER, odd)).toBe(true);
    expect(gainsNotHeld(odd, NOTHING, own(allow("*")))).not.toHaveLength(0);
  });
});

describe("a check of many entries", () => {
  /** `n` entries, and how often any of their names was read. */
  function counted(n: number, prefix: string) {
    const count = { reads: 0 };
    const entries = Array.from({ length: n }, (_, i) => {
      const name = `${prefix}.${i}.${i % 3 ? "read" : "*"}`;
      return {
        get name() {
          count.reads++;
          return name;
        },
        allow: i % 5 !== 0,
      };
    });
    return { entries, count };
  }

  // Merged anew for each name asked about, 1000 entries took half a second in
  // the panel's one thread, and a few roles of as many entries many times that.
  it("reads each person's entries a few times in all, not once for each name", () => {
    const N = 2000;
    const actor = counted(N, "own");
    const mine: Held = { userPermissions: [allow("*")], rolePermissions: actor.entries };
    const target = counted(N, "other");
    const before: Held = { userPermissions: [], rolePermissions: target.entries };
    const after: Held = { userPermissions: [allow("more.*")], rolePermissions: [...target.entries, ...actor.entries] };

    holdsMoreThan(before, mine);
    expect(gainsOf(before, after, mine).length).toBeGreaterThan(N / 2);
    gainsNotHeld(mine, before, after);
    expect(actor.count.reads).toBeLessThan(40 * N);
    expect(target.count.reads).toBeLessThan(40 * N);
  });

  it("says the same of them as of a few", () => {
    const many = Array.from({ length: 3000 }, (_, i) => allow(`a.${i}.*`));
    const actor = own(allow("a.*"), deny("a.7.x"));
    expect(gainsNotHeld(actor, NOTHING, byRole(...many)).map((g) => g.under ?? g.name)).toEqual(["a.7.x", "a.7.*"]);
    expect(holdsMoreThan(byRole(...many.filter((e) => e.name !== "a.7.*")), actor)).toBe(false);
  });
});
