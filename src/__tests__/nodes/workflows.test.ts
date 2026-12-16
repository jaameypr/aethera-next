import { describe, it, expect } from "vitest";
import { generateKeyPairSync } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { manifestText } from "@/host/protocol/release";

// The runner image cannot be published from a test. What a test can hold:
// the workflows build it next to the panel's, and hand its digest to the
// panel's build, so a panel always names the runner image of its version.

const read = (file: string) => readFileSync(file, "utf-8").replace(/\r\n/g, "\n");

/** The workflow's steps, each as its text, in order. */
function steps(workflow: string): string[] {
  return workflow.split(/\n(?=\s+- (?:name|uses):)/).slice(1);
}

const DIGEST_ARG =
  "AETHERA_RUNNER_IMAGE=ghcr.io/jaameypr/aethera-runner:${{ steps.runner-meta.outputs.version }}@${{ steps.runner.outputs.digest }}";
// A release builds the panel in jobs of their own: the digest comes from the runner's job.
const DIGEST_ARG_OF_JOB =
  "AETHERA_RUNNER_IMAGE=ghcr.io/jaameypr/aethera-runner:${{ needs.runner-image.outputs.version }}@${{ needs.runner-image.outputs.digest }}";

describe.each([
  ["the release", ".github/workflows/release.yml", "linux/amd64,linux/arm64", "linux/${{ matrix.arch }}", DIGEST_ARG_OF_JOB],
  ["the edge image", ".github/workflows/ci.yml", "linux/amd64", "linux/amd64", DIGEST_ARG],
])("%s workflow", (_name, file, platforms, panelPlatforms, digestArg) => {
  const all = steps(read(file));
  const pushes = (s: string) => s.includes("uses: docker/build-push-action") && /push: true|push=true/.test(s);
  const runner = all.findIndex((s) => pushes(s) && s.includes("file: Dockerfile.runner"));
  const panel = all.findIndex((s) => pushes(s) && !s.includes("file: "));

  it("builds and pushes the runner image, for the panel's platforms", () => {
    expect(runner).toBeGreaterThanOrEqual(0);
    expect(all[runner]).toContain("id: runner\n");
    expect(all[runner]).toContain(`platforms: ${platforms}\n`);
  });

  it("builds the panel after it, with the runner image pinned by that digest", () => {
    expect(panel).toBeGreaterThan(runner);
    expect(all[panel]).toContain(`platforms: ${panelPlatforms}\n`);
    expect(all[panel]).toContain(digestArg);
  });

  it("tags the runner like the panel", () => {
    const meta = (image: string) =>
      all
        .find((s) => s.includes(`images: ${image}\n`))
        ?.split("\n")
        .filter((line) => /^\s+(type=|latest=)/.test(line))
        .map((line) => line.trim());
    expect(meta("ghcr.io/jaameypr/aethera-runner")?.length).toBeGreaterThan(0);
    expect(meta("ghcr.io/jaameypr/aethera-runner")).toEqual(meta("ghcr.io/jaameypr/aethera-next"));
  });
});

describe("the panel's image", () => {
  it("takes the runner image as a build argument and keeps it in its environment", () => {
    const dockerfile = read("Dockerfile");
    const final = dockerfile.slice(dockerfile.lastIndexOf("\nFROM "));
    expect(final).toMatch(/\nARG AETHERA_RUNNER_IMAGE=\n/);
    expect(final).toMatch(/\nENV AETHERA_RUNNER_IMAGE=\$\{AETHERA_RUNNER_IMAGE\}\n/);
  });
});

