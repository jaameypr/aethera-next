import type { NextRequest } from "next/server";
import { withAuth } from "@/lib/auth/guards";
import { getServer } from "@/lib/services/server.service";
import { hostFor } from "@/lib/hosts";
import { canAccessServer, canStillAccessServer } from "@/lib/services/server-access";
import type { LogLine, StreamHandle } from "@/host/types";
import { sseResponse } from "@/lib/api/sse";
import { publicErrorMessage } from "@/lib/api/errors";

export const dynamic = "force-dynamic";

const DEFAULT_TAIL = 200;
const MAX_TAIL = 1000;

/** How long lines are collected before they are sent as one event. */
const BATCH_MS = 100;
/** The first batch waits a little longer, to hold the whole existing log. */
const SNAPSHOT_MS = 150;
/** Without any output, tell the client the log is empty after this long. */
const EMPTY_SNAPSHOT_MS = 300;

/**
 * A server's log, live.
 *
 *   event: snapshot   the end of the log as it is now; replaces what the
 *                     client shows (sent once, shortly after connecting)
 *   event: lines      lines written since, to append
 *   event: end        the container stopped or is gone; connect again later
 *
 * Lines are sent in batches: a booting modpack writes thousands of lines in a
 * few seconds, and one event (and one re-render) per line made the view fall
 * behind the server.
 *
 * Works for any server that has a container, running or not: the log of a
 * server that crashed is the thing one wants to read.
 */
export const GET = withAuth(async (req: NextRequest, { session, params }) => {
  const server = await getServer(params.id);
  if (!server) {
    return Response.json({ error: "Server not found" }, { status: 404 });
  }
  if (!(await canAccessServer(server, session.userId))) {
    return Response.json({ error: "Forbidden" }, { status: 403 });
  }

  const requested = Number.parseInt(req.nextUrl.searchParams.get("tail") ?? "", 10);
  const tail = Number.isFinite(requested)
    ? Math.min(MAX_TAIL, Math.max(1, requested))
    : DEFAULT_TAIL;
  const containerId = server.containerId;

  return sseResponse(req.signal, async (channel) => {
    if (!containerId) {
      channel.send("snapshot", []);
      channel.send("end", { reason: "no container" });
      channel.close();
      return;
    }

    let pending: LogLine[] = [];
    let snapshotStarted = false;
    let snapshotSent = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const flush = () => {
      if (timer) clearTimeout(timer);
      timer = null;
      if (snapshotSent && pending.length === 0) return;
      channel.send(snapshotSent ? "lines" : "snapshot", pending);
      snapshotSent = true;
      pending = [];
    };
    channel.onClose(() => {
      if (timer) clearTimeout(timer);
    });

    const finish = (reason: string) => {
      flush();
      channel.send("end", { reason });
      channel.close();
    };

    const onLine = (line: LogLine) => {
      pending.push(line);
      if (snapshotSent) {
        if (!timer) timer = setTimeout(flush, BATCH_MS);
      } else if (!snapshotStarted) {
        // First output: Docker sends the existing log in one burst. Give it a
        // moment to arrive whole (whatever comes later is simply appended).
        snapshotStarted = true;
        if (timer) clearTimeout(timer);
        timer = setTimeout(flush, SNAPSHOT_MS);
      }
    };

    let follower: StreamHandle;
    try {
      // When the log ends (the server stopped, or crashed and was restarted)
      // the client is told and connects again: it then gets the end of the
      // log afresh, so nothing written in between is missing.
      follower = await hostFor(server).containers.followLogs(
        containerId,
        { tail },
        { onLine, onEnd: finish },
      );
    } catch (err) {
      finish(publicErrorMessage(err, "log unavailable"));
      return;
    }

    // Runs at once if the client left while Docker was being asked.
    channel.onClose(() => follower.stop());

    if (!timer && !channel.closed) timer = setTimeout(flush, EMPTY_SNAPSHOT_MS);
  }, { allowed: () => canStillAccessServer(params.id, session.userId) });
});
