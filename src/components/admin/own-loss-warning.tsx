"use client";

import { TriangleAlert } from "lucide-react";
import { useLocale } from "@/context/locale-context";
import { gainsOf, holdsEverything, type Held } from "@/lib/grant-rules";
import type { AdminRoleResponse, PermissionEntry } from "@/lib/api/types";

/** Roles by name, in the order their entries count in (see heldWith). */
export function rolesByName(roles: AdminRoleResponse[]): Map<string, PermissionEntry[]> {
  const sorted = [...roles].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return new Map(sorted.map((r) => [r.name, r.permissions]));
}

/** So many of the lost permissions are named. */
const NAMED = 5;

/**
 * Before someone saves a change that takes something from themselves: they
 * cannot give it back to themselves, as nobody gives what they do not hold.
 * From the only account that holds everything the server takes nothing. Shows
 * nothing for a change that takes nothing.
 */
export function OwnLossWarning({ before, after, onlySuperadmin }: { before: Held; after: Held; onlySuperadmin: boolean }) {
  const { t } = useLocale();
  // What the change undone would give: what it takes.
  const lost = gainsOf(after, before).map((g) => g.under ?? g.name);
  if (lost.length === 0) return null;

  const names = lost.slice(0, NAMED).join(", ") + (lost.length > NAMED ? ", …" : "");
  return (
    <div
      role="alert"
      className="flex items-start gap-2 rounded-lg border border-warning/40 bg-warning-muted px-3 py-2 text-sm text-foreground"
    >
      <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0 text-warning" aria-hidden />
      <p className="min-w-0 break-words">
        {onlySuperadmin && !holdsEverything(after) ? t("admin.ownLoss.refused") : t("admin.ownLoss.warning", { names })}
      </p>
    </div>
  );
}
