import "server-only";

import type { NextRequest } from "next/server";
import { HttpError } from "@/lib/api/errors";
import { sseResponse, type SseChannel } from "@/lib/api/sse";
import { verifyAccessToken } from "@/lib/auth/jwt";
import { CONSOLE_RECHECK_MS } from "./console-feed";
import { holdConsoleStream } from "./console-streams";

/**
 * An event stream of a network (#57, #58) that ends with what allowed it.
 *
 * It outlives its request's own checks. So it ends with the login it was
 * opened with: the page connects again, with the login the session has by
 * then or with none. And the user's right is looked at again every
 * CONSOLE_RECHECK_MS: one that is gone ends it, and so does one that cannot
 * be looked at (the database is away), as the page connects again and is
 * checked anew.
 *
 *   event: end   { reason }   "access": the user may not watch any more;
 *                             "replaced": the user opened too many
 *                             (console-streams.ts); or what `check` named.
 *                             After these the page stops; after any other
 *                             ("login", "unchecked") it connects again
 */
export interface GuardedStream {
  userId: string;
  /** What is watched: a user has so many streams of it at most, and so many in its network. */
  of: string;
  networkId: string;
  /** Looks at the right again: null, or why the stream ends. An HttpError is "access", any other error "unchecked". */
  check(): Promise<string | null>;
  start(channel: SseChannel): void;
}

/** What a timer can wait, at most. */
const TIMER_MAX_MS = 2 ** 31 - 1;

/** How long the login this request came with still lasts, in ms; 0 if that is not known. */
async function loginLeft(token: string | undefined): Promise<number> {
  const { exp } = (token && (await verifyAccessToken(token).catch(() => null))) || {};
  return exp === undefined ? 0 : Math.max(0, exp * 1000 - Date.now());
}

export async function guardedStream(req: NextRequest, stream: GuardedStream): Promise<Response> {
  const left = await loginLeft(req.cookies.get("access_token")?.value);

  return sseResponse(req.signal, (channel) => {
    const end = (reason: string) => {
      channel.send("end", { reason });
      channel.close();
    };

    let checking = false;
    const recheck = setInterval(() => {
      // A check that hangs is as good as none: the stream ends at the next.
      if (checking) return end("unchecked");
      checking = true;
      stream.check().then(
        (reason) => {
          if (reason !== null) return end(reason);
          checking = false;
        },
        (err: unknown) => {
          if (err instanceof HttpError) return end("access");
          console.warn("[networks] The right to an open stream could not be looked at:", err);
          end("unchecked");
        },
      );
    }, CONSOLE_RECHECK_MS);
    channel.onClose(() => clearInterval(recheck));

    const login = setTimeout(() => end("login"), Math.min(left, TIMER_MAX_MS));
    channel.onClose(() => clearTimeout(login));

    channel.onClose(holdConsoleStream(stream.userId, stream.networkId, stream.of, () => end("replaced")));

    stream.start(channel);
  });
}
