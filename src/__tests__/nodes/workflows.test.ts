import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";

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

describe.each([
  ["the release", ".github/workflows/release.yml", "linux/amd64,linux/arm64"],
  ["the edge image", ".github/workflows/ci.yml", "linux/amd64"],
])("%s workflow", (_name, file, platforms) => {
  const all = steps(read(file));
  const pushes = (s: string) => s.includes("uses: docker/build-push-action") && s.includes("push: true");
  const runner = all.findIndex((s) => pushes(s) && s.includes("file: Dockerfile.runner"));
  const panel = all.findIndex((s) => pushes(s) && !s.includes("file: "));

  it("builds and pushes the runner image, for the panel's platforms", () => {
    expect(runner).toBeGreaterThanOrEqual(0);
    expect(all[runner]).toContain("id: runner\n");
    expect(all[runner]).toContain(`platforms: ${platforms}\n`);
  });

  it("builds the panel after it, with the runner image pinned by that digest", () => {
    expect(panel).toBeGreaterThan(runner);
    expect(all[panel]).toContain(`platforms: ${platforms}\n`);
    expect(all[panel]).toContain(DIGEST_ARG);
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
  [".github/workflows/release.yml", ["release"]],
])("the token of %s", (file, writers) => {
  const workflow = read(file);

  it("may only read the repository unless a job says otherwise", () => {
    const top = workflow.split(/\njobs:\n/)[0];
    expect(top).toMatch(/\npermissions:\n {2}contents: read\n/);
    expect(top).not.toMatch(/: write/);
  });

  it("may write packages only in the job that pushes images", () => {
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
