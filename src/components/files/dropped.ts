/**
 * The files that were dropped, and the names of folders among them. A
 * browser puts a folder into `files` as a file that cannot be read, so only
 * its entry tells. To be called while the drop is handled: it is empty after.
 */
export function droppedFiles(data: Pick<DataTransfer, "files" | "items">): { files: File[]; folders: string[] } {
  const items = Array.from(data.items ?? []).filter((item) => item.kind === "file");
  if (items.length === 0) return { files: Array.from(data.files), folders: [] };
  const files: File[] = [];
  const folders: string[] = [];
  for (const item of items) {
    const entry = item.webkitGetAsEntry?.();
    const file = item.getAsFile();
    if (entry?.isDirectory) folders.push(entry.name);
    else if (file) files.push(file);
  }
  return { files, folders };
}
