// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { buildT, getTranslations } from "@/lib/i18n";

// A world whose restore failed is kept by the panel: the toast offers to put
// it in place again, by the same upload, without sending it again.

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), message: vi.fn(), info: vi.fn(), warning: vi.fn() }));
vi.mock("sonner", () => ({ toast }));
const uploads = vi.hoisted(() => ({ uploadToServer: vi.fn(), finishAgain: vi.fn(), discardUpload: vi.fn() }));
vi.mock("@/lib/utils/server-upload", () => uploads);

import { jobPolling } from "@/components/backups/follow-job";
import { uploadWorldInToast, worldUploadText } from "@/components/servers/world-upload";

const UPLOAD = "0f8fad5b-d9cb-469f-a165-70867728950e";
const t = buildT(getTranslations("de"));
const text = worldUploadText(t);
let restores: Record<string, { status: string; error?: string }> = {};

beforeEach(() => {
  jobPolling.everyMs = 5;
  for (const fn of Object.values(toast)) fn.mockReset();
  uploads.uploadToServer.mockReset();
  uploads.finishAgain.mockReset();
  uploads.discardUpload.mockReset();
  uploads.discardUpload.mockResolvedValue(undefined);
  restores = {};
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const id = String(input).replace("/api/jobs/", "");
      return restores[id] ? Response.json({ progress: 100, ...restores[id] }) : new Response(null, { status: 404 });
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());

describe("a world upload that stopped at a full disk", () => {
  it("goes on as it was when the user says so, in the same toast, or is let go of", async () => {
    const { UploadError } = await vi.importActual<typeof import("@/lib/utils/upload-chunked")>("@/lib/utils/upload-chunked");
    const zip = new File(["zip"], "w.zip");
    uploads.uploadToServer.mockImplementation(async (_server, _file, _purpose, _body, options) => {
      options.onStarted(UPLOAD);
      throw new UploadError("refused", "full", 507, "DISK_FULL", { kept: true });
    });
    expect(await uploadWorldInToast("s1", zip, text)).toBe(false);
    const [said, options] = toast.error.mock.calls.at(-1)!;
    expect(said).toContain(t("uploads.diskFull"));
    expect([options.action.label, options.cancel.label]).toEqual(["Noch einmal versuchen", "Verwerfen"]);

    options.cancel.onClick({ preventDefault() {} });
    expect(uploads.discardUpload).toHaveBeenCalledWith("s1", UPLOAD);

    uploads.uploadToServer.mockImplementation(async (_server, _file, _purpose, _body, opts) => {
      opts.onStarted(UPLOAD);
      return { status: "done", result: { restoreJobId: "r1" } };
    });
    restores.r1 = { status: "done" };
    options.action.onClick({ preventDefault() {} });
    // The same toast says the new try, without the buttons.
    const [, again] = toast.message.mock.calls.at(-1)!;
    expect(again).toEqual({ id: options.id, duration: undefined, action: undefined, cancel: undefined });
    await vi.waitFor(() => expect(toast.success).toHaveBeenCalledWith(text.restored, expect.anything()));
    expect(uploads.uploadToServer.mock.calls[1].slice(0, 4)).toEqual(["s1", zip, "world", {}]);
    expect(uploads.uploadToServer.mock.calls[0][4].goOn).toBeUndefined();
    expect(uploads.uploadToServer.mock.calls[1][4].goOn).toBe(UPLOAD);
    expect(uploads.finishAgain).not.toHaveBeenCalled();
  });

  it("offers nothing when it was refused for good", async () => {
    const { UploadError } = await vi.importActual<typeof import("@/lib/utils/upload-chunked")>("@/lib/utils/upload-chunked");
    uploads.uploadToServer.mockRejectedValue(new UploadError("refused", "No", 400));
    expect(await uploadWorldInToast("s1", new File(["zip"], "w.zip"), text)).toBe(false);
    expect(toast.error.mock.calls.at(-1)![1].action).toBeUndefined();
  });
});

describe("a world upload whose restore failed", () => {
  it("offers to try again, and puts the world the panel kept in place by the same upload", async () => {
    uploads.uploadToServer.mockImplementation(async (_server, _file, _purpose, _body, options) => {
      options.onStarted(UPLOAD);
      return { status: "done", result: { restoreJobId: "r1" } };
    });
    restores.r1 = { status: "error", error: "Not enough free space on the server's disk to restore this backup" };

    expect(await uploadWorldInToast("s1", new File(["zip"], "w.zip"), text)).toBe(false);

    const [said, options] = toast.error.mock.calls.at(-1)!;
    expect(said).toContain(t("servers.backups.restoreNoRoom").replace(/\.+$/, ""));
    expect(options.action.label).toBe("Noch einmal versuchen");
    // It stays until it is answered: it does not go by itself, nor with the click.
    expect(options.duration).toBe(Infinity);

    uploads.finishAgain.mockResolvedValue({ status: "done", result: { restoreJobId: "r2" } });
    restores.r2 = { status: "done" };
    const click = { preventDefault: vi.fn() };
    options.action.onClick(click);
    expect(click.preventDefault).toHaveBeenCalled();
    // The same toast says the new try, with its own time and without the button.
    const [, again] = toast.message.mock.calls.at(-1)!;
    expect(again).toEqual({ id: options.id, duration: undefined, action: undefined });
    expect("duration" in again && "action" in again).toBe(true);

    await vi.waitFor(() => expect(toast.success).toHaveBeenCalledWith(text.restored, expect.anything()));
    expect(uploads.finishAgain).toHaveBeenCalledWith("s1", UPLOAD, {}, expect.anything());
    expect(uploads.uploadToServer).toHaveBeenCalledTimes(1);
  });

  it("says why when the panel no longer has the upload", async () => {
    uploads.uploadToServer.mockImplementation(async (_server, _file, _purpose, _body, options) => {
      options.onStarted(UPLOAD);
      return { status: "done", result: { restoreJobId: "r1" } };
    });
    restores.r1 = { status: "error", error: "The server was started" };
    await uploadWorldInToast("s1", new File(["zip"], "w.zip"), text);
    const { UploadError } = await vi.importActual<typeof import("@/lib/utils/upload-chunked")>("@/lib/utils/upload-chunked");
    uploads.finishAgain.mockRejectedValue(new UploadError("refused", "No such upload", 404, undefined, { fromPanel: true }));

    toast.error.mock.calls.at(-1)![1].action.onClick({ preventDefault() {} });

    await vi.waitFor(() => expect(toast.error).toHaveBeenLastCalledWith(`${text.uploadFailed}: No such upload`, expect.anything()));
    // Nothing is kept: nothing is offered.
    const [, options] = toast.error.mock.calls.at(-1)!;
    expect(options.action).toBeUndefined();
    expect(options.cancel).toBeUndefined();
  });

  /** Uploads a world whose restore r1 fails; says the toast's options. */
  async function failedWorld() {
    uploads.uploadToServer.mockImplementation(async (_server, _file, _purpose, _body, options) => {
      options.onStarted(UPLOAD);
      return { status: "done", result: { restoreJobId: "r1" } };
    });
    restores.r1 = { status: "error", error: "The disk failed" };
    expect(await uploadWorldInToast("s1", new File(["zip"], "w.zip"), text)).toBe(false);
    return toast.error.mock.calls.at(-1)![1];
  }

  it("offers to let go of the world the panel keeps instead, which it then does", async () => {
    const options = await failedWorld();
    expect(options.cancel.label).toBe("Verwerfen");

    options.cancel.onClick({ preventDefault() {} });

    expect(uploads.discardUpload).toHaveBeenCalledWith("s1", UPLOAD);
    expect(uploads.finishAgain).not.toHaveBeenCalled();
  });

  it("offers both again when the panel still keeps the world after another try: the server has a world now, the folder is to be cleared", async () => {
    const options = await failedWorld();
    const { UploadError } = await vi.importActual<typeof import("@/lib/utils/upload-chunked")>("@/lib/utils/upload-chunked");
    uploads.finishAgain.mockRejectedValue(
      new UploadError("refused", "The server already has a world", undefined, "SERVER_HAS_WORLD", { kept: true }),
    );

    options.action.onClick({ preventDefault() {} });

    await vi.waitFor(() => expect(toast.error.mock.calls.length).toBeGreaterThan(1));
    const [said, again] = toast.error.mock.calls.at(-1)!;
    expect(said).toContain(t("uploads.serverHasWorld").replace(/\.+$/, ""));
    expect(said).toContain(text.failedHint);
    expect(again.action.label).toBe("Noch einmal versuchen");
    expect(again.cancel.label).toBe("Verwerfen");
    expect(again.duration).toBe(Infinity);

    // The next try puts it in place.
    uploads.finishAgain.mockResolvedValue({ status: "done", result: { restoreJobId: "r2" } });
    restores.r2 = { status: "done" };
    again.action.onClick({ preventDefault() {} });
    await vi.waitFor(() => expect(toast.success).toHaveBeenCalledWith(text.restored, expect.anything()));
    expect(uploads.finishAgain).toHaveBeenCalledTimes(2);
  });
});
