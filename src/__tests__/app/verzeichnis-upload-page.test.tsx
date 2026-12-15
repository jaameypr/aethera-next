// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup, waitFor } from "@testing-library/react";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }));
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

import UploadPage from "@/app/(app)/verzeichnis/upload/page";
import { USER_FILE_MAX_BYTES } from "@/lib/utils/user-file-limit";

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  LOCALE.name = "en";
});

/** A file of `size` bytes without its bytes in memory: the page reads only its size. */
function fileOf(size: number): File {
  const file = new File(["x"], "world.zip");
  Object.defineProperty(file, "size", { value: size });
  return file;
}

function pick(file: File) {
  const input = document.querySelector('input[type="file"]') as HTMLInputElement;
  fireEvent.change(input, { target: { files: [file] } });
  fireEvent.change(screen.getByLabelText("Identifier"), { target: { value: "my-world" } });
}

describe("the directory upload page", () => {
  it("lets a file under the limit be sent", () => {
    render(<UploadPage />);
    pick(fileOf(USER_FILE_MAX_BYTES));
    expect((screen.getByRole("button", { name: "Upload" }) as HTMLButtonElement).disabled).toBe(false);
    expect(screen.queryByText(/larger than/i)).toBeNull();
  });

  it("refuses a file over the limit, with its limit, and sends nothing", () => {
    const send = vi.fn();
    vi.stubGlobal("XMLHttpRequest", class { open() {} send = send; upload = { addEventListener() {} }; });
    render(<UploadPage />);
    pick(fileOf(USER_FILE_MAX_BYTES + 1));

    expect(screen.getByText("This file is larger than 9 MB, the most that can be uploaded here.")).toBeTruthy();
    const button = screen.getByRole("button", { name: "Upload" }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    fireEvent.submit(button.closest("form")!);
    expect(send).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it("says it in German too", () => {
    LOCALE.name = "de";
    render(<UploadPage />);
    pick(fileOf(USER_FILE_MAX_BYTES + 1));
    expect(screen.getByText("Diese Datei ist größer als 9 MB, dem Maximum für diesen Upload.")).toBeTruthy();
  });

  it("words the panel's refusal of a file that was too large in the user's language", async () => {
    class FakeXhr {
      status = 413;
      responseText = JSON.stringify({ error: "A file over 9 MB cannot be uploaded here", code: "FILE_TOO_LARGE", limit: USER_FILE_MAX_BYTES });
      upload = { addEventListener() {} };
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      open() {}
      send() {
        queueMicrotask(() => this.onload?.());
      }
    }
    vi.stubGlobal("XMLHttpRequest", FakeXhr);
    render(<UploadPage />);
    // Under the page's own limit, as a file the panel's body limit still refuses (its form around it is larger).
    pick(fileOf(1024));
    fireEvent.click(screen.getByRole("button", { name: "Upload" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("This file is larger than 9 MB, the most that can be uploaded here."));
    vi.unstubAllGlobals();
  });
});
