"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { useForm, Controller } from "react-hook-form";
import { z } from "zod";
import { zodResolver } from "@hookform/resolvers/zod";
import { toast } from "sonner";
import { Save, Trash2, AlertTriangle, Check, RotateCcw } from "lucide-react";
import type { LiveServerStatus } from "@/lib/hooks/use-server-status";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import {
  Card,
  CardContent,
  CardFooter,
  CardHeader,
  CardTitle,
  CardDescription,
} from "@/components/ui/card";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { JAVA_VERSIONS } from "@/lib/utils/java-version";
import { useLocale } from "@/context/locale-context";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { MoveServerCard } from "@/components/servers/move/move-server-card";
import { routingCodeText } from "@/components/servers/routing-errors";
import { ConnectionSection, liveRoute, type ConnectionHost } from "@/components/servers/tabs/connection-section";

const MOD_LOADERS = [
  "vanilla",
  "forge",
  "fabric",
  "paper",
  "spigot",
  "purpur",
] as const;
type ModLoader = (typeof MOD_LOADERS)[number];

/** The loaders a modpack can have (what the PROXY kinds are told apart by). */
const PACK_LOADERS = ["fabric", "quilt", "neoforge", "forge"] as const;

const settingsSchema = z.object({
  name: z.string().min(1, "Name is required").max(64, "Max 64 characters"),
  memory: z
    .number()
    .min(512, "Min 512 MB")
    .max(65536, "Max 65536 MB"),
  port: z.number().min(1024, "Min 1024").max(65535, "Max 65535"),
  version: z.string().optional(),
  modLoader: z.enum(MOD_LOADERS),
  javaArgs: z.string().optional(),
  startOnBoot: z.boolean(),
});

type SettingsForm = z.infer<typeof settingsSchema>;

export interface ServerPlain {
  _id: string;
  name: string;
  identifier?: string;
  /** Reached by name through its host's router; none: by its own port. */
  route?: { name: string; proxy?: string; why?: string } | null;
  status: string;
  port: number;
  memory: number;
  version?: string;
  modLoader?: string;
  serverType?: string;
  /** The loader of a modpack server, as the panel read it from the pack (none when it could not). */
  resolvedLoader?: string;
  /** The loader set here for the PROXY protocol, before the one read from the pack. */
  proxyLoader?: string | null;
  javaArgs?: string;
  javaVersion?: string;
  startOnBoot: boolean;
  /** "local" or the id of the node the server is on. */
  hostId?: string;
}

interface SettingsTabProps {
  server: ServerPlain;
  projectKey: string;
  /** The server's status, kept current by the page (see useServerStatus). */
  live: Pick<LiveServerStatus, "status" | "restartPending" | "refresh" | "hostReachable" | "routeProxy">;
  /** Its node was revoked: nothing is changed any more, but it can be deleted. */
  hostRemoved?: boolean;
  /** May move the server to another host (the project's owner and admins). */
  canMove?: boolean;
  /** What the server's host does for routing: the Connection section needs it. */
  routingHost?: ConnectionHost;
  /** Whether the user owns or is a member of the server's project (else they came by a server-level grant). */
  inProject?: boolean;
}

