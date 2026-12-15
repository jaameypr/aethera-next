import { describe, it, expect } from "vitest";
import { PROJECT_LOG_ACTIONS } from "@/lib/db/models/project-log";

describe("PROJECT_LOG_ACTIONS", () => {
  it("includes SERVER_VERSION_UPDATED", () => {
    expect(PROJECT_LOG_ACTIONS).toContain("SERVER_VERSION_UPDATED");
  });
});

import { ACTION_GROUPS } from "@/lib/utils/activity-groups";

describe("the action groups", () => {
  it("put every action in exactly one group", () => {
    for (const action of PROJECT_LOG_ACTIONS) {
      expect(ACTION_GROUPS.filter((g) => g.actions.includes(action)).map((g) => g.key)).toHaveLength(1);
    }
  });

  it("have a network group with the network's own actions, and the member group its member actions", () => {
    const group = (key: string) => ACTION_GROUPS.find((g) => g.key === key)?.actions ?? [];
    expect(group("network")).toEqual([
      "NETWORK_CREATED",
      "NETWORK_UPDATED",
      "NETWORK_CONSOLE_COMMAND",
      "NETWORK_ROUTE_CHANGED",
      "NETWORK_PLAYER_KICKED",
      "NETWORK_PLAYER_SENT",
      "NETWORK_TEMPLATE_CREATED",
      "NETWORK_TEMPLATE_DELETED",
      "NETWORK_TEMPLATE_FILE_WRITTEN",
      "NETWORK_TEMPLATE_FILE_DELETED",
      "NETWORK_TEMPLATE_FOLDER_CREATED",
      "NETWORK_TEMPLATE_UNPACKED",
      "NETWORK_TEMPLATE_COPIED",
      "NETWORK_CLOUDNET_UPDATED",
      "NETWORK_DELETED",
      "NETWORK_SERVICE_STARTED",
      "NETWORK_SERVICE_STOPPED",
      "NETWORK_SERVICE_RESTARTED",
      "NETWORK_SERVICE_COMMAND",
      "NETWORK_FILE_WRITTEN",
      "NETWORK_FILE_DELETED",
      "NETWORK_FILE_MOVED",
      "NETWORK_FOLDER_CREATED",
      "NETWORK_BACKUP_CREATED",
      "NETWORK_BACKUP_RESTORED",
      "NETWORK_BACKUP_DELETED",
      "NETWORK_BACKUP_RULE_CHANGED",
    ]);
    expect(group("node")).not.toContain("NETWORK_CREATED");
    for (const action of ["NETWORK_MEMBER_ADDED", "NETWORK_MEMBER_ROLE_CHANGED", "NETWORK_MEMBER_REMOVED"] as const) {
      expect(PROJECT_LOG_ACTIONS).toContain(action);
      expect(group("member")).toContain(action);
    }
  });
});
