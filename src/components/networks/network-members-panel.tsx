"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Crown, Loader2, Trash2, UserPlus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useLocale } from "@/context/locale-context";
import { NETWORK_ROLES, type NetworkMemberRole } from "@/lib/networks/permissions";
import { AddNetworkMemberDialog, type AddedMember } from "./add-network-member-dialog";
import { networkErrorText } from "./error-text";
import { RoleBadge } from "./network-card";

interface MembersAnswer {
  owner: { userId: string; username: string };
  members: AddedMember[];
  canManage: boolean;
}

/**
 * The Members tab (#57): the owner first, without controls, then the
 * members with their roles. Who holds network.members (`canManage`, from
 * the server) can change a role, remove a member and add one; for everyone
 * else those controls are not drawn. The server checks on every call.
 */
export function NetworkMembersPanel({ networkKey }: { networkKey: string }) {
  const { t } = useLocale();
  const router = useRouter();
  // The loader must not change with the router object, or it would load again at every render.
  const routerRef = useRef(router);
  useEffect(() => {
    routerRef.current = router;
  });
  const [data, setData] = useState<MembersAnswer | null>(null);
  const [failed, setFailed] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [removing, setRemoving] = useState<AddedMember | null>(null);
  const [adding, setAdding] = useState(false);
  const mounted = useRef(true);

  const load = useCallback(async () => {
    try {
      const res = await fetch(`/api/networks/${networkKey}/members`, { cache: "no-store" });
      // Not in the network any more (an admin removed itself): nothing here to show.
      if (res.status === 404) {
        routerRef.current.replace("/networks");
        return;
      }
      if (!res.ok) throw new Error(String(res.status));
      const body = (await res.json()) as MembersAnswer;
      if (!mounted.current) return;
      setData(body);
      setFailed(false);
    } catch {
      if (mounted.current) setFailed(true);
    }
  }, [networkKey]);

  useEffect(() => {
    mounted.current = true;
    void load();
    return () => {
      mounted.current = false;
    };
  }, [load]);

  /** A failed change: its text, and the list again when someone else changed the member meanwhile. */
  const failedWith = async (res: Response, fallback: string) => {
    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    // The network is gone for this user (removed, or it was deleted): nothing here to show.
    if (res.status === 404 && body.code === "NETWORK_NOT_FOUND") {
      routerRef.current.replace("/networks");
      return;
    }
    setError(networkErrorText(body, t, fallback));
    if (body.code === "MEMBER_CHANGED" || body.code === "NOT_MEMBER") await load();
  };

  const changeRole = async (member: AddedMember, role: NetworkMemberRole) => {
    setBusy(member.userId);
    setError(null);
    try {
      const res = await fetch(`/api/networks/${networkKey}/members/${member.userId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ role }),
      });
      if (!res.ok) {
        await failedWith(res, t("networks.members.errors.role"));
        return;
      }
      setData((d) => d && { ...d, members: d.members.map((m) => (m.userId === member.userId ? { ...m, role } : m)) });
      toast.success(t("networks.members.roleChanged"));
      // The user's own right may be the one that changed.
      await load();
    } catch {
      setError(t("networks.members.errors.role"));
    } finally {
      setBusy(null);
    }
  };

  const remove = async () => {
    if (!removing) return;
    const member = removing;
    setBusy(member.userId);
    setError(null);
    try {
      const res = await fetch(`/api/networks/${networkKey}/members/${member.userId}`, { method: "DELETE" });
      if (!res.ok) {
        await failedWith(res, t("networks.members.errors.remove"));
        return;
      }
      setData((d) => d && { ...d, members: d.members.filter((m) => m.userId !== member.userId) });
      toast.success(t("networks.members.removed", { name: member.username }));
      await load();
    } catch {
      setError(t("networks.members.errors.remove"));
    } finally {
      setBusy(null);
      setRemoving(null);
    }
  };

  if (!data) {
    return failed ? (
      <p className="text-sm text-destructive">{t("networks.members.errors.load")}</p>
    ) : (
      <p className="flex items-center gap-2 text-sm text-muted-foreground">
        <Loader2 className="h-4 w-4 animate-spin" />
        {t("common.loading")}
      </p>
    );
  }

  const { canManage } = data;
  const taken = new Set([data.owner.userId, ...data.members.map((m) => m.userId)]);

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <h2 className="text-lg font-semibold">{t("networks.members.title")}</h2>
        {canManage && (
          <Button size="sm" variant="outline" onClick={() => setAdding(true)}>
            <UserPlus className="mr-1.5 h-4 w-4" />
            {t("networks.members.add")}
          </Button>
        )}
      </div>

      {error && <p className="text-sm text-destructive">{error}</p>}
      {canManage && <p className="max-w-2xl text-xs text-muted-foreground">{t("networkTemplates.rolesRunCode")}</p>}

      <div className="space-y-2">
        <Card>
          <CardContent className="flex items-center gap-3 px-4 py-3">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-warning-muted text-sm font-bold uppercase text-warning">
              {data.owner.username[0]}
            </div>
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm font-medium" title={data.owner.username}>{data.owner.username}</p>
              <RoleBadge role="owner" />
            </div>
            <Crown className="h-4 w-4 text-warning" aria-hidden />
          </CardContent>
        </Card>

        {data.members.length === 0 && (
          <p className="py-4 text-center text-sm text-muted-foreground">
            {canManage ? t("networks.members.noneAdd") : t("networks.members.none")}
          </p>
        )}

        {data.members.map((m) => (
          <Card key={m.userId} data-testid="network-member-row">
            <CardContent className="flex items-center gap-3 px-4 py-3">
              <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-secondary text-sm font-bold uppercase text-foreground/80">
                {m.username[0]}
              </div>
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-medium" title={m.username}>{m.username}</p>
                <RoleBadge role={m.role} />
              </div>
              {canManage && (
                <>
                  <select
                    aria-label={t("networks.members.roleOf", { name: m.username })}
                    value={m.role}
                    disabled={busy === m.userId}
                    onChange={(e) => {
                      const role = NETWORK_ROLES.find((r) => r === e.target.value);
                      if (role && role !== m.role) void changeRole(m, role);
                    }}
                    className="h-8 w-32 rounded-md border border-input bg-card px-2 text-xs focus-visible:border-ring focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-ring/25"
                  >
                    {NETWORK_ROLES.map((r) => (
                      <option key={r} value={r}>
                        {t(`networks.roles.${r}`)}
                      </option>
                    ))}
                  </select>
                  <Button
                    variant="ghost"
                    size="icon"
                    className="h-8 w-8 text-muted-foreground hover:bg-destructive-muted hover:text-destructive"
                    aria-label={t("networks.members.removeOf", { name: m.username })}
                    disabled={busy === m.userId}
                    onClick={() => setRemoving(m)}
                  >
                    <Trash2 className="h-4 w-4" />
                  </Button>
                </>
              )}
            </CardContent>
          </Card>
        ))}
      </div>

      {canManage && (
        <>
          <AddNetworkMemberDialog
            networkKey={networkKey}
            open={adding}
            taken={taken}
            onOpenChange={setAdding}
            onAdded={(member) => {
              setData((d) => d && { ...d, members: [...d.members, member] });
              toast.success(t("networks.members.added", { name: member.username }));
            }}
          />

          <Dialog open={!!removing} onOpenChange={(next) => !next && setRemoving(null)}>
            <DialogContent>
              <DialogHeader>
                <DialogTitle>{t("networks.members.removeTitle")}</DialogTitle>
                <DialogDescription>{t("networks.members.removeDesc", { name: removing?.username ?? "" })}</DialogDescription>
              </DialogHeader>
              <DialogFooter>
                <Button variant="outline" onClick={() => setRemoving(null)} disabled={busy !== null}>
                  {t("networks.members.cancel")}
                </Button>
                <Button variant="destructive" onClick={() => void remove()} disabled={busy !== null}>
                  {busy !== null && <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />}
                  {t("networks.members.remove")}
                </Button>
              </DialogFooter>
            </DialogContent>
          </Dialog>
        </>
      )}
    </div>
  );
}
