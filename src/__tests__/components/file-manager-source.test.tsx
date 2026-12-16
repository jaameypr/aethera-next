// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { toast } from "sonner";

// The file manager on any source: it offers what the source can do and
// nothing else, saves only what was read, and tells the second of two
// editors.

vi.mock("@/context/locale-context", async () => {
  const i18n = await vi.importActual<typeof import("@/lib/i18n/index")>("@/lib/i18n/index");
  const t = i18n.buildT(i18n.getTranslations("en"));
  return { useLocale: () => ({ locale: "en", t, setLocale: vi.fn(), isPending: false }) };
});
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), message: vi.fn() } }));

import { droppedFiles } from "@/components/files/dropped";
import { FileManager } from "@/components/files/file-manager";
import { FileChangedError, FileNotOpenedError, NO_FILE, type FileEntry, type FileSource } from "@/components/files/file-source";

const entry = (path: string, isDirectory = false, children?: FileEntry[]): FileEntry => ({
  name: path.split("/").pop()!,
  path,
  isDirectory,
  size: 1,
  modifiedAt: new Date(0).toISOString(),
  ...(children ? { children } : {}),
});

const NOTHING: FileSource["can"] = {
  move: false,
  makeFile: false,
  makeFolder: false,
  removeFolder: false,
  downloadFolder: false,
  upload: false,
  listsByFolder: false,
};

function source(o: Partial<Omit<FileSource, "can">> & { can?: Partial<FileSource["can"]> } = {}): FileSource {
  return {
    key: "one",
    list: vi.fn(async () => [entry("plugins", true, [entry("plugins/a.yml")]), entry("server.properties")]),
    read: vi.fn(async () => ({ content: "motd=hi", version: "v1" })),
    write: vi.fn(async () => ({ version: "v2" })),
    remove: vi.fn(async () => {}),
    upload: vi.fn(async () => {}),
    download: vi.fn(async () => ({ url: "/x", filename: "x" })),
    ...o,
    can: { ...NOTHING, ...o.can },
  };
}

/** Looked for before act(): inside it nothing is drawn. */
async function click(found: Promise<HTMLElement>) {
  const element = await found;
  await act(async () => fireEvent.click(element));
}
const editor = () => screen.getByRole<HTMLTextAreaElement>("textbox", { name: "server.properties" });
const save = () => screen.getByRole<HTMLButtonElement>("button", { name: "Save" });
async function open(name = "server.properties") {
  await click(screen.findByText(name));
}

beforeEach(() => {
  vi.mocked(toast.error).mockClear();
  vi.mocked(toast.success).mockClear();
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
});
afterEach(cleanup);

describe("a folder that could not be read", () => {
  it("is not called empty", async () => {
    render(<FileManager source={source({ list: async () => Promise.reject(new Error("The node is offline.")), can: { upload: true } })} />);
    expect(await screen.findByText("Could not load files")).toBeTruthy();
    expect(screen.queryByText("No files")).toBeNull();
    expect(screen.queryByText("Drop here")).toBeNull();
  });
});

