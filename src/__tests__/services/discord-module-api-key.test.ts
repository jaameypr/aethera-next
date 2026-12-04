import { describe, it, expect, vi, beforeEach } from "vitest";

const mocks = vi.hoisted(() => ({ lean: vi.fn() }));

vi.mock("@/lib/db/connection", () => ({ connectDB: vi.fn() }));
vi.mock("@/lib/db/models/installed-module", () => ({
  InstalledModuleModel: { findOne: () => ({ lean: mocks.lean }) },
}));

let svc: typeof import("@/lib/services/discord-module.service");

beforeEach(async () => {
  vi.clearAllMocks();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  svc = await import("@/lib/services/discord-module.service");
});

function moduleWithKey(value: string | undefined) {
  return {
    moduleId: "discord",
    config: value === undefined ? [] : [{ key: "AETHERA_API_KEY", value, secret: true }],
  };
}

describe("verifyDiscordModuleApiKey", () => {
  it("rejects when the module is not installed", async () => {
    mocks.lean.mockResolvedValue(null);
    expect(await svc.verifyDiscordModuleApiKey("anything")).toBe(false);
  });

  it("rejects every token while no key is configured", async () => {
    mocks.lean.mockResolvedValue(moduleWithKey(""));
    expect(await svc.verifyDiscordModuleApiKey("")).toBe(false);
    expect(await svc.verifyDiscordModuleApiKey("guess")).toBe(false);

    mocks.lean.mockResolvedValue(moduleWithKey(undefined));
    expect(await svc.verifyDiscordModuleApiKey("guess")).toBe(false);
  });

  it("rejects a wrong or empty token when a key is configured", async () => {
    mocks.lean.mockResolvedValue(moduleWithKey("s3cret-key"));
    expect(await svc.verifyDiscordModuleApiKey("")).toBe(false);
    expect(await svc.verifyDiscordModuleApiKey("s3cret-kex")).toBe(false);
    expect(await svc.verifyDiscordModuleApiKey("s3cret-key-and-more")).toBe(false);
  });

  it("accepts the configured key", async () => {
    mocks.lean.mockResolvedValue(moduleWithKey("s3cret-key"));
    expect(await svc.verifyDiscordModuleApiKey("s3cret-key")).toBe(true);
  });
});
