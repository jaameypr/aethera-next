"use client";

import { useState, useEffect, useTransition } from "react";
import { toast } from "sonner";
import { Plus, Trash2, Ban, Loader2, Search, Package, PackageX, Check } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Checkbox } from "@/components/ui/checkbox";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { EmptyState } from "@/components/ui/empty-state";
import { cn } from "@/lib/utils";
import { lookupPackModAction, type PackModInfo } from "@/app/(app)/actions/servers";
import { useLocale } from "@/context/locale-context";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface AdditionalMod {
  _id: string;
  source: "modrinth" | "curseforge";
  projectId: string;
  slug?: string;
  displayName: string;
  versionId?: string;
  fileId?: string;
}

interface ExcludedMod {
  _id: string;
  displayName: string;
  slug?: string;
  projectId?: string;
  cfExcludeToken?: string;
  filenameToken?: string;
  isOverride?: boolean;
}

// ---------------------------------------------------------------------------
// Add Additional Mod Panel
// ---------------------------------------------------------------------------

function AddAdditionalModPanel({
  serverId,
  source,
  onAdded,
  onCancel,
}: {
  serverId: string;
  source: "modrinth" | "curseforge";
  onAdded: () => void;
  onCancel: () => void;
}) {
  const { t } = useLocale();
  const [query, setQuery] = useState("");
  const [versionPin, setVersionPin] = useState("");
  const [found, setFound] = useState<PackModInfo | null>(null);
  const [lookupError, setLookupError] = useState("");
  const [isLooking, startLookup] = useTransition();
  const [isAdding, startAdd] = useTransition();

  function handleLookup() {
    if (!query.trim()) return;
    setFound(null);
    setLookupError("");
    startLookup(async () => {
      const result = await lookupPackModAction({ source, query: query.trim() });
      if (!result.ok) {
        setLookupError(result.error);
        return;
      }
      setFound(result.data);
    });
  }

  function handleAdd() {
    if (!found) return;
    startAdd(async () => {
      const res = await fetch(`/api/servers/${serverId}/pack-mods`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          source,
          projectId: found.projectId,
          slug: found.slug,
          displayName: found.displayName,
          ...(versionPin.trim() ? (source === "modrinth" ? { versionId: versionPin.trim() } : { fileId: versionPin.trim() }) : {}),
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        toast.error(data.error ?? t("servers.packMods.addFailed"));
        return;
      }
      toast.success(t("servers.packMods.added", { name: found.displayName }));
      onAdded();
    });
  }

  return (
    <div className="animate-slide-up space-y-3 rounded-lg border border-border p-4">
      <p className="text-sm font-medium">
        {t("servers.packMods.addModTitle", { source: source === "modrinth" ? "Modrinth" : "CurseForge" })}
      </p>

      <div className="flex gap-2">
        <Input
          placeholder={source === "modrinth" ? t("servers.packMods.modrinthPlaceholder") : t("servers.packMods.curseforgePlaceholder")}
          value={query}
          onChange={(e) => { setQuery(e.target.value); setFound(null); setLookupError(""); }}
          onKeyDown={(e) => e.key === "Enter" && handleLookup()}
          className="flex-1"
        />
        <Button type="button" variant="outline" size="sm" onClick={handleLookup} disabled={isLooking || !query.trim()}>
          {isLooking ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Search className="h-3.5 w-3.5" />}
        </Button>
      </div>

      {lookupError && <p className="text-xs text-destructive">{lookupError}</p>}

      {found && (
        <div className="animate-slide-up space-y-2">
          <div className="flex items-center gap-2 rounded-md border border-brand/30 bg-brand-muted px-3 py-2">
            {found.iconUrl && (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={found.iconUrl} alt="" className="h-8 w-8 rounded" />
            )}
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm font-medium text-brand">{found.displayName}</p>
              <p className="truncate text-xs text-brand/80">{found.slug}</p>
            </div>
            <Check className="h-4 w-4 shrink-0 text-brand" />
          </div>

          <div className="space-y-1">
            <Label htmlFor="version-pin" className="text-xs">
              {source === "modrinth" ? t("servers.packMods.pinVersion") : t("servers.packMods.pinFile")}{" "}
              <span className="font-normal text-muted-foreground">({t("servers.packMods.optional")})</span>
            </Label>
            <Input
              id="version-pin"
              className="h-8 text-xs"
              placeholder={source === "modrinth" ? t("servers.packMods.modrinthVersionPlaceholder") : t("servers.packMods.curseforgeFilePlaceholder")}
              value={versionPin}
              onChange={(e) => setVersionPin(e.target.value)}
            />
          </div>
        </div>
      )}

      <div className="flex gap-2">
        <Button type="button" size="sm" onClick={handleAdd} disabled={!found || isAdding}>
          {isAdding && <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />}
          {t("servers.packMods.addBtn")}
        </Button>
        <Button type="button" variant="ghost" size="sm" onClick={onCancel}>
          {t("servers.packMods.cancel")}
        </Button>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Add Exclusion Panel
// ---------------------------------------------------------------------------

function AddExclusionPanel({
  serverId,
  packType,
  onAdded,
  onCancel,
}: {
  serverId: string;
  packType: "curseforge" | "modrinth";
  onAdded: () => void;
  onCancel: () => void;
}) {
  const { t } = useLocale();
  const [displayName, setDisplayName] = useState("");
  const [token, setToken] = useState("");
  const [isOverride, setIsOverride] = useState(false);
  const [isPending, startTransition] = useTransition();

  function handleSubmit() {
    if (!displayName.trim() || !token.trim()) return;
    startTransition(async () => {
      const body =
        packType === "curseforge"
          ? { displayName: displayName.trim(), cfExcludeToken: token.trim(), isOverride }
          : { displayName: displayName.trim(), filenameToken: token.trim(), isOverride };

      const res = await fetch(`/api/servers/${serverId}/pack-mods/excluded`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = await res.json();
      if (!res.ok) {
        toast.error(data.error ?? t("servers.packMods.excludeFailed"));
        return;
      }
      toast.success(t("servers.packMods.excluded", { name: displayName }));
      onAdded();
    });
  }

  return (
    <div className="animate-slide-up space-y-3 rounded-lg border border-border p-4">
      <p className="text-sm font-medium">{t("servers.packMods.excludeTitle")}</p>

      <div className="space-y-1.5">
        <Label htmlFor="excl-name" className="text-xs">{t("servers.packMods.displayName")}</Label>
        <Input
          id="excl-name"
          className="h-8 text-xs"
          placeholder={t("servers.packMods.displayNamePlaceholder")}
          value={displayName}
          onChange={(e) => setDisplayName(e.target.value)}
        />
      </div>

      <div className="space-y-1.5">
        <Label htmlFor="excl-token" className="text-xs">
          {packType === "curseforge"
            ? t("servers.packMods.cfExcludeLabel")
            : t("servers.packMods.modrinthExcludeLabel")}
        </Label>
        <Input
          id="excl-token"
          className="h-8 font-mono text-xs"
          placeholder={packType === "curseforge" ? t("servers.packMods.cfExcludePlaceholder") : t("servers.packMods.modrinthExcludePlaceholder")}
          value={token}
          onChange={(e) => setToken(e.target.value)}
        />
        <p className="text-xs text-muted-foreground">
          {packType === "modrinth"
            ? t("servers.packMods.modrinthExcludeHelper")
            : t("servers.packMods.cfExcludeHelper")}
        </p>
      </div>

      <label className="flex items-center gap-2 text-xs">
        <Checkbox
          checked={isOverride}
          onCheckedChange={(v) => setIsOverride(!!v)}
        />
        <span>{t("servers.packMods.overrideExcludeLabel", { env: packType === "curseforge" ? "CF_OVERRIDES_EXCLUSIONS" : "MODRINTH_OVERRIDES_EXCLUSIONS" })}</span>
      </label>

      <div className="flex gap-2">
        <Button type="button" size="sm" onClick={handleSubmit} disabled={isPending || !displayName.trim() || !token.trim()}>
          {isPending && <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />}
          {t("servers.packMods.excludeBtn")}
        </Button>
        <Button type="button" variant="ghost" size="sm" onClick={onCancel}>
          {t("servers.packMods.cancel")}
        </Button>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Main Component
// ---------------------------------------------------------------------------

export function PackModsTab({
  serverId,
  packType,
}: {
  serverId: string;
  packType: "curseforge" | "modrinth";
}) {
  const { t } = useLocale();
  const [additionalMods, setAdditionalMods] = useState<AdditionalMod[]>([]);
  const [excludedMods, setExcludedMods] = useState<ExcludedMod[]>([]);
  const [loading, setLoading] = useState(true);
  const [showAddMod, setShowAddMod] = useState(false);
  const [showAddExcl, setShowAddExcl] = useState(false);
  const [isPending, startTransition] = useTransition();

  useEffect(() => {
    fetchData();
  }, [serverId]);

  async function fetchData() {
    setLoading(true);
    try {
      const res = await fetch(`/api/servers/${serverId}/pack-mods`);
      if (!res.ok) throw new Error();
      const data = await res.json();
      setAdditionalMods(data.additionalMods ?? []);
      setExcludedMods(data.excludedPackMods ?? []);
    } catch {
      toast.error(t("servers.packMods.modConfigFailed"));
    } finally {
      setLoading(false);
    }
  }

  function removeAdditionalMod(modId: string, name: string) {
    startTransition(async () => {
      const res = await fetch(`/api/servers/${serverId}/pack-mods/additional/${modId}`, { method: "DELETE" });
      if (!res.ok) { toast.error(t("servers.packMods.removeFailed")); return; }
      toast.success(t("servers.packMods.removedAdditional", { name }));
      fetchData();
    });
  }

  function removeExclusion(modId: string, name: string) {
    startTransition(async () => {
      const res = await fetch(`/api/servers/${serverId}/pack-mods/excluded/${modId}`, { method: "DELETE" });
      if (!res.ok) { toast.error(t("servers.packMods.removeExclusionFailed")); return; }
      toast.success(t("servers.packMods.exclusionLifted", { name }));
      fetchData();
    });
  }

  const sourceLabel = packType === "modrinth" ? "Modrinth" : "CurseForge";

  return (
    <div className="space-y-4">
      {/* Info banner */}
      <div className="rounded-lg border border-border bg-muted px-4 py-3 text-sm text-muted-foreground">
        <p>
          {t("servers.packMods.packModsDesc", { source: sourceLabel })}
        </p>
      </div>

      {loading ? (
        <div className="grid gap-4 lg:grid-cols-2">
          <span className="sr-only">{t("servers.packMods.loading")}</span>
          {Array.from({ length: 2 }).map((_, c) => (
            <Card key={c}>
              <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-3">
                <Skeleton className="h-5 w-32" />
                <Skeleton className="h-8 w-20 rounded-md" />
              </CardHeader>
              <CardContent className="space-y-3">
                <Skeleton className="h-3 w-3/4" />
                {Array.from({ length: 2 }).map((_, i) => (
                  <div key={i} className="flex items-center justify-between">
                    <div className="min-w-0 flex-1 space-y-1.5">
                      <Skeleton className="h-4 w-1/2" />
                      <Skeleton className="h-3 w-1/3" />
                    </div>
                    <Skeleton className="h-8 w-8 rounded-md" />
                  </div>
                ))}
              </CardContent>
            </Card>
          ))}
        </div>
      ) : (
        <div className="grid gap-4 lg:grid-cols-2">
          {/* Preinstalled / Exclusions */}
          <Card>
            <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-3">
              <CardTitle className="flex items-center gap-2 text-base">
                <PackageX className="h-4 w-4 text-muted-foreground" />
                {t("servers.packMods.preinstalled")}
              </CardTitle>
              {!showAddExcl && (
                <Button variant="outline" size="sm" onClick={() => setShowAddExcl(true)}>
                  <Ban className="mr-1.5 h-3.5 w-3.5" />
                  {t("servers.packMods.exclude")}
                </Button>
              )}
            </CardHeader>
            <CardContent className="space-y-3">
              <p className="text-xs text-muted-foreground">
                {t("servers.packMods.packModsDesc", { source: sourceLabel })}
              </p>

              {showAddExcl && (
                <AddExclusionPanel
                  serverId={serverId}
                  packType={packType}
                  onAdded={() => { setShowAddExcl(false); fetchData(); }}
                  onCancel={() => setShowAddExcl(false)}
                />
              )}

              {excludedMods.length === 0 ? (
                <EmptyState
                  icon={<PackageX className="h-6 w-6" />}
                  title={t("servers.packMods.noExclusions")}
                  className="px-4 py-8"
                />
              ) : (
                <ul className="divide-y divide-border">
                  {excludedMods.map((mod) => (
                    <li key={mod._id} className="-mx-2 flex items-center justify-between rounded-md px-2 py-2 transition-colors hover:bg-accent/60">
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2">
                          <p className={cn("truncate text-sm font-medium text-muted-foreground line-through")}>
                            {mod.displayName}
                          </p>
                          <Badge variant="secondary" className="shrink-0 text-xs">
                            {mod.isOverride ? "Override" : t("servers.packMods.excludedBadge")}
                          </Badge>
                        </div>
                        <p className="font-mono text-xs text-muted-foreground">
                          {mod.cfExcludeToken ?? mod.filenameToken}
                        </p>
                      </div>
                      <Button
                        variant="ghost"
                        size="icon"
                        disabled={isPending}
                        onClick={() => removeExclusion(mod._id, mod.displayName)}
                        title={t("servers.packMods.removeExclusionTitle")}
                      >
                        <Trash2 className="h-4 w-4 text-muted-foreground transition-colors hover:text-destructive" />
                      </Button>
                    </li>
                  ))}
                </ul>
              )}
            </CardContent>
          </Card>

          {/* Additional mods */}
          <Card>
            <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-3">
              <CardTitle className="flex items-center gap-2 text-base">
                <Package className="h-4 w-4 text-muted-foreground" />
                {t("servers.packMods.additional")}
              </CardTitle>
              {!showAddMod && (
                <Button variant="outline" size="sm" onClick={() => setShowAddMod(true)}>
                  <Plus className="mr-1.5 h-3.5 w-3.5" />
                  {t("servers.packMods.add")}
                </Button>
              )}
            </CardHeader>
            <CardContent className="space-y-3">
              <p className="text-xs text-muted-foreground">
                {t("servers.packMods.additionalDesc", { env: packType === "modrinth" ? "MODRINTH_PROJECTS" : "CURSEFORGE_FILES" })}
              </p>

              {showAddMod && (
                <AddAdditionalModPanel
                  serverId={serverId}
                  source={packType}
                  onAdded={() => { setShowAddMod(false); fetchData(); }}
                  onCancel={() => setShowAddMod(false)}
                />
              )}

              {additionalMods.length === 0 ? (
                <EmptyState
                  icon={<Package className="h-6 w-6" />}
                  title={t("servers.packMods.noAdditional")}
                  className="px-4 py-8"
                />
              ) : (
                <ul className="divide-y divide-border">
                  {additionalMods.map((mod) => (
                    <li key={mod._id} className="-mx-2 flex items-center justify-between rounded-md px-2 py-2 transition-colors hover:bg-accent/60">
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2">
                          <p className="truncate text-sm font-medium">{mod.displayName}</p>
                          <Badge variant="outline" className="shrink-0 text-xs">
                            {t("servers.packMods.additionalBadge")}
                          </Badge>
                        </div>
                        <p className="font-mono text-xs text-muted-foreground">
                          {mod.slug ?? mod.projectId}
                          {(mod.versionId ?? mod.fileId) ? ` @ ${mod.versionId ?? mod.fileId}` : ""}
                        </p>
                      </div>
                      <Button
                        variant="ghost"
                        size="icon"
                        disabled={isPending}
                        onClick={() => removeAdditionalMod(mod._id, mod.displayName)}
                      >
                        <Trash2 className="h-4 w-4 text-muted-foreground transition-colors hover:text-destructive" />
                      </Button>
                    </li>
                  ))}
                </ul>
              )}
            </CardContent>
          </Card>
        </div>
      )}
    </div>
  );
}
