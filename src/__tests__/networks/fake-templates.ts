import { HostError } from "@/host/errors";
import { parseBulkDownload, parseBulkUpload, parseRestCall, type RestAnswer, type RestCall } from "@/host/protocol/cloudnet";
import { parseLinksFound, parseTemplateAt } from "@/host/protocol/cloudnet-files";

/**
 * A node's CloudNet as far as its templates go, in memory, in place of
 * src/lib/nodes/cloudnet.service: every call passes the protocol's own
 * parsers first, as it would on the way to the runner.
 */
const T = /^\/api\/v3\/template\/([^/]+)\/([^/]+)\/([^/]+)(?:\/(.+))?$/;
const TRANSFER = "t".repeat(22);

export class FakeTemplates {
  templates = new Map<string, { files: Map<string, Buffer>; folders: Set<string> }>();
  /** What was asked, as "METHOD path path?". */
  asked: string[] = [];
  /** The nodes its cluster has besides its own, Node-1: whether each is connected, or the state CloudNet gives it. */
  cluster: Record<string, boolean | string> = {};
  /** Those that say nothing more, though CloudNet calls them READY. */
  silent = new Set<string>();
  /** Its own name is not in its list. */
  nameless = false;
  private clock = 0;
  /** The console commands it was given. */
  commands: string[] = [];
  /** Each node's own name, where it is asked for that. */
  names = new Map<string, string>();
  /** The links on each node's disk, by its id: paths from CloudNet's folder on. */
  links = new Map<string, string[]>();
  /** Nodes that could not look into every folder, and those that do not answer about links at all. */
  looksInPart = new Set<string>();
  saysNothing = new Map<string, Error>();
  /** Fails the next matching call: by the end of its path. */
  fail: { on: string; error: Error; after?: number } | null = null;

  add(name: string, files: Record<string, string> = {}): void {
    this.templates.set(name, { files: new Map(Object.entries(files).map(([p, c]) => [p, Buffer.from(c)])), folders: new Set() });
  }
  text(name: string, path: string): string | undefined {
    return this.templates.get(name)?.files.get(path)?.toString("utf-8");
  }

  /** Runs before each call is carried out. */
  onCall: ((what: string) => Promise<void>) | null = null;

  private async note(what: string): Promise<void> {
    this.asked.push(what);
    await this.onCall?.(what);
    if (!this.fail || !what.includes(this.fail.on)) return;
    if (this.fail.after) {
      this.fail.after--;
      return;
    }
    const { error } = this.fail;
    this.fail = null;
    throw error;
  }

  rest = async (nodeId: string, call: unknown): Promise<RestAnswer> => {
    const c: RestCall = parseRestCall(call);
    await this.note(`${c.method} ${c.path}${c.query.path ? ` ${c.query.path}` : ""}`);
    const json = (status: number, body: unknown): RestAnswer => ({ status, contentType: "application/json", body: JSON.stringify(body) });
    const done: RestAnswer = { status: 204, contentType: null, body: "" };
    if (c.path === "/api/v3/node") return json(200, { nodeInfoSnapshot: { node: { uniqueId: this.names.get(nodeId) ?? "Node-1" } } });
    if (c.path === "/api/v3/cluster") {
      const nodes = Object.entries({ ...(this.nameless ? {} : { "Node-1": true }), ...this.cluster });
      this.clock++;
      return json(200, {
        nodes: nodes.map(([uniqueId, state]) => ({
          node: { uniqueId },
          local: uniqueId === "Node-1",
          state: typeof state === "string" ? state : state ? "READY" : "UNAVAILABLE",
          nodeInfoSnapshot: { creationTime: this.silent.has(uniqueId) ? 1 : this.clock },
        })),
      });
    }
    if (c.path === "/api/v3/cluster/Node-1/command") {
      this.commands.push((c.body as { command: string }).command);
      return json(200, { lines: [] });
    }
    if (c.path === "/api/v3/templateStorage") return json(200, { storages: ["local", "../up", 5] });
    if (c.path === "/api/v3/templateStorage/local/templates") {
      return json(200, {
        templates: [
          ...[...this.templates.keys()].map((k) => ({ storage: "local", prefix: k.split("/")[1], name: k.split("/")[2], priority: 0 })),
          { prefix: "with space", name: "\u001b[31mred" },
          { prefix: 5, name: "x" },
          null,
        ],
      });
    }
    const [, s, p, n, rest] = T.exec(c.path)!;
    const name = `${s}/${p}/${n}`;
    const template = this.templates.get(name);
    const path = c.query.path;
    if (rest === "exists") return json(200, { exists: template !== undefined });
    if (rest === "create") {
      if (template) return json(400, { title: "Template Already Exists" });
      this.add(name);
      return done;
    }
    if (rest === undefined) return this.templates.delete(name) ? done : json(404, { title: "Not Found" });
    const here = template ?? { files: new Map<string, Buffer>(), folders: new Set<string>() };
    const there = here.files.has(path) || here.folders.has(path) || [...here.files.keys()].some((f) => f.startsWith(`${path}/`));
    if (rest === "file/exists") return json(200, { exists: there });
    if (rest === "file") return here.files.delete(path) ? done : json(404, { title: "Not Found" });
    if (rest === "directory/create") {
      if (there) return json(400, { title: "Exists" });
      here.folders.add(path);
      return done;
    }
    throw new Error(`Not asked of CloudNet: ${c.method} ${c.path}`);
  };

