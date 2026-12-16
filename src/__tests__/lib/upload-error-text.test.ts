import { describe, it, expect } from "vitest";
import { finishRefusal, refusal, UploadError, uploadErrorText } from "@/lib/utils/upload-chunked";
import { buildT, de, en } from "@/lib/i18n";
import { ZIP_MAX_ENTRIES } from "@/host/local/backup-archives";

// The panel's codes for an add-on's two common refusals are said in the user's words.

const t = (key: string, vars?: Record<string, string | number>) =>
  vars ? `t:${key}:${JSON.stringify(vars)}` : `t:${key}`;

const MiB = 1024 * 1024;
const GiB = 1024 * MiB;

/** What the page says for a refusal with this code (and limit), whose own text is "x". */
const coded = (code: string, limit?: number) =>
  uploadErrorText(new UploadError("refused", "x", undefined, code, { limit }), t, "f");

describe("uploadErrorText for add-ons", () => {
  it("maps the codes to texts of their own, whatever the panel's text was", () => {
    expect(uploadErrorText(new UploadError("refused", "x", 413, "ADDON_TOO_LARGE"), t, "f")).toBe("t:uploads.addonTooLarge");
    expect(uploadErrorText(new UploadError("refused", "x", 400, "SERVER_NOT_STOPPED"), t, "f")).toBe("t:uploads.mustBeStopped");
    expect(uploadErrorText(new UploadError("refused", "x", undefined, "SERVER_NOT_STOPPED"), t, "f")).toBe("t:uploads.mustBeStopped");
  });

  it("maps the codes of a refused world to texts of their own", () => {
    const code = (c: string) => uploadErrorText(new UploadError("refused", "x", undefined, c), t, "f");
    expect(code("NO_WORLD")).toBe("t:uploads.noWorld");
    expect(code("ZIP_OVERLAP")).toBe("t:uploads.zipOverlap");
    expect(code("WORLD_RATIO")).toBe("t:uploads.worldRatio");
    expect(code("NO_ROOM")).toBe("t:uploads.noRoom");
  });

  it("says a refusal because of the import limit in the user's words", () => {
    expect(uploadErrorText(new UploadError("refused", "x", 413, "IMPORT_LIMIT"), t, "f")).toBe("t:uploads.importLimit");
    expect(uploadErrorText(new UploadError("refused", "x", 413, "USER_FILES_LIMIT"), t, "f")).toBe("t:uploads.userFilesLimit");
    expect(uploadErrorText(new UploadError("refused", "x", 409, "IDENTIFIER_TAKEN"), t, "f")).toBe("t:uploads.identifierTaken");
  });

  it("keeps the panel's text for other refusals", () => {
    expect(uploadErrorText(new UploadError("refused", "Disk full", 400), t, "f")).toBe("Disk full");
  });

  it("says a finish refused for too many open uploads in the user's words, as a piece's", () => {
    const body = JSON.stringify({ ok: false, error: "You have 3 uploads open already", code: "UPLOADS_OPEN" });
    expect(uploadErrorText(finishRefusal(429, body), t, "f")).toBe("t:uploads.tooMany");
    expect(uploadErrorText(finishRefusal(429, body), buildT(de), "f")).toBe(
      "Du hast schon 3 Uploads offen. Warte, bis einer fertig ist.",
    );
    // A body that is no JSON is said by its status.
    expect(uploadErrorText(finishRefusal(429, "<html>"), t, "f")).toBe("t:uploads.proxyTooMany");
    expect(uploadErrorText(finishRefusal(400, JSON.stringify({ error: "Upload-Datei nicht gefunden" })), t, "f")).toBe(
      "Upload-Datei nicht gefunden",
    );
  });
});

/** The codes of the upload routes' refusals, each with its text. */
const CODES: [string, string][] = [
  ["WORLD_UNKNOWN", "uploads.worldUnknown"],
  ["ROOM_UNKNOWN", "uploads.roomUnknown"],
  ["NO_DISK_ROOM", "uploads.noDiskRoom"],
  ["NODE_NO_DISK_ROOM", "uploads.nodeNoDiskRoom"],
  ["DISK_FULL", "uploads.diskFull"],
  ["UPLOADS_PROMISED", "uploads.promised"],
  ["ZIP_ENTRIES", "uploads.zipEntries"],
  ["ZIP_NAMES", "uploads.zipNames"],
  ["ZIP_UNREADABLE", "uploads.zipUnreadable"],
  ["ZIP_SIZE_MISMATCH", "uploads.zipSizeMismatch"],
  ["SERVER_NOT_FOUND", "uploads.serverNotFound"],
  ["SERVER_MOVING", "uploads.serverMoving"],
  ["HOST_UNREACHABLE", "uploads.hostUnreachable"],
  ["NODE_BUSY", "uploads.nodeBusy"],
  ["RESTORE_IN_PROGRESS", "uploads.restoreInProgress"],
  ["INVALID_NAME", "uploads.invalidName"],
  ["OUTSIDE_SERVER_DIR", "uploads.outsideServerDir"],
  ["NOT_A_PLAIN_FILE", "uploads.notAPlainFile"],
  ["MODS_UNSUPPORTED", "uploads.modsUnsupported"],
  ["PLUGINS_UNSUPPORTED", "uploads.pluginsUnsupported"],
  ["ADDON_NAME", "uploads.addonName"],
];

/** The statuses a proxy in front of the panel answers most, each with its text. */
const STATUSES: [number, string][] = [
  [413, "uploads.proxyTooLarge"],
  [429, "uploads.proxyTooMany"],
  [502, "uploads.proxyBadGateway"],
  [503, "uploads.proxyUnavailable"],
  [504, "uploads.proxyTimeout"],
  [507, "uploads.diskFull"],
];