describe("what is offered", () => {
  it("is only what the source can do", async () => {
    const { unmount } = render(<FileManager source={source()} />);
    await screen.findByText("server.properties");
    expect(screen.queryByRole("button", { name: "New file" })).toBeNull();
    expect(screen.queryByRole("button", { name: "New folder" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Delete plugins" })).toBeNull();
    unmount();

    render(<FileManager source={source({ can: { makeFile: true, makeFolder: true, removeFolder: true } })} />);
    await screen.findByText("server.properties");
    expect(screen.getByRole("button", { name: "New file" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "New folder" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Delete plugins" })).toBeTruthy();
  });

  it("says what deleting a folder does there, where the source says it", async () => {
    const one = source({ can: { removeFolder: true }, folderDelete: { ask: (p) => `Only the files in ${p}`, done: "Files gone" } });
    render(<FileManager source={one} />);
    await click(screen.findByRole("button", { name: "Delete plugins" }));
    expect(await screen.findByText("Only the files in plugins")).toBeTruthy();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Delete" })));
    expect(one.remove).toHaveBeenCalledWith("plugins", true);
    expect(toast.success).toHaveBeenCalledWith("Files gone");
  });

  it("takes files into a folder from its menu, whose items the keyboard reaches", async () => {
    const one = source({ can: { upload: true } });
    render(<FileManager source={one} />);
    fireEvent.contextMenu(await screen.findByText("plugins"));
    const picker = screen.getByTestId<HTMLInputElement>("upload-into-plugins");
    const asked = vi.spyOn(picker, "click").mockImplementation(() => {});
    await click(screen.findByRole("menuitem", { name: "Upload here" }));
    expect(asked).toHaveBeenCalledTimes(1);
    const file = new File(["x"], "b.yml");
    await act(async () => fireEvent.change(picker, { target: { files: [file] } }));
    await waitFor(() => expect(one.upload).toHaveBeenCalled());
    expect(vi.mocked(one.upload).mock.calls[0][0]).toBe("plugins/b.yml");
  });
});

describe("a folder with very many entries", () => {
  it("is shown in part, more with each press", async () => {
    const many = Array.from({ length: 700 }, (_, i) => entry(`f${i}.txt`));
    render(<FileManager source={source({ rowsAtOnce: 300, list: async () => many })} />);
    await screen.findByText("f0.txt");
    expect(screen.queryByText("f300.txt")).toBeNull();
    fireEvent.click(screen.getByText("Show more (400 left)"));
    expect(screen.getByText("f300.txt")).toBeTruthy();
    fireEvent.click(screen.getByText("Show more (100 left)"));
    expect(screen.getByText("f699.txt")).toBeTruthy();
    expect(screen.queryByText(/Show more/)).toBeNull();
  });
});

describe("the editor", () => {
  it("saves what was read in that version, and goes on with the version it has then", async () => {
    const one = source();
    render(<FileManager source={one} />);
    await open();
    fireEvent.change(editor(), { target: { value: "motd=new" } });
    await act(async () => fireEvent.click(save()));
    expect(one.write).toHaveBeenLastCalledWith("server.properties", "motd=new", "v1");
    await act(async () => fireEvent.click(save()));
    expect(one.write).toHaveBeenLastCalledWith("server.properties", "motd=new", "v2");
  });

  it("has the browser ask before the page goes with changes that are not saved, and only then", async () => {
    const asks = () => {
      const event = new Event("beforeunload", { cancelable: true });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    };
    render(<FileManager source={source()} />);
    await open();
    expect(asks()).toBe(false);
    fireEvent.change(editor(), { target: { value: "motd=new" } });
    expect(asks()).toBe(true);
    await act(async () => fireEvent.click(save()));
    expect(asks()).toBe(false);
  });

  it("saves nothing before the file was read, or when it could not be", async () => {
    let answer!: (v: { content: string }) => void;
    const one = source({ read: vi.fn(() => new Promise<{ content: string }>((r) => (answer = r))) });
    const { unmount } = render(<FileManager source={one} />);
    await open();
    expect(save().disabled).toBe(true);
    expect(editor().readOnly).toBe(true);
    await act(async () => answer({ content: "x" }));
    expect(save().disabled).toBe(false);
    unmount();

    const failing = source({ read: vi.fn(async () => Promise.reject(new Error("CloudNet is away"))) });
    render(<FileManager source={failing} />);
    await open();
    expect(toast.error).toHaveBeenCalledWith("CloudNet is away");
    expect(save().disabled).toBe(true);
  });

  it("tells the second of two editors, who may take theirs or replace it knowingly", async () => {
    const write = vi.fn<FileSource["write"]>(async (_p, _c, seen) => {
      if (seen === "v1") throw new FileChangedError();
      return { version: "v3" };
    });
    const read = vi.fn(async () => ({ content: "motd=hi", version: "v1" }));
    render(<FileManager source={source({ write, read })} />);
    await open();
    fireEvent.change(editor(), { target: { value: "mine" } });
    await act(async () => fireEvent.click(save()));
    expect(await screen.findByText("The file has changed")).toBeTruthy();
    expect(toast.success).not.toHaveBeenCalled();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Overwrite with mine" })));
    expect(write).toHaveBeenLastCalledWith("server.properties", "mine", undefined);

    await act(async () => fireEvent.click(save()));
    write.mockRejectedValueOnce(new FileChangedError());
    await act(async () => fireEvent.click(save()));
    read.mockResolvedValueOnce({ content: "theirs", version: "v9" });
    await click(screen.findByRole("button", { name: "Load their version" }));
    await waitFor(() => expect(editor().value).toBe("theirs"));
  });

  it("asks before another file is opened over changes that are not saved", async () => {
    const read = vi.fn(async (path: string) => ({ content: path, version: "v1" }));
    const list = vi.fn(async () => [entry("server.properties"), entry("ops.json")]);
    render(<FileManager source={source({ read, list })} />);
    await open();
    fireEvent.change(editor(), { target: { value: "motd=new" } });
    // The open one again: nothing is read over the changes.
    await click(screen.findByRole("button", { name: "server.properties" }));
    expect(read).toHaveBeenCalledTimes(1);

    await open("ops.json");
    expect(screen.getByText(/server\.properties has changes that are not saved/)).toBeTruthy();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Cancel" })));
    expect(editor().value).toBe("motd=new");

    await open("ops.json");
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Discard" })));
    await waitFor(() => expect(screen.getByRole<HTMLTextAreaElement>("textbox", { name: "ops.json" }).value).toBe("ops.json"));

    // Saved changes are none any more.
    fireEvent.change(screen.getByRole("textbox", { name: "ops.json" }), { target: { value: "[]" } });
    await act(async () => fireEvent.click(save()));
    await open();
    expect(screen.queryByText(/not saved/)).toBeNull();
    await waitFor(() => expect(editor().value).toBe("server.properties"));
  });

  it.each([
    ["not-text", "This file is not plain text, so it is not opened here. Download it instead."],
    ["too-large", undefined],
  ] as const)("is not opened for a file that is %s: it is offered as a download", async (reason, said) => {
    render(<FileManager source={source({ read: async () => Promise.reject(new FileNotOpenedError(reason)) })} />);
    await open();
    expect(toast.error).toHaveBeenCalledWith(said ?? expect.any(String), expect.objectContaining({ action: expect.anything() }));
    expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
  });
});

describe("a new entry", () => {
  it("is a file that empties none of that name, or a folder", async () => {
    const write = vi.fn<FileSource["write"]>(async () => Promise.reject(new FileChangedError()));
    const makeFolder = vi.fn(async () => {});
    render(<FileManager source={source({ write, makeFolder, can: { makeFile: true, makeFolder: true } })} />);
    fireEvent.click(await screen.findByRole("button", { name: "New file" }));
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "../x" } });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Create" })));
    expect(write).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "server.properties" } });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Create" })));
    expect(write).toHaveBeenCalledWith("server.properties", "", NO_FILE);
    expect(await screen.findByText("There is already an entry with this name.")).toBeTruthy();
    cleanup();

    render(<FileManager source={source({ makeFolder, can: { makeFolder: true } })} />);
    fireEvent.click(await screen.findByRole("button", { name: "New folder" }));
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "worlds" } });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Create" })));
    expect(makeFolder).toHaveBeenCalledWith("worlds");
  });
});

