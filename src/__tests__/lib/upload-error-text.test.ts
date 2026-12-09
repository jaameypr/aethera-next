import { describe, it, expect } from "vitest";
import { UploadError, uploadErrorText } from "@/lib/utils/upload-chunked";

// The panel's codes for an add-on's two common refusals are said in the user's words.

const t = (key: string) => `t:${key}`;

describe("uploadErrorText for add-ons", () => {
  it("maps the codes to texts of their own, whatever the panel's text was", () => {
    expect(uploadErrorText(new UploadError("refused", "x", 413, "ADDON_TOO_LARGE"), t, "f")).toBe("t:uploads.addonTooLarge");
    expect(uploadErrorText(new UploadError("refused", "x", 400, "SERVER_NOT_STOPPED"), t, "f")).toBe("t:uploads.mustBeStopped");
    expect(uploadErrorText(new UploadError("refused", "x", undefined, "SERVER_NOT_STOPPED"), t, "f")).toBe("t:uploads.mustBeStopped");
  });

  it("keeps the panel's text for other refusals", () => {
    expect(uploadErrorText(new UploadError("refused", "Disk full", 400), t, "f")).toBe("Disk full");
  });
});
