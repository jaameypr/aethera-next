import { NextResponse } from "next/server";
import { withPermission } from "@/lib/auth/guards";
import { getLocalHost } from "@/lib/hosts";

export const GET = withPermission(
  "admin.system",
  async () => {
    const host = getLocalHost();

    const [health, rawContainers, disk, memory] = await Promise.all([
      host.system.health(),
      host.containers.list({ all: true }),
      host.system.diskUsage(),
      host.system.memory(),
    ]);

    // Fetch per-container CPU/RAM metrics in parallel (2 s timeout per container)
    const containers = await Promise.all(
      rawContainers.map(async (c) => {
        if (c.state !== "running") return c;
        try {
          const metrics = await Promise.race([
            host.containers.metrics(c.id),
            new Promise<never>((_, reject) =>
              setTimeout(() => reject(new Error("timeout")), 2000),
            ),
          ]);
          return {
            ...c,
            cpuPct: Math.round(metrics.cpu.percent * 10) / 10,
            memPct: Math.round(metrics.memory.percent * 10) / 10,
            memUsedMb: Math.round(metrics.memory.usedBytes / 1024 / 1024),
          };
        } catch {
          return c;
        }
      }),
    );

    return NextResponse.json({
      docker: health,
      memory: {
        total: memory.total,
        free: memory.free,
        used: memory.total - memory.free,
      },
      containers,
      disk,
    });
  },
);

export const dynamic = "force-dynamic";
