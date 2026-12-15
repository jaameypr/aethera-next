import type { TFunction } from "@/lib/i18n/index";
import { uploadTo, type UploadPlace } from "@/lib/utils/server-upload";
import { UploadError } from "@/lib/utils/upload-chunked";
import { FileChangedError, FileNotOpenedError, type FileEntry, type FileSource } from "@/components/files/file-source";
import { templateErrorText, templateUploadText } from "./template-error-text";

export interface TemplateAt {
  networkKey: string;
  nodeId: string;
  storage: string;
  prefix: string;
  name: string;
}

/** The address of one of a template's routes (`rest`, "" for itself), with the node it is on. */
export function templateUrl(at: TemplateAt, rest = "", query: Record<string, string> = {}): string {
  const parts = [at.networkKey, "templates", at.storage, at.prefix, at.name].map(encodeURIComponent).join("/");
  return `/api/networks/${parts}${rest && `/${rest}`}?${new URLSearchParams({ node: at.nodeId, ...query })}`;
}

export function templateUploadPlace(at: TemplateAt): (uploadId: string) => UploadPlace {
  return (uploadId) => ({ url: templateUrl(at, `uploads/${uploadId}`), finishUrl: templateUrl(at, `uploads/${uploadId}/finish`) });
}

/** The code of an answer that is not ok. */
export async function codeOf(res: Response): Promise<unknown> {
  return ((await res.json().catch(() => null)) as { code?: unknown } | null)?.code;
}

/** Asks whether a download may start, and says its address; fails with a text for the user. */
export async function templateDownload(at: TemplateAt, t: TFunction, path?: string): Promise<string> {
  const query: Record<string, string> = path === undefined ? {} : { path };
  const res = await fetch(templateUrl(at, "download", { ...query, check: "1" })).catch(() => null);
  if (!res?.ok) throw new Error(templateErrorText(res && (await codeOf(res)), t));
  return templateUrl(at, "download", query);
}

/**
 * The files of a template (#60). CloudNet's REST API moves and renames
 * nothing and removes no folder, so a folder's delete removes its files and
 * says so. The whole tree comes at once, as CloudNet lists folders only so.
 *
 * `reads` counts up to have the manager read the files anew: a template may
 * change under an open page. `onListed` hears how many files have names the
 * panel cannot open, or why the list did not come, `onChanged` that something
 * was changed here.
 */
export function templateFileSource(
  at: TemplateAt,
  t: TFunction,
  reads: number,
  onListed: (found: { leftOut: number; problem: string | null }) => void,
  onChanged: () => void,
): FileSource {
  const files = (query?: Record<string, string>) => templateUrl(at, "files", query);

  async function ask(url: string, init?: RequestInit): Promise<Response> {
    const res = await fetch(url, { cache: "no-store", ...init }).catch(() => null);
    if (res?.ok) return res;
    const code = res && (await codeOf(res));
    if (code === "FILE_CHANGED") throw new FileChangedError();
    throw Object.assign(new Error(templateErrorText(code, t)), { code });
  }
  const send = (method: "PUT" | "POST", body: Record<string, unknown>) =>
    ask(files(), { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

  return {
    key: `${at.nodeId}:${at.storage}/${at.prefix}/${at.name}:${reads}`,
    can: {
      move: false,
      makeFile: true,
      makeFolder: true,
      removeFolder: true,
      downloadFolder: false,
      upload: true,
      listsByFolder: false,
    },
    rowsAtOnce: 300,
    folderDropHint: t("networkTemplates.folderDropHint"),
    folderDelete: { ask: (path) => t("networkTemplates.folderDeleteAsk", { path }), done: t("networkTemplates.folderDeleted") },

    async list() {
      try {
        const { entries, leftOut } = (await (await ask(files())).json()) as { entries: FileEntry[]; leftOut: number };
        onListed({ leftOut, problem: null });
        return entries;
      } catch (err) {
        onListed({ leftOut: 0, problem: (err instanceof Error && err.message) || t("networkTemplates.errors.files") });
        throw err;
      }
    },

    async read(path) {
      try {
        return (await (await ask(files({ path }))).json()) as { content: string; version: string };
      } catch (err) {
        const { code } = err as { code?: unknown };
        if (code === "NOT_TEXT") throw new FileNotOpenedError("not-text");
        if (code === "TOO_LARGE") throw new FileNotOpenedError("too-large");
        throw err;
      }
    },

    async write(path, content, seen) {
      const res = await send("PUT", { path, content, ...(seen !== undefined ? { seen } : {}) });
      onChanged();
      return (await res.json()) as { version: string };
    },

    async remove(path, isDirectory) {
      await ask(files({ path, kind: isDirectory ? "folder" : "file" }), { method: "DELETE" });
      onChanged();
    },

    async makeFolder(path) {
      await send("POST", { folder: path });
      onChanged();
    },

    async upload(path, file, { signal, onProgress, onAccepted, onFinishing }) {
      try {
        await uploadTo(templateUploadPlace(at), file, "template-file", { path }, {
          signal,
          onProgress: (p) => onProgress(p.percent),
          onJobAccepted: onAccepted,
          onFinishing: (job) => onFinishing(Math.round(job.progress ?? 0)),
        });
        onChanged();
      } catch (err) {
        if (err instanceof UploadError && err.kind === "cancelled") throw err;
        throw new Error(templateUploadText(err, t, t("networkTemplates.errors.generic")));
      }
    },

    async download(path) {
      return { url: await templateDownload(at, t, path), filename: path.split("/").pop() || "download" };
    },
  };
}
