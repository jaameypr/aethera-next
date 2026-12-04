"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import { Save, Check, RotateCcw, Lock, Search, FileCog } from "lucide-react";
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
} from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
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
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { useLocale } from "@/context/locale-context";
import { formatBytes } from "@/lib/formatters";
import type { LiveServerStatus } from "@/lib/hooks/use-server-status";
import type {
  PropertiesWriteResult,
  ServerPropertiesView,
  ServerPropertyView,
} from "@/lib/services/server-properties.service";
import type { ConfigFileGroup } from "@/lib/services/config-files.service";

/**
 * The server's configuration as it is on disk: every key of its
 * server.properties, and the configuration files of its mods and plugins.
 *
 * Nothing here is a copy the panel keeps. The properties are read from the
 * file and saved into it key by key; while the server runs a save waits for
 * the next restart (see server-properties.service).
 */

// ---------------------------------------------------------------------------
// The properties the panel has a name and a fitting control for. All others
// are shown under their own key.
// ---------------------------------------------------------------------------

type CommonField = { key: string; label: string } & (
  | { kind: "text"; wide?: boolean; mono?: boolean; placeholder?: string }
  | { kind: "number"; min: number; max: number }
  | { kind: "select"; options: { value: string; label: string }[] }
  | { kind: "toggle" }
);

const COMMON_FIELDS: CommonField[] = [
  { key: "motd", label: "motd", kind: "text", wide: true, placeholder: "motdPlaceholder" },
  { key: "max-players", label: "maxPlayers", kind: "number", min: 1, max: 100000 },
  {
    key: "difficulty",
    label: "difficulty",
    kind: "select",
    options: [
      { value: "peaceful", label: "diffPeaceful" },
      { value: "easy", label: "diffEasy" },
      { value: "normal", label: "diffNormal" },
      { value: "hard", label: "diffHard" },
    ],
  },
  {
    key: "gamemode",
    label: "gamemode",
    kind: "select",
    options: [
      { value: "survival", label: "modeSurvival" },
      { value: "creative", label: "modeCreative" },
      { value: "adventure", label: "modeAdventure" },
      { value: "spectator", label: "modeSpectator" },
    ],
  },
  { key: "view-distance", label: "viewDistance", kind: "number", min: 2, max: 32 },
  { key: "spawn-protection", label: "spawnProtection", kind: "number", min: 0, max: 100000 },
  { key: "level-seed", label: "seed", kind: "text", mono: true, placeholder: "seedPlaceholder" },
  { key: "white-list", label: "whitelist", kind: "toggle" },
  { key: "pvp", label: "pvp", kind: "toggle" },
  { key: "online-mode", label: "onlineMode", kind: "toggle" },
  { key: "enable-command-block", label: "commandBlocks", kind: "toggle" },
  { key: "hardcore", label: "hardcore", kind: "toggle" },
];

const COMMON_KEYS = new Set(COMMON_FIELDS.map((field) => field.key));

const isBoolean = (value: string) => value === "true" || value === "false";

/** A DOM id from a property key: keys contain dots. */
const fieldId = (key: string) => `cfg-${key.replace(/[^A-Za-z0-9_-]/g, "_")}`;

async function request<T>(url: string, init: RequestInit | undefined, fallback: string): Promise<T> {
  const res = await fetch(url, init);
  const body = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) throw new Error(body.error ?? fallback);
  return body;
}

const JSON_PUT = (body: unknown): RequestInit => ({
  method: "PUT",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});

// ---------------------------------------------------------------------------

interface ConfigurationTabProps {
  serverId: string;
  /** The server's status, kept current by the page (see useServerStatus). */
  live: Pick<LiveServerStatus, "status" | "restartPending" | "refresh">;
}

