import { SERVER_FOLDER_ITSELF } from "@/host/rules/server-folder";
import type { TFunction } from "@/lib/i18n/index";
import { placeOf } from "@/lib/utils/server-upload";
import { uploadErrorText } from "@/lib/utils/upload-chunked";
import { encodePath, FileNotOpenedError, type FileEntry, type FileSource } from "@/components/files/file-source";
import { uploadFile } from "@/components/files/upload-file";

/** What an answer that is not ok says, as the panel said it; "" when it says nothing. */
async function said(res: Response): Promise<{ error: string; code?: string }> {
  const body = (await res.json().catch(() => null)) as { error?: unknown; code?: unknown } | null;
  return {
    error: typeof body?.error === "string" ? body.error : "",
    ...(typeof body?.code === "string" ? { code: body.code } : {}),
  };
}

/** The folder of a Docker server, wherever its host is. */
export function serverFileSource(serverId: string, t: TFunction): FileSource {
  const base = `/api/servers/${serverId}/files`;
  const at = (path: string) => `${base}/${encodePath(path)}`;

  return {
    key: serverId,
    can: {
      move: true,
      makeFile: false,
      makeFolder: false,
      removeFolder: true,
      downloadFolder: true,
      upload: true,
      listsByFolder: false,
    },

    async list() {
      const res = await fetch(base).catch(() => null);
      // Said in the page's own words, whatever it was.
      if (!res?.ok) throw new Error();
      return (await res.json()) as FileEntry[];
    },

    async read(path) {
      const res = await fetch(at(path));
      if (res.status === 413) throw new FileNotOpenedError("too-large");
      if (!res.ok) throw new Error((await said(res)).error);
      const { content } = (await res.json()) as { content: string };
      return { content };
    },

    async write(path, content) {
      const res = await fetch(at(path), {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content }),
      });
      if (!res.ok) throw new Error((await said(res)).error);
      return {};
    },

    async remove(path) {
      const res = await fetch(at(path), { method: "DELETE" });
      if (res.ok) return;
      const { error, code } = await said(res);
      // A refusal of the panel's said in the user's words, by its code.
      if (code === SERVER_FOLDER_ITSELF) throw new Error(t("servers.files.deleteFolderItself"));
      if (code === "OUTSIDE_SERVER_DIR") throw new Error(t("servers.files.deleteOutside"));
      throw new Error(error || `HTTP ${res.status}`);
    },

    async move(from, to) {
      const res = await fetch(`${at(from)}?action=move`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ to }),
      });
      if (!res.ok) throw new Error((await said(res)).error || `HTTP ${res.status}`);
    },

    async upload(path, file, options) {
      await uploadFile((uploadId) => placeOf(serverId, uploadId), file, "file", path, options, (err) =>
        uploadErrorText(err, t, err instanceof Error ? err.message : String(err)),
      );
    },

    async download(path) {
      // On a node, a download may have to wait for another to finish.
      const res = await fetch(`${at(path)}?download=check`).catch(() => null);
      if (!res) throw new Error();
      if (!res.ok) throw new Error((await said(res)).error);
      return { url: `${at(path)}?download=true`, filename: path.split("/").pop() || "download" };
    },
  };
}
