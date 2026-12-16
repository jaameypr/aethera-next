"use client";

import { useState, useEffect, useTransition, useMemo, useRef } from "react";
import { useLocale } from "@/context/locale-context";
import { toast } from "sonner";
import {
  Folder,
  FolderOpen,
  File,
  FileCode,
  FileText,
  FileJson,
  FileArchive,
  FileImage,
  FileCog,
  Trash2,
  Upload,
  ChevronRight,
  Download,
  Search,
  X,
  FilePlus,
  FolderPlus,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { EmptyState } from "@/components/ui/empty-state";
import { cn } from "@/lib/utils";
import { offerToGoOn } from "@/components/servers/upload-again";
import { discardStopped, uploadPercent } from "@/lib/utils/server-upload";
import { UploadError, uploadErrorText } from "@/lib/utils/upload-chunked";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "@/components/ui/dialog";
import {
  FileChangedError,
  FileNotOpenedError,
  folderOf,
  NO_FILE,
  UploadStoppedError,
  type FileEntry,
  type FileSource,
  type FileSourceAbilities,
} from "./file-source";
import { droppedFiles } from "./dropped";
import { NewEntryDialog } from "./new-entry-dialog";

/** A file on its way up: how far it is, and whether the panel is handing it over (then how far that is). */
interface UploadRow {
  key: number;
  name: string;
  percent: number;
  finishing: boolean;
}

type PendingAction =
  | { type: "delete"; path: string; isDirectory: boolean }
  | { type: "move"; from: string; to: string }
  /** Opens `to`, though the open file has changes that are not saved. */
  | { type: "leave"; path: string; to: string };

const DRAG_TYPE = "application/x-aethera-path";

/** Files that go up at the same time. */
const UPLOADS_AT_ONCE = 2;

/** `tree` with what each folder in `read` was found to hold (a source that lists by folder). */
function withRead(tree: FileEntry[], read: ReadonlyMap<string, FileEntry[]>): FileEntry[] {
  return tree.map((node) => {
    const children = node.isDirectory ? read.get(node.path) : undefined;
    return children ? { ...node, children: withRead(children, read) } : node;
  });
}

/** Pick a lucide icon that matches the file extension for quicker scanning. */
function FileTypeIcon({ name, className }: { name: string; className?: string }) {
  const ext = name.includes(".") ? name.slice(name.lastIndexOf(".") + 1).toLowerCase() : "";
  const Icon = (() => {
    switch (ext) {
      case "json":
      case "json5":
        return FileJson;
      case "yml":
      case "yaml":
      case "toml":
      case "properties":
      case "conf":
      case "cfg":
      case "ini":
      case "env":
        return FileCog;
      case "js":
      case "ts":
      case "mjs":
      case "cjs":
      case "sh":
      case "bat":
      case "java":
      case "py":
      case "lua":
        return FileCode;
      case "zip":
      case "jar":
      case "gz":
      case "tar":
      case "rar":
      case "7z":
        return FileArchive;
      case "png":
      case "jpg":
      case "jpeg":
      case "gif":
      case "webp":
      case "svg":
        return FileImage;
      case "txt":
      case "md":
      case "log":
        return FileText;
      default:
        return File;
    }
  })();
  return <Icon className={className} />;
}

/**
 * A tree of files with an editor beside it, on whatever `source` is
 * (file-source.ts). It offers what the source can do and nothing else.
 */
export function FileManager({ source }: { source: FileSource }) {
  const { t } = useLocale();
  const { can } = source;
  const [top, setTop] = useState<FileEntry[]>([]);
  /** What the folders opened so far hold, where the source lists by folder. */
  const [read, setRead] = useState<ReadonlyMap<string, FileEntry[]>>(new Map());
  const [selectedFile, setSelectedFile] = useState<string | null>(null);
  const [fileContent, setFileContent] = useState<string>("");
  /** The file the editor holds the content of, and the version it was read in. None while one is read, or could not be. */
  const [opened, setOpened] = useState<{ path: string; version?: string; saved: string } | null>(null);
  /** The newest open: an answer of an earlier one is of a file nobody looks at any more. */
  const opening = useRef(0);
  /** A save the source refused, as the file changed meanwhile. */
  const [changed, setChanged] = useState<string | null>(null);
  const [making, setMaking] = useState<{ what: "file" | "folder"; folder: string } | null>(null);
  const [loading, setLoading] = useState(true);
  /** The last reading of the top folder failed: an empty list says nothing then. */
  const [unread, setUnread] = useState(false);
  const [isPending, startTransition] = useTransition();
  const [dragOverPath, setDragOverPath] = useState<string | null>(null);
  const [pendingAction, setPendingAction] = useState<PendingAction | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [search, setSearch] = useState("");
  const [uploads, setUploads] = useState<UploadRow[]>([]);
  const uploadControllers = useRef(new Map<number, AbortController>());
  const nextUploadKey = useRef(0);

  const tree = useMemo(() => (can.listsByFolder ? withRead(top, read) : top), [can.listsByFolder, top, read]);

  /** Flat list of all nodes, used for search results */
  const flatNodes = useMemo(() => {
    const out: FileEntry[] = [];
    function walk(nodes: FileEntry[]) {
      for (const n of nodes) {
        out.push(n);
        if (n.children) walk(n.children);
      }
    }
    walk(tree);
    return out;
  }, [tree]);

  const searchResults = useMemo(() => {
    if (!search.trim()) return null;
    const q = search.trim().toLowerCase();
    return flatNodes.filter((n) => n.name.toLowerCase().includes(q));
  }, [search, flatNodes]);

  useEffect(() => {
    setRead(new Map());
    fetchTree();
    // Anew for another folder only, not for another text of the same one.
  }, [source.key]);

  async function fetchTree() {
    try {
      setTop(await source.list(""));
      setUnread(false);
    } catch (err) {
      setUnread(true);
      toast.error((err instanceof Error && err.message) || t("servers.files.loadFailed"));
    } finally {
      setLoading(false);
    }
  }

  /** Reads what `folder` holds, where the source lists by folder. */
  async function fetchFolder(folder: string) {
    try {
      const entries = await source.list(folder);
      setRead((known) => new Map(known).set(folder, entries));
    } catch (err) {
      toast.error((err instanceof Error && err.message) || t("servers.files.loadFailed"));
    }
  }

  /** Lists anew what changed in `folder`: all of it, or that folder only where the source lists by folder. */
  async function refresh(folder: string) {
    if (!can.listsByFolder || folder === "") await fetchTree();
    else await fetchFolder(folder);
  }

  /** Forgets what is below a folder that is gone, so one of the same name is read anew. */
  function forgetBelow(path: string) {
    setRead((known) => new Map([...known].filter(([folder]) => folder !== path && !folder.startsWith(`${path}/`))));
  }

  const dirty = opened !== null && opened.path === selectedFile && fileContent !== opened.saved;
  // The browser asks before the page is closed or loaded anew with changes that are not saved.
  useEffect(() => {
    if (!dirty) return;
    const ask = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", ask);
    return () => window.removeEventListener("beforeunload", ask);
  }, [dirty]);

  /** Opens a file somebody chose, but asks first where the open one would lose changes. */
  function choose(filepath: string) {
    if (!dirty) void handleSelect(filepath);
    else if (filepath !== opened.path) setPendingAction({ type: "leave", path: opened.path, to: filepath });
  }

  async function handleSelect(filepath: string) {
    const mine = ++opening.current;
    setSelectedFile(filepath);
    setOpened(null);
    try {
      const { content, version } = await source.read(filepath);
      if (mine !== opening.current) return;
      setFileContent(content);
      setOpened({ path: filepath, version, saved: content });
    } catch (err) {
      if (mine !== opening.current) return;
      setFileContent("");
      if (err instanceof FileNotOpenedError) {
        // Nothing for the editor: offered as a download instead.
        setSelectedFile(null);
        toast.error(t(err.reason === "too-large" ? "servers.files.tooLargeToOpen" : "networkTemplates.manager.notText"), {
          action: { label: t("servers.files.download"), onClick: () => handleDownload(filepath, false) },
        });
        return;
      }
      toast.error((err instanceof Error && err.message) || t("servers.files.readFailed"));
    }
  }

  /** Saves what the editor holds; `overwrite`: whatever the file is by now. */
  function handleSave(overwrite = false) {
    // Only what was read is saved: never the text of another file, or none.
    if (!opened || opened.path !== selectedFile) return;
    const { path, version } = opened;
    const saved = fileContent;
    startTransition(async () => {
      try {
        const now = await source.write(path, saved, overwrite ? undefined : version);
        setOpened((o) => (o?.path === path ? { path, version: now.version, saved } : o));
        toast.success(t("servers.files.saved"));
      } catch (err) {
        if (err instanceof FileChangedError) setChanged(path);
        else toast.error((err instanceof Error && err.message) || t("servers.files.saveFailed"));
      }
    });
  }

  function closeFile() {
    opening.current++;
    setSelectedFile(null);
    setOpened(null);
    setFileContent("");
  }

  async function handleDelete(filepath: string, isDirectory: boolean) {
    try {
      await source.remove(filepath, isDirectory);
      toast.success((isDirectory && source.folderDelete?.done) || t("servers.files.deleted"));
      if (selectedFile === filepath || (isDirectory && selectedFile?.startsWith(`${filepath}/`))) closeFile();
      if (isDirectory) forgetBelow(filepath);
    } catch (err) {
      toast.error((err instanceof Error && err.message) || t("servers.files.deleteFailed"));
      // A folder may be gone in part.
      if (!isDirectory || !can.listsByFolder) return;
      forgetBelow(filepath);
    }
    refresh(folderOf(filepath));
  }

  function requestDelete(filepath: string, isDirectory = false) {
    setPendingAction({ type: "delete", path: filepath, isDirectory });
  }

  async function handleMove(from: string, to: string) {
    try {
      await source.move!(from, to);
      toast.success(t("servers.files.moved"));
      if (selectedFile === from) closeFile();
      forgetBelow(from);
      await refresh(folderOf(from));
      if (can.listsByFolder && folderOf(to) !== folderOf(from)) await refresh(folderOf(to));
    } catch (err) {
      toast.error((err instanceof Error && err.message) || t("servers.files.moveFailed"));
    }
  }

  /** Makes an empty file or folder; fails with the source's error, which the dialog says. */
  async function handleMake(what: "file" | "folder", path: string) {
    if (what === "folder") await source.makeFolder!(path);
    // As a file that is not there yet: one of that name is not emptied.
    else await source.write(path, "", NO_FILE);
    setMaking(null);
    await refresh(folderOf(path));
    if (what === "file") choose(path);
  }

  function requestMove(from: string, toFolder: string) {
    const filename = from.split("/").pop() ?? from;
    const to = toFolder ? `${toFolder}/${filename}` : filename;
    if (from === to) return;
    setPendingAction({ type: "move", from, to });
  }

  async function handleConfirm() {
    if (!pendingAction) return;
    setConfirming(true);
    try {
      if (pendingAction.type === "delete") {
        await handleDelete(pendingAction.path, pendingAction.isDirectory);
      } else if (pendingAction.type === "leave") {
        void handleSelect(pendingAction.to);
      } else {
        await handleMove(pendingAction.from, pendingAction.to);
      }
    } finally {
      setConfirming(false);
      setPendingAction(null);
    }
  }

  async function handleDownload(filepath: string, isDirectory: boolean) {
    let from: { url: string; filename: string };
    try {
      from = await source.download(filepath, isDirectory);
    } catch (err) {
      toast.error((err instanceof Error && err.message) || t("servers.files.downloadFailed"));
      return;
    }
    const a = document.createElement("a");
    a.href = from.url;
    a.download = from.filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
  }

  /** Uploads the files; those in `goOn` (by their upload's id) go on with one that stopped. */
  async function handleUploadFiles(files: Iterable<File>, targetPath = "", goOn?: ReadonlyMap<File, string>) {
    const fileArray = Array.from(files);
    const count = fileArray.length;
    const failures: { name: string; error: string }[] = [];
    /** Those that stopped at the panel's full disk, which keeps what arrived of them. */
    const stopped = new Map<File, string>();
    let cancelled = 0;
    // A few at a time: on a node, each upload takes one of a few transfer slots.
    let next = 0;
    async function uploadNext(): Promise<void> {
      while (next < fileArray.length) {
        const file = fileArray[next++];
        const uploadPath = targetPath ? `${targetPath}/${file.name}` : file.name;
        const key = nextUploadKey.current++;
        const controller = new AbortController();
        uploadControllers.current.set(key, controller);
        const update = (change: Partial<UploadRow>) =>
          setUploads((rows) => rows.map((r) => (r.key === key ? { ...r, ...change } : r)));
        setUploads((rows) => [...rows, { key, name: file.name, percent: 0, finishing: false }]);
        try {
          await source.upload(uploadPath, file, {
            signal: controller.signal,
            goOn: goOn?.get(file),
            onProgress: (percent) => update({ percent }),
            onAccepted: () => update({ finishing: true, percent: 0 }),
            onFinishing: (percent) => update({ percent }),
          });
        } catch (err) {
          // A cancel is the user's own doing: nothing to report.
          if (err instanceof UploadError && err.kind === "cancelled") cancelled++;
          else {
            if (err instanceof UploadStoppedError) stopped.set(file, err.uploadId);
            failures.push({ name: file.name, error: uploadErrorText(err, t, err instanceof Error ? err.message : String(err)) });
          }
        } finally {
          uploadControllers.current.delete(key);
          setUploads((rows) => rows.filter((r) => r.key !== key));
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(UPLOADS_AT_ONCE, count) }, uploadNext));

    const uploaded = count - failures.length - cancelled;
    if (failures.length === 0) {
      if (uploaded > 0) {
        toast.success(uploaded === 1 ? t("servers.files.uploaded") : t("servers.files.uploadedCount", { count: uploaded }));
      }
    } else {
      const [first] = failures;
      const more = failures.length > 1 ? ` ${t("servers.files.uploadFailedMore", { count: failures.length - 1 })}` : "";
      const said = `${t("servers.files.uploadFailedWith", { name: first.name, error: first.error })}${more}`;
      if (stopped.size > 0) {
        toast.error(
          said,
          offerToGoOn(
            t,
            `upload-${[...stopped.values()][0]}`,
            () => void handleUploadFiles(stopped.keys(), targetPath, stopped),
            () => stopped.forEach((uploadId) => void discardStopped(uploadId)),
          ),
        );
      } else {
        toast.error(said);
      }
    }
    if (uploaded > 0) refresh(targetPath);
  }

  function handleUploadInput(
    e: React.ChangeEvent<HTMLInputElement>,
    targetPath = "",
  ) {
    if (!e.target.files?.length) return;
    handleUploadFiles(e.target.files, targetPath);
    e.target.value = "";
  }

  function handleDrop(targetPath: string, e: React.DragEvent) {
    setDragOverPath(null);
    const internalPath = e.dataTransfer.getData(DRAG_TYPE);
    if (internalPath) {
      if (can.move) requestMove(internalPath, targetPath);
    } else if (can.upload) {
      const { files, folders } = droppedFiles(e.dataTransfer);
      if (folders.length > 0) {
        const said =
          folders.length === 1
            ? t("networkTemplates.manager.folderDropped", { name: folders[0] })
            : t("networkTemplates.manager.foldersDropped", { count: folders.length });
        toast.error(source.folderDropHint ? `${said} ${source.folderDropHint}` : said);
      }
      if (files.length > 0) handleUploadFiles(files, targetPath);
    }
  }

  if (loading) {
    return (
      <div className="flex flex-col gap-4 md:h-[600px] md:flex-row">
        <div className="space-y-2 rounded-md border border-border p-3 md:w-72 md:shrink-0">
          {Array.from({ length: 8 }).map((_, i) => (
            <div
              key={i}
              className="flex items-center gap-2"
              style={{ paddingLeft: `${(i % 3) * 14}px` }}
            >
              <Skeleton className="h-3.5 w-3.5 shrink-0 rounded" />
              <Skeleton className="h-3.5" style={{ width: `${50 + ((i * 13) % 40)}%` }} />
            </div>
          ))}
        </div>
        <div className="flex flex-1 items-center justify-center rounded-md border border-border">
          <span className="sr-only">{t("servers.files.loading")}</span>
        </div>
      </div>
    );
  }

  const takesDrops = can.move || can.upload;

  const dialogTitle =
    pendingAction?.type === "delete"
      ? t("servers.files.confirmDelete")
      : pendingAction?.type === "leave"
        ? t("networkTemplates.manager.leaveTitle")
        : t("servers.files.confirmMove");

  const dialogDescription =
    pendingAction?.type === "delete"
      ? pendingAction.isDirectory
        ? (source.folderDelete?.ask(pendingAction.path) ?? t("servers.files.deleteFolder", { path: pendingAction.path }))
        : t("servers.files.deleteFile", { path: pendingAction.path })
      : pendingAction?.type === "move"
        ? t("servers.files.moveFile", { from: pendingAction.from, to: pendingAction.to })
        : pendingAction?.type === "leave"
          ? t("networkTemplates.manager.leaveText", { path: pendingAction.path })
          : "";

  return (
    <>
      {/* Confirmation dialog */}
      <Dialog
        open={pendingAction !== null}
        onOpenChange={(open) => { if (!open) setPendingAction(null); }}
      >
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>{dialogTitle}</DialogTitle>
            <DialogDescription>{dialogDescription}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setPendingAction(null)} disabled={confirming}>
              {t("servers.files.cancel")}
            </Button>
            <Button
              variant={pendingAction?.type === "move" ? "default" : "destructive"}
              onClick={handleConfirm}
              disabled={confirming}
            >
              {confirming
                ? "…"
                : pendingAction?.type === "delete"
                  ? t("servers.files.delete")
                  : pendingAction?.type === "leave"
                    ? t("networkTemplates.manager.leaveButton")
                    : t("servers.files.move")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {changed !== null && (
        <Dialog open onOpenChange={(open) => { if (!open) setChanged(null); }}>
          <DialogContent className="max-w-md">
            <DialogHeader>
              <DialogTitle>{t("networkTemplates.manager.changedTitle")}</DialogTitle>
              <DialogDescription>{t("networkTemplates.manager.changedText", { path: changed })}</DialogDescription>
            </DialogHeader>
            <DialogFooter className="gap-2">
              <Button variant="outline" onClick={() => setChanged(null)}>
                {t("servers.files.cancel")}
              </Button>
              <Button variant="outline" onClick={() => { setChanged(null); handleSelect(changed); }}>
                {t("networkTemplates.manager.changedLoad")}
              </Button>
              <Button variant="destructive" onClick={() => { setChanged(null); handleSave(true); }}>
                {t("networkTemplates.manager.changedOverwrite")}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}

      {making && (
        <NewEntryDialog
          what={making.what}
          folder={making.folder}
          onClose={() => setMaking(null)}
          onMake={(path) => handleMake(making.what, path)}
        />
      )}

      {/* Side by side where there is room, the editor below the tree on a phone. */}
      <div className="flex flex-col gap-4 md:h-[600px] md:flex-row">
      {/* Tree panel */}
      <div
        className={cn(
          "max-h-[50vh] overflow-y-auto rounded-md border border-border transition-[box-shadow,transform] duration-200 ease-out md:max-h-none md:w-72 md:shrink-0",
          dragOverPath === "" && "scale-[1.01] shadow-glow-brand ring-2 ring-brand",
        )}
        onDragOver={(e) => {
          if (!takesDrops) return;
          e.preventDefault();
          if (dragOverPath === null) setDragOverPath("");
        }}
        onDragLeave={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node)) {
            setDragOverPath(null);
          }
        }}
        onDrop={(e) => {
          e.preventDefault();
          if (dragOverPath === "" || dragOverPath === null) {
            handleDrop("", e);
          }
        }}
      >
        <div className="flex items-center justify-between border-b border-border p-2">
          <span className="text-xs font-medium text-muted-foreground">{t("servers.files.header")}</span>
          <div className="flex items-center">
            {can.makeFile && (
              <Button
                variant="ghost"
                size="sm"
                title={t("networkTemplates.manager.newFile")}
                aria-label={t("networkTemplates.manager.newFile")}
                onClick={() => setMaking({ what: "file", folder: "" })}
              >
                <FilePlus className="h-3.5 w-3.5" />
              </Button>
            )}
            {can.makeFolder && (
              <Button
                variant="ghost"
                size="sm"
                title={t("networkTemplates.manager.newFolder")}
                aria-label={t("networkTemplates.manager.newFolder")}
                onClick={() => setMaking({ what: "folder", folder: "" })}
              >
                <FolderPlus className="h-3.5 w-3.5" />
              </Button>
            )}
            {can.upload && (
              <label title={t("servers.files.uploadToRoot")}>
                <input
                  type="file"
                  multiple
                  className="peer sr-only"
                  aria-label={t("servers.files.uploadToRoot")}
                  onChange={(e) => handleUploadInput(e, "")}
                />
                <Button variant="ghost" size="sm" asChild className="peer-focus-visible:ring-2 peer-focus-visible:ring-ring">
                  <span>
                    <Upload className="h-3.5 w-3.5" />
                  </span>
                </Button>
              </label>
            )}
          </div>
        </div>

        {uploads.length > 0 && (
          <ul className="space-y-1 border-b border-border px-2 py-1.5">
            {uploads.map((u) => (
              <li key={u.key} className="space-y-1">
                <div className="flex items-center gap-2 text-xs">
                  <span className="min-w-0 flex-1 truncate">
                    {u.finishing
                      ? t("servers.files.uploadFinishing", { name: u.name, percent: uploadPercent(u.percent, true) })
                      : t("servers.files.uploadProgress", { name: u.name, percent: uploadPercent(u.percent, false) })}
                  </span>
                  {/* Once the panel hands the file over, it cannot be taken back. */}
                  {!u.finishing && (
                    <button
                      type="button"
                      aria-label={`${t("servers.files.uploadCancel")}: ${u.name}`}
                      title={t("servers.files.uploadCancel")}
                      onClick={() => uploadControllers.current.get(u.key)?.abort()}
                      className="shrink-0 text-muted-foreground hover:text-foreground"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  )}
                </div>
                {/* The pieces fill its first half, putting the file in place (on a
                    node, the hand-over to it) the second: full only once it is there. */}
                <div className="h-1 overflow-hidden rounded bg-muted">
                  <div className="h-full bg-primary" style={{ width: `${uploadPercent(u.percent, u.finishing)}%` }} />
                </div>
              </li>
            ))}
          </ul>
        )}

        {/* Search bar */}
        <div className="border-b border-border px-2 py-1.5">
          <div className="relative">
            <Search className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
            <Input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder={t("servers.files.search")}
              aria-label={t("servers.files.search")}
              className="h-7 pl-7 pr-6 text-xs"
            />
            {search && (
              <button
                type="button"
                aria-label={t("networkTemplates.manager.clearSearch")}
                onClick={() => setSearch("")}
                className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-muted-foreground"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
        </div>

        <div className="p-1">
          {searchResults ? (
            /* ── Search results (flat list) ── */
            <>
            {can.listsByFolder && (
              <p className="px-2 py-1 text-xs text-muted-foreground">{t("networkTemplates.manager.searchOpened")}</p>
            )}
            {searchResults.length === 0 ? (
              <p className="px-2 py-4 text-center text-xs text-muted-foreground">{t("servers.files.noResults")}</p>
            ) : (
              <Rows key={search} all={searchResults} atOnce={source.rowsAtOnce}>
                {(node) => (
                  <SearchResultRow
                    key={node.path}
                    node={node}
                    selectedFile={selectedFile}
                    onSelect={choose}
                    onDelete={requestDelete}
                    onDownload={handleDownload}
                    search={search}
                    can={can}
                  />
                )}
              </Rows>
            )}
            </>
          ) : (
            /* ── Normal tree view ── */
            <>
              {dragOverPath === "" && (
                <div className="animate-fade-in pointer-events-none mb-1 flex items-center justify-center gap-1.5 rounded border-2 border-dashed border-brand px-2 py-2 text-center text-xs font-medium text-brand">
                  <Upload className="h-3.5 w-3.5" />
                  {t("servers.files.dropHere")}
                </div>
              )}
              {tree.length === 0 && dragOverPath !== "" && (
                <div className="px-1 py-6">
                  <EmptyState
                    icon={<Folder className="h-6 w-6" />}
                    title={t(unread ? "servers.files.loadFailed" : "servers.files.noFiles")}
                    description={can.upload && !unread ? t("servers.files.dropHere") : undefined}
                    className="px-3 py-8"
                  />
                </div>
              )}
              <Rows all={tree} atOnce={source.rowsAtOnce}>
                {(node) => (
                  <TreeNode
                    key={node.path}
                    node={node}
                    depth={0}
                    rowsAtOnce={source.rowsAtOnce}
                    selectedFile={selectedFile}
                    dragOverPath={dragOverPath}
                    onSelect={choose}
                    onDelete={requestDelete}
                    onDownload={handleDownload}
                    onDragOver={setDragOverPath}
                    onDrop={handleDrop}
                    onUploadInput={handleUploadInput}
                    onOpenFolder={fetchFolder}
                    onMake={(what, folder) => setMaking({ what, folder })}
                    can={can}
                  />
                )}
              </Rows>
            </>
          )}
        </div>
      </div>

      {/* Editor panel */}
      <div className="flex min-h-[50vh] flex-1 flex-col overflow-hidden rounded-md border border-border md:min-h-0">
        {selectedFile ? (
          <>
            <div className="flex items-center justify-between border-b border-border px-3 py-2">
              <nav className="flex min-w-0 items-center gap-0.5 font-mono text-xs text-muted-foreground">
                {selectedFile.split("/").map((seg, i, arr) => (
                  <span key={i} className="flex min-w-0 items-center gap-0.5">
                    {i > 0 && <ChevronRight className="h-3 w-3 shrink-0 opacity-50" />}
                    <span
                      className={cn(
                        "truncate",
                        i === arr.length - 1 && "font-medium text-foreground",
                      )}
                    >
                      {seg}
                    </span>
                  </span>
                ))}
              </nav>
              <Button size="sm" onClick={() => handleSave()} disabled={isPending || opened?.path !== selectedFile} className="ml-2 shrink-0">
                {isPending ? t("servers.files.saving") : t("servers.files.save")}
              </Button>
            </div>
            <textarea
              value={fileContent}
              onChange={(e) => setFileContent(e.target.value)}
              readOnly={opened?.path !== selectedFile}
              aria-label={selectedFile}
              className="dark flex-1 resize-none bg-well p-3 font-mono text-sm text-foreground outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              spellCheck={false}
            />
          </>
        ) : (
          <div className="flex flex-1 items-center justify-center p-6">
            <EmptyState
              icon={<FileText className="h-6 w-6" />}
              title={t("servers.files.selectFile")}
              className="border-none"
            />
          </div>
        )}
      </div>
    </div>
    </>
  );
}

/** The first of `all`, more of them with each press of the button below: thousands of rows at once would hold up the page. */
function Rows<T>({ all, atOnce, children }: { all: T[]; atOnce?: number; children: (one: T) => React.ReactNode }) {
  const { t } = useLocale();
  const [shown, setShown] = useState(atOnce ?? Infinity);
  const left = all.length - shown;
  return (
    <>
      {(left > 0 ? all.slice(0, shown) : all).map(children)}
      {left > 0 && (
        <button
          type="button"
          onClick={() => setShown(shown + atOnce!)}
          className="w-full rounded px-2 py-1 text-left text-xs text-muted-foreground hover:bg-muted hover:text-foreground"
        >
          {t("networkTemplates.manager.showMore", { count: left })}
        </button>
      )}
    </>
  );
}

/** Highlights the matched portion of `text` for query `q` */
function HighlightMatch({ text, query }: { text: string; query: string }) {
  const idx = text.toLowerCase().indexOf(query.toLowerCase());
  if (idx === -1) return <span>{text}</span>;
  return (
    <>
      {text.slice(0, idx)}
      <mark className="rounded bg-warning-muted px-0">{text.slice(idx, idx + query.length)}</mark>
      {text.slice(idx + query.length)}
    </>
  );
}

function SearchResultRow({
  node,
  selectedFile,
  onSelect,
  onDelete,
  onDownload,
  search,
  can,
}: {
  node: FileEntry;
  selectedFile: string | null;
  onSelect: (path: string) => void;
  onDelete: (path: string, isDirectory?: boolean) => void;
  onDownload: (path: string, isDirectory: boolean) => void;
  search: string;
  can: FileSourceAbilities;
}) {
  const { t } = useLocale();
  const canDownload = !node.isDirectory || can.downloadFolder;
  const canRemove = !node.isDirectory || can.removeFolder;
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>
        <div className="group flex items-center">
          <button
            className={cn(
              "flex min-w-0 flex-1 items-center gap-1.5 rounded px-1 py-1 text-left text-sm hover:bg-muted",
              !node.isDirectory && selectedFile === node.path && "bg-secondary",
            )}
            onClick={() => { if (!node.isDirectory) onSelect(node.path); }}
          >
            {node.isDirectory
              ? <Folder className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
              : <FileTypeIcon name={node.name} className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />}
            <span className="truncate text-foreground/80" title={node.name}>
              <HighlightMatch text={node.name} query={search} />
            </span>
            <span className="ml-auto shrink-0 truncate text-xs text-muted-foreground" title={node.path}>
              {node.path.includes("/") ? node.path.split("/").slice(0, -1).join("/") : ""}
            </span>
          </button>
          {canRemove && <TrashButton path={node.path} onClick={() => onDelete(node.path, node.isDirectory)} />}
        </div>
      </ContextMenuTrigger>
      {(canDownload || canRemove) && (
        <ContextMenuContent>
          {canDownload && (
            <ContextMenuItem onClick={() => onDownload(node.path, node.isDirectory)}>
              <Download />
              {node.isDirectory ? (can.downloadFolderAs ?? t("servers.files.downloadZip")) : t("servers.files.download")}
            </ContextMenuItem>
          )}
          {canDownload && canRemove && <ContextMenuSeparator />}
          {canRemove && (
            <ContextMenuItem
              className="text-destructive focus:text-destructive"
              onClick={() => onDelete(node.path, node.isDirectory)}
            >
              <Trash2 />
              {t("servers.files.delete")}
            </ContextMenuItem>
          )}
        </ContextMenuContent>
      )}
    </ContextMenu>
  );
}

