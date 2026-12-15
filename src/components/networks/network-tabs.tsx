"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useLocale } from "@/context/locale-context";
import { cn } from "@/lib/utils";
import { networkTabHref, type NetworkTabId } from "@/lib/networks/tabs";

/**
 * The tabs of a network's page: plain links to the tab pages, so each page
 * is gated on the server on its own. `tabs` is what the user's role may
 * open and what is built (visibleTabs); the active one is marked.
 */
export function NetworkTabs({ networkKey, tabs }: { networkKey: string; tabs: NetworkTabId[] }) {
  const { t } = useLocale();
  const pathname = usePathname();
  return (
    <nav aria-label={t("networks.tabs.label")} className="flex flex-wrap gap-1 border-b border-border">
      {tabs.map((id) => {
        const href = networkTabHref(networkKey, id);
        // Every tab's page lies under the overview's.
        const active = pathname === href || (id !== "overview" && pathname.startsWith(`${href}/`));
        return (
          <Link
            key={id}
            href={href}
            aria-current={active ? "page" : undefined}
            className={cn(
              "focus-ring -mb-px rounded-t-md border-b-2 px-4 py-2 text-sm font-medium transition-colors",
              active
                ? "border-brand text-foreground"
                : "border-transparent text-muted-foreground hover:bg-accent/60 hover:text-foreground",
            )}
          >
            {t(`networks.tabs.${id}`)}
          </Link>
        );
      })}
    </nav>
  );
}
