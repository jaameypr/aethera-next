"use client";

import * as React from "react";
import * as SwitchPrimitives from "@radix-ui/react-switch";
import { cn } from "@/lib/utils";

/**
 * The thumb stretches while pressed and springs across on toggle, so the
 * control answers the pointer before the state has even changed.
 */
const Switch = React.forwardRef<
  React.ComponentRef<typeof SwitchPrimitives.Root>,
  React.ComponentPropsWithoutRef<typeof SwitchPrimitives.Root>
>(({ className, ...props }, ref) => (
  <SwitchPrimitives.Root
    className={cn(
      "focus-ring group peer inline-flex h-[26px] w-11 shrink-0 cursor-pointer items-center rounded-full p-0.5 transition-colors duration-200 ease-out disabled:cursor-not-allowed disabled:opacity-50 data-[state=checked]:bg-brand data-[state=unchecked]:bg-foreground/20",
      className,
    )}
    {...props}
    ref={ref}
  >
    <SwitchPrimitives.Thumb
      className={cn(
        "spring-snappy pointer-events-none block h-[22px] w-[22px] rounded-full bg-white shadow-z2 transition-[translate,width] data-[state=checked]:translate-x-[18px] data-[state=unchecked]:translate-x-0 group-active:w-[27px] group-active:data-[state=checked]:translate-x-[13px]",
      )}
    />
  </SwitchPrimitives.Root>
));
Switch.displayName = SwitchPrimitives.Root.displayName;

export { Switch };