describe("pull requests", () => {
  it("build the runner image and run the program in it", () => {
    const ci = read(".github/workflows/ci.yml");
    const job = jobs(ci).images ?? "";
    expect(job).toContain("file: Dockerfile.runner");
    expect(job).toContain("docker run --rm aethera-runner:ci version");
    expect(ci).toMatch(/\n {2}image:\n[\s\S]*needs: \[lint, ci, build, images, cloudnet-runner\]/);
  });

  it("build both images for each platform of a release, on a machine of that platform, and run them", () => {
    const job = jobs(read(".github/workflows/ci.yml")).images ?? "";
    // Each platform the release publishes, on its own machine: not emulated.
    const release = /platforms: (linux\/\S+)\n/.exec(read(".github/workflows/release.yml"))?.[1].split(",") ?? [];
    const matrix = [...job.matchAll(/- platform: (\S+)\n\s+machine: (\S+)\n/g)].map((m) => [m[1], m[2]]);
    expect(release.length).toBeGreaterThan(0);
    expect(matrix.map(([platform]) => platform).sort()).toEqual([...release].sort());
    expect(new Set(matrix.map(([, machine]) => machine)).size).toBe(matrix.length);
    expect(job).toContain("runs-on: ${{ matrix.machine }}\n");

    const all = steps(job);
    const builds = all.filter((s) => s.includes("uses: docker/build-push-action"));
    expect(builds.map((s) => (s.includes("file: Dockerfile.runner") ? "runner" : "panel"))).toEqual(["runner", "panel"]);
    for (const build of builds) {
      expect(build).toContain("platforms: ${{ matrix.platform }}\n");
      expect(build).toContain("load: true\n");
      expect(build).not.toContain("push: true");
    }
    const smoke = all.findIndex((s) =>
      /^ +run: sh \.github\/scripts\/smoke-images\.sh aethera-next:ci aethera-runner:ci mongo:7@sha256:[0-9a-f]{64}$/m.test(s),
    );
    expect(smoke).toBeGreaterThan(all.indexOf(builds[1]));
  });

  it("lint, test and build the panel, side by side", () => {
    const all = jobs(read(".github/workflows/ci.yml"));
    expect(all.lint).toContain("run: npm run lint");
    expect(all.ci).toContain("run: npm test");
    expect(all.build).toContain("run: npm run build:host");
    expect(all.build).toContain("run: npm run build\n");
  });
});

// The CloudNet runner is one executable, not an image: built with the Node
// that Dockerfile.runner pins (one Node pin for both runners), on a machine
// of each architecture, and run on the oldest systems the install takes.
describe("the CloudNet runner", () => {
  const ci = read(".github/workflows/ci.yml");
  const all = jobs(ci);
  const job = all["cloudnet-runner"] ?? "";
  const ordered = steps(job);
  const at = (pattern: RegExp) => ordered.findIndex((s) => pattern.test(s));

  it("is built on each machine the images are built on, one architecture each", () => {
    expect(job).not.toBe("");
    const machines = (text: string) => [...text.matchAll(/^\s+machine: (\S+)$/gm)].map((m) => m[1]).sort();
    expect(machines(job)).toEqual(machines(all.images ?? ""));
    const legs = [...job.matchAll(/- arch: (\S+)\n\s+machine: (\S+)\n/g)].map((m) => [m[1], m[2]]);
    expect(legs).toEqual([
      ["amd64", "ubuntu-latest"],
      ["arm64", "ubuntu-24.04-arm"],
    ]);
    expect(job).toContain("runs-on: ${{ matrix.machine }}\n");
  });

  it("bundles it after npm ci, then makes the single executable with --build-sea inside the Node image of Dockerfile.runner", () => {
    const install = at(/^ +run: npm ci$/m);
    const bundle = at(/^ +run: npm run build:cloudnet-runner -- --out dist\/cloudnet$/m);
    const sea = at(/--build-sea/);
    expect(install).toBeGreaterThanOrEqual(0);
    expect(bundle).toBeGreaterThan(install);
    expect(sea).toBeGreaterThan(bundle);
    expect(ordered[sea]).toContain(`NODE_IMAGE=$(sed -n 's/^FROM \\(node:[^ ]*\\).*/\\1/p' Dockerfile.runner | head -1)`);
    expect(ordered[sea]).toContain('docker run --rm -v "$PWD:/w" -w /w "$NODE_IMAGE" node --build-sea dist/cloudnet/sea-config.json');
    // What that sed finds: the runner image's own Node, pinned by its digest.
    const pinned = read("Dockerfile.runner")
      .split("\n")
      .map((line) => /^FROM (node:[^ ]*).*/.exec(line)?.[1])
      .find(Boolean);
    expect(pinned).toMatch(/^node:26[^@]*@sha256:[0-9a-f]{64}$/);
  });

  it("runs it on Debian 12 and Ubuntu 22.04: it names its role, and refuses to run unenrolled", () => {
    const smoke = at(/aethera-runner run 2>&1/);
    expect(smoke).toBeGreaterThan(at(/--build-sea/));
    expect(ordered[smoke]).toMatch(/for img in debian:12@sha256:[0-9a-f]{64} ubuntu:22\.04@sha256:[0-9a-f]{64}; do/);
    expect(ordered[smoke]).toContain(
      `docker run --rm -v "$PWD/dist/cloudnet:/x:ro" "$img" sh -ec 'apt-get update -qq && apt-get install -y -qq libatomic1 >/dev/null; ` +
        `/x/aethera-runner version | grep -q "\\"role\\":\\"cloudnet\\""; if out=$(/x/aethera-runner run 2>&1); then exit 1; fi; ` +
        `echo "$out" | grep -q "not enrolled"'`,
    );
  });

  it("runs it in images pinned by digest, and lets no container write the executable it then keeps", () => {
    for (const image of job.match(/\b(debian|ubuntu):[\w.]+(@sha256:[0-9a-f]{64})?/g) ?? []) {
      expect(image, image).toMatch(/@sha256:[0-9a-f]{64}$/);
    }
    // Every mount of dist/cloudnet but the build's own is read-only.
    const mounts = job.match(/-v "\$PWD[^"]*:[^"]*"/g) ?? [];
    expect(mounts).toEqual(['-v "$PWD:/w"', '-v "$PWD/dist/cloudnet:/x:ro"']);
  });

  it("keeps the executable of each architecture as an artifact", () => {
    const upload = at(/uses: actions\/upload-artifact@[0-9a-f]{40} /);
    expect(upload).toBeGreaterThan(at(/aethera-runner run 2>&1/));
    expect(ordered[upload]).toContain("name: aethera-runner-cloudnet-linux-${{ matrix.arch }}\n");
    expect(ordered[upload]).toMatch(/path: dist\/cloudnet\/aethera-runner$/m);
  });

  it("must pass before the edge image is pushed", () => {
    expect(all.image).toMatch(/needs: \[[^\]]*\bcloudnet-runner\b[^\]]*\]/);
  });
});

