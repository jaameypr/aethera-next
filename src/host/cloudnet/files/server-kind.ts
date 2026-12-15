import { NotAPlainFileError, type HeldFolder } from "../../local/contained-file";

/**
 * Whether a server makes its `libraries`, `versions` and `cache` anew at
 * each start, so that a backup may leave them out (a few hundred MB).
 *
 * Known of Paper and what is built on it (Purpur, Folia and others), and
 * tried there: their launcher keeps Mojang's jar in `cache` and fetches or
 * builds the rest from it. Not so a server that an installer set up (Forge,
 * NeoForge, Fabric, Quilt, Sponge): its loader was put into `libraries` once
 * and no start fetches it. CloudNet's own Fabric brings the folder along in
 * its template, which a static service gets at its first start only. Such a
 * folder may have been a Paper server's before, so both are asked.
 *
 * Anything else, and whatever cannot be told, is kept in the backup: a
 * larger one is better than one that does not start.
 */
const MOJANGS_JAR = /^mojang_[0-9A-Za-z._-]+\.jar$/;
const LOADERS: readonly (readonly string[])[] = [
  ["net", "minecraftforge", "forge"],
  ["net", "minecraftforge", "fmlloader"],
  ["net", "neoforged", "neoforge"],
  ["net", "neoforged", "fancymodloader"],
  ["net", "fabricmc", "fabric-loader"],
  ["org", "quiltmc", "quilt-loader"],
  ["org", "spongepowered", "spongevanilla"],
  ["org", "spongepowered", "spongeforge"],
];

export async function fetchesAnew(service: HeldFolder): Promise<boolean> {
  const cached = await below(service, ["cache"], async (cache) => (await cache.names()).some(({ name }) => MOJANGS_JAR.test(name)));
  if (!cached) return false;
  for (const loader of LOADERS) {
    if (await below(service, ["libraries", ...loader], async () => true)) return false;
  }
  return true;
}

/** What `look` says of the folder `path` leads to; false where there is none, or a link is on the way. */
async function below(from: HeldFolder, path: readonly string[], look: (folder: HeldFolder) => Promise<boolean>): Promise<boolean> {
  if (!path.length) return look(from);
  const next = await from.enter(path[0]).catch((err: unknown) => {
    if (err instanceof NotAPlainFileError) return null;
    throw err;
  });
  if (!next) return false;
  try {
    return await below(next, path.slice(1), look);
  } finally {
    await next.close();
  }
}
