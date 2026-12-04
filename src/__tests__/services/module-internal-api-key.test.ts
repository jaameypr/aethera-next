import { describe, it, expect, vi } from "vitest";
import type { ModuleManifest } from "@/lib/api/types";

vi.mock("@/lib/db/connection", () => ({ connectDB: vi.fn() }));
vi.mock("@/lib/db/models/installed-module", () => ({ InstalledModuleModel: {} }));

import { ensureInternalApiKey } from "@/lib/services/module-auth.service";

function manifest(configurable: Array<{ key: string; secret?: boolean }>): ModuleManifest {
  return { id: "discord", env: { configurable } } as unknown as ModuleManifest;
}

describe("ensureInternalApiKey", () => {
  it("generates a key when the module declares the secret and it is empty", () => {
    const config = [{ key: "AETHERA_API_KEY", value: "", secret: true }];
    const changed = ensureInternalApiKey(
      manifest([{ key: "AETHERA_API_KEY", secret: true }]),
      config,
    );
    expect(changed).toBe(true);
    expect(config[0].value.length).toBeGreaterThanOrEqual(32);
  });

  it("adds the entry when an old install has none at all", () => {
    const config: Array<{ key: string; value: string; secret: boolean }> = [];
    const changed = ensureInternalApiKey(
      manifest([{ key: "AETHERA_API_KEY", secret: true }]),
      config,
    );
    expect(changed).toBe(true);
    expect(config).toHaveLength(1);
    expect(config[0]).toMatchObject({ key: "AETHERA_API_KEY", secret: true });
    expect(config[0].value.length).toBeGreaterThanOrEqual(32);
  });

  it("keeps an existing key", () => {
    const config = [{ key: "AETHERA_API_KEY", value: "already-set", secret: true }];
    const changed = ensureInternalApiKey(
      manifest([{ key: "AETHERA_API_KEY", secret: true }]),
      config,
    );
    expect(changed).toBe(false);
    expect(config[0].value).toBe("already-set");
  });

  it("does nothing for a module that does not declare the key", () => {
    const config = [{ key: "DISCORD_BOT_TOKEN", value: "", secret: true }];
    const changed = ensureInternalApiKey(
      manifest([{ key: "DISCORD_BOT_TOKEN", secret: true }]),
      config,
    );
    expect(changed).toBe(false);
    expect(config).toEqual([{ key: "DISCORD_BOT_TOKEN", value: "", secret: true }]);
  });
});
