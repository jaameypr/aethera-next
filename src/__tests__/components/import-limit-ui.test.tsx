// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { render, screen, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { ImportLimitCard, ImportTotalLine } from "@/components/admin/import-limit-card";
import { ImportBackupDialog } from "@/components/backups/import-backup-dialog";
import { discardChunks, keptChunks, uploadChunked } from "@/lib/utils/upload-chunked";

// The import limit as admins and users see it: the setting and each user's
// total on Admin → Users, and in the import dialog what the user has, a file
// that would not fit, and the panel's refusal in the user's words.

vi.mock("@/context/locale-context", async () => {
  const i18n = await vi.importActual<typeof import("@/lib/i18n/index")>("@/lib/i18n/index");
  const t = i18n.buildT(i18n.getTranslations("en"));
  return { useLocale: () => ({ locale: "en", t, setLocale: vi.fn(), isPending: false }) };
});
const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), message: vi.fn() }));
vi.mock("sonner", () => ({ toast }));
const actions = vi.hoisted(() => ({ setImportLimitAction: vi.fn(async (bytes: number) => bytes) }));
vi.mock("@/app/(app)/actions/admin", () => actions);
// The pieces are sent as they are; a test may answer the finish in their place.
vi.mock("@/lib/utils/upload-chunked", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/utils/upload-chunked")>();
  return {
    ...actual,
    uploadChunked: vi.fn(actual.uploadChunked),
    discardChunks: vi.fn(actual.discardChunks),
    keptChunks: vi.fn(actual.keptChunks),
  };
});

const GiB = 1024 * 1024 * 1024;

beforeEach(() => {
  toast.error.mockClear();
  actions.setImportLimitAction.mockClear();
});
afterEach(() => cleanup());

describe("the import limit on Admin → Users", () => {
  it("is told to who manages users, without the field to change it", () => {
    render(<ImportLimitCard limit={50 * GiB} canEditLimit={false} onSaved={vi.fn()} />);

    expect(screen.getByText("Backup imports")).toBeTruthy();
    expect(screen.getByText(/Each user may import backups of up to 50 GB in all\./)).toBeTruthy();
    expect(screen.queryByLabelText("Limit per user (GiB)")).toBeNull();
  });

  it("is changed in GiB by who may change the panel's settings", async () => {
    const onSaved = vi.fn();
    render(<ImportLimitCard limit={50 * GiB} canEditLimit onSaved={onSaved} />);
    const field = screen.getByLabelText("Limit per user (GiB)") as HTMLInputElement;
    expect(field.value).toBe("50");
    const save = screen.getByRole("button", { name: "Save" }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);

    fireEvent.change(field, { target: { value: "-1" } });
    expect(save.disabled).toBe(true);
    fireEvent.change(field, { target: { value: "2.5" } });
    fireEvent.click(save);

    await waitFor(() => expect(onSaved).toHaveBeenCalledWith(2.5 * GiB));
    expect(actions.setImportLimitAction).toHaveBeenCalledWith(2.5 * GiB);
  });

  it("says when imports are off", () => {
    render(<ImportLimitCard limit={0} canEditLimit={false} onSaved={vi.fn()} />);
    expect(screen.getByText(/Backup imports are switched off/)).toBeTruthy();
  });

  it("shows each user's total, with what is under way", () => {
    render(<ImportTotalLine total={{ stored: GiB, inProgress: 512 * 1024 * 1024 }} limit={50 * GiB} />);
    expect(screen.getByText("Imports: 1 GB of 50 GB · 512 MB under way")).toBeTruthy();
  });
});

