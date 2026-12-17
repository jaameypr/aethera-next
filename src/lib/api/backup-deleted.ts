import type { FileLeft } from "@/lib/services/backup.service";

/** What the delete routes answer: 204, or where the backup's file was left. */
export function backupDeletedResponse(deleted: FileLeft): Response {
  if (!deleted.fileLeftInPlace) return new Response(null, { status: 204 });
  return Response.json({
    fileLeftInPlace: true,
    where: deleted.where,
    message:
      deleted.where === "removed-node"
        ? "The backup was removed. Its file is on a node that was removed from the panel and was left there."
        : "The backup was removed. Its file lies outside the backup folder and was left in place.",
  });
}