export function SettingsTab({
  server,
  projectKey,
  live,
  hostRemoved = false,
  canMove = false,
  routingHost,
  inProject = true,
}: SettingsTabProps) {
  const router = useRouter();
  const { t } = useLocale();
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleteConfirm, setDeleteConfirm] = useState("");
  const [javaVersion, setJavaVersion] = useState(server.javaVersion ?? "21");
  // A modpack's loader for the PROXY protocol: the one read from the pack at its creation, or the one
  // set here. What the pack installs is not changed by it.
  const isPack = server.serverType === "modrinth" || server.serverType === "curseforge";
  const ownPackLoader = server.resolvedLoader?.toLowerCase() ?? "";
  const savedPackLoader = server.proxyLoader?.toLowerCase() || ownPackLoader;
  const [packLoader, setPackLoader] = useState(savedPackLoader);
  const packLoaderChanged = isPack && packLoader !== savedPackLoader;
  const [savedFlash, setSavedFlash] = useState(false);
  const away = live.hostReachable === false;
  // A routed server has no port of its own to edit: the Connection section holds its address.
  const routed = !!server.route;

  const {
    register,
    handleSubmit,
    control,
    reset,
    formState: { errors, isDirty },
  } = useForm<SettingsForm>({
    resolver: zodResolver(settingsSchema),
    defaultValues: {
      name: server.name,
      memory: server.memory,
      port: server.port,
      version: server.version ?? "",
      modLoader: (MOD_LOADERS.includes(server.modLoader as ModLoader)
        ? server.modLoader
        : MOD_LOADERS.includes(server.serverType as ModLoader)
          ? server.serverType
          : "vanilla") as ModLoader,
      javaArgs: server.javaArgs ?? "",
      startOnBoot: server.startOnBoot,
    },
  });

  async function onSave(data: SettingsForm) {
    setSaving(true);
    try {
      const res = await fetch(`/api/servers/${server._id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: data.name,
          memory: data.memory,
          ...(routed ? {} : { port: data.port }),
          version: data.version || undefined,
          modLoader: data.modLoader,
          javaArgs: data.javaArgs || undefined,
          // The pack's own again: nothing is set here any more.
          ...(packLoaderChanged ? { proxyLoader: packLoader === ownPackLoader ? null : packLoader } : {}),
          javaVersion,
          tag: `java${javaVersion}`,
          startOnBoot: data.startOnBoot,
        }),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string; code?: string };
        throw new Error(routingCodeText(t, body.code) ?? body.error ?? t("servers.settings.saveFailed"));
      }
      const { restartPending } = (await res.json().catch(() => ({}))) as {
        restartPending?: boolean;
      };
      reset(data);
      setSavedFlash(true);
      setTimeout(() => setSavedFlash(false), 2000);
      toast.success(
        t(restartPending ? "servers.settings.savedPending" : "servers.settings.saved"),
      );
      live.refresh();
      router.refresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t("servers.settings.saveFailed"));
    } finally {
      setSaving(false);
    }
  }

  async function handleDelete() {
    if (deleteConfirm.trim() !== server.name.trim()) return;
    setDeleting(true);
    try {
      const res = await fetch(`/api/servers/${server._id}`, {
        method: "DELETE",
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.error ?? t("servers.settings.deleteFailed"));
      }
      toast.success(t("servers.settings.deleted"));
      // The project's page is for its owner and members; who got here by a server-level grant goes home.
      router.push(inProject ? `/projects/${projectKey}` : "/dashboard");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t("servers.settings.deleteFailed"));
      setDeleting(false);
    }
  }

  return (
    <div className="space-y-6">
      {/* A running server keeps what it was started with: saved is not yet in effect. */}
      {live.restartPending && (
        <div
          role="status"
          className="flex items-center gap-2 rounded-md border border-warning/40 bg-warning-muted p-3 text-sm text-warning"
        >
          <RotateCcw className="h-4 w-4 shrink-0" />
          {t("servers.settings.restartPending")}
        </div>
      )}
      {server.status === "error" && (
        <div className="flex items-center gap-2 rounded-md border border-destructive/40 bg-destructive-muted p-3 text-sm text-destructive">
          <AlertTriangle className="h-4 w-4 shrink-0" />
          {t("servers.settings.inErrorState")}
        </div>
      )}

      {away && (
        <div role="status" className="rounded-md border border-warning/40 bg-warning-muted p-3 text-sm text-foreground">
          {t("servers.hosts.noAction")}
        </div>
      )}

      {/* Einstellungen */}
      <Card>
        <form onSubmit={handleSubmit(onSave)}>
          {/* While the node cannot be reached nothing here is changed: port, memory, start with the host. */}
          <fieldset disabled={away} className="contents">
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-base">
              {t("servers.settings.cardTitle")}
              {savedFlash ? (
                <span className="flex animate-fade-in items-center gap-1 text-xs font-medium text-brand">
                  <Check className="h-3.5 w-3.5" />
                  {t("servers.settings.saved")}
                </span>
              ) : isDirty || packLoaderChanged ? (
                <span className="flex items-center gap-1.5 text-xs font-medium text-warning">
                  <span className="h-1.5 w-1.5 rounded-full bg-warning animate-pulse-soft" />
                  {t("servers.settings.unsavedChanges")}
                </span>
              ) : null}
            </CardTitle>
          </CardHeader>

          <CardContent className="grid gap-4 sm:grid-cols-2">
            {/* Name */}
            <div className="space-y-1 sm:col-span-2">
              <Label htmlFor="s-name">{t("servers.settings.name")}</Label>
              <Input id="s-name" {...register("name")} />
              {errors.name && (
                <p className="text-xs text-destructive">{errors.name.message}</p>
              )}
            </div>

            {/* RAM */}
            <div className="space-y-1">
              <Label htmlFor="s-memory">{t("servers.settings.ram")}</Label>
              <Input
                id="s-memory"
                type="number"
                {...register("memory", { valueAsNumber: true })}
              />
              {errors.memory && (
                <p className="text-xs text-destructive">{errors.memory.message}</p>
              )}
            </div>

            {/* Port */}
            {!routed && (
              <div className="space-y-1">
                <Label htmlFor="s-port">{t("servers.settings.port")}</Label>
                <Input
                  id="s-port"
                  type="number"
                  {...register("port", { valueAsNumber: true })}
                />
                {errors.port && (
                  <p className="text-xs text-destructive">{errors.port.message}</p>
                )}
              </div>
            )}

            {/* Version */}
            <div className="space-y-1">
              <Label htmlFor="s-version">{t("servers.settings.version")}</Label>
              <Controller
                name="version"
                control={control}
                render={({ field }) => (
                  <div className="space-y-1.5">
                    <Input
                      id="s-version"
                      placeholder="latest"
                      disabled={field.value === "latest"}
                      value={field.value === "latest" ? "" : (field.value ?? "")}
                      onChange={field.onChange}
                    />
                    <button
                      type="button"
                      aria-pressed={field.value === "latest"}
                      onClick={() => field.onChange(field.value === "latest" ? "" : "latest")}
                      className={cn(
                        "rounded-md border px-2.5 py-1 text-xs transition-colors disabled:opacity-50",
                        field.value === "latest"
                          ? "border-brand bg-brand-muted text-foreground ring-1 ring-brand/40"
                          : "border-border text-foreground/70 hover:border-brand/40",
                      )}
                    >
                      {t("servers.create.latestRelease")}
                    </button>
                  </div>
                )}
              />
            </div>

            {/* Java-Version */}
            <div className="space-y-1">
              <Label>{t("servers.settings.javaVersion")}</Label>
              <Select value={javaVersion} onValueChange={setJavaVersion}>
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {JAVA_VERSIONS.map((v) => (
                    <SelectItem key={v} value={v}>
                      Java {v}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            {/* ModLoader */}
            <div className="space-y-1">
              <Label>{t("servers.settings.modLoader")}</Label>
              <Controller
                name="modLoader"
                control={control}
                render={({ field }) => (
                  <Select
                    value={field.value}
                    onValueChange={field.onChange}
                  >
                    <SelectTrigger>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {MOD_LOADERS.map((l) => (
                        <SelectItem key={l} value={l}>
                          {l.charAt(0).toUpperCase() + l.slice(1)}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                )}
              />
            </div>

            {/* The loader of a modpack: the PROXY kind of a routed pack server follows it */}
            {isPack && (
              <div className="space-y-1">
                <Label htmlFor="s-packLoader">{t("servers.settings.packLoader")}</Label>
                <select
                  id="s-packLoader"
                  className="h-10 w-full rounded-md border border-input bg-card px-3 text-sm focus-visible:border-ring focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-ring/25"
                  value={packLoader}
                  onChange={(e) => setPackLoader(e.target.value)}
                >
                  {!PACK_LOADERS.some((l) => l === packLoader) && <option value="">{t("servers.settings.packLoaderUnknown")}</option>}
                  {PACK_LOADERS.map((l) => (
                    <option key={l} value={l}>
                      {l.charAt(0).toUpperCase() + l.slice(1)}
                    </option>
                  ))}
                </select>
                <p className="text-xs text-muted-foreground">{t("servers.settings.packLoaderHint")}</p>
              </div>
            )}

            {/* Java Args */}
            <div className="space-y-1 sm:col-span-2">
              <Label htmlFor="s-javaArgs">{t("servers.settings.javaArgs")}</Label>
              <Input
                id="s-javaArgs"
                placeholder={t("servers.settings.javaArgsPlaceholder")}
                className="font-mono"
                {...register("javaArgs")}
              />
            </div>

            {/* Start with the host */}
            <div className="flex items-start gap-3 rounded-lg border border-border p-4 sm:col-span-2">
              <Controller
                name="startOnBoot"
                control={control}
                render={({ field }) => (
                  <Switch
                    id="s-startOnBoot"
                    className="mt-0.5"
                    checked={field.value}
                    onCheckedChange={field.onChange}
                    aria-describedby="s-startOnBoot-hint"
                  />
                )}
              />
              <div className="min-w-0 space-y-1">
                <Label htmlFor="s-startOnBoot" className="cursor-pointer">
                  {t("servers.settings.startOnBoot")}
                </Label>
                <p id="s-startOnBoot-hint" className="text-sm text-muted-foreground">
                  {t("servers.settings.startOnBootHint")}
                </p>
              </div>
            </div>
          </CardContent>

          <CardFooter>
            <Button
              type="submit"
              variant={savedFlash ? "brand" : "default"}
              disabled={saving}
              className="transition-colors"
            >
              {savedFlash ? (
                <Check className="mr-1.5 h-4 w-4" />
              ) : (
                <Save className="mr-1.5 h-4 w-4" />
              )}
              {saving
                ? t("servers.settings.saving")
                : savedFlash
                  ? t("servers.settings.saved")
                  : t("servers.settings.save")}
            </Button>
          </CardFooter>
          </fieldset>
        </form>
      </Card>

      {/* How players connect: a name, or an own port; switched only while stopped. */}
      {routingHost && !hostRemoved && (
        <fieldset disabled={away} className="contents">
          <ConnectionSection
            projectKey={projectKey}
            server={{
              id: server._id,
              identifier: server.identifier ?? "",
              status: live.status,
              port: server.port,
              route: liveRoute(server.route, live),
              serverType: server.serverType ?? server.modLoader ?? "",
            }}
            host={routingHost}
          />
        </fieldset>
      )}

      {/* Move to another host: for who places servers; not for a server whose node was revoked. */}
      {canMove && !hostRemoved && (
        <MoveServerCard
          serverId={server._id}
          serverName={server.name}
          serverPort={server.port}
          projectKey={projectKey}
          currentHost={server.hostId ?? "local"}
          disabled={away}
          routeName={server.route?.name ?? null}
        />
      )}

      {/* Gefahrenzone */}
      <Card className="border-destructive/30">
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base text-destructive">
            <AlertTriangle className="h-4 w-4" />
            {t("servers.settings.dangerZone")}
          </CardTitle>
          <CardDescription>
            {t("servers.settings.dangerZoneDesc")}
          </CardDescription>
        </CardHeader>
        <CardFooter>
          <Dialog
            open={deleteOpen}
            onOpenChange={(open) => {
              setDeleteOpen(open);
              if (!open) setDeleteConfirm("");
            }}
          >
            <DialogTrigger asChild>
              {/* A server of a revoked node can still be deleted; one of a node that is only away cannot. */}
              <Button variant="destructive" disabled={away && !hostRemoved}>
                <Trash2 className="mr-1.5 h-4 w-4" />
                {t("servers.settings.deleteServer")}
              </Button>
            </DialogTrigger>
            <DialogContent>
              <DialogHeader>
                <DialogTitle>{t("servers.settings.deleteTitle")}</DialogTitle>
                <DialogDescription asChild>
                  <div className="space-y-2 text-sm text-muted-foreground">
                    <p>{t("servers.settings.deleteDesc")}</p>
                    <div className="flex items-center gap-2 rounded-md border border-border bg-muted px-3 py-1.5">
                      <span className="flex-1 font-mono text-xs text-foreground/80">{server.name}</span>
                      <button
                        type="button"
                        className="shrink-0 text-xs text-muted-foreground hover:text-foreground/80"
                        onClick={() => { navigator.clipboard.writeText(server.name); setDeleteConfirm(server.name); }}
                      >
                        {t("servers.settings.copyPaste")}
                      </button>
                    </div>
                  </div>
                </DialogDescription>
              </DialogHeader>
              <div className="relative">
                <Input
                  value={deleteConfirm}
                  onChange={(e) => setDeleteConfirm(e.target.value)}
                  placeholder={server.name}
                  autoFocus
                  className={deleteConfirm.trim() === server.name.trim() && deleteConfirm.length > 0 ? "border-destructive pr-8" : ""}
                />
                {deleteConfirm.trim() === server.name.trim() && deleteConfirm.length > 0 && (
                  <Check className="absolute right-2.5 top-1/2 h-4 w-4 -translate-y-1/2 animate-fade-in text-destructive" />
                )}
              </div>
              <DialogFooter>
                <Button
                  variant="outline"
                  onClick={() => setDeleteOpen(false)}
                  disabled={deleting}
                >
                  {t("servers.settings.cancel")}
                </Button>
                <Button
                  variant="destructive"
                  disabled={deleting || deleteConfirm.trim() !== server.name.trim() || deleteConfirm.length === 0}
                  onClick={handleDelete}
                >
                  {deleting ? t("servers.settings.deleting") : t("servers.settings.deleteFinal")}
                </Button>
              </DialogFooter>
            </DialogContent>
          </Dialog>
        </CardFooter>
      </Card>
    </div>
  );
}