/** The jobs of a workflow, each as its text. */
function jobs(workflow: string): Record<string, string> {
  const body = workflow.split(/\njobs:\n/)[1] ?? "";
  const parts = body.split(/^ {2}(\w[\w-]*):\n/m).slice(1);
  const found: Record<string, string> = {};
  for (let i = 0; i < parts.length; i += 2) found[parts[i]] = parts[i + 1];
  return found;
}

describe.each([
  [".github/workflows/ci.yml", ["image"]],
  [".github/workflows/release.yml", ["runner-image", "panel-image", "release"]],
])("the token of %s", (file, writers) => {
  const workflow = read(file);

  it("may only read the repository unless a job says otherwise", () => {
    const top = workflow.split(/\njobs:\n/)[0];
    expect(top).toMatch(/\npermissions:\n {2}contents: read\n/);
    expect(top).not.toMatch(/: write/);
  });

  it("may write packages only in the jobs that push images", () => {
    const all = jobs(workflow);
    expect(Object.keys(all).length).toBeGreaterThan(0);
    const writing = Object.entries(all)
      .filter(([, text]) => /\n {4}permissions:\n(?: {6}.*\n)*? {6}packages: write\n/.test(text))
      .map(([name]) => name);
    expect(writing).toEqual(writers);
  });
});

describe("the edge image", () => {
  it("is pushed only from master and experimental", () => {
    const image = jobs(read(".github/workflows/ci.yml")).image;
    expect(image).toContain(
      "if: github.event_name == 'push' && (github.ref == 'refs/heads/master' || github.ref == 'refs/heads/experimental')",
    );
  });
});

// A build of master or experimental reports a pre-release of its own
// (.github/scripts/version.mjs), below the release it leads to: a runner of a
// release never takes it for the same version or a newer one. A release
// reports package.json's version, which its tag must name.