/**
 * Deletes an entry: shown on its row under the pointer, or while the row has the
 * keyboard's focus. Never `hidden`: the dialog could not give the focus back to it.
 */
function TrashButton({ path, onClick }: { path: string; onClick: (e: React.MouseEvent) => void }) {
  const { t } = useLocale();
  return (
    <button
      type="button"
      title={t("servers.files.delete")}
      aria-label={t("networkTemplates.manager.deleteEntry", { path })}
      className="pointer-events-none mr-1 shrink-0 rounded p-0.5 text-muted-foreground opacity-0 hover:text-destructive group-focus-within:pointer-events-auto group-focus-within:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100"
      onClick={onClick}
    >
      <Trash2 className="h-3 w-3" />
    </button>
  );
}

function TreeNode({
  node,
  depth,
  rowsAtOnce,
  selectedFile,
  dragOverPath,
  onSelect,
  onDelete,
  onDownload,
  onDragOver,
  onDrop,
  onUploadInput,
  onOpenFolder,
  onMake,
  can,
}: {
  node: FileEntry;
  depth: number;
  rowsAtOnce?: number;
  selectedFile: string | null;
  dragOverPath: string | null;
  onSelect: (path: string) => void;
  onDelete: (path: string, isDirectory?: boolean) => void;
  onDownload: (path: string, isDirectory: boolean) => void;
  onDragOver: (path: string) => void;
  onDrop: (path: string, e: React.DragEvent) => void;
  onUploadInput: (e: React.ChangeEvent<HTMLInputElement>, targetPath?: string) => void;
  /** Reads what a folder holds, where the source lists by folder. */
  onOpenFolder: (path: string) => Promise<void>;
  onMake: (what: "file" | "folder", folder: string) => void;
  can: FileSourceAbilities;
}) {
  const { t } = useLocale();
  // A source that lists by folder is asked for one only when it is opened.
  const [open, setOpen] = useState(depth < 1 && !can.listsByFolder);
  const [reading, setReading] = useState(false);
  const picker = useRef<HTMLInputElement>(null);
  const unread = can.listsByFolder && node.children === undefined;

  async function readFolder() {
    setReading(true);
    await onOpenFolder(node.path);
    setReading(false);
  }

  // An open folder that is not read (opened just now, or forgotten by a
  // change below it) is read once; after a failure, when it is opened again.
  useEffect(() => {
    if (open && unread) readFolder();
  }, [open, unread]);

  function toggle() {
    setOpen(!open);
    // One read before is shown as it was, and read anew behind that.
    if (!open && can.listsByFolder && !unread) readFolder();
  }
  const isDragTarget = dragOverPath === node.path;

  if (node.isDirectory) {
    return (
      <ContextMenu>
        <ContextMenuTrigger asChild>
          <div
            className={cn(
              "rounded transition-colors duration-150",
              isDragTarget && "bg-brand-muted ring-1 ring-inset ring-brand/40",
            )}
            onDragOver={(e) => {
              e.stopPropagation();
              if (!can.move && !can.upload) return;
              e.preventDefault();
              onDragOver(node.path);
            }}
            onDrop={(e) => {
              e.preventDefault();
              e.stopPropagation();
              onDrop(node.path, e);
            }}
          >
            <div className="group flex items-center">
              <button
                draggable={can.move}
                aria-expanded={open}
                onDragStart={(e) => {
                  e.stopPropagation();
                  e.dataTransfer.setData(DRAG_TYPE, node.path);
                  e.dataTransfer.effectAllowed = "move";
                }}
                className={cn(
                  "flex min-w-0 flex-1 items-center gap-1 rounded px-1 py-1 text-left text-sm hover:bg-muted",
                )}
                style={{ paddingLeft: `${depth * 12 + 4}px` }}
                onClick={toggle}
              >
                <ChevronRight
                  className={cn(
                    "h-3 w-3 shrink-0 text-muted-foreground transition-transform duration-200 ease-out",
                    open && "rotate-90",
                  )}
                />
                {open ? (
                  <FolderOpen className="h-3.5 w-3.5 shrink-0 text-brand" />
                ) : (
                  <Folder className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                )}
                <span className="truncate text-foreground/80" title={node.name}>{node.name}</span>
                {isDragTarget && (
                  <span className="ml-auto flex shrink-0 items-center gap-1 text-xs font-medium text-brand">
                    <Upload className="h-3 w-3" />
                    {t("servers.files.dropHere")}
                  </span>
                )}
              </button>
              {can.removeFolder && (
                <TrashButton path={node.path} onClick={(e) => { e.stopPropagation(); onDelete(node.path, true); }} />
              )}
            </div>
            {open && unread && reading && (
              <p
                role="status"
                className="px-1 py-1 text-xs text-muted-foreground"
                style={{ paddingLeft: `${(depth + 1) * 12 + 16}px` }}
              >
                {t("servers.files.loading")}
              </p>
            )}
            {open && can.listsByFolder && node.children?.length === 0 && (
              <p className="px-1 py-1 text-xs text-muted-foreground" style={{ paddingLeft: `${(depth + 1) * 12 + 16}px` }}>
                {t("networkTemplates.manager.emptyFolder")}
              </p>
            )}
            {open && node.children && (
              <Rows all={node.children} atOnce={rowsAtOnce}>
                {(child) => (
                  <TreeNode
                    key={child.path}
                    node={child}
                    depth={depth + 1}
                    rowsAtOnce={rowsAtOnce}
                    selectedFile={selectedFile}
                    dragOverPath={dragOverPath}
                    onSelect={onSelect}
                    onDelete={onDelete}
                    onDownload={onDownload}
                    onDragOver={onDragOver}
                    onDrop={onDrop}
                    onUploadInput={onUploadInput}
                    onOpenFolder={onOpenFolder}
                    onMake={onMake}
                    can={can}
                  />
                )}
              </Rows>
            )}
            {open && node.truncated && (
              <p
                className="px-1 py-1 text-xs italic text-muted-foreground"
                style={{ paddingLeft: `${(depth + 1) * 12 + 16}px` }}
              >
                {t("servers.files.notAllShown")}
              </p>
            )}
          </div>
        </ContextMenuTrigger>
        <ContextMenuContent>
          {can.downloadFolder && (
            <>
              <ContextMenuItem onClick={() => onDownload(node.path, true)}>
                <Download />
                {can.downloadFolderAs ?? t("servers.files.downloadZip")}
              </ContextMenuItem>
              <ContextMenuSeparator />
            </>
          )}
          {can.makeFile && (
            <ContextMenuItem onClick={() => onMake("file", node.path)}>
              <FilePlus />
              {t("networkTemplates.manager.newFileHere")}
            </ContextMenuItem>
          )}
          {can.makeFolder && (
            <ContextMenuItem onClick={() => onMake("folder", node.path)}>
              <FolderPlus />
              {t("networkTemplates.manager.newFolderHere")}
            </ContextMenuItem>
          )}
          {can.upload && (
            <ContextMenuItem onSelect={() => picker.current?.click()}>
              <Upload />
              {t("servers.files.uploadHere")}
            </ContextMenuItem>
          )}
          {can.removeFolder && (
            <>
              <ContextMenuSeparator />
              <ContextMenuItem
                className="text-destructive focus:text-destructive"
                onClick={() => onDelete(node.path, true)}
              >
                <Trash2 />
                {t("servers.files.delete")}
              </ContextMenuItem>
            </>
          )}
        </ContextMenuContent>
        {/* Outside the menu, which is gone before the files are chosen. */}
        {can.upload && (
          <input
            ref={picker}
            type="file"
            multiple
            data-testid={`upload-into-${node.path}`}
            className="hidden"
            onChange={(e) => onUploadInput(e, node.path)}
          />
        )}
      </ContextMenu>
    );
  }

  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>
        <div className="group flex items-center">
          <button
            draggable={can.move}
            onDragStart={(e) => {
              e.dataTransfer.setData(DRAG_TYPE, node.path);
              e.dataTransfer.effectAllowed = "move";
            }}
            className={cn(
              "flex min-w-0 flex-1 items-center gap-1 rounded px-1 py-1 text-left text-sm hover:bg-muted",
              selectedFile === node.path && "bg-secondary",
            )}
            style={{ paddingLeft: `${depth * 12 + 16}px` }}
            onClick={() => onSelect(node.path)}
          >
            <FileTypeIcon name={node.name} className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
            <span className="truncate text-foreground/80" title={node.name}>{node.name}</span>
          </button>
          <TrashButton path={node.path} onClick={() => onDelete(node.path, false)} />
        </div>
      </ContextMenuTrigger>
      <ContextMenuContent>
        <ContextMenuItem onClick={() => onDownload(node.path, false)}>
          <Download />
          {t("servers.files.download")}
        </ContextMenuItem>
        <ContextMenuSeparator />
        <ContextMenuItem
          className="text-destructive focus:text-destructive"
          onClick={() => onDelete(node.path, false)}
        >
          <Trash2 />
          {t("servers.files.delete")}
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  );
}
