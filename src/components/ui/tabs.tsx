"use client";

import * as React from "react";
import * as TabsPrimitive from "@radix-ui/react-tabs";
import { motion } from "framer-motion";

import { cn } from "@/lib/utils";
import { spring } from "@/lib/motion";

/**
 * Tabs with a selection pill that travels between triggers.
 *
 * The pill is one shared element (framer-motion `layoutId`), so changing
 * tab moves the same object instead of swapping two backgrounds — the
 * continuity HIG asks for: motion that shows what changed.
 */
interface TabsContextValue {
  active?: string;
  pillId: string;
  orientation: "horizontal" | "vertical";
}

const TabsContext = React.createContext<TabsContextValue>({
  pillId: "tabs",
  orientation: "horizontal",
});

const Tabs = React.forwardRef<
  React.ComponentRef<typeof TabsPrimitive.Root>,
  React.ComponentPropsWithoutRef<typeof TabsPrimitive.Root>
>(({ value, defaultValue, onValueChange, orientation = "horizontal", ...props }, ref) => {
  const [inner, setInner] = React.useState(defaultValue);
  const pillId = React.useId();
  const active = value ?? inner;

  const handleChange = React.useCallback(
    (next: string) => {
      setInner(next);
      onValueChange?.(next);
    },
    [onValueChange],
  );

  return (
    <TabsContext.Provider value={{ active, pillId, orientation }}>
      <TabsPrimitive.Root
        ref={ref}
        orientation={orientation}
        {...(value !== undefined ? { value } : { defaultValue })}
        onValueChange={handleChange}
        {...props}
      />
    </TabsContext.Provider>
  );
});
Tabs.displayName = TabsPrimitive.Root.displayName;

interface BareProp {
  /**
   * Skip the default layout classes (segmented bar / vertical list) and
   * lay the element out entirely through `className` — for tab bars whose
   * shape changes with the breakpoint.
   */
  bare?: boolean;
}

const TabsList = React.forwardRef<
  React.ComponentRef<typeof TabsPrimitive.List>,
  React.ComponentPropsWithoutRef<typeof TabsPrimitive.List> & BareProp
>(({ className, bare = false, ...props }, ref) => {
  const { orientation } = React.useContext(TabsContext);
  return (
    <TabsPrimitive.List
      ref={ref}
      className={cn(
        "text-muted-foreground",
        !bare &&
          (orientation === "horizontal"
            ? "inline-flex h-11 max-w-full items-center justify-start gap-1 overflow-x-auto rounded-lg bg-secondary p-1 scrollbar-none"
            : "flex flex-col gap-0.5"),
        className,
      )}
      {...props}
    />
  );
});
TabsList.displayName = TabsPrimitive.List.displayName;

const TabsTrigger = React.forwardRef<
  React.ComponentRef<typeof TabsPrimitive.Trigger>,
  React.ComponentPropsWithoutRef<typeof TabsPrimitive.Trigger> & BareProp
>(({ className, children, value, bare = false, ...props }, ref) => {
  const { active, pillId, orientation } = React.useContext(TabsContext);
  const isActive = active === value;

  return (
    <TabsPrimitive.Trigger
      ref={ref}
      value={value}
      className={cn(
        "focus-ring relative inline-flex shrink-0 cursor-pointer items-center whitespace-nowrap rounded-md text-sm font-medium transition-colors duration-150 hover:text-foreground disabled:pointer-events-none disabled:opacity-50 data-[state=active]:text-foreground",
        !bare &&
          (orientation === "horizontal"
            ? "h-9 justify-center px-3.5"
            : "h-9 w-full justify-start px-3"),
        className,
      )}
      {...props}
    >
      {isActive && (
        <motion.span
          layoutId={`tab-pill-${pillId}`}
          transition={spring.snappy}
          className="absolute inset-0 rounded-[inherit] border border-border bg-card shadow-z1 inset-shadow-edge dark:bg-white/[0.12]"
        />
      )}
      <span className="relative z-10 inline-flex items-center gap-2 [&_svg]:size-4 [&_svg]:shrink-0">
        {children}
      </span>
    </TabsPrimitive.Trigger>
  );
});
TabsTrigger.displayName = TabsPrimitive.Trigger.displayName;

const TabsContent = React.forwardRef<
  React.ComponentRef<typeof TabsPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof TabsPrimitive.Content>
>(({ className, ...props }, ref) => (
  <TabsPrimitive.Content
    ref={ref}
    className={cn(
      "mt-4 focus-visible:outline-none data-[state=active]:animate-fade-in",
      className,
    )}
    {...props}
  />
));
TabsContent.displayName = TabsPrimitive.Content.displayName;

export { Tabs, TabsList, TabsTrigger, TabsContent };
