import { cn } from "@/lib/utils";

/**
 * Shimmering placeholder. Use instead of spinners for any load that may
 * exceed ~300ms so layout is reserved (no CLS) and the wait feels shorter.
 */
function Skeleton({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      className={cn(
        "animate-shimmer rounded-md bg-[length:200%_100%] bg-gradient-to-r from-foreground/[0.07] via-foreground/[0.14] to-foreground/[0.07]",
        className,
      )}
      {...props}
    />
  );
}

/** Convenience: N lines of text skeleton with a shorter trailing line. */
function SkeletonText({
  lines = 3,
  className,
}: {
  lines?: number;
  className?: string;
}) {
  return (
    <div className={cn("space-y-2", className)}>
      {Array.from({ length: lines }).map((_, i) => (
        <Skeleton
          key={i}
          className={cn("h-4", i === lines - 1 ? "w-2/3" : "w-full")}
        />
      ))}
    </div>
  );
}

export { Skeleton, SkeletonText };
