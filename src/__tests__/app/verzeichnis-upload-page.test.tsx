// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup, waitFor } from "@testing-library/react";

const router = vi.hoisted(() => ({ push: vi.fn(), refresh: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => router }));
vi.mock("next/link", () => ({ default: ({ children, href }: { children: React.ReactNode; href: string }) => <a href={href}>{children}</a> }));

const LOCALE = vi.hoisted(() => ({ name: "en" as "en" | "de" }));
vi.mock("@/context/locale-context", async () => {
  const i18n = await vi.importActual<typeof import("@/lib/i18n/index")>("@/lib/i18n/index");
  return {
    useLocale: () => ({
      locale: LOCALE.name,
      t: i18n.buildT(i18n.getTranslations(LOCALE.name)),
      setLocale: vi.fn(),
      isPending: false,
    }),
  };
});
const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock("sonner", () => ({ toast }));

import { UploadForm } from "@/app/(app)/verzeichnis/upload/UploadForm";

const MiB = 1024 * 1024;
const GiB = 1024 * MiB;

interface Asked {
  url: string;
  method: string;
  body: Record<string, unknown> | null;
}
let asked: Asked[];
let answers: Record<string, () => Response>;
/** What the panel answers each piece; a piece without an answer waits until it is cancelled. */
let pieces: Array<{ status: number; body?: unknown } | "wait">;
let sentPieces: Array<{ offset: string; size: string }>;

class FakeXhr {
  status = 0;
  responseText = "{}";
  upload = { addEventListener() {} };
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onabort: (() => void) | null = null;
  private headers: Record<string, string> = {};
  open() {}
  setRequestHeader(name: string, value: string) {
    this.headers[name] = value;
  }
  abort() {
    this.onabort?.();
  }
  send() {
    const offset = this.headers["X-Upload-Offset"];
    const size = this.headers["X-Upload-Size"];
    sentPieces.push({ offset, size });
    // The files here have no bytes: the panel's answer says how far the upload is.
    const answer = pieces.shift() ?? { status: 200, body: { size: Math.min(Number(offset) + 5 * MiB, Number(size)) } };
    if (answer === "wait") return;
    this.status = answer.status;
    this.responseText = JSON.stringify(answer.body ?? {});
    queueMicrotask(() => this.onload?.());
  }
}

beforeEach(() => {
  asked = [];
  pieces = [];
  sentPieces = [];
  answers = {
    "/api/files/check": () => new Response(null, { status: 204 }),
    "/api/files/chunk": () => new Response(null, { status: 204 }),
    "/api/files/finish": () => new Response("{}", { status: 201 }),
  };
  vi.stubGlobal("XMLHttpRequest", FakeXhr);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit = {}) => {
      asked.push({ url, method: init.method ?? "GET", body: init.body ? JSON.parse(String(init.body)) : null });
      return answers[url]();
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  LOCALE.name = "en";
});

/** A file that says it has `size` bytes, without them in memory. */
function fileOf(size: number, name = "world.zip"): File {
  const file = new File(["x"], name, { type: "application/zip", lastModified: 1 });
  Object.defineProperty(file, "size", { value: size });
  return file;
}

function pick(file: File) {
  const input = document.querySelector('input[type="file"]') as HTMLInputElement;
  fireEvent.change(input, { target: { files: [file] } });
  fireEvent.change(screen.getByLabelText("Identifier"), { target: { value: "my-world" } });
}

const show = (over: Partial<Parameters<typeof UploadForm>[0]> = {}) =>
  render(<UploadForm used={GiB} limit={10 * GiB} fileMax={20 * GiB} {...over} />);
const send = () => fireEvent.click(screen.getByRole("button", { name: "Upload" }));
const requests = () => asked.map((a) => `${a.method} ${a.url}`);

