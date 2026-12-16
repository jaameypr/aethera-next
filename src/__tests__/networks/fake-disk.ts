import { HostError } from "@/host/errors";
import {
  noArguments,
  parseBackupDownload,
  parseBackupList,
  parseBackupMade,
  parseBackupOf,
  parseBackupOnly,
  parseFileAt,
  parseFileDownload,
  parseFileRename,
  parseFileUpload,
  parseFileWrite,
  parseFolderAt,
  parseFolderList,
  type BackupKept,
  type BackupMade,
  type BackupRunning,
  type RestoreLeft,
} from "@/host/protocol/cloudnet-files";

/**
 * A node's static services and their backups, in memory, in place of the
 * orders of src/lib/nodes/cloudnet.service: what the panel asks passes the
 * protocol's own parsers first, as it would on the way to the runner, and so
 * does what the node answers.
 */
export const MADE: BackupMade = { size: 7, sha256: "a".repeat(64), entries: 3, bytes: 30, skipped: 1, cut: 0, saved: "saved" };
const OTHER = "b".repeat(64);

export class FakeDisk {
  /** By service: its files by path; null is a folder. */
  services = new Map<string, Map<string, Buffer | null>>();
  backups = new Map<string, BackupKept>();
  running: BackupRunning[] = [];
  left: RestoreLeft[] = [];
  /** What it says of the next backup it makes. */
  made: BackupMade = MADE;
  /** What was asked, as "type path?". */
  asked: string[] = [];
  nodes: string[] = [];
  /** Fails the next order of this type. */
  fail: { on: string; error: unknown } | null = null;
  /** Orders of this type wait until this ends. */
  hold: { on: string; until: Promise<void> } | null = null;
  readonly moved = new Map<string, { bytes: Buffer; size: number | null }>();
  private transfers = 0;

  add(service: string, files: Record<string, string | null>): void {
    this.services.set(service, new Map(Object.entries(files).map(([p, c]) => [p, c === null ? null : Buffer.from(c)])));
  }
  text(service: string, path: string): string | undefined {
    return this.services.get(service)?.get(path)?.toString("utf-8");
  }
  keep(backup: string, service: string, over: Partial<BackupKept> = {}): void {
    this.backups.set(backup, { ...MADE, backup, service, createdAt: Date.now(), ...over });
  }

  private of(service: string): Map<string, Buffer | null> {
    const files = this.services.get(service);
    if (!files) throw new HostError("NOT_FOUND", "This service keeps no files on this node");
    return files;
  }

  order = async (nodeId: string, type: string, args: Record<string, unknown>): Promise<unknown> => {
    this.nodes.push(nodeId);
    this.asked.push(`${type.replace("cloudnet.", "")}${typeof args.path === "string" ? ` ${args.path}` : ""}`);
    if (this.hold && type.endsWith(this.hold.on)) await this.hold.until;
    if (this.fail && type.endsWith(this.fail.on)) {
      const { error } = this.fail;
      this.fail = null;
      throw error;
    }
    switch (type) {
      case "cloudnet.files.list": {
        const { service, path } = parseFolderAt(args);
        const at = path.length ? `${path.join("/")}/` : "";
        const entries = new Map<string, Record<string, unknown>>();
        for (const [name, content] of this.of(service)) {
          if (!name.startsWith(at)) continue;
          const [first, ...rest] = name.slice(at.length).split("/");
          const kind = first.startsWith("link") ? "link" : rest.length || content === null ? "folder" : "file";
          entries.set(first, { name: first, kind, size: rest.length ? 0 : (content?.byteLength ?? 0), modifiedAt: 1_765_000_000_000 });
        }
        return parseFolderList({ entries: [...entries.values()], truncated: false });
      }
      case "cloudnet.files.read": {
        const { service, path } = parseFileAt(args);
        const content = this.of(service).get(path.join("/"));
        if (!content) throw new HostError("NOT_FOUND", "There is no such file");
        return { content: content.toString("utf-8"), version: MADE.sha256 };
      }
      case "cloudnet.files.write": {
        const { service, path, content, seen } = parseFileWrite(args);
        const files = this.of(service);
        const name = path.join("/");
        if (seen !== undefined && seen !== (files.has(name) ? MADE.sha256 : "none")) throw new HostError("FILE_CHANGED", "The file changed");
        files.set(name, Buffer.from(content));
        return { version: OTHER };
      }
      case "cloudnet.files.mkdir": {
        const { service, path } = parseFileAt(args);
        this.of(service).set(path.join("/"), null);
        return;
      }
      case "cloudnet.files.rename": {
        const { service, from, to } = parseFileRename(args);
        const files = this.of(service);
        if (files.has(to.join("/"))) throw new HostError("FILE_EXISTS", "Something has this name already");
        files.set(to.join("/"), files.get(from.join("/")) ?? null);
        files.delete(from.join("/"));
        return;
      }
      case "cloudnet.files.remove": {
        const { service, path } = parseFileAt(args);
        if (!this.of(service).delete(path.join("/"))) throw new HostError("NOT_FOUND", "There is no such file or folder");
        return;
      }
      case "cloudnet.files.upload": {
        const { service, path, transfer } = parseFileUpload(args);
        this.of(service).set(path.join("/"), this.moved.get(transfer)!.bytes);
        return;
      }
      case "cloudnet.files.download": {
        const { service, path, transfer } = parseFileDownload(args);
        const content = this.of(service).get(path.join("/"));
        this.moved.set(transfer, content ? { bytes: content, size: content.byteLength } : { bytes: Buffer.from("tar"), size: null });
        return;
      }
      case "cloudnet.backups.create": {
        const { service, backup } = parseBackupOf(args);
        this.keep(backup, service, this.made);
        return parseBackupMade(this.made);
      }
      case "cloudnet.backups.list":
        noArguments(args);
        return parseBackupList({ backups: [...this.backups.values()], running: this.running, left: this.left });
      case "cloudnet.backups.restore":
        parseBackupOf(args);
        return { started: true };
      case "cloudnet.backups.remove":
        this.backups.delete(parseBackupOnly(args).backup);
        return;
      case "cloudnet.backups.download": {
        const { backup, transfer } = parseBackupDownload(args);
        const kept = this.backups.get(backup);
        if (!kept) throw new HostError("NOT_FOUND", "This backup is not on the node any more");
        this.moved.set(transfer, { bytes: Buffer.from("archive"), size: kept.size });
        return;
      }
      default:
        throw new Error(`Not asked of a node: ${type}`);
    }
  };

  /** In place of src/lib/nodes/transfer. */
  send = async (
    _nodeId: string,
    source: ReadableStream<Uint8Array>,
    _purpose: unknown,
    order: (t: { transfer: string }) => Promise<unknown>,
  ): Promise<unknown> => {
    const transfer = this.nextTransfer();
    const bytes = Buffer.from(await new Response(source).arrayBuffer());
    this.moved.set(transfer, { bytes, size: bytes.byteLength });
    return order({ transfer });
  };
  receive = async (
    _nodeId: string,
    _purpose: unknown,
    _options: unknown,
    order: (t: { transfer: string }) => Promise<unknown>,
  ): Promise<{ stream: ReadableStream<Uint8Array>; size: number | null }> => {
    const transfer = this.nextTransfer();
    await order({ transfer });
    const { bytes, size } = this.moved.get(transfer)!;
    return { stream: new Response(new Uint8Array(bytes)).body!, size };
  };
  private nextTransfer(): string {
    return String(this.transfers++).padStart(22, "t");
  }
}
