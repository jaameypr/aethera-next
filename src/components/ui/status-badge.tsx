import { cn } from "@/lib/utils";

type BadgeVariant = "enabled" | "disabled" | "running" | "stopped" | "default";

const variantStyles: Record<BadgeVariant, string> = {
  enabled: "bg-success-muted text-success",
  disabled: "bg-muted text-muted-foreground",
  running: "bg-brand-muted text-brand",
  stopped: "bg-destructive-muted text-destructive",
  default: "bg-secondary text-foreground/80",
};

/* States that represent a live / active condition get an animated pulse ring. */
const pulsingVariants = new Set<BadgeVariant>(["running", "enabled"]);

interface StatusBadgeProps {
  variant: BadgeVariant;
  children: React.ReactNode;
  className?: string;
  /** Force-hide the leading dot (e.g. when used purely as a label chip). */
  hideDot?: boolean;
}

export function StatusBadge({
  variant,
  children,
  className,
  hideDot = false,
}: StatusBadgeProps) {
  const pulses = pulsingVariants.has(variant);

  return (
    <span
      className={cn(
        "inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs font-medium",
        variantStyles[variant],
        className,
      )}
    >
      {!hideDot && (
        <span className="relative flex h-1.5 w-1.5 shrink-0">
          {pulses && (
            <span className="absolute inline-flex h-full w-full animate-pulse-ring rounded-full bg-current" />
          )}
          <span className="relative inline-flex h-1.5 w-1.5 rounded-full bg-current" />
        </span>
      )}
      {children}
    </span>
  );
}
