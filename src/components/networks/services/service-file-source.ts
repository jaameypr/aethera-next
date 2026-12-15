import type { TFunction } from "@/lib/i18n/index";
import { serviceHref } from "@/lib/networks/service-names";
import { uploadTo } from "@/lib/utils/server-upload";
import { UploadError } from "@/lib/utils/upload-chunked";
import { FileChangedError, FileNotOpenedError, type FileEntry, type FileSource } from "@/components/files/file-source";
import { codeOf, fileErrorText, fileUploadText } from "./disk-error-text";

/** The address of a route of a service's files. */
export function serviceFilesUrl(networkKey: string, service: string, rest: string, query: Record<string, string> = {}): string {
  const search = new URLSearchParams(query).toString();
  return `/api${serviceHref(networkKey, service)}/${rest}${search && `?${search}`}`;
}

/** Asks whether a download may start, and says its address; fails with a text for the user. */
export async function serviceDownload(networkKey: string, service: string, path: string, t: TFunction): Promise<string> {
  const res = await fetch(serviceFilesUrl(networkKey, service, "files/download", { path, check: "1" })).catch(() => null);
  if (!res?.ok) throw new Error(fileErrorText(await codeOf(res), t));
  return serviceFilesUrl(networkKey, service, "files/download", { path });
}

/**
 * The files of a static service (#60), one folder at a time from its node.
 * `reads` counts up to have the manager read them anew: the server changes
 * them all the time. `onListed` hears of each folder whether all of it is
 * shown, or why it did not come.
 */
export function serviceFileSource(
  at: { networkKey: string; service: string },
  t: TFunction,
  reads: number,
  onListed: (folder: string, found: { shown: number; truncated: boolean; problem: string | null }) => void,
): FileSource {
  const url = (rest: string, query?: Record<string, string>) => serviceFilesUrl(at.networkKey, at.service, rest, query);

  async function ask(address: string, init?: RequestInit): Promise<Response> {
    const res = await fetch(address, { cache: "no-store", ...init }).catch(() => null);
    if (res?.ok) return res;
    const code = await codeOf(res);
    if (code === "FILE_CHANGED") throw new FileChangedError();
    throw Object.assign(new Error(fileErrorText(code, t)), { code });
  }
  const send = (method: "PUT" | "POST", body: Record<string, unknown>) =>
    ask(url("files"), { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

  return {
    key: `${at.networkKey}/${at.service}:${reads}`,
    can: {
      move: true,
      makeFile: true,
      makeFolder: true,
      removeFolder: true,
      downloadFolder: true,
      downloadFolderAs: t("networkFiles.downloadFolder"),
      upload: true,
      listsByFolder: true,
    },
    rowsAtOnce: 300,

    async list(folder) {
      try {
        const { entries, truncated } = (await (await ask(url("files", { folder }))).json()) as { entries: FileEntry[]; truncated: boolean };
        onListed(folder, { shown: entries.length, truncated, problem: null });
        return entries;
      } catch (err) {
        onListed(folder, { shown: 0, truncated: false, problem: err instanceof Error ? err.message : t("networkFiles.errors.generic") });
        throw err;
      }
    },

    async read(path) {
      try {
        return (await (await ask(url("files", { path }))).json()) as { content: string; version: string };
      } catch (err) {
        const { code } = err as { code?: unknown };
        if (code === "NOT_TEXT") throw new FileNotOpenedError("not-text");
        if (code === "TOO_LARGE") throw new FileNotOpenedError("too-large");
        throw err;
      }
    },

    async write(path, content, seen) {
      const res = await send("PUT", { path, content, ...(seen !== undefined ? { seen } : {}) });
      return (await res.json()) as { version: string };
    },

    async remove(path) {
      await ask(url("files", { path }), { method: "DELETE" });
    },

    async makeFolder(path) {
      await send("POST", { folder: path });
    },

    async move(from, to) {
      await send("POST", { from, to });
    },

    async upload(path, file, { signal, onProgress, onAccepted, onFinishing }) {
      const placeFor = (uploadId: string) => ({ url: url(`uploads/${uploadId}`), finishUrl: url(`uploads/${uploadId}/finish`) });
      try {
        await uploadTo(placeFor, file, "service-file", { path }, {
          signal,
          onProgress: (p) => onProgress(p.percent),
          onJobAccepted: onAccepted,
          onFinishing: (job) => onFinishing(Math.round(job.progress ?? 0)),
        });
      } catch (err) {
        if (err instanceof UploadError && err.kind === "cancelled") throw err;
        throw new Error(fileUploadText(err, t));
      }
    },

    async download(path, isDirectory) {
      const name = path.split("/").pop() || at.service;
      return { url: await serviceDownload(at.networkKey, at.service, path, t), filename: isDirectory ? `${name}.tar.gz` : name };
    },
  };
}
