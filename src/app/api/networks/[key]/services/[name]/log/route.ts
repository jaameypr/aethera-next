import { sanitizeConsoleLine } from "@/lib/networks/console-text";
import { networkServiceLog } from "@/lib/networks/service-console";
import { withService } from "@/lib/networks/service-route";

export const dynamic = "force-dynamic";

/**
 * GET /api/networks/<key>/services/<name>/log — `{ lines }`, the last lines
 * CloudNet keeps of a service of this network (65 unless its config says
 * more), oldest first, as plain text. Needs network.console: a log says what
 * a viewer is not to know, such as players' addresses.
 */
export const GET = withService("network.console", async (_req, { access, name }) =>
  Response.json({ lines: (await networkServiceLog(access, name)).map(sanitizeConsoleLine) }),
);
