"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import * as DialogPrimitive from "@radix-ui/react-dialog";
import { CornerDownLeft, Search, type LucideIcon } from "lucide-react";
import { useLocale } from "@/context/locale-context";
import { cn } from "@/lib/utils";

export interface PaletteItem {
  id: string;
  label: string;
  /** Section heading the item is listed under. */
  group: string;
  href: string;
  icon: LucideIcon;
  /** Opens in a new tab (docker module launchers). */
  external?: boolean;
}

interface CommandPaletteProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  items: PaletteItem[];
}

/**
 * Jump-to palette (⌘K / Ctrl+K). One field, one list: type a few letters,
 * press Return. Everything reachable from the sidebar is reachable here.
 */
export function CommandPalette({ open, onOpenChange, items }: CommandPaletteProps) {
  const { t } = useLocale();

  return (
    <DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="scrim fixed inset-0 z-50 data-[state=closed]:animate-fade-out data-[state=open]:animate-fade-in" />
        <DialogPrimitive.Content
          aria-describedby={undefined}
          className="glass-thick fixed left-1/2 top-[12vh] z-50 w-[calc(100%-2rem)] max-w-xl origin-top -translate-x-1/2 overflow-hidden rounded-2xl text-popover-foreground outline-none data-[state=closed]:animate-out data-[state=open]:animate-in"
        >
          <DialogPrimitive.Title className="sr-only">
            {t("nav.search")}
          </DialogPrimitive.Title>
          {/* Mounted only while open, so every opening starts clean. */}
          <PaletteBody items={items} onClose={() => onOpenChange(false)} />
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}

function PaletteBody({
  items,
  onClose,
}: {
  items: PaletteItem[];
  onClose: () => void;
}) {
  const { t } = useLocale();
  const router = useRouter();
  const [query, setQuery] = useState("");
  const [cursor, setCursor] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);

  const results = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return items;
    return items.filter(
      (item) =>
        item.label.toLowerCase().includes(q) ||
        item.group.toLowerCase().includes(q),
    );
  }, [items, query]);

  // Never point past the end of a list that just got shorter.
  const index = Math.min(cursor, Math.max(0, results.length - 1));

  // Keep the highlighted row in view while arrowing through the list.
  useEffect(() => {
    listRef.current
      ?.querySelector<HTMLElement>(`[data-index="${index}"]`)
      ?.scrollIntoView({ block: "nearest" });
  }, [index]);

  const go = (item: PaletteItem | undefined) => {
    if (!item) return;
    onClose();
    if (item.external) window.open(item.href, "_blank", "noopener,noreferrer");
    else router.push(item.href);
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setCursor(results.length ? (index + 1) % results.length : 0);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setCursor(results.length ? (index - 1 + results.length) % results.length : 0);
    } else if (e.key === "Enter") {
      e.preventDefault();
      go(results[index]);
    }
  };

  return (
    <div onKeyDown={onKeyDown}>
      <div className="flex items-center gap-3 border-b border-border px-4">
        <Search className="h-4 w-4 shrink-0 text-muted-foreground" />
        <input
          autoFocus
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setCursor(0);
          }}
          placeholder={t("nav.searchPlaceholder")}
          className="h-14 w-full bg-transparent text-base outline-none placeholder:text-muted-foreground"
          role="combobox"
          aria-expanded
          aria-controls="command-palette-list"
          aria-activedescendant={
            results[index] ? `palette-${results[index].id}` : undefined
          }
        />
      </div>

      <div
        ref={listRef}
        id="command-palette-list"
        role="listbox"
        className="max-h-[min(22rem,55vh)] overflow-y-auto p-2"
      >
        {results.length === 0 ? (
          <p className="px-3 py-8 text-center text-sm text-muted-foreground">
            {t("nav.searchEmpty", { query: query.trim() })}
          </p>
        ) : (
          results.map((item, i) => {
            const showGroup = i === 0 || results[i - 1].group !== item.group;
            const Icon = item.icon;
            const active = i === index;
            return (
              <div key={item.id}>
                {showGroup && (
                  <p className="px-3 pb-1 pt-3 text-xs font-medium text-muted-foreground">
                    {item.group}
                  </p>
                )}
                <button
                  type="button"
                  id={`palette-${item.id}`}
                  role="option"
                  aria-selected={active}
                  data-index={i}
                  onPointerMove={() => setCursor(i)}
                  onClick={() => go(item)}
                  className={cn(
                    "flex h-11 w-full cursor-pointer items-center gap-3 rounded-md px-3 text-left text-sm outline-none transition-colors duration-75",
                    active ? "bg-accent text-foreground" : "text-foreground/80",
                  )}
                >
                  <Icon
                    className={cn(
                      "h-4 w-4 shrink-0",
                      active ? "text-brand" : "text-muted-foreground",
                    )}
                  />
                  <span className="min-w-0 flex-1 truncate">{item.label}</span>
                  {active && (
                    <span className="flex items-center gap-1 text-xs text-muted-foreground">
                      <CornerDownLeft className="h-3.5 w-3.5" />
                      {t("nav.searchHint")}
                    </span>
                  )}
                </button>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}
