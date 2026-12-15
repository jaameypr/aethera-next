"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "@/components/ui/dialog";
import { Card, CardContent } from "@/components/ui/card";
import { PermissionListEditor } from "./permission-list-editor";
import { OwnLossWarning, rolesByName } from "./own-loss-warning";
import {
  createRoleAction,
  updateRoleAction,
  deleteRoleAction,
} from "@/app/(app)/actions/admin";
import { useLocale } from "@/context/locale-context";
import { toast } from "sonner";
import { Plus, Pencil, Trash2, ShieldCheck } from "lucide-react";
import { EmptyState } from "@/components/ui/empty-state";
import type { AdminRoleResponse, PermissionEntry } from "@/lib/api/types";
import { accessRefusalText, isAccessRefusal } from "@/lib/access-refusals";
import { heldWith } from "@/lib/grant-rules";

interface AdminRolesPanelProps {
  initialRoles: AdminRoleResponse[];
  /**
   * The ids of the roles the user may change or delete (see adminOffer): not
   * one allowed more than they hold, nor held by someone who is. All, if absent.
   */
  changeable?: string[];
  /** The user's own roles and entries, and whether they alone hold everything: to warn of what a change takes from them. */
  own?: { roles: string[]; permissions: PermissionEntry[]; onlySuperadmin: boolean };
}