// Whole lines: a step's text (steps()) ends without its last line break.
const EDGE_VERSION_STEP = /^ +run: node \.github\/scripts\/version\.mjs edge >> "\$GITHUB_OUTPUT"$/m;
const EDGE_VERSION_ARG = /^ +AETHERA_RUNTIME_VERSION=\$\{\{ steps\.edge\.outputs\.version \}\}$/m;
const CHECK_TAG_STEP = /^ +run: node \.github\/scripts\/version\.mjs check-tag$/m;
const isRunnerBuild = (s: string) => s.includes("uses: docker/build-push-action") && s.includes("file: Dockerfile.runner");
const isPanelBuild = (s: string) => s.includes("uses: docker/build-push-action") && !s.includes("file: ");

describe("an edge build", () => {
  const all = steps(jobs(read(".github/workflows/ci.yml")).image ?? "");
  const edge = all.findIndex((s) => s.includes("id: edge\n"));
  const runner = all.findIndex(isRunnerBuild);

  it("names its version before it builds the runner", () => {
    expect(edge).toBeGreaterThanOrEqual(0);
    expect(all[edge]).toMatch(EDGE_VERSION_STEP);
    expect(runner).toBeGreaterThan(edge);
  });

  it("builds the runner with that version", () => {
    expect(all[runner]).toContain("push: true\n");
    expect(all[runner]).toMatch(EDGE_VERSION_ARG);
  });

  it("leaves the panel's own version to package.json (its Dockerfile takes no version)", () => {
    const panel = all.findIndex(isPanelBuild);
    expect(panel).toBeGreaterThan(runner);
    expect(all[panel]).not.toContain("AETHERA_RUNTIME_VERSION");
    expect(read("Dockerfile")).not.toMatch(/\nARG AETHERA_RUNTIME_VERSION/);
  });
});

describe("a release", () => {
  const all = steps(read(".github/workflows/release.yml"));
  const check = all.findIndex((s) => CHECK_TAG_STEP.test(s));

  it("first checks that its tag is package.json's version, right after the checkout", () => {
    expect(check).toBeGreaterThanOrEqual(0);
    expect(all[check - 1]).toMatch(/uses: actions\/checkout@/);
    // Nothing is set up, logged in, built or published before it.
    expect(all.slice(0, check).every((s) => /uses: actions\/checkout@/.test(s))).toBe(true);
    expect(all.findIndex(isRunnerBuild)).toBeGreaterThan(check);
    expect(all.findIndex(isPanelBuild)).toBeGreaterThan(check);
  });

  it("builds both images with package.json's version, not an edge one", () => {
    expect(all.some((s) => s.includes("version.mjs edge"))).toBe(false);
    for (const build of all.filter((s) => isRunnerBuild(s) || isPanelBuild(s))) {
      expect(build).not.toContain("AETHERA_RUNTIME_VERSION");
    }
  });
});

