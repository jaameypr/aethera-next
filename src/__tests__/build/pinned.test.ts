import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

// What the images and the workflows are built from is pinned: a base image by
// its digest, an action by its commit. A tag can be moved to other content by
// whoever controls it; a digest or a commit cannot. The tag stays beside the
// pin (`node:26-slim@sha256:…`, `uses: owner/action@<sha> # v4.4.0`) so a
// person sees what it stands for and knows what to update it to.

const read = (file: string) => readFileSync(file, "utf-8").replace(/\r\n/g, "\n");

const DIGEST = /@sha256:[0-9a-f]{64}$/;
/** registry/name:tag@sha256:<64 hex>: the tag for people, the digest for Docker. */
const PINNED_IMAGE = /^[a-z0-9][a-z0-9._/-]*(?::\d+)?(?:\/[a-z0-9._-]+)*:[\w.-]+@sha256:[0-9a-f]{64}$/;
/** owner/repo[/path]@<40 hex> */
const PINNED_ACTION = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_./-]+)?@[0-9a-f]{40}$/;

/** The Dockerfiles the images are built from: every Dockerfile at the top of the repository. */
const DOCKERFILES = readdirSync(".").filter((f) => /^Dockerfile(?:\.[\w-]+)?$/.test(f));
const WORKFLOWS = readdirSync(".github/workflows")
  .filter((f) => /\.ya?ml$/.test(f))
  .map((f) => path.posix.join(".github/workflows", f));

interface Reference {
  line: number;
  ref: string;
}

/**
 * What a Dockerfile pulls: the image of each FROM and of each COPY --from that
 * does not name an earlier stage. `scratch` is no image.
 */
function pulledImages(dockerfile: string): Reference[] {
  const stages = new Set<string>(["scratch"]);
  const found: Reference[] = [];
  dockerfile.split("\n").forEach((text, i) => {
    const from = /^\s*FROM\s+(?:--\S+\s+)*(\S+)(?:\s+AS\s+(\S+))?\s*$/i.exec(text);
    if (from) {
      if (!stages.has(from[1].toLowerCase())) found.push({ line: i + 1, ref: from[1] });
      if (from[2]) stages.add(from[2].toLowerCase());
      return;
    }
    const copy = /^\s*COPY\s+.*--from=(\S+)/i.exec(text);
    if (copy && !stages.has(copy[1].toLowerCase()) && !/^\d+$/.test(copy[1])) {
      found.push({ line: i + 1, ref: copy[1] });
    }
  });
  return found;
}

