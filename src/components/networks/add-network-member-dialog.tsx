"use client";

import { useEffect, useRef, useState } from "react";
import { Loader2, Search, UserPlus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { useLocale } from "@/context/locale-context";
import { networkPermissionsOf, NETWORK_ROLES, type NetworkMemberRole } from "@/lib/networks/permissions";
import { networkErrorText } from "./error-text";

interface UserResult {
  _id: string;
  username: string;
}

export interface AddedMember {
  userId: string;
  username: string;
  role: NetworkMemberRole;
  addedAt: string;
}

/**
 * Adds a member to a network: a user found by a part of the name, and a
 * role (viewer unless chosen otherwise). The search is the
 * network's own (it needs network.members, and leaves out who is in the
 * network); users in `taken` are left out here as well, for a member added
 * since.
 */
export function AddNetworkMemberDialog({
  networkKey,
  open,
  taken,
  onOpenChange,
  onAdded,
}: {
  networkKey: string;
  open: boolean;
  /** Ids of the owner and the members. */
  taken: ReadonlySet<string>;
  onOpenChange: (open: boolean) => void;
  onAdded: (member: AddedMember) => void;
}) {
  const { t } = useLocale();
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<UserResult[]>([]);
  const [selected, setSelected] = useState<UserResult | null>(null);
  const [role, setRole] = useState<NetworkMemberRole>("viewer");
  const [searching, setSearching] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const latest = useRef(0);

  useEffect(() => {
    if (!open) {
      latest.current += 1;
      if (timer.current) clearTimeout(timer.current);
      setSearching(false);
      setQuery("");
      setResults([]);
      setSelected(null);
      setRole("viewer");
      setError(null);
      setBusy(false);
    }
  }, [open]);

  useEffect(
    () => () => {
      latest.current += 1;
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );

  const onQuery = (value: string) => {
    setQuery(value);
    setSelected(null);
    setError(null);
    if (timer.current) clearTimeout(timer.current);
    const ask = ++latest.current;
    if (!value.trim()) {
      setResults([]);
      setSearching(false);
      return;
    }
    setSearching(true);
    timer.current = setTimeout(async () => {
      try {
        const res = await fetch(`/api/networks/${networkKey}/user-search?q=${encodeURIComponent(value.trim())}`, {
          cache: "no-store",
        });
        const body = res.ok ? ((await res.json().catch(() => ({}))) as { users?: UserResult[] }) : {};
        if (ask === latest.current) setResults(Array.isArray(body.users) ? body.users : []);
      } catch {
        if (ask === latest.current) setResults([]);
      } finally {
        if (ask === latest.current) setSearching(false);
      }
    }, 300);
  };

  const add = async () => {
    if (!selected) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/networks/${networkKey}/members`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userId: selected._id, role }),
      });
      const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (!res.ok) {
        setError(networkErrorText(body, t, t("networks.members.errors.add")));
        return;
      }
      onAdded(body as unknown as AddedMember);
      onOpenChange(false);
    } catch {
      setError(t("networks.members.errors.add"));
    } finally {
      setBusy(false);
    }
  };

  const shown = results.filter((u) => !taken.has(u._id));

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{t("networks.members.dialog.title")}</DialogTitle>
          <DialogDescription>{t("networks.members.dialog.description")}</DialogDescription>
        </DialogHeader>

        <div className="space-y-5">
          <div className="space-y-1.5">
            <div className="relative">
              <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                className="pl-9"
                aria-label={t("networks.members.dialog.search")}
                placeholder={t("networks.members.dialog.search")}
                value={query}
                autoComplete="off"
                onChange={(e) => onQuery(e.target.value)}
              />
              {searching && (
                <Loader2 className="absolute right-3 top-1/2 h-4 w-4 -translate-y-1/2 animate-spin text-muted-foreground" />
              )}
            </div>
            {!selected && shown.length > 0 && (
              <div className="overflow-hidden rounded-md border border-border bg-popover shadow-z2">
                {shown.map((u) => (
                  <button
                    key={u._id}
                    type="button"
                    onClick={() => {
                      setSelected(u);
                      setQuery(u.username);
                    }}
                    className="flex w-full items-center gap-3 px-3 py-2 text-sm transition-colors hover:bg-accent"
                  >
                    <span aria-hidden className="flex h-7 w-7 items-center justify-center rounded-full bg-secondary text-xs font-semibold uppercase text-secondary-foreground">
                      {u.username[0]}
                    </span>
                    {u.username}
                  </button>
                ))}
              </div>
            )}
            {!selected && !searching && query.trim() && shown.length === 0 && (
              <p className="px-1 text-xs text-muted-foreground">{t("networks.members.dialog.noUsers")}</p>
            )}
          </div>

          <div className="space-y-1.5">
            <label htmlFor="network-member-role" className="text-sm font-medium text-foreground/80">
              {t("networks.members.dialog.role")}
            </label>
            <select
              id="network-member-role"
              value={role}
              onChange={(e) => setRole(NETWORK_ROLES.find((r) => r === e.target.value) ?? "viewer")}
              className="h-10 w-full rounded-md border border-input bg-card px-3 text-sm focus-visible:border-ring focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-ring/25"
            >
              {NETWORK_ROLES.map((r) => (
                <option key={r} value={r}>
                  {t(`networks.roles.${r}`)}
                </option>
              ))}
            </select>
            <p className="text-xs text-muted-foreground">
              {t(`networks.members.roleDesc.${role}`)}
              {networkPermissionsOf(role).has("network.templates") && ` ${t("networkTemplates.rolesRunCode")}`}
            </p>
          </div>

          {error && <p className="text-sm text-destructive">{error}</p>}

          <Button className="w-full" onClick={() => void add()} disabled={!selected || busy}>
            {busy ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <UserPlus className="mr-2 h-4 w-4" />}
            {selected
              ? t("networks.members.dialog.add", { name: selected.username, role: t(`networks.roles.${role}`) })
              : t("networks.members.dialog.selectUser")}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