// The panel is built (npm ci, next build) on a machine of each architecture:
// Node 26 does not run in QEMU ("Illegal instruction"), and 1.4.0's first
// release run ended there. Its tags come last, on one index of both.
describe("the images of a release", () => {
  const release = read(".github/workflows/release.yml");
  const all = jobs(release);
  const runner = all["runner-image"] ?? "";
  const panel = all["panel-image"] ?? "";
  const last = all.release ?? "";

  it("are built without emulation: nothing sets QEMU up", () => {
    expect(release).not.toMatch(/uses: docker\/setup-qemu-action/);
  });

  it("the panel on a machine of each architecture, as the pull requests build it", () => {
    const ci = jobs(read(".github/workflows/ci.yml")).images ?? "";
    const legs = [...panel.matchAll(/- arch: (\S+)\n\s+machine: (\S+)\n/g)].map((m) => [`linux/${m[1]}`, m[2]]);
    expect(legs.length).toBe(2);
    expect(legs).toEqual([...ci.matchAll(/- platform: (\S+)\n\s+machine: (\S+)\n/g)].map((m) => [m[1], m[2]]));
    expect(panel).toContain("runs-on: ${{ matrix.machine }}\n");
  });

  it("the runner on one machine for both: its image runs nothing while it is built for another", () => {
    expect(runner).toContain("platforms: linux/amd64,linux/arm64\n");
    const [, build, final] = read("Dockerfile.runner").split(/^FROM /m);
    expect(build).toMatch(/^--platform=\$BUILDPLATFORM /);
    expect(final).not.toMatch(/^RUN /m);
  });

  it("each begin with the check of the tag, after the signature", () => {
    expect(runner).toMatch(/(^|\n) {4}needs: \[cloudnet-sign\]\n/);
    expect(panel).toMatch(/(^|\n) {4}needs: \[cloudnet-sign, runner-image\]\n/);
    for (const job of [runner, panel, last]) {
      const ordered = steps(job).filter((s) => s.trim() !== "");
      expect(ordered[0]).toMatch(/uses: actions\/checkout@[0-9a-f]{40} /);
      expect(ordered[1]).toMatch(CHECK_TAG_STEP);
    }
  });

  it("the panel gets its tags once both architectures are pushed, right before the release", () => {
    const push = steps(panel).find(isPanelBuild) ?? "";
    expect(push).toContain("outputs: type=image,name=ghcr.io/jaameypr/aethera-next,push-by-digest=true,name-canonical=true,push=true\n");
    expect(push).not.toMatch(/^\s+tags:/m);
    expect(panel).toContain("name: aethera-next-digest-${{ matrix.arch }}\n");

    const ordered = steps(last);
    const fetched = ordered.findIndex((s) => s.includes("pattern: aethera-next-digest-*\n") && s.includes("merge-multiple: true\n"));
    const tagged = ordered.findIndex((s) => s.includes("docker buildx imagetools create"));
    const publish = ordered.findIndex((s) => s.includes("uses: softprops/action-gh-release@"));
    expect(fetched).toBeGreaterThan(0);
    expect(tagged).toBeGreaterThan(fetched);
    expect(publish).toBeGreaterThan(tagged);
    for (const arch of ["amd64", "arm64"]) expect(ordered[tagged]).toContain(`"$IMAGE@$(cat dist/digests/${arch})"`);
    expect(last).not.toContain("uses: docker/build-push-action");
  });
});