/** Every `uses:` of a workflow, with the comment behind it. */
function uses(workflow: string): (Reference & { comment: string })[] {
  const found: (Reference & { comment: string })[] = [];
  workflow.split("\n").forEach((text, i) => {
    const m = /^\s*(?:-\s+)?uses:\s*(["']?)([^\s"'#]+)\1\s*(?:#\s*(.*))?$/.exec(text);
    if (m) found.push({ line: i + 1, ref: m[2], comment: (m[3] ?? "").trim() });
  });
  return found;
}

/** Every `image:` of a workflow (job containers, services). */
function workflowImages(workflow: string): Reference[] {
  const found: Reference[] = [];
  workflow.split("\n").forEach((text, i) => {
    const m = /^\s*(?:-\s+)?image:\s*(["']?)([^\s"'#]+)\1/.exec(text);
    if (m) found.push({ line: i + 1, ref: m[2] });
  });
  return found;
}

describe("the Dockerfiles", () => {
  it("are found", () => {
    expect(DOCKERFILES).toEqual(expect.arrayContaining(["Dockerfile", "Dockerfile.runner"]));
  });

  it.each(DOCKERFILES)("%s pulls every image by its digest, beside its tag", (file) => {
    const images = pulledImages(read(file));
    expect(images.length).toBeGreaterThan(0);
    const unpinned = images.filter(({ ref }) => !PINNED_IMAGE.test(ref)).map(({ line, ref }) => `${file}:${line} ${ref}`);
    expect(unpinned).toEqual([]);
  });
});

describe("the nodes test harness", () => {
  // Only local opt-in tests run it, but they run it with root in Docker
  // (privileged Docker in Docker, and the machines that boot systemd with the
  // host's cgroups): what they pull is pinned as an image is.
  const HARNESS = [
    "src/__tests__/nodes/harness/harness.ts",
    "src/__tests__/nodes/harness/vm.ts",
    "src/__tests__/nodes/firewall.docker.test.ts",
    "src/__tests__/nodes/install-distros.docker.test.ts",
    "src/__tests__/nodes/harness/live-network.ts",
    "src/__tests__/nodes/harness/panel-host.ts",
    "src/__tests__/nodes/cloudnet.docker.test.ts",
    "src/__tests__/nodes/cloudnet-cluster.docker.test.ts",
    "src/__tests__/nodes/cloudnet-update.docker.test.ts",
    "src/__tests__/nodes/local-node.docker.test.ts",
  ];
  /** Every Docker in Docker, registry, Debian or Ubuntu image a file names in a string. */
  const harnessImages = (text: string) =>
    [...text.matchAll(/["'`]((?:docker|registry|debian|ubuntu):[\w.-]+(?:@sha256:[0-9a-f]*)?)["'`]/g)].map((m) => m[1]);

  it("names its images", () => {
    expect(HARNESS.flatMap((file) => harnessImages(read(file)))).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^docker:/),
        expect.stringMatching(/^registry:/),
        expect.stringMatching(/^debian:/),
        expect.stringMatching(/^ubuntu:/),
      ]),
    );
  });

  it.each(HARNESS)("%s names each image it runs by digest, beside its tag", (file) => {
    expect(harnessImages(read(file)).filter((ref) => !PINNED_IMAGE.test(ref))).toEqual([]);
  });
});

describe("the Node version", () => {
  // One Node release line for all: the images, the jobs that test and build
  // them, the bundles built for the images, and the types the code is checked
  // against. A base image moved on its own (as an update request of Dependabot
  // does) would leave the tests on another Node than the images run.
  const nodeImages = DOCKERFILES.flatMap((file) =>
    pulledImages(read(file))
      .map(({ ref }) => ref)
      .filter((ref) => /^node:/.test(ref)),
  );
  const major = /^node:(\d+)-/.exec(nodeImages[0] ?? "")?.[1];

  it("is one image, by one digest, in every Dockerfile", () => {
    expect(nodeImages.length).toBeGreaterThan(0);
    expect(new Set(nodeImages).size).toBe(1);
    expect(major).toMatch(/^\d+$/);
  });

  it("is the one the workflows set up", () => {
    const versions = WORKFLOWS.flatMap((file) =>
      [...read(file).matchAll(/^\s+node-version:\s*["']?([^"'\s#]+)/gm)].map((m) => `${file}: ${m[1]}`),
    );
    expect(versions.length).toBeGreaterThan(0);
    expect(versions.filter((v) => !v.endsWith(`: ${major}`))).toEqual([]);
  });

  it("is the one the bundles of the images are built for", () => {
    const targets = [...read("scripts/build-runtime.mjs").matchAll(/\btarget:\s*["']([^"']+)["']/g)].map((m) => m[1]);
    expect(targets).toEqual([`node${major}`]);
  });

  it("is the one the code is type-checked against", () => {
    const pkg = JSON.parse(read("package.json")) as { devDependencies?: Record<string, string> };
    expect(pkg.devDependencies?.["@types/node"]).toBe(`^${major}`);
  });
});

describe("the check of a Dockerfile", () => {
  const sha = "a".repeat(64);

  it("lets a stage name and a pinned image pass", () => {
    const text = [
      `FROM --platform=$BUILDPLATFORM node:20-slim@sha256:${sha} AS build`,
      "COPY --from=build /a /b",
      `FROM node:20-slim@sha256:${sha}`,
    ].join("\n");
    expect(pulledImages(text).every(({ ref }) => PINNED_IMAGE.test(ref))).toBe(true);
  });

  it.each([
    ["a tag alone", "FROM node:20-slim"],
    ["a tag alone, after a flag", "FROM --platform=$BUILDPLATFORM node:20-slim AS build"],
    ["a digest without its tag", `FROM node@sha256:${sha}`],
    ["a short digest", "FROM node:20-slim@sha256:abc"],
    ["an image named by a variable", "FROM ${NODE_IMAGE}"],
    ["an image copied from", "FROM scratch\nCOPY --from=alpine:3 /bin/sh /sh"],
  ])("refuses %s", (_name, text) => {
    const images = pulledImages(text);
    expect(images.length).toBeGreaterThan(0);
    expect(images.some(({ ref }) => !PINNED_IMAGE.test(ref))).toBe(true);
  });
});

describe.each(WORKFLOWS)("the workflow %s", (file) => {
  const workflow = read(file);

  it("uses every action by its commit, with the version it stands for behind it", () => {
    const all = uses(workflow);
    expect(all.length).toBeGreaterThan(0);
    const unpinned = all
      .filter(({ ref }) => !ref.startsWith("./"))
      .filter(({ ref, comment }) =>
        ref.startsWith("docker://") ? !DIGEST.test(ref) : !PINNED_ACTION.test(ref) || !/^v\d+(?:\.\d+){2}$/.test(comment),
      )
      .map(({ line, ref, comment }) => `${file}:${line} ${ref} ${comment}`.trim());
    expect(unpinned).toEqual([]);
  });

  it("runs every container image by its digest", () => {
    const unpinned = workflowImages(workflow)
      .filter(({ ref }) => !PINNED_IMAGE.test(ref))
      .map(({ line, ref }) => `${file}:${line} ${ref}`);
    expect(unpinned).toEqual([]);
  });
});

describe("the pins", () => {
  // A pin does not move by itself: Dependabot asks for each newer one.
  interface Update {
    ecosystem: string;
    directory?: string;
    interval?: string;
  }

  function updates(config: string): Update[] {
    return config
      .split(/\n\s*-\s+package-ecosystem:\s*/)
      .slice(1)
      .map((entry) => ({
        ecosystem: entry.split("\n")[0].trim().replace(/^["']|["']$/g, ""),
        directory: /\n\s+directory:\s*["']?([^"'\s]+)/.exec(entry)?.[1],
        interval: /\n\s+interval:\s*["']?(\w+)/.exec(entry)?.[1],
      }));
  }

  it("get an update request every week, for the base image of both Dockerfiles and for the actions", () => {
    const config = read(".github/dependabot.yml");
    expect(config).toMatch(/^version: 2$/m);
    // Both Dockerfiles are at the top of the repository (see DOCKERFILES).
    expect(updates(config)).toEqual(
      expect.arrayContaining([
        { ecosystem: "docker", directory: "/", interval: "weekly" },
        { ecosystem: "github-actions", directory: "/", interval: "weekly" },
      ]),
    );
  });

  it("are not looked for in Dependabot's settings, which are no workflow", () => {
    expect(WORKFLOWS).not.toContain(".github/dependabot.yml");
  });
});

describe("the check of a workflow", () => {
  const sha = "0123456789abcdef0123456789abcdef01234567";
  const pinned = (text: string) =>
    uses(text).every(({ ref, comment }) => ref.startsWith("./") || (PINNED_ACTION.test(ref) && /^v\d+(?:\.\d+){2}$/.test(comment)));

  it("lets a commit with its version, and a local action, pass", () => {
    expect(pinned(`      - uses: actions/checkout@${sha} # v4.4.0\n        uses: ./.github/actions/x`)).toBe(true);
  });

  it.each([
    ["a tag", "      - uses: actions/checkout@v4"],
    ["a branch", "      - uses: actions/checkout@main"],
    ["a short commit", "      - uses: actions/checkout@11d5960 # v4.4.0"],
    ["a commit without its version", `      - uses: actions/checkout@${sha}`],
    ["a commit with a major version only", `      - uses: actions/checkout@${sha} # v4`],
    ["a quoted tag", `        uses: "docker/login-action@v3"`],
  ])("refuses %s", (_name, text) => {
    expect(uses(text).length).toBe(1);
    expect(pinned(text)).toBe(false);
  });

  it("does not take the metadata action's images for a container image", () => {
    expect(workflowImages("        with:\n          images: ghcr.io/jaameypr/aethera-next\n")).toEqual([]);
  });
});
