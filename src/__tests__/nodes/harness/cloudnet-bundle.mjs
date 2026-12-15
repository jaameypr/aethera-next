// The CloudNet runner's bundle for a test release: as a release builds it,
// but with another release key compiled in, so a throwaway key can sign the
// test's releases. The build command has no option for it, and nothing at
// run time can name another key: it takes this script's plugin.
//
//   node src/__tests__/nodes/harness/cloudnet-bundle.mjs <dir> <version> <public key PEM>

import { readFile } from "node:fs/promises";
import { buildCloudnetRunner } from "../../../../scripts/build-cloudnet-runner.mjs";

const [outDir, version, key] = process.argv.slice(2);
const PEM = /-----BEGIN PUBLIC KEY-----\n[A-Za-z0-9+/=\n]+-----END PUBLIC KEY-----\n/g;
if (!key || key.replace(PEM, "") !== "") throw new Error("Not a public key");

let put = 0;
await buildCloudnetRunner({
  outDir,
  version,
  plugins: [
    {
      name: "test-release-key",
      setup(build) {
        build.onLoad({ filter: /[\\/]host[\\/]protocol[\\/]release\.ts$/ }, async ({ path }) => {
          const text = (await readFile(path, "utf-8")).replace(/\r\n/g, "\n");
          put += text.match(PEM)?.length ?? 0;
          return { contents: text.replace(PEM, key), loader: "ts" };
        });
      },
    },
  ],
});
if (put !== 1) throw new Error(`The release key stands ${put} times in release.ts, not once`);