  /** The files helper of a node, asked for the links of a template. */
  disk = async (nodeId: string, type: string, args: unknown): Promise<unknown> => {
    if (type !== "cloudnet.files.links") throw new Error(`Not asked of a node: ${type}`);
    const { prefix, name, path, below } = parseTemplateAt(JSON.parse(JSON.stringify(args)));
    const way = ["local", "templates", prefix, name, ...path].join("/");
    await this.note(`LINKS ${way}`);
    const silent = this.saysNothing.get(nodeId);
    if (silent) throw silent;
    const links = (this.links.get(nodeId) ?? []).filter(
      (link) => way.startsWith(`${link}/`) || (below && (link === way || link.startsWith(`${way}/`))),
    );
    return parseLinksFound({ links, whole: !this.looksInPart.has(nodeId) });
  };

  upload = async (
    _nodeId: string,
    to: { path: string; query: Record<string, string> },
    data: Uint8Array | ReadableStream<Uint8Array>,
    size: number,
  ): Promise<void> => {
    const c = parseBulkUpload({ ...to, transfer: TRANSFER, size });
    await this.note(`UP ${c.path} ${c.query.path}`);
    const bytes = data instanceof Uint8Array ? Buffer.from(data) : Buffer.from(await new Response(data as never).arrayBuffer());
    if (bytes.byteLength !== size) throw new Error(`Said ${size} bytes, sent ${bytes.byteLength}`);
    const [, s, p, n] = T.exec(c.path)!;
    const name = `${s}/${p}/${n}`;
    if (!this.templates.has(name)) this.add(name);
    this.templates.get(name)!.files.set(c.query.path, bytes);
  };

  download = async (
    _nodeId: string,
    from: { path: string; query: Record<string, string> },
    maxBytes: number,
  ): Promise<{ stream: ReadableStream<Uint8Array>; size: number }> => {
    const c = parseBulkDownload({ ...from, transfer: TRANSFER });
    await this.note(`DOWN ${c.path}${c.query.path ? ` ${c.query.path}` : ""}`);
    const [, s, p, n, rest] = T.exec(c.path)!;
    const template = this.templates.get(`${s}/${p}/${n}`);
    let bytes: Buffer | undefined;
    if (rest === "file/download") bytes = template?.files.get(c.query.path);
    else if (rest === "download") bytes = template && Buffer.from("PK zip");
    else {
      bytes = Buffer.from(
        JSON.stringify({
          files: [
            ...[...template!.folders].map((path) => ({ path, directory: true, lastModified: 1 })),
            ...[...template!.files].map(([path, b]) => ({ path, directory: false, size: b.byteLength, lastModified: 1_700_000_000_000 })),
            { path: "../../config.json", directory: false, size: 1 },
          ],
        }),
      );
    }
    if (!bytes) throw new HostError("NOT_FOUND", "CloudNet does not have this template or file");
    if (bytes.byteLength > maxBytes) throw new HostError("TOO_LARGE", "The node sends more");
    const out = new Uint8Array(bytes);
    return { stream: new Response(out).body as ReadableStream<Uint8Array>, size: out.byteLength };
  };
}
