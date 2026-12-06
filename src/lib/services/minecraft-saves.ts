import "server-only";

import { connectDB } from "@/lib/db/connection";
import { ServerModel } from "@/lib/db/models/server";
import { hostFor } from "@/lib/hosts";
import { sendConsoleCommand } from "@/lib/services/server.service";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Pauses Minecraft's automatic disk-saves and forces a full world flush to disk.
 * Must be called only when the server is running (`sendConsoleCommand` throws otherwise).
 * Throws on failure — the caller must abort the backup if this throws.
 *
 * Note: save-off / save-all flush protect only Minecraft world data.
 * Plugin JARs, config files, and other static assets are not quiesced; they
 * are expected to be stable at runtime and are safe to copy concurrently.
 */
export async function issueMinecraftSaveOff(serverId: string): Promise<void> {
  await sendConsoleCommand(serverId, "save-off");
  await sleep(300);
  await sendConsoleCommand(serverId, "save-all flush");
  // Allow the chunk flush to propagate to disk before the backup reads files.
  await sleep(2000);
}

/**
 * Re-enables Minecraft's automatic disk-saves. Never throws: says whether
 * auto-save is on again, as far as can be known. A server that is not
 * running (or no longer there) has it on with its next start: true. A
 * server whose host cannot be reached, or whose console did not take the
 * command while it runs: false, and save-on is to be sent again later.
 */
export async function issueMinecraftSaveOn(serverId: string): Promise<boolean> {
  try {
    await sendConsoleCommand(serverId, "save-on");
    return true;
  } catch (err) {
    if (await notRunning(serverId)) return true;
    console.warn(
      `[minecraft-saves] Could not re-enable auto-save on server ${serverId}; it is sent again later:`,
      err instanceof Error ? err.message : String(err),
    );
    return false;
  }
}

/** Whether the server is known not to run: no record, no container, or a container that is stopped. */
async function notRunning(serverId: string): Promise<boolean> {
  try {
    await connectDB();
    const server = await ServerModel.findById(serverId).select("host containerId status").lean();
    if (!server || !server.containerId) return true;
    const seen = await hostFor(server).containers.inspect(server.containerId);
    return !seen?.state?.running;
  } catch {
    // The host cannot be asked: nothing is known.
    return false;
  }
}
