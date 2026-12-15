import { RELEASE_BASE, RELEASE_PUBLIC_KEY_PEM } from "@/host/protocol/release";
import { installScript } from "@/lib/nodes/install-script";
import { cloudnetRunner, nodeSetup } from "@/lib/nodes/setup";

export const dynamic = "force-dynamic";

/**
 * GET /api/nodes/install.sh — the node install script. Public: it holds no
 * secret (the install token comes with the command). Not served while the
 * panel cannot take nodes (no https address, no pinned runner image). With
 * a pinned CloudNet runner (a release build), it installs a CloudNet node
 * too: that runner's release, checked against the release key.
 */
export async function GET(): Promise<Response> {
  const setup = nodeSetup();
  if (!setup.ready) {
    return new Response("Nodes cannot be added to this panel yet.\n", {
      status: 503,
      headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
    });
  }
  const pin = cloudnetRunner();
  const cloudnet = pin && {
    version: pin.version,
    sha256: pin.sha256,
    base: `${RELEASE_BASE}/v${pin.version}`,
    releaseKeyPem: RELEASE_PUBLIC_KEY_PEM,
  };
  return new Response(installScript({ panelUrl: setup.panelUrl, runnerImage: setup.runnerImage, cloudnet }), {
    headers: {
      "Content-Type": "text/x-shellscript; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
