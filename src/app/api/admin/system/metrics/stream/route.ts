import type { NextRequest } from "next/server";
import * as si from "systeminformation";
import { withPermission } from "@/lib/auth/guards";
import { connectDB } from "@/lib/db/connection";
import { SystemMetricModel } from "@/lib/db/models/system-metric";
import { sseResponse } from "@/lib/api/sse";

export const dynamic = "force-dynamic";

// Interval between SSE frames (ms)
const INTERVAL_MS = 3_000;
// Write a DB snapshot every N ticks (N * INTERVAL_MS = 60 s)
const SNAPSHOT_EVERY = 20;

export const GET = withPermission("admin.system", async (req: NextRequest) => {
  return sseResponse(req.signal, async (channel) => {
    let snapshotTick = 0;

    const tick = async () => {
      try {
        const [cpuLoad, memInfo] = await Promise.all([
          si.currentLoad(),
          si.mem(),
        ]);

        const cpuPct = Math.round(cpuLoad.currentLoad * 10) / 10;
        const ramUsedMb = Math.round(memInfo.used / 1024 / 1024);
        const ramTotalMb = Math.round(memInfo.total / 1024 / 1024);
        const ramPct =
          memInfo.total > 0
            ? Math.round((memInfo.used / memInfo.total) * 1000) / 10
            : 0;

        channel.send(null, { ts: new Date().toISOString(), cpuPct, ramUsedMb, ramTotalMb, ramPct });

        // Persist a snapshot to MongoDB every 60 s
        snapshotTick++;
        if (snapshotTick >= SNAPSHOT_EVERY) {
          snapshotTick = 0;
          connectDB()
            .then(() => SystemMetricModel.create({ ts: new Date(), cpuPct, ramPct }))
            .catch(() => {
              // non-fatal — don't interrupt the stream
            });
        }
      } catch (err) {
        // One failed sample is not the end of the stream; the next tick tries again.
        console.warn("[system-metrics] Sample failed:", err);
      }
    };

    // First sample immediately, then on the interval. The interval is only
    // started if the client is still there after the first sample, and is
    // cleared however the stream ends.
    await tick();
    if (channel.closed) return;

    const intervalId = setInterval(tick, INTERVAL_MS);
    channel.onClose(() => clearInterval(intervalId));
  });
});
