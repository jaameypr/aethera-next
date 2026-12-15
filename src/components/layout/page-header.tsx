import * as React from "react";
import { cn } from "@/lib/utils";

interface PageHeaderProps {
  title: React.ReactNode;
  /** One plain sentence: what this page is for, or its current state. */
  description?: React.ReactNode;
  /** Primary actions, right-aligned (stacked under the title on phones). */
  actions?: React.ReactNode;
  /** Inline next to the title — a status badge, a count. */
  badge?: React.ReactNode;
  className?: string;
}

/**
 * The one header every page uses, so the title, its explanation and the
 * main action are always in the same place.
 */
export function PageHeader({
  title,
  description,
  actions,
  badge,
  className,
}: PageHeaderProps) {
  return (
    <div
      className={cn(
        "flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between",
        className,
      )}
    >
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
          <h1 className="wrap-anywhere text-[1.75rem] font-semibold leading-tight tracking-tight text-foreground sm:truncate">
            {title}
          </h1>
          {badge}
        </div>
        {description && (
          <div className="mt-1.5 max-w-[70ch] text-sm text-muted-foreground">
            {description}
          </div>
        )}
      </div>
      {actions && (
        <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div>
      )}
    </div>
  );
}
