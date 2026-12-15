"use client";

import { useEffect, useState, useTransition } from "react";
import { toast } from "sonner";
import {
  UserPlus, Crown, Shield, Wrench, Eye, ChevronDown,
  ChevronUp, Trash2, Server, Check, Loader2,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "@/components/ui/dialog";
import { InviteMemberDialog } from "@/components/projects/InviteMemberDialog";
import {
  removeProjectMemberAction,
  updateProjectMemberRoleAction,
} from "@/app/(app)/actions/projects";
import {
  grantServerAccessAction,
  updateServerAccessAction,
  removeServerMemberAction,
} from "@/app/(app)/actions/servers";
import type { ProjectMemberRole } from "@/lib/services/project.service";
import { useLocale } from "@/context/locale-context";
import { accessRefusalText, isAccessRefusal } from "@/lib/access-refusals";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface ServerPermEntry {
  serverId: string;
  serverName: string;
  permissions: string[];
}

interface Member {
  userId: string;
  username: string;
  role: ProjectMemberRole;
  serverAccess: ServerPermEntry[];
}

interface ProjectMembersPanelProps {
  projectKey: string;
  ownerUsername: string;
  members: Member[];
  /** The owner or an admin: manages the members below them. */
  isAdmin: boolean;
  /** The owner: also makes, changes and removes admins. */
  isOwner: boolean;
  /** Who looks at the page: what they hold on each server is all they may give there (the owner: everything). */
  selfId?: string;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const ROLE_META: Record<string, { label: string; icon: React.ElementType; color: string; badge: string }> = {
  admin:   { label: "Admin",   icon: Shield, color: "text-info", badge: "bg-info-muted text-info" },
  manager: { label: "Manager", icon: Wrench, color: "text-info",     badge: "bg-info-muted text-info" },
  viewer:  { label: "Viewer",  icon: Eye,    color: "text-muted-foreground",      badge: "bg-muted text-muted-foreground" },
  member:  { label: "Manager", icon: Wrench, color: "text-info",     badge: "bg-info-muted text-info" },
};

function Avatar({ name, role }: { name: string; role: string }) {
  const colors: Record<string, string> = {
    admin:   "bg-info-muted text-info",
    manager: "bg-info-muted text-info",
    member:  "bg-info-muted text-info",
    viewer:  "bg-secondary text-foreground/80",
  };
  return (
    <div className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-sm font-bold uppercase ${colors[role] ?? colors.viewer}`}>
      {name[0]}
    </div>
  );
}

// ---------------------------------------------------------------------------
// MemberRow
// ---------------------------------------------------------------------------

function MemberRow({
  member,
  projectKey,
  canManage,
  canGrantAdmin,
  held,
  onRemoved,
  onRoleChanged,
}: {
  member: Member;
  projectKey: string;
  /** May change this member's role, server permissions, or remove them (as the server allows). */
  canManage: boolean;
  /** May make someone an admin: the owner. */
  canGrantAdmin: boolean;
  /** What the user holds themselves, by server; null for the owner, who holds everything. */
  held: ReadonlyMap<string, string[]> | null;
  onRemoved: (userId: string) => void;
  onRoleChanged: (userId: string, role: ProjectMemberRole) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [serverAccess, setServerAccess] = useState(member.serverAccess);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [isPending, startTransition] = useTransition();
  const meta = ROLE_META[member.role] ?? ROLE_META.viewer;
  const Icon = meta.icon;
  const { t } = useLocale();

  // A change of the role changes the access on every server: the page is sent
  // anew, and what it says now counts. A server the member has nothing on any
  // more keeps its row, so that a switch turned off can be turned on again.
  useEffect(() => {
    setServerAccess((prev) => [
      ...member.serverAccess,
      ...prev
        .filter((row) => !member.serverAccess.some((s) => s.serverId === row.serverId))
        .map((row) => ({ ...row, permissions: [] })),
    ]);
  }, [member.serverAccess]);

  // As the server allows it (assertMayChangeServerAccess): who is not the
  // owner needs server.settings on the server, gives and takes only what they
  // hold there, and only from who holds no more.
  const mayToggle = (srv: ServerPermEntry, perm: string) => {
    if (!canManage) return false;
    if (!held) return true;
    const mine = held.get(srv.serverId) ?? [];
    return mine.includes("server.settings") && mine.includes(perm) && srv.permissions.every((p) => mine.includes(p));
  };

  const SERVER_PERM_OPTIONS = [
    { value: "server.start",    label: t("projects.members.permStart") },
    { value: "server.stop",     label: t("projects.members.permStop") },
    { value: "server.console",  label: t("projects.members.permConsole") },
    { value: "server.files",    label: t("projects.members.permFiles") },
    { value: "server.backups",  label: t("projects.members.permBackups") },
    { value: "server.settings", label: t("projects.members.permSettings") },
  ];

  function handleRoleChange(newRole: ProjectMemberRole) {
    startTransition(async () => {
      try {
        const result = await updateProjectMemberRoleAction({ projectKey, userId: member.userId, role: newRole });
        if (isAccessRefusal(result)) {
          toast.error(accessRefusalText(t, result));
          return;
        }
        onRoleChanged(member.userId, newRole);
        toast.success(t("projects.members.roleUpdated"));
      } catch (err) {
        toast.error(err instanceof Error ? err.message : t("common.error"));
      }
    });
  }

  function handleRemove() {
    startTransition(async () => {
      try {
        const result = await removeProjectMemberAction({ projectKey, userId: member.userId });
        if (isAccessRefusal(result)) {
          toast.error(accessRefusalText(t, result));
          return;
        }
        onRemoved(member.userId);
        toast.success(t("projects.members.memberRemoved", { name: member.username }));
      } catch (err) {
        toast.error(err instanceof Error ? err.message : t("common.error"));
      } finally {
        setConfirmRemove(false);
      }
    });
  }

  function handleTogglePerm(serverId: string, perm: string) {
    const entry = serverAccess.find((s) => s.serverId === serverId);
    if (!entry) return;
    const has = entry.permissions.includes(perm);
    const newPerms = has ? entry.permissions.filter((p) => p !== perm) : [...entry.permissions, perm];

    startTransition(async () => {
      try {
        const result =
          newPerms.length === 0
            ? await removeServerMemberAction({ serverId, userId: member.userId })
            : entry.permissions.length === 0
              ? await grantServerAccessAction({ serverId, userId: member.userId, permissions: newPerms })
              : await updateServerAccessAction({ serverId, userId: member.userId, permissions: newPerms });
        if (isAccessRefusal(result)) {
          toast.error(accessRefusalText(t, result));
          return;
        }
        setServerAccess((prev) =>
          prev.map((s) => s.serverId === serverId ? { ...s, permissions: newPerms } : s),
        );
      } catch (err) {
        toast.error(err instanceof Error ? err.message : t("common.error"));
      }
    });
  }

  return (
    <>
      <Card interactive>
        <CardContent className="p-0">
          {/* Main row */}
          <div className="flex items-center gap-3 px-4 py-3">
            <Avatar name={member.username} role={member.role} />

            <div className="min-w-0 flex-1">
              <p className="truncate font-medium text-sm">{member.username}</p>
              <span className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium ${meta.badge}`}>
                <Icon className="h-3 w-3" />
                {member.role === "admin" ? t("projects.members.roles.admin") : member.role === "viewer" ? t("projects.members.roles.viewer") : t("projects.members.roles.editor")}
              </span>
            </div>

            <div className="flex items-center gap-2">
              {canManage && (
                <Select
                  value={member.role === "member" ? "manager" : member.role}
                  onValueChange={(v) => handleRoleChange(v as ProjectMemberRole)}
                  disabled={isPending}
                >
                  <SelectTrigger className="h-8 w-32 text-xs">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {canGrantAdmin && (
                      <SelectItem value="admin">{t("projects.members.roles.admin")}</SelectItem>
                    )}
                    <SelectItem value="manager">{t("projects.members.roles.editor")}</SelectItem>
                    <SelectItem value="viewer">{t("projects.members.roles.viewer")}</SelectItem>
                  </SelectContent>
                </Select>
              )}

              {serverAccess.length > 0 && (
                <Button
                  variant="ghost"
                  size="icon"
                  className="h-8 w-8"
                  onClick={() => setExpanded((v) => !v)}
                >
                  {expanded ? <ChevronUp className="h-4 w-4" /> : <ChevronDown className="h-4 w-4" />}
                </Button>
              )}

              {canManage && (
                <Button
                  variant="ghost"
                  size="icon"
                  className="h-8 w-8 text-muted-foreground hover:text-destructive hover:bg-destructive-muted"
                  onClick={() => setConfirmRemove(true)}
                  disabled={isPending}
                >
                  <Trash2 className="h-4 w-4" />
                </Button>
              )}
            </div>
          </div>

          {/* Per-server permissions expanded */}
          {expanded && serverAccess.length > 0 && (
            <div className="animate-slide-up border-t border-border px-4 pb-3 pt-2">
              <p className="mb-2 text-xs font-medium text-muted-foreground uppercase tracking-wide">
                {t("projects.members.serverPermissions")}
              </p>
              <div className="space-y-2">
                {serverAccess.map((srv) => (
                  <div key={srv.serverId}>
                    <div className="flex items-center gap-1.5 mb-1">
                      <Server className="h-3.5 w-3.5 text-muted-foreground" />
                      <span className="text-xs font-medium text-foreground/70">{srv.serverName}</span>
                    </div>
                    <div className="flex flex-wrap gap-1.5 pl-5">
                      {SERVER_PERM_OPTIONS.map((opt) => {
                        const active = srv.permissions.includes(opt.value);
                        return (
                          <button
                            key={opt.value}
                            type="button"
                            disabled={isPending || !mayToggle(srv, opt.value)}
                            onClick={() => handleTogglePerm(srv.serverId, opt.value)}
                            aria-pressed={active}
                            className={`flex items-center gap-1 rounded-full px-2.5 py-0.5 text-xs font-medium transition-colors disabled:opacity-60 ${
                              active
                                ? "bg-brand-muted text-brand"
                                : "bg-muted text-muted-foreground"
                            }`}
                          >
                            {active && <Check className="h-2.5 w-2.5" />}
                            {opt.label}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </CardContent>
      </Card>

      {/* Remove confirm dialog */}
      <Dialog open={confirmRemove} onOpenChange={setConfirmRemove}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t("projects.members.removeConfirm")}</DialogTitle>
            <DialogDescription>
              {t("projects.members.removeConfirmDescFull", { name: member.username })}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setConfirmRemove(false)} disabled={isPending}>
              {t("projects.members.cancel")}
            </Button>
            <Button variant="destructive" onClick={handleRemove} disabled={isPending}>
              {isPending ? <Loader2 className="mr-1.5 h-4 w-4 animate-spin" /> : null}
              {t("projects.members.remove")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

// ---------------------------------------------------------------------------
// Main Panel
// ---------------------------------------------------------------------------

export function ProjectMembersPanel({
  projectKey,
  ownerUsername,
  members: initialMembers,
  isAdmin,
  isOwner,
  selfId,
}: ProjectMembersPanelProps) {
  const [members, setMembers] = useState(initialMembers);
  const [inviteOpen, setInviteOpen] = useState(false);
  const { t } = useLocale();

  // The page is sent anew after a change: someone added, a role's new access.
  useEffect(() => {
    setMembers(initialMembers);
  }, [initialMembers]);

  const held = isOwner
    ? null
    : new Map(members.find((m) => m.userId === selfId)?.serverAccess.map((s) => [s.serverId, s.permissions]));

  function handleRemoved(userId: string) {
    setMembers((prev) => prev.filter((m) => m.userId !== userId));
  }

  function handleRoleChanged(userId: string, role: ProjectMemberRole) {
    setMembers((prev) =>
      prev.map((m) => m.userId === userId ? { ...m, role } : m),
    );
  }

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <h2 className="text-lg font-semibold">{t("projects.members.title")}</h2>
        {isAdmin && (
          <Button size="sm" variant="outline" onClick={() => setInviteOpen(true)}>
            <UserPlus className="mr-1.5 h-4 w-4" />
            {t("projects.members.invite")}
          </Button>
        )}
      </div>

      <div className="space-y-2">
        {/* Owner */}
        <Card>
          <CardContent className="flex items-center gap-3 px-4 py-3">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-warning-muted text-warning text-sm font-bold uppercase">
              {ownerUsername[0]}
            </div>
            <div className="flex-1 min-w-0">
              <p className="truncate font-medium text-sm">{ownerUsername}</p>
              <span className="inline-flex items-center gap-1 rounded-full bg-warning-muted px-2 py-0.5 text-xs font-medium text-warning">
                <Crown className="h-3 w-3" />
                {t("projects.members.owner")}
              </span>
            </div>
          </CardContent>
        </Card>

        {/* Members */}
        {members.length === 0 && (
          <p className="py-4 text-center text-sm text-muted-foreground">
            {isAdmin ? t("projects.members.noMembersInvite") : t("projects.members.noMembers")}
          </p>
        )}
        {members.map((m) => (
          <MemberRow
            key={m.userId}
            member={m}
            projectKey={projectKey}
            // An admin manages the members below them; an admin is the owner's.
            canManage={isOwner || (isAdmin && m.role !== "admin")}
            canGrantAdmin={isOwner}
            held={held}
            onRemoved={handleRemoved}
            onRoleChanged={handleRoleChanged}
          />
        ))}
      </div>

      <InviteMemberDialog
        projectKey={projectKey}
        canGrantAdmin={isOwner}
        open={inviteOpen}
        onOpenChange={(o) => {
          setInviteOpen(o);
        }}
      />
    </div>
  );
}
