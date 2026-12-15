import { CLOUDNET_CURRENT } from "@/host/protocol/cloudnet-releases";

/** The CloudNet before the panel's, for a test of its update: the SHA-256s of its release's files, by the names the pinned ones have. */
export const OLD_CLOUDNET = "4.0.0-RC16";
const OLD_SHA256: Record<string, string> = {
  "CloudNet.zip": "346792cdccf1f2428a19af6a5ad8b201252135c50ddbebecf826760f100ce21e",
  [`node-impl-${CLOUDNET_CURRENT.version}-all.jar`]: "6f83ed9eeb838da48d68cc154645b503018203567b4c790d655bd143a42f28e2",
  [`bridge-impl-${CLOUDNET_CURRENT.version}-all.jar`]: "1c8990002e4f683c8ed37d91fe0873a6bf20d521e5e65355df2723a108afbc5d",
};

/** The install script with the CloudNet before in place of the pinned one. */
export function withOldCloudnet(script: string): string {
  let old = script;
  for (const [name, sha256] of Object.entries(OLD_SHA256)) {
    const pinned = CLOUDNET_CURRENT.files.find((file) => file.name === name)?.sha256;
    if (!pinned || !old.includes(pinned)) throw new Error(`The install script pins no ${name}`);
    old = old.replaceAll(pinned, sha256);
  }
  return old.replaceAll(CLOUDNET_CURRENT.version, OLD_CLOUDNET);
}