describe("the directory upload page", () => {
  it("says what is taken, asks the panel, sends the file in pieces and finishes it", async () => {
    show();
    expect(screen.getByText("1 GiB of 10 GiB used")).toBeTruthy();
    pick(fileOf(12 * MiB));
    send();

    await waitFor(() => expect(router.push).toHaveBeenCalledWith("/verzeichnis/dateien"));
    expect(requests()).toEqual(["POST /api/files/check", "POST /api/files/finish"]);
    expect(asked[0].body).toEqual({ filename: "world.zip", identifier: "my-world", size: 12 * MiB });
    expect(asked[1].body).toMatchObject({ filename: "world.zip", identifier: "my-world", type: "application/zip" });
    expect(sentPieces).toEqual([0, 5 * MiB, 10 * MiB].map((at) => ({ offset: String(at), size: String(12 * MiB) })));
    expect(toast.success).toHaveBeenCalledWith("File uploaded successfully");
  });

  it("does not send a file larger than a file may be, or than there is room for", () => {
    show({ used: 9 * GiB, fileMax: 2 * GiB });
    const button = () => screen.getByRole("button", { name: "Upload" }) as HTMLButtonElement;
    pick(fileOf(GiB));
    expect(button().disabled).toBe(false);
    pick(fileOf(GiB + MiB));
    expect(screen.getByText("This file is 1 GiB, but you have only 1 GiB left. Delete files you no longer need.")).toBeTruthy();
    expect(button().disabled).toBe(true);
    pick(fileOf(3 * GiB));
    expect(screen.getByText("The file is larger than 2 GiB, the most an upload may hold.")).toBeTruthy();
    fireEvent.submit(button().closest("form")!);
    expect(asked).toEqual([]);
    expect(sentPieces).toEqual([]);
  });

  it("sends nothing of a file the panel refuses, and says why in the user's language", async () => {
    LOCALE.name = "de";
    answers["/api/files/check"] = () => Response.json({ error: "taken", code: "IDENTIFIER_TAKEN" }, { status: 409 });
    show();
    pick(fileOf(MiB));
    fireEvent.click(screen.getByRole("button", { name: "Hochladen" }));

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Dieser Identifier ist schon vergeben. Wähle einen anderen."));
    expect(sentPieces).toEqual([]);
    expect(requests()).toEqual(["POST /api/files/check"]);
    expect(router.refresh).toHaveBeenCalled();
  });

  it("stops when the user cancels: the panel lets go of it, and nothing is said to have failed", async () => {
    pieces = ["wait"];
    show();
    pick(fileOf(12 * MiB));
    send();
    await waitFor(() => expect(sentPieces).toHaveLength(1));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    await waitFor(() => expect(requests()).toEqual(["POST /api/files/check", "DELETE /api/files/chunk"]));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull());
    expect(toast.error).not.toHaveBeenCalled();
    expect(router.push).not.toHaveBeenCalled();
  });

  it("stops when the page is left, and takes the user nowhere", async () => {
    pieces = ["wait"];
    const page = show();
    pick(fileOf(12 * MiB));
    send();
    await waitFor(() => expect(sentPieces).toHaveLength(1));
    page.unmount();

    await waitFor(() => expect(requests()).toContain("DELETE /api/files/chunk"));
    expect(router.push).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("goes on with what arrived when the panel's disk was full, also where it fills the user's room", async () => {
    pieces = [{ status: 200, body: { size: 5 * MiB } }, { status: 507, body: { error: "full", code: "DISK_FULL" } }];
    const page = show();
    const file = fileOf(12 * MiB);
    pick(file);
    send();
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("The disk is full. Free up some space and try again."));
    expect(requests()).toEqual(["POST /api/files/check"]);

    // What was kept counts as taken by now.
    page.rerender(<UploadForm used={10 * GiB} limit={10 * GiB} fileMax={20 * GiB} />);
    send();
    await waitFor(() => expect(router.push).toHaveBeenCalled());
    expect(sentPieces[2].offset).toBe(String(5 * MiB));
    expect(requests()).toEqual(["POST /api/files/check", "POST /api/files/finish"]);
  });
});
