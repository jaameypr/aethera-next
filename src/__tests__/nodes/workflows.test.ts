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
    const job = ci.split(/\n {2}runner-image:\n/)[1]?.split(/\n {2}\w[\w-]*:\n/)[0] ?? "";
    expect(job).toContain("file: Dockerfile.runner");
    expect(job).toContain("docker run --rm aethera-runner:ci version");
    expect(ci).toMatch(/\n {2}image:\n[\s\S]*needs: \[ci, runner-image\]/);
  });
});
