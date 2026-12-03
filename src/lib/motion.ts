import type { Transition, Variants } from "framer-motion";

/**
 * Motion tokens for framer-motion — the JS twin of the `spring-*` CSS
 * utilities in globals.css.
 *
 * Springs are described the way Apple's frameworks describe them: a
 * perceptual duration plus a bounce amount, instead of raw stiffness and
 * damping. Guidance (HIG → Motion):
 *   - smooth: default for anything that moves or resizes. No overshoot.
 *   - snappy: direct feedback to a tap/click (selection pills, toggles).
 *   - bouncy: rare, celebratory moments only (success confirmation).
 * Keep motion brief and interruptible; never make someone wait for it.
 */
export const spring = {
  smooth: { type: "spring", visualDuration: 0.35, bounce: 0 },
  snappy: { type: "spring", visualDuration: 0.28, bounce: 0.15 },
  bouncy: { type: "spring", visualDuration: 0.4, bounce: 0.3 },
} as const satisfies Record<string, Transition>;

/** Quick opacity-only exit: things leave faster than they arrive. */
export const exitFade: Transition = { duration: 0.14, ease: [0.4, 0, 1, 1] };

/** Page / panel content arriving: short rise + fade. */
export const riseIn: Variants = {
  hidden: { opacity: 0, y: 8 },
  visible: { opacity: 1, y: 0, transition: spring.smooth },
  exit: { opacity: 0, transition: exitFade },
};

/** Overlay growing out of its trigger. */
export const popIn: Variants = {
  hidden: { opacity: 0, scale: 0.96 },
  visible: { opacity: 1, scale: 1, transition: spring.snappy },
  exit: { opacity: 0, scale: 0.98, transition: exitFade },
};