// A release publishes the CloudNet runner of its version: built as in a pull
// request, on a machine of each architecture; a manifest of both SHA-256s,
// signed with the release key (the secret RUNNER_RELEASE_KEY, in one step
// only) and checked at once against the key the panel embeds; and the panel
// image pinned to that version and those hashes.
describe("a release of the CloudNet runner", () => {
  const release = read(".github/workflows/release.yml");
  const all = jobs(release);
  const build = all["cloudnet-runner"] ?? "";
  const signJob = all["cloudnet-sign"] ?? "";
  const ciBuild = jobs(read(".github/workflows/ci.yml"))["cloudnet-runner"] ?? "";

  it("builds it in a job of its own, on the machines of the pull requests' build, with the tag's version", () => {
    expect(build).not.toBe("");
    const legs = (text: string) => [...text.matchAll(/- arch: (\S+)\n\s+machine: (\S+)\n/g)].map((m) => [m[1], m[2]]);
    expect(legs(build)).toEqual(legs(ciBuild));
    expect(build).toContain("runs-on: ${{ matrix.machine }}\n");
    const ordered = steps(build);
    expect(ordered[0]).toMatch(/uses: actions\/checkout@[0-9a-f]{40} /);
    expect(ordered[1]).toMatch(CHECK_TAG_STEP);
    const bundle = ordered.findIndex((s) => /^ +run: npm run build:cloudnet-runner -- --out dist\/cloudnet --version "\$\{GITHUB_REF_NAME#v\}"$/m.test(s));
    const sea = ordered.findIndex((s) => s.includes('docker run --rm -v "$PWD:/w" -w /w "$NODE_IMAGE" node --build-sea dist/cloudnet/sea-config.json'));
    const smoke = ordered.findIndex((s) => s.includes("aethera-runner run 2>&1"));
    const upload = ordered.findIndex((s) => /uses: actions\/upload-artifact@[0-9a-f]{40} /.test(s));
    expect(bundle).toBeGreaterThan(1);
    expect(sea).toBeGreaterThan(bundle);
    expect(smoke).toBeGreaterThan(sea);
    expect(upload).toBeGreaterThan(smoke);
    // The release's runner reports the tag's version.
    expect(ordered[smoke]).toContain('docker run --rm -e "V=${GITHUB_REF_NAME#v}" -v "$PWD/dist/cloudnet:/x:ro" "$img" sh -ec');
    expect(ordered[smoke]).toContain('/x/aethera-runner version | grep -q "\\"version\\":\\"$V\\""');
    expect(ordered[smoke]).toMatch(/for img in debian:12@sha256:[0-9a-f]{64} ubuntu:22\.04@sha256:[0-9a-f]{64}; do/);
    expect(ordered[upload]).toContain("name: aethera-runner-cloudnet-linux-${{ matrix.arch }}\n");
    expect(ordered[upload]).toMatch(/path: dist\/cloudnet\/aethera-runner$/m);
  });

  it("signs a manifest of both executables, once they are built, and checks the signature with the panel's key at once", () => {
    expect(signJob).toMatch(/(^|\n) {4}needs: \[?cloudnet-runner\]?\n/);
    expect(signJob).toContain("runs-on: ubuntu-latest\n");
    // Blank lines between steps make empty pieces: the order is of the steps.
    const ordered = steps(signJob).filter((s) => s.trim() !== "");
    expect(ordered[0]).toMatch(/uses: actions\/checkout@[0-9a-f]{40} /);
    expect(ordered[1]).toMatch(CHECK_TAG_STEP);
    for (const arch of ["amd64", "arm64"]) {
      expect(ordered.some((s) => /uses: actions\/download-artifact@[0-9a-f]{40} /.test(s) && s.includes(`name: aethera-runner-cloudnet-linux-${arch}\n`))).toBe(true);
    }
    const manifest = ordered.findIndex((s) => s.includes("sha256sum") && s.includes("aethera-runner-cloudnet 1"));
    const signing = ordered.findIndex((s) => s.includes("openssl pkeyutl -sign"));
    const check = ordered.findIndex((s) => s.includes("openssl pkeyutl -verify"));
    expect(manifest).toBeGreaterThan(1);
    expect(signing).toBeGreaterThan(manifest);
    expect(check).toBeGreaterThan(signing);
    // The key comes from the secret, never empty, and through no file.
    const signLines = ordered[signing].split("\n").map((l) => l.trim());
    const empty = signLines.indexOf('test -n "$RUNNER_RELEASE_KEY" || exit 1');
    const signLine = signLines.indexOf(
      `openssl pkeyutl -sign -inkey <(printf '%s' "$RUNNER_RELEASE_KEY") -rawin -in dist/release/aethera-runner-cloudnet.manifest -out dist/release/aethera-runner-cloudnet.manifest.sig`,
    );
    expect(empty).toBeGreaterThanOrEqual(0);
    expect(signLine).toBeGreaterThan(empty);
    expect(ordered[signing]).toContain("shell: bash\n");
    // The check reads the key out of release.ts, which the panel embeds.
    expect(ordered[check]).toMatch(/node -e '.*src\/host\/protocol\/release\.ts.*' > release\.pub\.pem/);
    expect(ordered[check]).toContain(
      "openssl pkeyutl -verify -pubin -inkey release.pub.pem -rawin -in dist/release/aethera-runner-cloudnet.manifest -sigfile dist/release/aethera-runner-cloudnet.manifest.sig",
    );
    // What the panel image is pinned to: "<version> <sha256 amd64> <sha256 arm64>".
    expect(signJob).toMatch(/\n {4}outputs:\n {6}pin: \$\{\{ steps\.manifest\.outputs\.pin \}\}\n/);
    expect(ordered[manifest]).toContain("id: manifest\n");
    expect(ordered[manifest]).toContain('echo "pin=$version $amd64 $arm64" >> "$GITHUB_OUTPUT"');
  });

  it("hands the release key to the signing step alone", () => {
    const uses = release.split("\n").filter((line) => line.includes("RUNNER_RELEASE_KEY"));
    expect(uses.filter((line) => line.includes("secrets."))).toEqual(["          RUNNER_RELEASE_KEY: ${{ secrets.RUNNER_RELEASE_KEY }}"]);
    const holders = steps(release).filter((s) => s.includes("secrets.RUNNER_RELEASE_KEY"));
    expect(holders.length).toBe(1);
    expect(holders[0]).toContain("openssl pkeyutl -sign");
    expect(signJob).not.toMatch(/\n {4}permissions:\n(?: {6}.*\n)*? {6}\w+: write\n/);
  });

  it("signs in the release environment, whose reviewers and secret the owner keeps", () => {
    expect(signJob).toMatch(/(^|\n) {4}environment: release\n/);
    // The only job in it.
    expect(release.split("\n").filter((line) => /^\s+environment:/.test(line))).toEqual(["    environment: release"]);
  });

  it("never traces a command of the signing job, which would print the key", () => {
    const signing = steps(signJob).find((s) => s.includes("openssl pkeyutl -sign")) ?? "";
    expect(signing).not.toBe("");
    for (const text of [signJob, signing]) {
      expect(text).not.toMatch(/(^|[\s;])set\s+(-[A-Za-z]*x|-o\s+xtrace)/m);
      expect(text).not.toMatch(/(^|\s)-[A-Za-z]*x[A-Za-z]*(\s|$)/m);
      expect(text).not.toMatch(/xtrace|bash\s+-\w*x/);
    }
    expect(signing).toMatch(/^ +shell: bash$/m);
  });

  /** The script of a step's `run: |`, as the runner writes it to a file. */
  function runBlock(step: string): string {
    const lines = step.split("\n");
    const start = lines.findIndex((l) => /^ +run: \|$/.test(l));
    expect(start).toBeGreaterThan(0);
    const body = lines.slice(start + 1);
    const indent = /^ */.exec(body[0])![0].length;
    return `${body.map((l) => l.slice(indent)).join("\n")}\n`;
  }

  // Bash and OpenSSL 3, as on GitHub's ubuntu-latest: the CI's test job runs it.
  const tools = process.platform === "linux" && ["bash", "openssl"].every((t) => spawnSync("sh", ["-c", `command -v ${t}`]).status === 0);
  it.skipIf(!tools)("signs and checks with the steps' own shell: a throwaway key's signature passes the check, another key's does not", () => {
    const ordered = steps(signJob).filter((s) => s.trim() !== "");
    const sign = runBlock(ordered.find((s) => s.includes("openssl pkeyutl -sign"))!);
    const check = runBlock(ordered.find((s) => s.includes("openssl pkeyutl -verify"))!);
    const work = mkdtempSync(path.join(os.tmpdir(), "aethera-release-sign-"));
    try {
      const keys = generateKeyPairSync("ed25519");
      const secret = keys.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
      const pub = keys.publicKey.export({ type: "spki", format: "pem" }).toString();
      mkdirSync(path.join(work, "dist/release"), { recursive: true });
      mkdirSync(path.join(work, "src/host/protocol"), { recursive: true });
      writeFileSync(path.join(work, "dist/release/aethera-runner-cloudnet.manifest"), manifestText("1.4.0", { amd64: "a".repeat(64), arm64: "b".repeat(64) }));
      writeFileSync(path.join(work, "sign.sh"), sign);
      writeFileSync(path.join(work, "check.sh"), check);
      // As GitHub runs `shell: bash` and a step without one.
      const bash = (script: string, env: Record<string, string>) =>
        spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", script], {
          cwd: work,
          env: { PATH: process.env.PATH, ...env } as unknown as NodeJS.ProcessEnv,
          encoding: "utf-8",
        });
      // release.ts with the throwaway key: the check reads it from there.
      writeFileSync(path.join(work, "src/host/protocol/release.ts"), `export const RELEASE_PUBLIC_KEY_PEM = \`${pub}\`;\n`);
      // The secret as it may be stored: the PEM with or without its last line break.
      for (const stored of [secret, secret.replace(/\n$/, "")]) {
        rmSync(path.join(work, "dist/release/aethera-runner-cloudnet.manifest.sig"), { force: true });
        const signed = bash("sign.sh", { RUNNER_RELEASE_KEY: stored });
        expect(signed.status, `${signed.stdout}${signed.stderr}`).toBe(0);
        // The key is never printed.
        expect(`${signed.stdout}${signed.stderr}`).not.toContain("PRIVATE KEY");
        const good = bash("check.sh", {});
        expect(good.status, `${good.stdout}${good.stderr}`).toBe(0);
      }
      const other = generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" }).toString();
      writeFileSync(path.join(work, "src/host/protocol/release.ts"), `export const RELEASE_PUBLIC_KEY_PEM = \`${other}\`;\n`);
      expect(bash("check.sh", {}).status).not.toBe(0);
      // No key, no signature.
      expect(bash("sign.sh", { RUNNER_RELEASE_KEY: "" }).status).not.toBe(0);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

  it("publishes the panel only after the signature, with the image pinned to that runner, and both executables, the manifest and its signature as assets", () => {
    const job = all.release ?? "";
    expect(job).toMatch(/(^|\n) {4}needs: \[runner-image, panel-image\]\n/);
    const ordered = steps(job);
    const panel = steps(all["panel-image"] ?? "").find(isPanelBuild);
    expect(panel).toContain("AETHERA_CLOUDNET_RUNNER=${{ needs.cloudnet-sign.outputs.pin }}");
    const download = ordered.findIndex((s) => /uses: actions\/download-artifact@[0-9a-f]{40} /.test(s));
    const publish = ordered.findIndex((s) => s.includes("uses: softprops/action-gh-release@"));
    expect(download).toBeGreaterThan(1);
    expect(publish).toBeGreaterThan(download);
    // Fetched before the panel has a tag: a missing asset fails the release
    // before anyone can pull a panel pinned to it.
    const tagged = ordered.findIndex((s) => s.includes("docker buildx imagetools create"));
    expect(tagged).toBeGreaterThan(0);
    expect(download).toBeLessThan(tagged);
    // A release that misses one of them is not published at all.
    expect(ordered[publish]).toContain("fail_on_unmatched_files: true\n");
    const files = ordered[publish].split("\n").map((l) => l.trim());
    for (const asset of [
      "dist/release/aethera-runner-cloudnet-linux-amd64",
      "dist/release/aethera-runner-cloudnet-linux-arm64",
      "dist/release/aethera-runner-cloudnet.manifest",
      "dist/release/aethera-runner-cloudnet.manifest.sig",
    ]) {
      expect(files, asset).toContain(asset);
    }
  });

  it("keeps the fetched executables out of both images: their folder is not in the build context", () => {
    // `COPY . .` would take them, and Next's trace of the project folder would
    // put them (about 300 MB) into the panel's image.
    const fetched = steps(read(".github/workflows/release.yml"))
      .filter((s) => s.includes("uses: actions/download-artifact"))
      .map((s) => /\n\s+path: (\S+)(?=\n|$)/.exec(s)?.[1] ?? "(the project folder)");
    expect(fetched).toContain("dist/release");
    for (const at of fetched) expect(at).toMatch(/^dist\//);
    const ignored = read(".dockerignore").split("\n");
    expect(ignored).toContain("dist");
    expect(ignored.filter((line) => line.startsWith("!") && line.includes("dist"))).toEqual([]);
    // Neither image takes anything of it from the context: what they need of
    // dist, their own build stage makes.
    for (const file of ["Dockerfile", "Dockerfile.runner"]) {
      const copies = read(file).split("\n").filter((line) => /^(COPY|ADD) /.test(line) && !line.includes("--from="));
      expect(copies.length, file).toBeGreaterThan(0);
      for (const line of copies) expect(line, file).not.toMatch(/\bdist\b/);
    }
  });

  it("pins the panel image: it takes the pin as a build argument and keeps it in its environment", () => {
    const dockerfile = read("Dockerfile");
    const final = dockerfile.slice(dockerfile.lastIndexOf("\nFROM "));
    expect(final).toMatch(/\nARG AETHERA_CLOUDNET_RUNNER=\n/);
    expect(final).toMatch(/\nENV AETHERA_CLOUDNET_RUNNER=\$\{AETHERA_CLOUDNET_RUNNER\}\n/);
  });
});