describe("the import dialog", () => {
  const TOO_MANY = { status: 429, body: { ok: false, error: "You have 3 uploads open already; wait until one has finished", code: "UPLOADS_OPEN" } };

  function panel(
    usage: { stored: number; inProgress: number; limit: number },
    refuseUrl: boolean | { status: number; body: unknown } = false,
  ) {
    const calls: string[] = [];
    globalThis.fetch = vi.fn(async (url: string, init?: RequestInit) => {
      calls.push(`${init?.method ?? "GET"} ${url}`);
      if (url === "/api/backups/import" && (init?.method ?? "GET") === "GET") {
        return { ok: true, status: 200, json: async () => usage } as Response;
      }
      if (url === "/api/backups/import" && init?.method === "POST" && typeof refuseUrl === "object") {
        return { ok: false, status: refuseUrl.status, json: async () => refuseUrl.body } as Response;
      }
      if (url === "/api/backups/import" && init?.method === "POST" && refuseUrl) {
        return {
          ok: false,
          status: 413,
          json: async () => ({ error: "x", code: "IMPORT_LIMIT", limit: usage.limit, used: usage.stored }),
        } as Response;
      }
      return { ok: false, status: 500, json: async () => ({}) } as Response;
    }) as unknown as typeof fetch;
    return calls;
  }

  it("says what the user has imported against the limit", async () => {
    panel({ stored: 3 * GiB, inProgress: GiB, limit: 50 * GiB });
    render(<ImportBackupDialog open onOpenChange={vi.fn()} />);
    expect(await screen.findByText("Your imports: 4.0 GB of 50.0 GB")).toBeTruthy();
  });

  it("does not send a file larger than the room left", async () => {
    const calls = panel({ stored: 60, inProgress: 0, limit: 100 });
    const { baseElement } = render(<ImportBackupDialog open onOpenChange={vi.fn()} />);
    await screen.findByText("Your imports: 60 B of 100 B");

    const input = baseElement.querySelector('input[type="file"]') as HTMLInputElement;
    fireEvent.change(input, { target: { files: [new File([new Uint8Array(41)], "big.tar.gz")] } });

    expect(await screen.findByText("This file is larger than what is left of your import limit (40 B).")).toBeTruthy();
    const importButton = screen.getByRole("button", { name: "Import" }) as HTMLButtonElement;
    expect(importButton.disabled).toBe(true);
    fireEvent.click(importButton);
    expect(calls.filter((c) => c.includes("/chunk"))).toEqual([]);
  });

  it("says the panel's refusal of the limit in the user's words, with what they have", async () => {
    panel({ stored: 100, inProgress: 0, limit: 100 }, true);
    render(<ImportBackupDialog open onOpenChange={vi.fn()} />);
    await screen.findByText("Your imports: 100 B of 100 B");

    fireEvent.mouseDown(screen.getByRole("tab", { name: /Paperview Link/ }));
    fireEvent.click(screen.getByRole("tab", { name: /Paperview Link/ }));
    const field = await screen.findByLabelText("Paperview Share URL");
    fireEvent.change(field, { target: { value: "https://pv/shares/abc" } });
    fireEvent.click(screen.getByRole("button", { name: "Import" }));

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        "This import would take you past your import limit (100 B of 100 B used). Delete imported backups you no longer need, or ask an admin for a higher limit.",
      ),
    );
  });

  it("says a download refused for too many open uploads in the user's words", async () => {
    panel({ stored: 0, inProgress: 0, limit: 100 }, TOO_MANY);
    render(<ImportBackupDialog open onOpenChange={vi.fn()} />);
    await screen.findByText("Your imports: 0 B of 100 B");

    fireEvent.mouseDown(screen.getByRole("tab", { name: /Paperview Link/ }));
    fireEvent.click(screen.getByRole("tab", { name: /Paperview Link/ }));
    fireEvent.change(await screen.findByLabelText("Paperview Share URL"), { target: { value: "https://pv/shares/abc" } });
    fireEvent.click(screen.getByRole("button", { name: "Import" }));

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith("You already have 3 uploads open. Wait until one has finished."),
    );
  });

  it("lets go of an import that stopped at a full disk once the dialog is closed or another file is taken", async () => {
    const usage = { stored: 0, inProgress: 0, limit: 100 };
    panel(usage);
    const { UploadError } = await import("@/lib/utils/upload-chunked");
    vi.mocked(keptChunks).mockImplementation(() => usage.inProgress);
    vi.mocked(uploadChunked).mockImplementationOnce(async () => {
      usage.inProgress = 80;
      throw new UploadError("refused", "full", 507, "DISK_FULL", { kept: true });
    });
    vi.mocked(discardChunks).mockClear();
    const onOpenChange = vi.fn();
    const { baseElement } = render(<ImportBackupDialog open onOpenChange={onOpenChange} />);
    await screen.findByText("Your imports: 0 B of 100 B");
    const input = baseElement.querySelector('input[type="file"]') as HTMLInputElement;
    fireEvent.change(input, { target: { files: [new File([new Uint8Array(80)], "half.tar.gz")] } });
    fireEvent.click(screen.getByRole("button", { name: "Import" }));
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith("The disk is full. Free up some space and try again."),
    );
    expect(discardChunks).not.toHaveBeenCalled();
    // What is kept of it counts as under way: it does not stand in its own way.
    const importButton = () => screen.getByRole("button", { name: "Import" }) as HTMLButtonElement;
    await waitFor(() => expect(importButton().disabled).toBe(false));
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    expect(discardChunks).toHaveBeenCalledWith("/api/backups/import/chunk");
  });

  it("says an upload whose finish is refused for too many open uploads in the user's words", async () => {
    panel({ stored: 0, inProgress: 0, limit: 100 });
    vi.mocked(uploadChunked).mockResolvedValueOnce({ status: 429, body: JSON.stringify(TOO_MANY.body) });
    const { baseElement } = render(<ImportBackupDialog open onOpenChange={vi.fn()} />);
    await screen.findByText("Your imports: 0 B of 100 B");

    const input = baseElement.querySelector('input[type="file"]') as HTMLInputElement;
    fireEvent.change(input, { target: { files: [new File([new Uint8Array(4)], "small.tar.gz")] } });
    fireEvent.click(screen.getByRole("button", { name: "Import" }));

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith("You already have 3 uploads open. Wait until one has finished."),
    );
  });
});