export function ConfigurationTab({ serverId, live }: ConfigurationTabProps) {
  const { t } = useLocale();
  const tc = useCallback((key: string) => t(`servers.configuration.${key}`), [t]);

  const [view, setView] = useState<ServerPropertiesView | null>(null);
  const [loading, setLoading] = useState(true);
  /** Values the user changed and has not saved, by key. */
  const [edits, setEdits] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const [savedFlash, setSavedFlash] = useState(false);
  const [filter, setFilter] = useState("");

  const propertiesUrl = `/api/servers/${serverId}/properties`;

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setView(null);
    setEdits({});

    request<ServerPropertiesView>(propertiesUrl, undefined, "")
      .then((loaded) => {
        if (!cancelled) setView(loaded);
      })
      .catch(() => {
        if (!cancelled) toast.error(tc("loadFailed"));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [propertiesUrl, tc]);

  const entries = useMemo(() => view?.entries ?? [], [view]);
  const byKey = useMemo(() => new Map(entries.map((entry) => [entry.key, entry])), [entries]);

  const valueOf = (entry: ServerPropertyView) => edits[entry.key] ?? entry.value;
  const changed = Object.keys(edits);

  function setValue(entry: ServerPropertyView, value: string) {
    setEdits((current) => {
      const next = { ...current };
      // Back at what is saved: nothing to send for this key.
      if (value === entry.value) delete next[entry.key];
      else next[entry.key] = value;
      return next;
    });
  }

  async function save(event: React.FormEvent) {
    event.preventDefault();
    if (changed.length === 0) return;

    setSaving(true);
    try {
      const { applied } = await request<PropertiesWriteResult>(
        propertiesUrl,
        JSON_PUT(edits),
        tc("saveFailed"),
      );
      toast.success(tc(applied === "staged" ? "savedPending" : "saved"));

      // Read back what is there now, staged values included.
      const reloaded = await request<ServerPropertiesView>(propertiesUrl, undefined, "").catch(
        () => null,
      );
      if (reloaded) setView(reloaded);
      setEdits({});
      setSavedFlash(true);
      setTimeout(() => setSavedFlash(false), 2000);
      live.refresh();
    } catch (err) {
      toast.error(err instanceof Error && err.message ? err.message : tc("saveFailed"));
    } finally {
      setSaving(false);
    }
  }

  if (loading) {
    return (
      <Card>
        <CardHeader>
          <Skeleton className="h-5 w-48" />
        </CardHeader>
        <CardContent className="grid gap-4 sm:grid-cols-2">
          <span className="sr-only">{tc("loading")}</span>
          {Array.from({ length: 6 }).map((_, i) => (
            <div key={i} className={i === 0 ? "space-y-2 sm:col-span-2" : "space-y-2"}>
              <Skeleton className="h-3.5 w-24" />
              <Skeleton className="h-9 w-full" />
            </div>
          ))}
        </CardContent>
      </Card>
    );
  }

  const query = filter.trim().toLowerCase();
  const matches = (key: string, label?: string) =>
    !query || key.toLowerCase().includes(query) || !!label?.toLowerCase().includes(query);

  const common = COMMON_FIELDS.flatMap((field) => {
    const entry = byKey.get(field.key);
    // Only what the file really has, and never what the panel sets itself.
    if (!entry || entry.locked || !matches(field.key, tc(field.label))) return [];
    return [{ field, entry }];
  });
  const commonValues = common.filter(({ field }) => field.kind !== "toggle");
  const commonToggles = common.filter(({ field }) => field.kind === "toggle");

  const others = entries
    .filter((entry) => (!COMMON_KEYS.has(entry.key) || entry.locked) && matches(entry.key))
    .sort((a, b) => a.key.localeCompare(b.key));

  const isRunning = live.status === "running";
  const waiting = isRunning ? live.restartPending || !!view?.staged : !!view?.staged;

  const stagedMark = (entry: ServerPropertyView) =>
    entry.staged ? (
      <span title={tc("waiting")} className="inline-flex text-warning">
        <RotateCcw className="h-3 w-3" aria-hidden="true" />
        <span className="sr-only">{tc("waiting")}</span>
      </span>
    ) : null;

  return (
    <div className="space-y-6">
      {waiting && (
        <div
          role="status"
          className="flex items-center gap-2 rounded-md border border-warning/40 bg-warning-muted p-3 text-sm text-warning"
        >
          <RotateCcw className="h-4 w-4 shrink-0" />
          {tc(isRunning ? "restartPending" : "startPending")}
        </div>
      )}

      <Card>
        <form onSubmit={save}>
          <CardHeader className="space-y-3">
            <CardTitle className="flex items-center gap-2 text-base">
              {tc("cardTitle")}
              {savedFlash ? (
                <span className="flex animate-fade-in items-center gap-1 text-xs font-medium text-brand">
                  <Check className="h-3.5 w-3.5" />
                  {tc("saved")}
                </span>
              ) : changed.length > 0 ? (
                <span className="flex items-center gap-1.5 text-xs font-medium text-warning">
                  <span className="h-1.5 w-1.5 rounded-full bg-warning animate-pulse-soft" />
                  {t("servers.settings.unsavedChanges")}
                </span>
              ) : null}
            </CardTitle>
            <p className="max-w-prose text-sm text-muted-foreground">
              {tc(view?.source === "seed" ? "introSeed" : "intro")}
            </p>
            {entries.length > 6 && (
              <div className="relative max-w-sm">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
                <Input
                  type="search"
                  value={filter}
                  onChange={(e) => setFilter(e.target.value)}
                  placeholder={tc("filterPlaceholder")}
                  aria-label={tc("filterPlaceholder")}
                  className="pl-8"
                />
              </div>
            )}
          </CardHeader>

          <CardContent className="space-y-6">
            {common.length > 0 && (
              <section className="space-y-4">
                <h3 className="text-sm font-medium">{tc("common")}</h3>

                {commonValues.length > 0 && (
                  <div className="grid gap-4 sm:grid-cols-2">
                    {commonValues.map(({ field, entry }) => {
                      const id = fieldId(field.key);
                      const value = valueOf(entry);
                      // Old servers write numbers where newer ones write names:
                      // a value that is no option is shown as it is.
                      const asSelect =
                        field.kind === "select" &&
                        field.options.some((option) => option.value === entry.value);

                      return (
                        <div
                          key={field.key}
                          className={
                            field.kind === "text" && field.wide
                              ? "space-y-1 sm:col-span-2"
                              : "space-y-1"
                          }
                        >
                          <div className="flex items-center gap-1.5">
                            <Label htmlFor={id}>{tc(field.label)}</Label>
                            {stagedMark(entry)}
                          </div>
                          {field.kind === "select" && asSelect ? (
                            <Select value={value} onValueChange={(v) => setValue(entry, v)}>
                              <SelectTrigger id={id}>
                                <SelectValue />
                              </SelectTrigger>
                              <SelectContent>
                                {field.options.map((option) => (
                                  <SelectItem key={option.value} value={option.value}>
                                    {tc(option.label)}
                                  </SelectItem>
                                ))}
                              </SelectContent>
                            </Select>
                          ) : (
                            <Input
                              id={id}
                              value={value}
                              onChange={(e) => setValue(entry, e.target.value)}
                              {...(field.kind === "number"
                                ? { type: "number", min: field.min, max: field.max }
                                : {})}
                              {...(field.kind === "text" && field.placeholder
                                ? { placeholder: tc(field.placeholder) }
                                : {})}
                              className={field.kind === "text" && field.mono ? "font-mono" : undefined}
                            />
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}

                {commonToggles.length > 0 && (
                  <div className="grid gap-x-6 gap-y-1 rounded-lg border border-border p-3 sm:grid-cols-2">
                    {commonToggles.map(({ field, entry }) => {
                      const id = fieldId(field.key);
                      return (
                        <div
                          key={field.key}
                          className="flex items-center gap-3 rounded-md px-1 py-1 transition-colors hover:bg-accent/50"
                        >
                          <Switch
                            id={id}
                            checked={valueOf(entry) === "true"}
                            onCheckedChange={(on) => setValue(entry, String(on))}
                          />
                          <Label htmlFor={id} className="cursor-pointer">
                            {tc(field.label)}
                          </Label>
                          {stagedMark(entry)}
                        </div>
                      );
                    })}
                  </div>
                )}
              </section>
            )}

            {others.length > 0 && (
              <section className="space-y-2">
                <h3 className="text-sm font-medium">{tc("all")}</h3>
                <div className="divide-y divide-border rounded-lg border border-border">
                  {others.map((entry) => {
                    const id = fieldId(entry.key);
                    return (
                      <div
                        key={entry.key}
                        className="flex flex-col gap-1.5 px-3 py-2 sm:flex-row sm:items-center sm:gap-4"
                      >
                        <div className="flex min-w-0 flex-1 items-center gap-1.5">
                          <Label htmlFor={id} className="truncate font-mono text-xs font-normal">
                            {entry.key}
                          </Label>
                          {stagedMark(entry)}
                          {entry.locked && (
                            <span className="flex shrink-0 items-center gap-1 text-xs text-muted-foreground">
                              <Lock className="h-3 w-3" aria-hidden="true" />
                              {tc("locked")}
                            </span>
                          )}
                        </div>
                        {isBoolean(entry.value) ? (
                          <Switch
                            id={id}
                            checked={valueOf(entry) === "true"}
                            onCheckedChange={(on) => setValue(entry, String(on))}
                            disabled={entry.locked}
                          />
                        ) : (
                          <Input
                            id={id}
                            value={valueOf(entry)}
                            onChange={(e) => setValue(entry, e.target.value)}
                            disabled={entry.locked}
                            // The RCON password is not sent to the browser.
                            placeholder={entry.locked && !entry.value ? "••••••••" : undefined}
                            className="h-8 font-mono text-xs sm:w-72"
                          />
                        )}
                      </div>
                    );
                  })}
                </div>
              </section>
            )}

            {common.length === 0 && others.length === 0 && (
              <p className="text-sm text-muted-foreground">{tc("noMatch")}</p>
            )}
          </CardContent>

          <CardFooter>
            <Button
              type="submit"
              variant={savedFlash ? "brand" : "default"}
              disabled={saving || changed.length === 0}
              className="transition-colors"
            >
              {savedFlash ? (
                <Check className="mr-1.5 h-4 w-4" />
              ) : (
                <Save className="mr-1.5 h-4 w-4" />
              )}
              {saving ? tc("saving") : savedFlash ? tc("saved") : tc("save")}
            </Button>
          </CardFooter>
        </form>
      </Card>

      <ConfigFiles serverId={serverId} refresh={live.refresh} />
    </div>
  );
}

// ---------------------------------------------------------------------------
// Mods and plugins
// ---------------------------------------------------------------------------

interface OpenFile {
  path: string;
  /** null while the file is being read */
  saved: string | null;
  text: string;
}

function ConfigFiles({ serverId, refresh }: { serverId: string; refresh: () => void }) {
  const { t } = useLocale();
  const tc = useCallback((key: string) => t(`servers.configuration.${key}`), [t]);

  const [groups, setGroups] = useState<ConfigFileGroup[] | null>(null);
  const [filter, setFilter] = useState("");
  const [open, setOpen] = useState<OpenFile | null>(null);
  const [saving, setSaving] = useState(false);

  const filesUrl = `/api/servers/${serverId}/config-files`;

  useEffect(() => {
    let cancelled = false;
    setGroups(null);

    request<ConfigFileGroup[]>(filesUrl, undefined, "")
      .then((loaded) => {
        if (!cancelled) setGroups(loaded);
      })
      .catch(() => {
        if (cancelled) return;
        setGroups([]);
        toast.error(tc("modsLoadFailed"));
      });

    return () => {
      cancelled = true;
    };
  }, [filesUrl, tc]);

  async function openFile(path: string) {
    setOpen({ path, saved: null, text: "" });
    try {
      const { content } = await request<{ content: string }>(
        `${filesUrl}?path=${encodeURIComponent(path)}`,
        undefined,
        tc("editorLoadFailed"),
      );
      // Unless another file was opened, or this one closed, in the meantime.
      setOpen((current) =>
        current?.path === path ? { path, saved: content, text: content } : current,
      );
    } catch (err) {
      toast.error(err instanceof Error && err.message ? err.message : tc("editorLoadFailed"));
      setOpen((current) => (current?.path === path ? null : current));
    }
  }

  async function saveFile() {
    if (!open || open.saved === null) return;

    setSaving(true);
    try {
      const { restartNeeded } = await request<{ restartNeeded: boolean }>(
        filesUrl,
        JSON_PUT({ path: open.path, content: open.text }),
        tc("saveFailed"),
      );
      toast.success(tc(restartNeeded ? "savedPending" : "fileSaved"));
      setOpen(null);
      refresh();
    } catch (err) {
      toast.error(err instanceof Error && err.message ? err.message : tc("saveFailed"));
    } finally {
      setSaving(false);
    }
  }

  const groupName = (group: ConfigFileGroup) =>
    group.kind === "server" ? tc("modsServerGroup") : group.name;

  const query = filter.trim().toLowerCase();
  const visible = (groups ?? []).flatMap((group) => {
    if (!query || groupName(group).toLowerCase().includes(query)) return [group];
    const files = group.files.filter((file) => file.path.toLowerCase().includes(query));
    return files.length > 0 ? [{ ...group, files }] : [];
  });

  return (
    <Card>
      <CardHeader className="space-y-3">
        <CardTitle className="text-base">{tc("modsTitle")}</CardTitle>
        <p className="max-w-prose text-sm text-muted-foreground">{tc("modsIntro")}</p>
        {groups !== null && groups.length > 6 && (
          <div className="relative max-w-sm">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              type="search"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              placeholder={tc("modsFilterPlaceholder")}
              aria-label={tc("modsFilterPlaceholder")}
              className="pl-8"
            />
          </div>
        )}
      </CardHeader>

      <CardContent>
        {groups === null ? (
          <div className="space-y-2">
            <Skeleton className="h-9 w-full" />
            <Skeleton className="h-9 w-full" />
          </div>
        ) : groups.length === 0 ? (
          <p className="text-sm text-muted-foreground">{tc("modsEmpty")}</p>
        ) : visible.length === 0 ? (
          <p className="text-sm text-muted-foreground">{tc("modsNoMatch")}</p>
        ) : (
          <ul className="divide-y divide-border rounded-lg border border-border">
            {visible.map((group) => (
              <li key={`${group.kind}:${group.name}`} className="p-3">
                <div className="mb-1 flex items-baseline gap-2 px-2">
                  <span className="text-sm font-medium">{groupName(group)}</span>
                  {group.kind !== "server" && (
                    <span className="text-xs text-muted-foreground">
                      {tc(group.kind === "mod" ? "modsKindMod" : "modsKindPlugin")}
                    </span>
                  )}
                </div>
                <ul>
                  {group.files.map((file) => (
                    <li key={file.path}>
                      <button
                        type="button"
                        onClick={() => void openFile(file.path)}
                        className="focus-ring flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left transition-colors hover:bg-accent/50"
                      >
                        <FileCog className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                        <span className="min-w-0 flex-1 truncate font-mono text-xs">{file.path}</span>
                        <span className="shrink-0 text-xs text-muted-foreground">
                          {formatBytes(file.size, 1)}
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
                {group.truncated && (
                  <p className="mt-1 px-2 text-xs text-muted-foreground">{tc("modsTruncated")}</p>
                )}
              </li>
            ))}
          </ul>
        )}
      </CardContent>

      <Dialog open={open !== null} onOpenChange={(next) => !next && !saving && setOpen(null)}>
        <DialogContent className="flex h-[min(42rem,calc(100dvh-2rem))] max-w-3xl flex-col">
          <DialogHeader>
            <DialogTitle className="break-all font-mono text-sm">{open?.path}</DialogTitle>
            <DialogDescription>{tc("editorNote")}</DialogDescription>
          </DialogHeader>
          <textarea
            aria-label={open?.path}
            value={open?.text ?? ""}
            onChange={(e) =>
              setOpen((current) => (current ? { ...current, text: e.target.value } : current))
            }
            disabled={!open || open.saved === null}
            placeholder={open?.saved === null ? tc("editorLoading") : undefined}
            spellCheck={false}
            className="dark focus-ring min-h-0 flex-1 resize-none rounded-md bg-well p-3 font-mono text-sm text-foreground"
          />
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setOpen(null)} disabled={saving}>
              {tc("cancel")}
            </Button>
            <Button
              type="button"
              onClick={() => void saveFile()}
              disabled={saving || !open || open.saved === null || open.text === open.saved}
            >
              <Save className="mr-1.5 h-4 w-4" />
              {saving ? tc("saving") : tc("save")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Card>
  );
}
