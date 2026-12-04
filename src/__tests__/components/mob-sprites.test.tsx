// @vitest-environment jsdom
import { describe, it, expect, afterEach } from "vitest";
import { render, screen, cleanup } from "@testing-library/react";
import { HoppingSheep, PoppingMob, withMob } from "@/components/ui/mob-sprites";

afterEach(cleanup);

describe.each([
  ["the hopping sheep", HoppingSheep, "sheep"],
  ["the popping mob", PoppingMob, "popper"],
] as const)("%s", (_name, Mob, kind) => {
  it("is a picture made of pixels", () => {
    const { container } = render(<Mob />);

    const mob = container.querySelector(`[data-mob="${kind}"]`);
    expect(mob).not.toBeNull();
    expect(mob!.querySelectorAll("svg rect").length).toBeGreaterThan(10);
  });

  it("is decoration: a screen reader is told the notification's text, not about the mob", () => {
    const { container } = render(<Mob />);

    expect(container.querySelector("[data-mob]")?.getAttribute("aria-hidden")).toBe("true");
    expect(screen.queryByRole("img")).toBeNull();
  });
});

describe("withMob", () => {
  it("puts the mob where a notification's icon goes, in a spot big enough for it", () => {
    const options = withMob(<HoppingSheep />);

    const { container } = render(<>{options.icon}</>);
    expect(container.querySelector('[data-mob="sheep"]')).not.toBeNull();
    expect(options.classNames.icon).toBe("mob-toast-icon");
  });
});