describe("a source that lists by folder", () => {
  it("is asked for a folder when it is opened", async () => {
    const list = vi.fn(async (folder: string) => (folder === "" ? [entry("world", true)] : [entry(`${folder}/level.dat`)]));
    render(<FileManager source={source({ list, can: { listsByFolder: true } })} />);
    expect(list.mock.calls).toEqual([[""]]);
    await click(screen.findByText("world"));
    expect(list).toHaveBeenLastCalledWith("world");
    expect(await screen.findByText("level.dat")).toBeTruthy();
  });
});

describe("a drop", () => {
  const file = (name: string) => new File(["x"], name);
  /** What a browser gives for these: a folder is in `files` as well, as a file that cannot be read. */
  const dropped = (...all: { file: File; folder?: boolean }[]) => ({
    files: all.map((one) => one.file) as unknown as FileList,
    items: all.map(({ file: f, folder = false }) => ({
      kind: "file",
      getAsFile: () => f,
      webkitGetAsEntry: () => ({ isDirectory: folder, name: f.name }),
    })) as unknown as DataTransferItemList,
    getData: () => "",
  });
  const drop = async (on: HTMLElement, data: object) => {
    await act(async () => fireEvent.drop(on, { dataTransfer: data }));
  };

  it("tells the folders from the files, also where the browser names no entries", () => {
    const [a, b] = [file("a"), file("b")];
    expect(droppedFiles(dropped({ file: a }, { file: b, folder: true }))).toEqual({ files: [a], folders: ["b"] });
    const text = { kind: "string", getAsFile: () => null } as unknown as DataTransferItem;
    expect(droppedFiles({ files: [a] as unknown as FileList, items: [text] as unknown as DataTransferItemList })).toEqual({ files: [a], folders: [] });
  });

  it("of a folder is answered with what to do instead, and the files beside it go up", async () => {
    const s = source({ can: { upload: true }, folderDropHint: "Or as a zip." });
    render(<FileManager source={s} />);
    const row = await screen.findByText("server.properties");
    vi.mocked(toast.error).mockClear();
    await drop(row, dropped({ file: file("MyPlugin"), folder: true }, { file: file("a.txt") }));
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(toast.error).toHaveBeenCalledWith(
      "MyPlugin is a folder, and a folder cannot be uploaded as one. Open it and drop the files in it. Or as a zip.",
    );
    expect(vi.mocked(s.upload).mock.calls.map(([path]) => path)).toEqual(["a.txt"]);
    await drop(row, dropped({ file: file("x"), folder: true }, { file: file("y"), folder: true }));
    expect(vi.mocked(toast.error).mock.lastCall![0]).toMatch(/^2 of them are folders/);
    expect(s.upload).toHaveBeenCalledTimes(1);
  });

  it("is nothing where the source takes no uploads", async () => {
    render(<FileManager source={source()} />);
    const row = await screen.findByText("server.properties");
    vi.mocked(toast.error).mockClear();
    await drop(row, dropped({ file: file("x"), folder: true }));
    expect(toast.error).not.toHaveBeenCalled();
  });
});
