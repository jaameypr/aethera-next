import "server-only";

import type { TemplateRef } from "@/host/protocol/cloudnet";
import type { LinksFound } from "@/host/protocol/cloudnet-files";
import { TemplateLinksError } from "@/lib/api/errors";
import { cloudnetDiskOrder } from "@/lib/nodes/cloudnet.service";
import { sanitizeConsoleLine } from "./console-text";

/**
 * Links in a template (#60). CloudNet 4.0.0-RC17 goes through them when it
 * deletes from its storage `local` (FileUtil.delete): of a template with a
 * link to a folder, every file in that folder goes too, wherever it is on the
 * node, then the link. A file named by a path through a link goes as well,
 * and `cluster push templates` deletes so on every node it replaces the
 * template on. A link to nowhere stays, and the template with it, though
 * CloudNet answers that it is gone. So the node's files helper, which goes
 * through no link, looks for them first; where there is one, or the node
 * cannot say, nothing is deleted.
 *
 * Neither an upload nor a service's copy brings a link into a template:
 * CloudNet copies what is behind one as plain files. Somebody on the node
 * makes it there, or a plugin. One made between the look and the delete is
 * not seen. A plugin gains nothing by that, as it runs as CloudNet's user:
 * this keeps people from an accident, and no plugin from anything.
 *
 * The other storages CloudNet comes with go through no link: SFTP removes the
 * link itself, and S3 knows none.
 */

/** The storage a node has its own of, on its disk. Any other is one place for all nodes. */
export const LOCAL_STORAGE = "local";

/**
 * Fails where a link is in the template on this node, at or below `path` or
 * on the way to it. Without `below`, only the way counts: of a link named
 * itself, CloudNet removes just the link.
 */
export async function assertNoLinks(
  node: { id: string; name: string },
  { storage, prefix, name }: TemplateRef,
  path = "",
  below = true,
): Promise<void> {
  if (storage !== LOCAL_STORAGE) return;
  let found: LinksFound;
  try {
    found = await cloudnetDiskOrder<LinksFound>(node.id, "cloudnet.files.links", { prefix, name, path, below });
  } catch (err) {
    console.warn(`[networks] ${node.name} did not say whether a template holds links, so nothing was deleted:`, err);
    throw new TemplateLinksError(node.name, null);
  }
  if (found.links.length) throw new TemplateLinksError(node.name, found.links.map(sanitizeConsoleLine), !found.whole);
  if (!found.whole) throw new TemplateLinksError(node.name, null);
}
