"use client";

import { MotionConfig } from "framer-motion";
import { spring } from "@/lib/motion";

/**
 * App-wide motion defaults. `reducedMotion="user"` makes every
 * framer-motion animation honour the OS "Reduce Motion" setting:
 * transforms and layout animations are skipped, opacity still fades.
 */
export function MotionProvider({ children }: { children: React.ReactNode }) {
  return (
    <MotionConfig reducedMotion="user" transition={spring.smooth}>
      {children}
    </MotionConfig>
  );
}
