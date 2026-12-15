import { readFileSync } from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import https from "node:https";
import path from "node:path";
import { Readable } from "node:stream";
import { NextRequest } from "next/server";
import type { CloudnetInstall } from "@/lib/nodes/install-script";

/**
 * The panel's real route handlers for runners (and the install script),
 * served over https by the test process, so a runner on a stand-in machine
 * talks to them as it would to a panel. Stop and start again is a panel
 * restart, as far as the network can tell.
 */

type Handler = (req: NextRequest, ctx: { params: Promise<Record<string, string>> }) => Promise<Response>;

interface Route {
  method: string;
  pattern: RegExp;
  keys: string[];
  handler: Handler;
}

function routeTable(): { routes: Route[]; add: (method: string, pathname: string, handler: Handler) => void } {
  const routes: Route[] = [];
  const add = (method: string, pathname: string, handler: Handler) => {
    const keys: string[] = [];
    const pattern = new RegExp(
      `^${pathname.replace(/\[(\w+)\]/g, (_m, key: string) => {
        keys.push(key);
        return "([^/]+)";
      })}$`,
    );
    routes.push({ method, pattern, keys, handler });
  };
  return { routes, add };
}

/** The routes of a server's upload in pieces: a piece and the finish. The caller mocks the sign-in. */
export async function uploadRoutes(): Promise<Route[]> {
  const { routes, add } = routeTable();
  const piece = await import("@/app/api/servers/[id]/uploads/[uploadId]/route");
  add("PUT", "/api/servers/[id]/uploads/[uploadId]", piece.PUT as unknown as Handler);
  const finish = await import("@/app/api/servers/[id]/uploads/[uploadId]/finish/route");
  add("POST", "/api/servers/[id]/uploads/[uploadId]/finish", finish.POST as unknown as Handler);
  return routes;
}

export async function runnerRoutes(): Promise<Route[]> {
  const { routes, add } = routeTable();
  for (const name of [
    "enroll",
    "session/challenge",
    "session",
    "channel",
    "orders",
    "heartbeat",
    "answer",
    "events",
    "stream",
    "report",
  ]) {
    add("POST", `/api/runner/${name}`, (await import(`@/app/api/runner/${name}/route`)).POST as Handler);
  }
  const bulk = await import("@/app/api/runner/bulk/[transfer]/[index]/route");
  add("PUT", "/api/runner/bulk/[transfer]/[index]", bulk.PUT as unknown as Handler);
  add("GET", "/api/runner/bulk/[transfer]/[index]", bulk.GET as unknown as Handler);
  const script = await import("@/app/api/nodes/install.sh/route");
  add("GET", "/api/nodes/install.sh", script.GET as unknown as Handler);
  return routes;
}

/**
 * GET <prefix><name>: the file of that name in `dir`, as a release's
 * download serves it (a CloudNet runner, its manifest and signature).
 */
export function serveFiles(prefix: string, dir: string): Route[] {
  const { routes, add } = routeTable();
  add("GET", `${prefix}[name]`, async (_req, ctx) => {
    const { name } = await ctx.params;
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) return new Response(null, { status: 404 });
    try {
      return new Response(readFileSync(path.join(dir, name)), { headers: { "Content-Type": "application/octet-stream" } });
    } catch {
      return new Response(null, { status: 404 });
    }
  });
  return routes;
}

/**
 * GET /api/nodes/install.sh as the panel serves it, with `cloudnet` as the
 * CloudNet runner it installs: a test release in place of the build's pin.
 * Put before runnerRoutes(), whose install.sh it stands in for.
 */
export function installScriptWith(cloudnet: CloudnetInstall): Route[] {
  const { routes, add } = routeTable();
  add("GET", "/api/nodes/install.sh", async () => {
    const { installScript } = await import("@/lib/nodes/install-script");
    const { nodeSetup } = await import("@/lib/nodes/setup");
    const setup = nodeSetup();
    if (!setup.ready) return new Response("Nodes cannot be added to this panel yet.\n", { status: 503 });
    return new Response(installScript({ panelUrl: setup.panelUrl, runnerImage: setup.runnerImage, cloudnet }), {
      headers: { "Content-Type": "text/x-shellscript; charset=utf-8" },
    });
  });
  return routes;
}

export class TestPanel {
  private server: http.Server | null = null;
  readonly requests: string[] = [];
  private readonly toCut: { match: (method: string, path: string) => boolean; when: "before" | "after" }[] = [];

  constructor(
    /** Without a certificate, plain http: behind a tunnel that ends TLS itself. */
    private readonly options: { host: string; port: number; cert?: string; key?: string; routes: Route[] },
  ) {}

  async start(): Promise<void> {
    const { cert, key } = this.options;
    const serve = (req: IncomingMessage, res: ServerResponse) => void this.serve(req, res);
    const server = cert && key ? https.createServer({ cert, key }, serve) : http.createServer(serve);
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.options.port, this.options.host, () => resolve());
    });
    this.server = server;
  }

  /**
   * The next request that matches loses its connection, once: before the
   * panel sees it, or after the panel handled it and before its answer goes
   * out, as a connection that breaks on the way does.
   */
  cutOnce(match: (method: string, path: string) => boolean, when: "before" | "after"): void {
    this.toCut.push({ match, when });
  }

  /** How many of the cuts asked for have not happened yet. */
  get cutsLeft(): number {
    return this.toCut.length;
  }

  /** Every connection cut at once, as when the panel's process ends. */
  async stop(): Promise<void> {
    const server = this.server;
    if (!server) return;
    this.server = null;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  private async serve(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", `https://${req.headers.host ?? "panel"}`);
    this.requests.push(`${req.method} ${url.pathname}`);
    const route = this.options.routes.find((r) => r.method === req.method && r.pattern.test(url.pathname));
    if (!route) {
      res.writeHead(404).end();
      return;
    }
    const cut = this.toCut.findIndex((c) => c.match(req.method ?? "", url.pathname));
    const when = cut >= 0 ? this.toCut.splice(cut, 1)[0].when : null;
    if (when === "before") {
      req.socket.destroy();
      return;
    }
    const match = route.pattern.exec(url.pathname)!;
    const params = Object.fromEntries(route.keys.map((key, i) => [key, decodeURIComponent(match[i + 1])]));
    const headers = new Headers();
    for (const [name, value] of Object.entries(req.headers)) {
      if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(", ") : value);
    }
    // What Next puts there: the caller's address.
    headers.set("x-forwarded-for", req.socket.remoteAddress ?? "");
    const hasBody = req.method !== "GET" && req.method !== "HEAD";
    let response: Response;
    try {
      response = await route.handler(
        new NextRequest(url, {
          method: req.method,
          headers,
          ...(hasBody ? { body: Readable.toWeb(req) as ReadableStream, duplex: "half" } : {}),
        } as never),
        { params: Promise.resolve(params) },
      );
    } catch (err) {
      res.writeHead(500).end(String(err));
      return;
    }
    if (when === "after") {
      await response.arrayBuffer().catch(() => undefined);
      req.socket.destroy();
      return;
    }
    res.writeHead(response.status, Object.fromEntries(response.headers));
    if (!response.body) {
      res.end();
      return;
    }
    res.flushHeaders();
    const reader = response.body.getReader();
    res.on("close", () => void reader.cancel().catch(() => {}));
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        res.write(value);
      }
    } catch {
      // the connection went away
    }
    res.end();
  }
}
