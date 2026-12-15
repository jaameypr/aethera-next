// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, cleanup, render } from "@testing-library/react";
import { Canvas } from "@/components/networks/diagram/canvas";
import { placeServices } from "@/components/networks/diagram/model";
import { logicalPicture, physicalPicture } from "@/components/networks/diagram/network-picture";
import type { Picture } from "@/components/networks/diagram/picture";
import { buildT, getTranslations } from "@/lib/i18n/index";
import { largeNetwork, network } from "../networks/diagram-fixture";

// The renderer, with boxes that have a size as in a browser: the diagram
// library measures each one then, and draws no line to a box it measured
// wrong. jsdom alone has no sizes and never gets there.

vi.mock("@/context/locale-context", async () => {
  const i18n = await vi.importActual<typeof import("@/lib/i18n/index")>("@/lib/i18n/index");
  const value = { locale: "en", t: i18n.buildT(i18n.getTranslations("en")), setLocale: vi.fn(), isPending: false };
  return { useLocale: () => value };
});
vi.mock("@/context/theme-context", () => ({ useTheme: () => ({ theme: "light", setTheme: vi.fn() }) }));

const words = { t: buildT(getTranslations("en")), locale: "en" };
const sizes = { offsetWidth: "width", offsetHeight: "height" } as const;
const original = Object.fromEntries(
  Object.keys(sizes).map((name) => [name, Object.getOwnPropertyDescriptor(HTMLElement.prototype, name)!]),
);

beforeEach(() => {
  for (const [name, side] of Object.entries(sizes)) {
    Object.defineProperty(HTMLElement.prototype, name, {
      configurable: true,
      // As a browser answers: whole pixels.
      get(this: HTMLElement) {
        return Math.round(parseFloat(this.style[side]) || 800);
      },
    });
  }
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(private tell: (entries: { target: Element }[]) => void) {}
      observe(target: Element) {
        queueMicrotask(() => this.tell([{ target }]));
      }
      unobserve() {}
      disconnect() {}
    },
  );
  vi.stubGlobal("DOMMatrixReadOnly", class { m22 = 1; });
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  for (const [name, descriptor] of Object.entries(original)) Object.defineProperty(HTMLElement.prototype, name, descriptor);
});

const draw = async (picture: Picture) => {
  const drawn = render(<Canvas picture={picture} label="A diagram" />);
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  return drawn;
};
const pathsOf = (container: HTMLElement) =>
  [...container.querySelectorAll(".react-flow__edge-path")].map((path) => path.getAttribute("d")).sort();

describe("the renderer", () => {
  const small = network();
  const large = largeNetwork();
  it.each<[string, Picture]>([
    ["the game modes", logicalPicture(small, placeServices(null, small), words)],
    ["the nodes", physicalPicture(small, placeServices(null, small), words)],
    ["a large network", logicalPicture(large, placeServices(null, large), words)],
  ])("draws every line of %s, after the boxes were measured too", async (_, picture) => {
    const { container } = await draw(picture);
    expect(picture.lines.length).toBeGreaterThan(3);
    expect(pathsOf(container)).toEqual(picture.lines.map((l) => l.path).sort());
    expect(container.querySelectorAll(".react-flow__node")).toHaveLength(picture.boxes.length);
  });

  it("keeps them when the next state comes", async () => {
    const places = placeServices(null, small);
    const { container, rerender } = await draw(logicalPicture(small, places, words));
    const next = logicalPicture({ ...small, readAt: 1, services: small.services.map((s) => ({ ...s, players: 1 })) }, places, words);
    await act(async () => {
      rerender(<Canvas picture={next} label="A diagram" />);
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(pathsOf(container)).toEqual(next.lines.map((l) => l.path).sort());
  });
});
