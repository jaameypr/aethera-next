import { describe, it, expect } from "vitest";
import { fitsTask, isServiceName, nextNumber, numberOf, serviceHref, serviceNameOf } from "@/lib/networks/service-names";
import { SERVICE_TABS, serviceTabHref, visibleServiceTabs } from "@/lib/networks/service-tabs";
import { networkPermissionsOf } from "@/lib/networks/permissions";

// A service's name as an address has it, and the tabs of its page.

describe("a service's name", () => {
  it.each(["Lobby-1", "Survival-12", "a.b_c-3", "Games*-1", "Lobby#4", "x1"])("%s is one, as it is and escaped", (name) => {
    expect(isServiceName(name)).toBe(true);
    expect(serviceNameOf(name)).toBe(name);
    expect(serviceNameOf(encodeURIComponent(name))).toBe(name);
    expect(decodeURIComponent(serviceHref("hub", name).split("/").at(-1)!)).toBe(name);
  });

  it.each([
    "", "1", ".", "..", "../1", "a/1", "a%2F1", "a%252F1", "Lobby", "Lobby-", "Lob by-1", "Lobby-1\n", "Lobby\u0000-1", "<b>1", "a?1", "a\\1",
    "%", "%zz1", "Lobby-١", `${"x".repeat(120)}1`, null, undefined, 1, {}, ["Lobby-1"],
  ])("%j is none", (name) => {
    expect(serviceNameOf(name)).toBeNull();
    if (typeof name !== "string" || !name.includes("%")) expect(isServiceName(name)).toBe(false);
  });
});

describe("a service's number", () => {
  it("is what its name adds to its task's", () => {
    expect(numberOf("Lobby", "Lobby-12")).toEqual({ splitter: "-", number: 12 });
    expect(numberOf("Lobby", "Lobby_#1")).toEqual({ splitter: "_#", number: 1 });
    for (const name of ["Lobby2-1", "Lobby", "Lobby-", "Hub-1", "Lobby1", "Lobby-1x"]) expect(numberOf("Lobby", name), name).toBeNull();
  });

  it("is the lowest free one for the next, as CloudNet counts", () => {
    expect(nextNumber("Lobby", [])).toBe(1);
    expect(nextNumber("Lobby", ["Lobby-1", "Lobby-2", "Lobby-4"])).toBe(3);
    expect(nextNumber("Lobby", ["Lobby-2"])).toBe(1);
    expect(nextNumber("Lobby", ["Lobby-1", "odd"])).toBeNull();
  });
});

describe("whether a name is one of a task's", () => {
  it.each([["Lobby", "Lobby-1"], ["Lobby", "Lobby_12"], ["Lobby", "Lobby7"], ["Lobby-1", "Lobby-1-2"]])("is so for %s and %s", (task, name) => {
    expect(fitsTask(task, name)).toBe(true);
  });

  it.each([["Lobby", "Evil-1"], ["Lobby", "Lobby"], ["Lobby", "Lobby-"], ["Lobby", "Lobby-1-2"], ["", "1"]])("is not for %s and %s", (task, name) => {
    expect(fitsTask(task, name)).toBe(false);
  });
});

describe("the tabs of a service", () => {
  it("are four, each with its permission, and the files and backups for a static one only", () => {
    expect(SERVICE_TABS.map(({ id, permission, staticOnly }) => [id, permission, staticOnly])).toEqual([
      ["console", "network.console", false],
      ["logs", "network.console", false],
      ["files", "network.files", true],
      ["backups", "network.backups", true],
    ]);
  });

  it("are none for a viewer, of any service", () => {
    expect(visibleServiceTabs(networkPermissionsOf("viewer"), true)).toEqual([]);
    expect(visibleServiceTabs(networkPermissionsOf("viewer"), false)).toEqual([]);
  });

  it("are those that are ready, and a rotating one never has a tab of kept files", () => {
    const ready = SERVICE_TABS.filter((tab) => tab.ready);
    expect(ready.map((tab) => tab.id)).toEqual(expect.arrayContaining(["console", "logs"]));
    expect(visibleServiceTabs(networkPermissionsOf("manager"), true)).toEqual(ready.map((tab) => tab.id));
    expect(visibleServiceTabs(networkPermissionsOf("manager"), false)).toEqual(
      ready.filter((tab) => !tab.staticOnly).map((tab) => tab.id),
    );
  });

  it("have their own address under the service's", () => {
    expect(serviceTabHref("hub", "Lobby#4", "logs")).toBe("/networks/hub/services/Lobby%234/logs");
  });
});