export function AdminRolesPanel({ initialRoles, changeable, own }: AdminRolesPanelProps) {
  const [roles, setRoles] = useState(initialRoles);
  // A role the user creates holds no more than they do: it is theirs to change too.
  const [mayChange, setMayChange] = useState<ReadonlySet<string> | null>(() => (changeable ? new Set(changeable) : null));
  const canChange = (role: AdminRoleResponse) => !mayChange || mayChange.has(role._id);
  const [createOpen, setCreateOpen] = useState(false);
  const [editRole, setEditRole] = useState<AdminRoleResponse | null>(null);
  const [deleteConfirm, setDeleteConfirm] = useState<AdminRoleResponse | null>(
    null,
  );
  const { t } = useLocale();

  // Create form
  const [newName, setNewName] = useState("");
  const [newDescription, setNewDescription] = useState("");
  const [newPermissions, setNewPermissions] = useState<PermissionEntry[]>([]);
  const [createLoading, setCreateLoading] = useState(false);

  // Edit form
  const [editName, setEditName] = useState("");
  const [editDescription, setEditDescription] = useState("");
  const [editPermissions, setEditPermissions] = useState<PermissionEntry[]>([]);
  const [editLoading, setEditLoading] = useState(false);

  const resetCreateForm = () => {
    setNewName("");
    setNewDescription("");
    setNewPermissions([]);
  };

  const handleCreate = async () => {
    if (!newName) return;
    setCreateLoading(true);
    try {
      const role = await createRoleAction({
        name: newName,
        description: newDescription,
        permissions: newPermissions,
      });
      if (isAccessRefusal(role)) {
        toast.error(accessRefusalText(t, role));
        return;
      }
      setRoles((prev) => [...prev, role]);
      setMayChange((prev) => (prev ? new Set([...prev, role._id]) : prev));
      toast.success(t("admin.roles.roleCreated", { name: newName }));
      setCreateOpen(false);
      resetCreateForm();
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : t("admin.roles.createFailed"),
      );
    } finally {
      setCreateLoading(false);
    }
  };

  const openEdit = (role: AdminRoleResponse) => {
    setEditRole(role);
    setEditName(role.name);
    setEditDescription(role.description);
    setEditPermissions(role.permissions);
  };

  const handleUpdate = async () => {
    if (!editRole) return;
    setEditLoading(true);
    try {
      const updated = await updateRoleAction(editRole._id, {
        name: editName,
        description: editDescription,
        permissions: editPermissions,
      });
      if (isAccessRefusal(updated)) {
        toast.error(accessRefusalText(t, updated));
        return;
      }
      setRoles((prev) =>
        prev.map((r) => (r._id === editRole._id ? updated : r)),
      );
      toast.success(t("admin.roles.roleUpdated"));
      setEditRole(null);
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : t("admin.roles.updateFailed"),
      );
    } finally {
      setEditLoading(false);
    }
  };

  const handleDelete = async () => {
    if (!deleteConfirm) return;
    try {
      const result = await deleteRoleAction(deleteConfirm._id);
      if (isAccessRefusal(result)) {
        toast.error(accessRefusalText(t, result));
        return;
      }
      setRoles((prev) => prev.filter((r) => r._id !== deleteConfirm._id));
      toast.success(t("admin.roles.roleDeleted", { name: deleteConfirm.name }));
      setDeleteConfirm(null);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t("admin.roles.failed"));
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-[1.75rem] font-semibold leading-tight tracking-tight text-foreground">
            {t("admin.roles.title")}
          </h1>
          <p className="text-muted-foreground">{t("admin.roles.subtitle")}</p>
        </div>
        <Button onClick={() => setCreateOpen(true)} className="shadow-z1">
          <Plus className="mr-2 h-4 w-4" />
          {t("admin.roles.createRole")}
        </Button>
      </div>

      {/* Roles list */}
      <div className="space-y-2">
        {roles.length === 0 && (
          <EmptyState
            icon={<ShieldCheck className="h-6 w-6" />}
            title={t("admin.roles.noRoles")}
          />
        )}
        {roles.map((role) => (
          <Card key={role._id} interactive className="animate-fade-in">
            <CardContent className="flex items-center gap-4 p-4">
              <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-info-muted text-info ring-2 ring-info/30">
                <ShieldCheck className="h-5 w-5" />
              </div>
              <div className="flex-1">
                <p className="font-medium">{role.name}</p>
                <p className="text-sm text-muted-foreground">
                  {role.description || t("admin.roles.noDescription")}
                </p>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  {t("admin.roles.permissionCount", { count: role.permissions.length })}
                </p>
                {role.permissions.length > 0 && (
                  <div className="mt-1.5 flex flex-wrap items-center gap-1">
                    {role.permissions.slice(0, 6).map((p) => (
                      <span
                        key={p.name}
                        className="rounded bg-secondary px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground"
                      >
                        {p.name}
                      </span>
                    ))}
                    {role.permissions.length > 6 && (
                      <span className="text-[11px] text-muted-foreground">
                        +{role.permissions.length - 6}
                      </span>
                    )}
                  </div>
                )}
              </div>
              <div className="flex items-center gap-1">
                <Button
                  variant="ghost"
                  size="icon"
                  onClick={() => openEdit(role)}
                  disabled={!canChange(role)}
                  title={t("common.edit")}
                >
                  <Pencil className="h-4 w-4" />
                </Button>
                <Button
                  variant="ghost"
                  size="icon"
                  onClick={() => setDeleteConfirm(role)}
                  disabled={!canChange(role)}
                  title={t("common.delete")}
                  className="text-destructive hover:bg-destructive/10 hover:text-destructive"
                >
                  <Trash2 className="h-4 w-4" />
                </Button>
              </div>
            </CardContent>
          </Card>
        ))}
      </div>

      {/* Create Role Dialog */}
      <Dialog open={createOpen} onOpenChange={setCreateOpen}>
        <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>{t("admin.roles.createRole")}</DialogTitle>
            <DialogDescription>{t("admin.roles.createRoleDesc")}</DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div className="space-y-2">
              <Label>{t("admin.roles.name")}</Label>
              <Input
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                placeholder={t("admin.roles.namePlaceholder")}
              />
            </div>
            <div className="space-y-2">
              <Label>{t("admin.roles.description")}</Label>
              <Input
                value={newDescription}
                onChange={(e) => setNewDescription(e.target.value)}
                placeholder={t("admin.roles.descriptionPlaceholder")}
              />
            </div>
            <PermissionListEditor
              permissions={newPermissions}
              onChange={setNewPermissions}
            />
          </div>
          <DialogFooter>
            <Button
              variant="outline"
              onClick={() => {
                setCreateOpen(false);
                resetCreateForm();
              }}
            >
              {t("admin.roles.cancel")}
            </Button>
            <Button onClick={handleCreate} disabled={createLoading}>
              {createLoading ? t("admin.roles.creating") : t("admin.roles.createRole")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Edit Role Dialog */}
      <Dialog open={!!editRole} onOpenChange={() => setEditRole(null)}>
        <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>{t("admin.roles.editRole")}</DialogTitle>
            <DialogDescription>{t("admin.roles.editRoleDesc")}</DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div className="space-y-2">
              <Label>{t("admin.roles.name")}</Label>
              <Input
                value={editName}
                onChange={(e) => setEditName(e.target.value)}
              />
            </div>
            <div className="space-y-2">
              <Label>{t("admin.roles.description")}</Label>
              <Input
                value={editDescription}
                onChange={(e) => setEditDescription(e.target.value)}
              />
            </div>
            <PermissionListEditor
              permissions={editPermissions}
              onChange={setEditPermissions}
            />
            {editRole && own && (
              <OwnLossWarning
                before={heldWith(own.permissions, own.roles, rolesByName(roles))}
                after={heldWith(
                  own.permissions,
                  own.roles,
                  rolesByName(roles.map((r) => (r._id === editRole._id ? { ...r, permissions: editPermissions } : r))),
                )}
                onlySuperadmin={own.onlySuperadmin}
              />
            )}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setEditRole(null)}>
              {t("admin.roles.cancel")}
            </Button>
            <Button onClick={handleUpdate} disabled={editLoading}>
              {editLoading ? t("admin.roles.saving") : t("admin.roles.saveChanges")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Delete Confirmation */}
      <Dialog
        open={!!deleteConfirm}
        onOpenChange={() => setDeleteConfirm(null)}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t("admin.roles.deleteRole")}</DialogTitle>
            <DialogDescription>
              {t("admin.roles.deleteRoleDesc", { name: deleteConfirm?.name ?? "" })}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setDeleteConfirm(null)}>
              {t("admin.roles.cancel")}
            </Button>
            <Button variant="destructive" onClick={handleDelete}>
              {t("admin.roles.delete")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