describe("uploadErrorText for the refusals of the upload routes", () => {
  it.each(CODES)("says %s in the user's words, whatever the panel's text was", (code, key) => {
    expect(coded(code)).toBe(`t:${key}`);
  });

  it("names the limit of a refusal for size as a size", () => {
    expect(coded("ZIP_TOO_LARGE", 20 * GiB)).toBe('t:uploads.zipTooLarge:{"size":"20 GiB"}');
    expect(coded("TOO_LARGE", 3 * MiB)).toBe('t:uploads.fileTooLarge:{"size":"3 MiB"}');
  });

  it("says a file too large for the host without a limit it was not told, and keeps the text of a zip's that names one", () => {
    expect(coded("TOO_LARGE")).toBe("t:uploads.fileTooLargeForHost");
    const zip = new UploadError("refused", "The zip unpacks to more than 20 GiB", undefined, "ZIP_TOO_LARGE");
    expect(uploadErrorText(zip, t, "f")).toBe("The zip unpacks to more than 20 GiB");
  });

  it("keeps the panel's text for a code it has no words for, and for the name of an object's own property", () => {
    expect(coded("REFUSED")).toBe("x");
    expect(coded("constructor")).toBe("x");
    expect(coded("toString")).toBe("x");
    expect(coded("__proto__")).toBe("x");
  });
});

describe("a refusal the panel did not word (a proxy's error page)", () => {
  it.each(STATUSES)("says %i in the user's words", (status, key) => {
    expect(uploadErrorText(refusal(status, {}), t, "f")).toBe(`t:${key}`);
  });

  it("says any other status in a text of its own that names it", () => {
    expect(uploadErrorText(refusal(418, {}), t, "f")).toBe('t:uploads.refusedStatus:{"status":418}');
  });

  it("keeps an English text as the error's own", () => {
    expect(refusal(413, {})).toMatchObject({ message: "Upload refused (413)", fromPanel: false });
  });

  it("is told apart from a refusal the panel worded, whatever its status", () => {
    expect(uploadErrorText(refusal(413, { error: "A file may be at most 20 GiB" }), t, "f")).toBe(
      "A file may be at most 20 GiB",
    );
  });

  it("says the last status of a proxy's 502, 503 or 504 that made it give up, and any other give-up in a general text", () => {
    expect(uploadErrorText(new UploadError("gaveUp", "gaveUp", 502), t, "f")).toBe("t:uploads.proxyBadGateway");
    expect(uploadErrorText(new UploadError("gaveUp", "gaveUp", 503), t, "f")).toBe("t:uploads.proxyUnavailable");
    expect(uploadErrorText(new UploadError("gaveUp", "gaveUp", 504), t, "f")).toBe("t:uploads.proxyTimeout");
    // The panel's own answer to a piece while its disk is full (DISK_FULL).
    expect(uploadErrorText(new UploadError("gaveUp", "gaveUp", 507), t, "f")).toBe("t:uploads.diskFull");
    expect(uploadErrorText(new UploadError("gaveUp", "gaveUp", 500), t, "f")).toBe("t:uploads.gaveUp");
    expect(uploadErrorText(new UploadError("gaveUp"), t, "f")).toBe("t:uploads.gaveUp");
  });

  it("says a refusal with neither the panel's text nor a status in a general text", () => {
    const bare = new UploadError("refused", "The upload could not be finished", undefined, undefined, { fromPanel: false });
    expect(uploadErrorText(bare, t, "f")).toBe("t:uploads.refused");
  });
});

describe("the texts of uploadErrorText in both languages", () => {
  const all: UploadError[] = [
    ...[...CODES.map(([code]) => code), "ADDON_TOO_LARGE", "SERVER_NOT_STOPPED", "SERVER_HAS_WORLD", "NO_WORLD"]
      .concat(["ZIP_OVERLAP", "WORLD_RATIO", "NO_ROOM", "ZIP_TOO_LARGE", "TOO_LARGE"])
      .map((code) => new UploadError("refused", "x", undefined, code, { limit: 1536 })),
    new UploadError("refused", "x", undefined, "TOO_LARGE"),
    ...STATUSES.map(([status]) => refusal(status, {})),
    refusal(418, {}),
    new UploadError("refused", "x", undefined, undefined, { fromPanel: false }),
    new UploadError("refused", "x", 429, "UPLOADS_OPEN"),
    new UploadError("gaveUp"),
    new UploadError("cancelled"),
  ];

  it("is there in English and in German, each with what it names filled in", () => {
    const english = buildT(en);
    const german = buildT(de);
    for (const err of all) {
      const said = { en: uploadErrorText(err, english, "f"), de: uploadErrorText(err, german, "f") };
      const what = `${err.code ?? err.status ?? err.kind}`;
      for (const text of Object.values(said)) {
        expect(text, what).not.toMatch(/^uploads\./);
        expect(text, what).not.toMatch(/\{\w+\}/);
        expect(text, what).not.toBe("x");
      }
      expect(said.de, what).not.toBe(said.en);
    }
  });

  it("names the most entries a zip may hold as the host counts them", () => {
    expect(buildT(en)("uploads.zipEntries")).toContain(ZIP_MAX_ENTRIES.toLocaleString("en-US"));
    expect(buildT(de)("uploads.zipEntries")).toContain(ZIP_MAX_ENTRIES.toLocaleString("de-DE"));
  });
});
