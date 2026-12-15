// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from "vitest";

// What the sources of the file manager make of an upload that failed: one the
// panel keeps a part of can go on, whatever place it went to, and is said in
// the source's own words.

const upload = vi.hoisted(() => ({ fails: null as unknown }));
vi.mock("@/lib/utils/server-upload", async (original) => ({
  ...(await original<typeof import("@/lib/utils/server-upload")>()),
  uploadTo: vi.fn(async (_place: unknown, _file: unknown, _purpose: unknown, _body: unknown, options: { onStarted: (id: string) => void }) => {
    options.onStarted("u-1");
    throw upload.fails;
  }),
}));

import { UploadStoppedError, type FileSource } from "@/components/files/file-source";
import { serviceFileSource } from "@/components/networks/services/service-file-source";
import { templateFileSource } from "@/components/networks/template-file-source";
import { serverFileSource } from "@/components/servers/server-file-source";
import { buildT, getTranslations } from "@/lib/i18n/index";
import { uploadTo } from "@/lib/utils/server-upload";
import { UploadError } from "@/lib/utils/upload-chunked";

const t = buildT(getTranslations("en"));
const sources: [string, () => FileSource, string][] = [
  ["a server", () => serverFileSource("s1", t), "file"],
  ["a template", () => templateFileSource({ networkKey: "lobby", nodeId: "n1", storage: "local", prefix: "Lobby", name: "default" }, t, 0, vi.fn(), vi.fn()), "template-file"],
  ["a static service", () => serviceFileSource({ networkKey: "lobby", service: "Survival-1" }, t, 0, vi.fn()), "service-file"],
];
const options = { signal: new AbortController().signal, goOn: "u-0", onProgress: vi.fn(), onAccepted: vi.fn(), onFinishing: vi.fn() };
const failure = (source: FileSource) => source.upload("a/b.txt", new File(["x"], "b.txt"), options).then(() => null, (err: unknown) => err);

beforeEach(() => {
  vi.mocked(uploadTo).mockClear();
});

describe.each(sources)("a file for %s", (_name, source, purpose) => {
  it("that stopped at the panel's full disk can go on, and goes on with the one it is told", async () => {
    upload.fails = new UploadError("refused", "API English", 507, "DISK_FULL", { kept: true, keptBytes: 1 });
    const err = await failure(source());
    expect(err).toBeInstanceOf(UploadStoppedError);
    expect((err as UploadStoppedError).uploadId).toBe("u-1");
    expect((err as Error).message).toContain("The disk is full");
    const [place, , as, body, given] = vi.mocked(uploadTo).mock.calls[0];
    expect([as, body, given?.goOn]).toEqual([purpose, { path: "a/b.txt" }, "u-0"]);
    expect(place("u-0").finishUrl).toContain("/uploads/u-0/finish");
  });

  it("that was cancelled is said as such, and one refused for good cannot go on", async () => {
    upload.fails = new UploadError("cancelled");
    expect(await failure(source())).toBe(upload.fails);
    upload.fails = new UploadError("refused", "API English", 400, "SOMETHING");
    expect(await failure(source())).not.toBeInstanceOf(UploadStoppedError);
  });
});
