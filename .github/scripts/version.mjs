// The version an image built by a workflow reports (ci.yml, release.yml).
//
//   node .github/scripts/version.mjs edge
//     Prints `version=<version>` for $GITHUB_OUTPUT: the version of an edge
//     build (master, experimental), a pre-release below the release it leads
//     to, so a runner of a release never takes it for the same version or a
//     newer one:
//       <package.json version>-edge.<run number>.g<first 7 hex of the commit>
//     or, when package.json's version is a pre-release itself,
//       <package.json version>.edge.<run number>.g<…>
//     (1.3.0-edge.142.g0a1b2c3, 0.0.2-experimental.20.edge.142.g0a1b2c3).
//     The run number (GITHUB_RUN_NUMBER) orders edge builds; the g makes the
//     commit an identifier of letters, never a number (a number with a
//     leading zero is no semantic version). Refused when a runner could not
//     report it (src/host/protocol/messages.ts: at most 40 characters after
//     the first -).
//
//   node .github/scripts/version.mjs check-tag
//     Fails unless the tag pushed (GITHUB_REF_NAME, without its v) is
//     package.json's version: the images of a release report that one.

import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

/** major.minor.patch[-pre.release], each number without a leading zero. */
const SEMVER =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?$/;

/** What a runner may report to the panel (VERSION in src/host/protocol/messages.ts). */
const RUNNER_VERSION = /^\d{1,5}\.\d{1,5}\.\d{1,5}(?:-[0-9A-Za-z.-]{1,40})?$/;

export function edgeVersion({ version, runNumber, sha }) {
  if (!SEMVER.test(version ?? "")) throw new Error(`package.json's version is not a version: ${version}`);
  if (!/^[1-9]\d{0,9}$/.test(String(runNumber ?? ""))) throw new Error(`Not a run number: ${runNumber}`);
  if (!/^[0-9a-f]{40}$/.test(sha ?? "")) throw new Error(`Not a commit: ${sha}`);
  const edge = `${version}${version.includes("-") ? "." : "-"}edge.${runNumber}.g${sha.slice(0, 7)}`;
  if (!RUNNER_VERSION.test(edge)) throw new Error(`Too long for a runner to report: ${edge}`);
  return edge;
}

export function tagMatches({ tag, version }) {
  return (tag ?? "").replace(/^v/, "") === version;
}

function packageVersion() {
  return JSON.parse(readFileSync("package.json", "utf-8")).version;
}

function main(command) {
  if (command === "edge") {
    const version = edgeVersion({
      version: packageVersion(),
      runNumber: process.env.GITHUB_RUN_NUMBER,
      sha: process.env.GITHUB_SHA,
    });
    console.error(`This build reports ${version}.`);
    console.log(`version=${version}`);
    return 0;
  }
  if (command === "check-tag") {
    const tag = process.env.GITHUB_REF_NAME ?? "";
    const version = packageVersion();
    if (!tagMatches({ tag, version })) {
      console.error(
        `::error::The tag ${tag} is not the version in package.json (${version}): bump package.json and tag that commit, or tag v${version}.`,
      );
      return 1;
    }
    console.error(`The tag ${tag} is package.json's version.`);
    return 0;
  }
  console.error("usage: node .github/scripts/version.mjs edge | check-tag");
  return 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.exitCode = main(process.argv[2]);
  } catch (err) {
    console.error(`::error::${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  }
}
