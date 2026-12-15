"use client";

import { useReducer, useState, useEffect, useCallback, useTransition, useRef, type MutableRefObject } from "react";
import { useRouter } from "next/navigation";
import { z } from "zod";
import { motion, AnimatePresence } from "framer-motion";
import { toast } from "sonner";
import { followEndTexts, restoreInToast } from "@/components/backups/follow-job";
import { uploadWorldInToast, worldUploadText } from "@/components/servers/world-upload";
import {
  Check,
  ChevronLeft,
  ChevronRight,
  Loader2,
  AlertCircle,
  CheckCircle2,
  Rocket,
  Server,
  Cpu,
  Settings,
  Globe,
  Box,
  Zap,
  Layers,
  Boxes,
  Wand2,
  Upload,
  Archive,
  type LucideIcon,
} from "lucide-react";
import { Card } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Slider } from "@/components/ui/slider";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { cn } from "@/lib/utils";
import { finishRefusal, uploadChunked, uploadErrorText, type UploadProgress } from "@/lib/utils/upload-chunked";
import { useKeptPack } from "@/lib/utils/kept-pack";
import { inferJavaVersion, JAVA_VERSIONS, HIGHEST_JAVA_VERSION } from "@/lib/utils/java-version";
import {
  resolvePackAction,
  createServerAction,
  checkPortAction,
  initializeBlueprintAction,
} from "@/app/(app)/actions/servers";
import { JVM_FLAG_PRESETS, type JvmPreset } from "@/lib/constants/jvm-presets";
import JvmPresetSelector from "@/components/servers/JvmPresetSelector";
import { BackupSelector, type BackupSelection } from "@/components/backups/backup-selector";
import {
  SERVER_TYPE_MAP,
  SERVER_TYPE_ORDER,
  getRuntimeFromType,
  type ServerType,
} from "@/lib/config/server-types";
import type { IPackReference } from "@/lib/db/models/server";
import type { ResolvedPackInfo } from "@/lib/services/pack-resolution.service";
import { useLocale } from "@/context/locale-context";
import { routingCodeText } from "@/components/servers/routing-errors";
import { HostPicker, LOCAL_HOST, useProjectHosts, type HostChoice } from "@/components/hosts/host-picker";
import {
  ConnectionChoice,
  connectionMode,
  routedAddress,
  nameRefused,
  portLabel,
  type ConnectionChoiceState,
  type NameStatus,
} from "@/components/servers/connection-choice";
import { defaultRouteName } from "@/lib/routing/names";
import { normaliseRouteName } from "@/host/rules/routing";

// ---------------------------------------------------------------------------
// Types & Constants
// ---------------------------------------------------------------------------

const STEPS: Array<{ id: string; titleKey: string; icon: LucideIcon }> = [
  { id: "type", titleKey: "stepTypeTitle", icon: Server },
  { id: "base", titleKey: "stepBaseTitle", icon: Settings },
  { id: "version", titleKey: "stepVersionTitle", icon: Settings },
  { id: "resources", titleKey: "stepResourcesTitle", icon: Cpu },
  { id: "settings", titleKey: "stepSettingsTitle", icon: Globe },
  { id: "confirm", titleKey: "stepConfirmTitle", icon: Rocket },
];

/** Per-type lucide icon + which types we surface as "Recommended". */
const SERVER_TYPE_ICON: Record<ServerType, LucideIcon> = {
  vanilla: Box,
  paper: Zap,
  spigot: Layers,
  purpur: Layers,
  forge: Boxes,
  fabric: Zap,
  neoforge: Boxes,
  quilt: Layers,
  curseforge: Boxes,
  modrinth: Boxes,
};
const RECOMMENDED_TYPES = new Set<ServerType>(["paper", "fabric"]);

const WORLD_SOURCE_ICON: Record<WorldSource, LucideIcon> = {
  generate: Wand2,
  import: Upload,
  backup: Archive,
};

// ---------------------------------------------------------------------------
// Zod schemas per step
// ---------------------------------------------------------------------------

function buildStepSchemas(t: (key: string) => string) {
  return [
    // Step 0 — Server-Typ
    z.object({ serverType: z.string().min(1, t("servers.create.valServerType")) }),
    // Step 1 — Basis
    z.object({
      name: z.string().min(1, t("servers.create.valName")),
      identifier: z
        .string()
        .min(1, t("servers.create.valIdentifier"))
        .max(40, t("servers.create.valIdentifierMax"))
        .regex(/^[a-z0-9-]+$/, t("servers.create.valIdentifierFormat")),
    }),
    // Step 2 — Version (optional for pack types)
    z.object({}),
    // Step 3 — Ressourcen
    z.object({
      memory: z.number().min(512, t("servers.create.valMemoryMin")),
      port: z.number().min(1024, t("servers.create.valPortMin")).max(65535, t("servers.create.valPortMax")),
    }),
    z.object({}),
    z.object({}),
  ];
}

// ---------------------------------------------------------------------------
// State / Reducer
// ---------------------------------------------------------------------------

const DEFAULT_JVM_PRESET = JVM_FLAG_PRESETS.find((p) => p.id === "minimal")!;

type Difficulty = "peaceful" | "easy" | "normal" | "hard";
type WorldSource = "generate" | "import" | "backup";

interface WizardState {
  step: number;
  direction: 1 | -1;
  // Step 0 — Server-Typ
  serverType: ServerType;
  packReference: IPackReference;
  packMeta: ResolvedPackInfo | null;
  packResolving: boolean;
  uploadProgress: UploadProgress | null;
  // Step 1 — Basis
  name: string;
  identifier: string;
  identifierEdited: boolean;
  // Step 2 — Version
  version: string;
  loaderVersion: string;
  // Step 3 — Ressourcen
  /** "local" or a node's id */
  host: string;
  memory: number;
  port: number;
  /** How players connect: null until chosen (by name where the host routes). */
  routeMode: ConnectionChoiceState;
  /** The name in the address; null until typed (the identifier, made a label). */
  routeName: string | null;
  portStatus: "idle" | "checking" | "available" | "taken";
  /** The port the check found in use, as the page names it (any port the server would publish). */
  takenPort: string | null;
  // JVM
  jvmPresetId: string;
  javaArgs: string;
  javaVersion: string;
  // Step 4 — Einstellungen
  whitelist: boolean;
  maxPlayers: number;
  difficulty: Difficulty;
  motd: string;
  worldSource: WorldSource;
  worldSeed: string;
  worldImportFile: File | null;
  worldBackupSelection: BackupSelection | null;
  // Global
  autoStart: boolean;
  backupSelection: BackupSelection | null;
  errors: Record<string, string>;
  submitting: boolean;
}

type WizardAction =
  | { type: "SET_FIELD"; field: keyof WizardState; value: unknown }
  | { type: "SET_NAME"; value: string }
  | { type: "SET_IDENTIFIER"; value: string }
  | { type: "SET_PACK_REF"; field: keyof IPackReference; value: string }
  | { type: "SET_PACK_META"; meta: ResolvedPackInfo | null }
  | { type: "SET_PACK_RESOLVING"; value: boolean }
  | { type: "SET_UPLOAD_PROGRESS"; progress: UploadProgress | null }
  | { type: "NEXT" }
  | { type: "PREV" }
  | { type: "SET_ERRORS"; errors: Record<string, string> }
  | { type: "SET_PORT_STATUS"; status: WizardState["portStatus"]; taken?: string | null }
  | { type: "SET_JVM_PRESET"; preset: JvmPreset }
  | { type: "SET_JAVA_ARGS"; value: string }
  | { type: "SET_BACKUP"; selection: BackupSelection | null }
  | { type: "SET_WORLD_FILE"; file: File | null }
  | { type: "SET_WORLD_BACKUP"; selection: BackupSelection | null }
  | { type: "SET_SUBMITTING"; value: boolean };

const initialState: WizardState = {
  step: 0,
  direction: 1,
  serverType: "vanilla",
  packReference: {},
  packMeta: null,
  packResolving: false,
  uploadProgress: null,
  name: "",
  identifier: "",
  identifierEdited: false,
  version: "latest",
  loaderVersion: "",
  host: LOCAL_HOST,
  memory: 2048,
  port: 25565,
  routeMode: null,
  routeName: null,
  portStatus: "idle",
  takenPort: null,
  jvmPresetId: DEFAULT_JVM_PRESET?.id ?? "minimal",
  javaArgs: DEFAULT_JVM_PRESET?.flags ?? "",
  javaVersion: HIGHEST_JAVA_VERSION,
  whitelist: true,
  maxPlayers: 20,
  difficulty: "normal",
  motd: "A Aethera Server",
  worldSource: "generate",
  worldSeed: "",
  worldImportFile: null,
  worldBackupSelection: null,
  autoStart: true,
  backupSelection: null,
  errors: {},
  submitting: false,
};

function reducer(state: WizardState, action: WizardAction): WizardState {
  switch (action.type) {
    case "SET_NAME": {
      const name = action.value;
      const identifier = state.identifierEdited ? state.identifier : slugify(name);
      return { ...state, name, identifier, errors: {} };
    }
    case "SET_IDENTIFIER":
      return { ...state, identifier: action.value, identifierEdited: true, errors: {} };
    case "SET_PACK_REF":
      return { ...state, packReference: { ...state.packReference, [action.field]: action.value }, errors: {} };
    case "SET_PACK_META":
      return {
        ...state,
        packMeta: action.meta,
        errors: {},
        javaVersion: action.meta ? inferJavaVersion(action.meta.mcVersion) : state.javaVersion,
      };
    case "SET_PACK_RESOLVING":
      return { ...state, packResolving: action.value };
    case "SET_UPLOAD_PROGRESS":
      return { ...state, uploadProgress: action.progress };
    case "SET_FIELD": {
      const next = { ...state, [action.field]: action.value, errors: {} } as WizardState;
      // Auto-infer java version when minecraft version field changes
      if (action.field === "version") {
        next.javaVersion = inferJavaVersion(action.value as string);
      }
      return next;
    }
    case "NEXT":
      return { ...state, step: state.step + 1, direction: 1, errors: {} };
    case "PREV":
      return { ...state, step: state.step - 1, direction: -1, errors: {} };
    case "SET_ERRORS":
      return { ...state, errors: action.errors };
    case "SET_PORT_STATUS":
      return { ...state, portStatus: action.status, takenPort: action.taken ?? null };
    case "SET_JVM_PRESET": {
      const { preset } = action;
      return {
        ...state,
        jvmPresetId: preset.id,
        javaArgs: preset.id === "custom" ? state.javaArgs : preset.flags,
      };
    }
    case "SET_JAVA_ARGS":
      return { ...state, javaArgs: action.value };
    case "SET_BACKUP":
      return { ...state, backupSelection: action.selection };
    case "SET_WORLD_FILE":
      return { ...state, worldImportFile: action.file };
    case "SET_WORLD_BACKUP":
      return { ...state, worldBackupSelection: action.selection };
    case "SET_SUBMITTING":
      return { ...state, submitting: action.value };
    default:
      return state;
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function slugify(str: string): string {
  return str
    .toLowerCase()
    .replace(/[äöüß]/g, (c) => ({ ä: "ae", ö: "oe", ü: "ue", ß: "ss" } as Record<string, string>)[c] ?? c)
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
}

function formatMemory(mb: number): string {
  return mb >= 1024 ? `${(mb / 1024).toFixed(mb % 1024 === 0 ? 0 : 1)} GB` : `${mb} MB`;
}

// ---------------------------------------------------------------------------
// Step indicator
// ---------------------------------------------------------------------------

function StepIndicator({ current }: { current: number }) {
  const { t } = useLocale();
  return (
    <div className="flex items-center gap-1">
      {STEPS.map((s, i) => {
        const done = i < current;
        const active = i === current;
        return (
          <div key={s.id} className="flex flex-1 items-center gap-1">
            <motion.div
              animate={
                done
                  ? { scale: [1, 1.18, 1] }
                  : active
                    ? { scale: 1 }
                    : { scale: 1 }
              }
              transition={{ duration: 0.28, ease: "easeOut" }}
              className={cn(
                "flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-xs font-semibold transition-colors",
                done
                  ? "bg-brand text-brand-foreground shadow-glow-brand"
                  : active
                    ? "bg-primary text-primary-foreground ring-2 ring-ring/30"
                    : "bg-muted text-muted-foreground",
              )}
            >
              <AnimatePresence mode="wait" initial={false}>
                {done ? (
                  <motion.span
                    key="check"
                    initial={{ scale: 0, opacity: 0 }}
                    animate={{ scale: 1, opacity: 1 }}
                    transition={{ duration: 0.2, ease: "easeOut" }}
                  >
                    <Check className="h-3.5 w-3.5" />
                  </motion.span>
                ) : (
                  <motion.span key="num" initial={{ opacity: 0 }} animate={{ opacity: 1 }}>
                    {i + 1}
                  </motion.span>
                )}
              </AnimatePresence>
            </motion.div>
            <span
              className={cn(
                "hidden text-sm sm:block transition-colors",
                active
                  ? "font-medium text-foreground"
                  : done
                    ? "text-foreground/70"
                    : "text-muted-foreground",
              )}
            >
              {t(`servers.create.${s.titleKey}`)}
            </span>
            {i < STEPS.length - 1 && (
              <div className="relative h-0.5 flex-1 overflow-hidden rounded bg-muted">
                <motion.div
                  className="absolute inset-y-0 left-0 rounded bg-brand"
                  initial={false}
                  animate={{ width: done ? "100%" : "0%" }}
                  transition={{ duration: 0.3, ease: "easeOut" }}
                />
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Step 0 — Server-Typ
// ---------------------------------------------------------------------------

function Step0({
  state,
  dispatch,
}: {
  state: WizardState;
  dispatch: React.Dispatch<WizardAction>;
}) {
  const { t } = useLocale();
  const typeConfig = SERVER_TYPE_MAP[state.serverType];
  const groups: Array<{ label: string; types: ServerType[] }> = [
    { label: t("servers.create.groupVanilla"), types: ["vanilla", "paper", "spigot", "purpur"] },
    { label: t("servers.create.groupMods"), types: ["forge", "fabric", "neoforge", "quilt"] },
    { label: t("servers.create.groupModpacks"), types: ["curseforge", "modrinth"] },
  ];

  async function handleResolve() {
    if (!typeConfig.packSource) return;
    dispatch({ type: "SET_PACK_RESOLVING", value: true });
    dispatch({ type: "SET_ERRORS", errors: {} });
    const result = await resolvePackAction({
      source: typeConfig.packSource,
      reference: state.packReference,
    });
    dispatch({ type: "SET_PACK_RESOLVING", value: false });
    if (!result.ok) {
      dispatch({ type: "SET_ERRORS", errors: { pack: result.error } });
      return;
    }
    dispatch({ type: "SET_PACK_META", meta: result.data });
    if (result.data.packName && !state.identifierEdited) {
      dispatch({ type: "SET_NAME", value: result.data.packName });
    }
  }

  return (
    <div className="space-y-4">
      {groups.map((g) => (
        <div key={g.label} className="space-y-1.5">
          <p className="text-xs text-muted-foreground">{g.label}</p>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
            {g.types.map((ty) => {
              const selected = state.serverType === ty;
              const TypeIcon = SERVER_TYPE_ICON[ty];
              const recommended = RECOMMENDED_TYPES.has(ty);
              return (
                <button
                  key={ty}
                  type="button"
                  aria-pressed={selected}
                  onClick={() => {
                    dispatch({ type: "SET_FIELD", field: "serverType", value: ty });
                    dispatch({ type: "SET_PACK_META", meta: null });
                    dispatch({ type: "SET_FIELD", field: "packReference", value: {} });
                  }}
                  className={cn(
                    "group relative flex items-center gap-2.5 overflow-hidden rounded-lg border px-3 py-2.5 text-left",
                    "transition-[transform,box-shadow,border-color,background-color] duration-200 ease-out",
                    "hover:-translate-y-0.5 hover:shadow-z2",
                    selected
                      ? "border-brand bg-brand-muted shadow-glow-brand ring-1 ring-brand/40"
                      : "border-border bg-card hover:border-brand/40",
                  )}
                >
                  <span
                    aria-hidden
                    className={cn(
                      "absolute inset-y-0 left-0 w-1 origin-left bg-brand transition-transform duration-200 ease-out",
                      selected ? "scale-x-100" : "scale-x-0",
                    )}
                  />
                  <TypeIcon
                    className={cn(
                      "h-4 w-4 shrink-0 transition-colors",
                      selected ? "text-brand" : "text-muted-foreground group-hover:text-foreground",
                    )}
                  />
                  <span
                    className={cn(
                      "truncate text-sm font-medium transition-colors",
                      selected ? "text-foreground" : "text-foreground/80",
                    )}
                  >
                    {SERVER_TYPE_MAP[ty].label}
                  </span>
                  <span className="ml-auto flex shrink-0 items-center gap-1.5">
                    {recommended && (
                      <span className="rounded-full bg-brand/15 px-1.5 py-0.5 text-[10px] font-medium text-brand animate-pulse-soft">
                        {t("servers.create.recommended")}
                      </span>
                    )}
                    {selected && (
                      <Check className="h-3.5 w-3.5 text-brand animate-fade-in" />
                    )}
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      ))}

      {/* Pack reference inputs */}
      {typeConfig.isPack && (
        <div className="space-y-3 rounded-lg border border-border p-4">
          <p className="text-sm font-medium">
            {state.serverType === "curseforge" ? t("servers.create.cfModpack") : t("servers.create.mrModpack")}
          </p>

          {state.serverType === "curseforge" && (
            <div className="space-y-2">
              <div className="space-y-1.5">
                <Label htmlFor="w-cf-slug">{t("servers.create.cfSlugLabel")}</Label>
                <Input
                  id="w-cf-slug"
                  placeholder={t("servers.create.modrinthSlugPlaceholder")}
                  value={state.packReference.slug ?? ""}
                  onChange={(e) => dispatch({ type: "SET_PACK_REF", field: "slug", value: e.target.value })}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="w-cf-file">{t("servers.create.cfFileIdLabel")} <span className="text-muted-foreground font-normal">{t("servers.create.cfFileIdHint")}</span></Label>
                <Input
                  id="w-cf-file"
                  placeholder={t("servers.create.modrinthIdPlaceholder")}
                  value={state.packReference.fileId ?? ""}
                  onChange={(e) => dispatch({ type: "SET_PACK_REF", field: "fileId", value: e.target.value })}
                />
              </div>
            </div>
          )}

          {state.serverType === "modrinth" && (
            <div className="space-y-2">
              <div className="space-y-1.5">
                <Label htmlFor="w-mr-id">{t("servers.create.mrIdLabel")}</Label>
                <Input
                  id="w-mr-id"
                  placeholder={t("servers.create.curseforgeSlugPlaceholder")}
                  value={state.packReference.projectId ?? ""}
                  onChange={(e) => dispatch({ type: "SET_PACK_REF", field: "projectId", value: e.target.value })}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="w-mr-ver">{t("servers.create.mrVersionIdLabel")} <span className="text-muted-foreground font-normal">{t("servers.create.optional")}</span></Label>
                <Input
                  id="w-mr-ver"
                  placeholder={t("servers.create.curseforgeIdPlaceholder")}
                  value={state.packReference.versionId ?? ""}
                  onChange={(e) => dispatch({ type: "SET_PACK_REF", field: "versionId", value: e.target.value })}
                />
              </div>
              <div className="space-y-1.5">
                <Label>{t("servers.create.mrpackUploadLabel")}</Label>
                <input
                  type="file"
                  accept=".mrpack"
                  disabled={state.packResolving}
                  className="block w-full text-sm text-muted-foreground file:mr-3 file:rounded-md file:border-0 file:bg-muted file:px-3 file:py-1.5 file:text-sm disabled:opacity-50"
                  onChange={async (e) => {
                    const file = e.target.files?.[0];
                    if (!file) return;
                    dispatch({ type: "SET_PACK_RESOLVING", value: true });
                    dispatch({ type: "SET_UPLOAD_PROGRESS", progress: null });
                    dispatch({ type: "SET_ERRORS", errors: {} });
                    try {
                      const { status, body } = await uploadChunked(
                        file,
                        "/api/servers/mrpack/chunk",
                        "/api/servers/mrpack/process",
                        {},
                        (p) => dispatch({ type: "SET_UPLOAD_PROGRESS", progress: p }),
                      );
                      // Said as a refusal of a piece is: UPLOADS_OPEN in the user's words.
                      if (status < 200 || status >= 300) throw finishRefusal(status, body);
                      const result = JSON.parse(body) as { ok: boolean; uploadId?: string; data?: ResolvedPackInfo; error?: string };
                      if (!result.ok || !result.data) {
                        dispatch({ type: "SET_ERRORS", errors: { pack: result.error ?? t("servers.create.unknownError") } });
                        return;
                      }
                      dispatch({ type: "SET_PACK_META", meta: result.data });
                      // Store the upload ID and the local container path so MODRINTH_MODPACK gets set
                      if (result.uploadId) {
                        dispatch({ type: "SET_PACK_REF", field: "mrpackUploadId", value: result.uploadId });
                        dispatch({ type: "SET_PACK_REF", field: "mrpackUrl", value: "/data/pack.mrpack" });
                      }
                      if (result.data.packName && !state.identifierEdited) {
                        dispatch({ type: "SET_NAME", value: result.data.packName });
                      }
                    } catch (err) {
                      dispatch({ type: "SET_ERRORS", errors: { pack: uploadErrorText(err, t, t("servers.create.uploadFailed")) } });
                    } finally {
                      dispatch({ type: "SET_PACK_RESOLVING", value: false });
                      dispatch({ type: "SET_UPLOAD_PROGRESS", progress: null });
                    }
                  }}
                />
                {state.uploadProgress && (
                  <div className="space-y-1">
                    <div className="h-2 overflow-hidden rounded-full bg-secondary">
                      <div
                        className="h-full bg-primary transition-all duration-300 ease-out"
                        style={{ width: `${state.uploadProgress.percent}%` }}
                      />
                    </div>
                    <p className="text-center text-xs text-muted-foreground">
                      {(state.uploadProgress.loaded / 1024 / 1024).toFixed(1)} MB /{" "}
                      {(state.uploadProgress.total / 1024 / 1024).toFixed(1)} MB ({state.uploadProgress.percent}%)
                    </p>
                  </div>
                )}
              </div>
            </div>
          )}

          {state.errors.pack && <p className="text-xs text-destructive">{state.errors.pack}</p>}

          {state.packMeta ? (
            <div className="rounded-md border border-brand/30 bg-brand-muted px-3 py-2 text-sm">
              <p className="font-medium text-brand">✓ {state.packMeta.packName}</p>
              <p className="text-brand">
                MC {state.packMeta.mcVersion} · {state.packMeta.loader}
                {state.packMeta.loaderVersion ? ` ${state.packMeta.loaderVersion}` : ""}
              </p>
            </div>
          ) : (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={handleResolve}
              disabled={
                state.packResolving ||
                (state.serverType === "curseforge" && !state.packReference.slug && !state.packReference.projectId) ||
                (state.serverType === "modrinth" && !state.packReference.projectId && !state.packReference.slug)
              }
            >
              {state.packResolving ? (
                <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
              ) : (
                <Check className="mr-1.5 h-3.5 w-3.5" />
              )}
              {t("servers.create.resolvePack")}
            </Button>
          )}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Step 1 — Basis
// ---------------------------------------------------------------------------

function Step1({
  state,
  dispatch,
}: {
  state: WizardState;
  dispatch: React.Dispatch<WizardAction>;
}) {
  const { t } = useLocale();
  return (
    <div className="space-y-4">
      <div className="space-y-1.5">
        <Label htmlFor="w-name">{t("servers.create.serverNameLabel")}</Label>
        <Input
          id="w-name"
          placeholder={t("servers.create.namePlaceholder")}
          value={state.name}
          onChange={(e) => dispatch({ type: "SET_NAME", value: e.target.value })}
          autoFocus
        />
        {state.errors.name && (
          <p className="text-xs text-destructive">{state.errors.name}</p>
        )}
      </div>

      <div className="space-y-1.5">
        <Label htmlFor="w-identifier">{t("servers.create.summaryIdentifier")}</Label>
        <Input
          id="w-identifier"
          placeholder={t("servers.create.identifierPlaceholder")}
          className="font-mono"
          value={state.identifier}
          onChange={(e) =>
            dispatch({ type: "SET_IDENTIFIER", value: e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, "") })
          }
        />
        {state.errors.identifier ? (
          <p className="text-xs text-destructive">{state.errors.identifier}</p>
        ) : (
          <p className="text-xs text-muted-foreground">
            {t("servers.create.identifierHint")}
          </p>
        )}
      </div>

      <div className="border-t border-border pt-4">
        <BackupSelector
          selection={state.backupSelection}
          onSelectionChange={(sel) => dispatch({ type: "SET_BACKUP", selection: sel })}
        />
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Step 1 — Version
// ---------------------------------------------------------------------------

// Step2 (renamed from old Step1)
function Step2Version({
  state,
  dispatch,
}: {
  state: WizardState;
  dispatch: React.Dispatch<WizardAction>;
}) {
  const { t } = useLocale();
  const [jvmOpen, setJvmOpen] = useState(false);
  const [loaderOpen, setLoaderOpen] = useState(false);
  const typeConfig = SERVER_TYPE_MAP[state.serverType];
  const isPack = typeConfig.isPack;
  const isMinecraft = getRuntimeFromType(state.serverType) === "minecraft";

  return (
    <div className="space-y-4">
      {isPack && state.packMeta ? (
        <div className="rounded-md border border-brand/30 bg-brand-muted px-4 py-3 space-y-1">
          <p className="text-sm font-medium text-brand">{t("servers.create.resolvedModpack")}</p>
          <p className="text-sm text-brand">
            Minecraft {state.packMeta.mcVersion} · {state.packMeta.loader}
            {state.packMeta.loaderVersion ? ` ${state.packMeta.loaderVersion}` : ""}
          </p>
          <p className="text-xs text-muted-foreground">{t("servers.create.versionFromPack")}</p>
        </div>
      ) : (
        <div className="space-y-2">
          {isMinecraft && (
            <button
              type="button"
              aria-pressed={state.version === "latest"}
              onClick={() =>
                dispatch({
                  type: "SET_FIELD",
                  field: "version",
                  value: state.version === "latest" ? "" : "latest",
                })
              }
              className={cn(
                "flex w-full items-center justify-between rounded-md border px-3 py-2 text-left text-sm transition-colors",
                state.version === "latest"
                  ? "border-brand bg-brand-muted text-foreground ring-1 ring-brand/40"
                  : "border-border text-foreground/80 hover:border-brand/40",
              )}
            >
              <span className="font-medium">{t("servers.create.latestRelease")}</span>
              {state.version === "latest" && <Check className="h-4 w-4 text-brand" />}
            </button>
          )}
          <div className="space-y-1.5">
            <Label htmlFor="w-version">{isMinecraft ? t("servers.create.minecraftVersionLabel") : t("servers.create.summaryVersion")}</Label>
            <Input
              id="w-version"
              placeholder={t("servers.create.versionPlaceholder")}
              value={state.version === "latest" ? "" : state.version}
              disabled={state.version === "latest"}
              onChange={(e) => dispatch({ type: "SET_FIELD", field: "version", value: e.target.value })}
            />
            <p className="text-xs text-muted-foreground">
              {state.version === "latest"
                ? t("servers.create.versionLatestHelp")
                : t("servers.create.versionEmptyHelp")}
            </p>
          </div>
        </div>
      )}

      {typeConfig.hasLoader && !isPack && (
        <div className="rounded-md border border-border">
          <button
            type="button"
            onClick={() => setLoaderOpen((o) => !o)}
            className="flex w-full items-center justify-between px-3 py-2 text-sm font-medium text-muted-foreground hover:text-foreground"
          >
            <span>{t("servers.create.loaderVersionAdvanced")}</span>
            <svg
              className={cn("h-4 w-4 transition-transform", loaderOpen && "rotate-180")}
              fill="none"
              viewBox="0 0 24 24"
              stroke="currentColor"
              strokeWidth={2}
            >
              <path strokeLinecap="round" strokeLinejoin="round" d="M19 9l-7 7-7-7" />
            </svg>
          </button>
          {loaderOpen && (
            <div className="space-y-1.5 border-t border-border p-3">
              <Label htmlFor="w-loader-version">{t("servers.create.loaderVersionLabel")}</Label>
              <Input
                id="w-loader-version"
                value={state.loaderVersion}
                onChange={(e) => dispatch({ type: "SET_FIELD", field: "loaderVersion", value: e.target.value })}
                placeholder={t("servers.create.loaderVersionPlaceholder")}
              />
              <p className="text-xs text-muted-foreground">{t("servers.create.loaderVersionHelp")}</p>
            </div>
          )}
        </div>
      )}

      {isMinecraft && (
        <div className="space-y-1.5">
          <Label>{t("servers.settings.javaVersion")}</Label>
          <div className="flex flex-wrap gap-2">
            {JAVA_VERSIONS.map((v) => (
              <button
                key={v}
                type="button"
                aria-pressed={state.javaVersion === v}
                onClick={() => dispatch({ type: "SET_FIELD", field: "javaVersion", value: v })}
                className={cn(
                  "rounded-md border px-3 py-1 text-sm transition-[transform,border-color,background-color,box-shadow] duration-200 ease-out",
                  state.javaVersion === v
                    ? "border-brand bg-brand-muted text-foreground ring-1 ring-brand/40"
                    : "border-border text-foreground/70 hover:-translate-y-0.5 hover:border-brand/40",
                )}
              >
                {t("servers.create.javaVersionOption", { version: v })}
              </button>
            ))}
          </div>
          <p className="text-xs text-muted-foreground">
            {isPack && state.packMeta
              ? t("servers.create.javaAutoDetected", { mcVersion: state.packMeta.mcVersion })
              : t("servers.create.javaAutoAdjusted")}
          </p>
        </div>
      )}

      {isMinecraft && (
        <div className="rounded-md border border-border">
          <button
            type="button"
            onClick={() => setJvmOpen((o) => !o)}
            className="flex w-full items-center justify-between px-3 py-2 text-sm font-medium text-muted-foreground hover:text-foreground"
          >
            <span>{t("servers.create.jvmFlagsLabel")}</span>
            <svg
              className={cn("h-4 w-4 transition-transform", jvmOpen && "rotate-180")}
              fill="none"
              viewBox="0 0 24 24"
              stroke="currentColor"
              strokeWidth={2}
            >
              <path strokeLinecap="round" strokeLinejoin="round" d="M19 9l-7 7-7-7" />
            </svg>
          </button>
          {jvmOpen && (
            <div className="border-t border-border p-3">
              <JvmPresetSelector
                memory={state.memory}
                selectedPresetId={state.jvmPresetId}
                onPresetChange={(presetId, flags) =>
                  dispatch({ type: "SET_JVM_PRESET", preset: { id: presetId, flags } as JvmPreset })
                }
                javaArgs={state.javaArgs}
                onJavaArgsChange={(value) => dispatch({ type: "SET_JAVA_ARGS", value })}
              />
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Step 2 — Ressourcen
// ---------------------------------------------------------------------------

function Step3Resources({
  state,
  dispatch,
  maxRam = 32768,
  hosts,
  projectKey,
  blueprint,
  nameStatusRef,
}: {
  state: WizardState;
  dispatch: React.Dispatch<WizardAction>;
  maxRam?: number;
  /** The hosts open to the project; the choice is shown when there is more than one. */
  hosts: HostChoice[] | null;
  projectKey: string;
  /** A blueprint's server gets its own port. */
  blueprint: boolean;
  /** What the check of the route name found; the wizard reads it on Next. */
  nameStatusRef: MutableRefObject<NameStatus>;
}) {
  const { t } = useLocale();
  const chosenHost = hosts?.find((h) => h.id === state.host);
  const connection = connectionMode(chosenHost, blueprint, state.routeMode);
  return (
    <div className="space-y-6">
      {/* Host */}
      {hosts && hosts.length > 1 && (
        <div className="space-y-2">
          <Label>{t("servers.hosts.title")}</Label>
          <p className="text-xs text-muted-foreground">{t("servers.hosts.pickHint")}</p>
          <HostPicker
            hosts={hosts}
            value={state.host}
            onChange={(host) => dispatch({ type: "SET_FIELD", field: "host", value: host })}
          />
        </div>
      )}

      {/* RAM */}
      <div className="space-y-2">
        <div className="flex items-center justify-between">
          <Label>{t("servers.create.summaryRam")}</Label>
          <span className="font-mono text-sm font-medium">{formatMemory(state.memory)}</span>
        </div>
        <Slider
          min={512}
          max={Math.max(512, maxRam)}
          step={512}
          value={[state.memory]}
          onValueChange={([v]) => dispatch({ type: "SET_FIELD", field: "memory", value: v })}
        />
        <div className="flex justify-between text-xs text-muted-foreground">
          <span>512 MB</span>
          <span>{formatMemory(Math.max(512, maxRam))}</span>
        </div>
        {state.errors.memory && (
          <p className="text-xs text-destructive">{state.errors.memory}</p>
        )}
      </div>

      <ConnectionChoice
        projectKey={projectKey}
        host={chosenHost}
        blueprint={blueprint}
        mode={connection}
        onModeChange={(mode) => dispatch({ type: "SET_FIELD", field: "routeMode", value: mode })}
        name={state.routeName ?? defaultRouteName(state.identifier)}
        onNameChange={(name) => dispatch({ type: "SET_FIELD", field: "routeName", value: name })}
        nameStatusRef={nameStatusRef}
      />

      {/* Port */}
      {connection === "port" && (
      <div className="grid gap-4 sm:grid-cols-2">
        <div className="space-y-1.5">
          <Label htmlFor="w-port">{t("servers.create.summaryPort")}</Label>
          <div className="relative">
            <Input
              id="w-port"
              type="number"
              value={state.port}
              onChange={(e) => dispatch({ type: "SET_FIELD", field: "port", value: Number(e.target.value) })}
              className={cn(
                "pr-8 transition-colors",
                state.portStatus === "available" && "border-brand",
                state.portStatus === "taken" && "border-destructive",
              )}
            />
            {state.portStatus === "checking" && (
              <Loader2 className="absolute right-2 top-1/2 h-4 w-4 -translate-y-1/2 animate-spin text-muted-foreground" />
            )}
            {state.portStatus === "available" && (
              <motion.span
                key="port-ok"
                initial={{ scale: 0, opacity: 0 }}
                animate={{ scale: 1, opacity: 1 }}
                transition={{ type: "spring", stiffness: 500, damping: 18 }}
                className="absolute right-2 top-1/2 -translate-y-1/2 rounded-full shadow-glow-brand"
              >
                <CheckCircle2 className="h-4 w-4 text-brand" />
              </motion.span>
            )}
            {state.portStatus === "taken" && (
              <TooltipProvider delayDuration={100}>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <span className="absolute right-2 top-1/2 -translate-y-1/2 animate-shake">
                      <AlertCircle className="h-4 w-4 cursor-default text-destructive" />
                    </span>
                  </TooltipTrigger>
                  <TooltipContent side="top">
                    {t("servers.create.portTaken")}
                  </TooltipContent>
                </Tooltip>
              </TooltipProvider>
            )}
          </div>
          {state.portStatus === "taken" && (
            <p className="text-xs text-destructive animate-shake">
              {state.takenPort ? t("servers.create.portTakenWhich", { port: state.takenPort }) : t("servers.create.portTakenShort")}
            </p>
          )}
          {state.errors.port && (
            <p className="text-xs text-destructive">{state.errors.port}</p>
          )}
        </div>
      </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Step 4 — Einstellungen (Welt & Server)
// ---------------------------------------------------------------------------

function Step4Settings({
  state,
  dispatch,
}: {
  state: WizardState;
  dispatch: React.Dispatch<WizardAction>;
}){
  const { t } = useLocale();
  const isMinecraft = getRuntimeFromType(state.serverType) === "minecraft";
  const showWorld =
    isMinecraft &&
    (!state.backupSelection || !state.backupSelection.components.includes("world"));

  return (
    <div className="space-y-5">
      {isMinecraft && (
        <>
          {/* MOTD */}
          <div className="space-y-1.5">
            <Label htmlFor="w-motd">{t("servers.create.motdLabel")}</Label>
            <Input
              id="w-motd"
              value={state.motd}
              onChange={(e) => dispatch({ type: "SET_FIELD", field: "motd", value: e.target.value })}
              placeholder={t("servers.create.motdPlaceholder")}
            />
          </div>

          {/* maxPlayers + difficulty */}
          <div className="grid grid-cols-2 gap-4">
            <div className="space-y-1.5">
              <Label htmlFor="w-maxplayers">{t("servers.create.summaryMaxPlayers")}</Label>
              <Input
                id="w-maxplayers"
                type="number"
                min={1}
                max={1000}
                value={state.maxPlayers}
                onChange={(e) =>
                  dispatch({ type: "SET_FIELD", field: "maxPlayers", value: Math.max(1, Number(e.target.value)) })
                }
              />
            </div>
            <div className="space-y-1.5">
              <Label>{t("servers.configuration.difficulty")}</Label>
              <Select
                value={state.difficulty}
                onValueChange={(v) =>
                  dispatch({ type: "SET_FIELD", field: "difficulty", value: v as Difficulty })
                }
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="peaceful">{t("servers.configuration.diffPeaceful")}</SelectItem>
                  <SelectItem value="easy">{t("servers.configuration.diffEasy")}</SelectItem>
                  <SelectItem value="normal">{t("servers.configuration.diffNormal")}</SelectItem>
                  <SelectItem value="hard">{t("servers.configuration.diffHard")}</SelectItem>
                </SelectContent>
              </Select>
            </div>
          </div>

          {/* Whitelist */}
          <label className="flex items-center gap-3 rounded-lg border border-border px-4 py-3 cursor-pointer">
            <Checkbox
              checked={state.whitelist}
              onCheckedChange={(v) =>
                dispatch({ type: "SET_FIELD", field: "whitelist", value: !!v })
              }
            />
            <div>
              <span className="text-sm font-medium">{t("servers.create.whitelistLabel")}</span>
              <p className="text-xs text-muted-foreground">{t("servers.create.whitelistHelp")}</p>
            </div>
          </label>
        </>
      )}

      {/* World Section */}
      {showWorld && (
        <div className="space-y-3">
          <div className="flex items-center gap-2">
            <Globe className="h-4 w-4 text-muted-foreground" />
            <Label className="text-sm font-semibold">{t("servers.create.summaryWorld")}</Label>
          </div>

          <div className="grid grid-cols-3 gap-2">
            {(["generate", "import", "backup"] as WorldSource[]).map((src) => {
              const selected = state.worldSource === src;
              const SrcIcon = WORLD_SOURCE_ICON[src];
              return (
                <button
                  key={src}
                  type="button"
                  aria-pressed={selected}
                  onClick={() => dispatch({ type: "SET_FIELD", field: "worldSource", value: src })}
                  className={cn(
                    "group relative flex flex-col items-center gap-1.5 overflow-hidden rounded-lg border px-3 py-3 text-sm font-medium",
                    "transition-[transform,box-shadow,border-color,background-color] duration-200 ease-out",
                    "hover:-translate-y-0.5 hover:shadow-z2",
                    selected
                      ? "border-brand bg-brand-muted text-foreground shadow-glow-brand ring-1 ring-brand/40"
                      : "border-border bg-card text-foreground/80 hover:border-brand/40",
                  )}
                >
                  <span
                    aria-hidden
                    className={cn(
                      "absolute inset-y-0 left-0 w-1 origin-left bg-brand transition-transform duration-200 ease-out",
                      selected ? "scale-x-100" : "scale-x-0",
                    )}
                  />
                  <SrcIcon
                    className={cn(
                      "h-4 w-4 transition-colors",
                      selected ? "text-brand" : "text-muted-foreground group-hover:text-foreground",
                    )}
                  />
                  {src === "generate" ? t("servers.create.worldGenerate") : src === "import" ? t("servers.create.worldImport") : t("servers.create.worldBackup")}
                </button>
              );
            })}
          </div>

          {state.worldSource === "generate" && (
            <div className="space-y-1.5">
              <Label htmlFor="w-seed">{t("servers.create.seedLabel")} <span className="text-muted-foreground font-normal">{t("servers.create.seedOptional")}</span></Label>
              <Input
                id="w-seed"
                placeholder={t("servers.create.seedPlaceholder")}
                value={state.worldSeed}
                onChange={(e) => dispatch({ type: "SET_FIELD", field: "worldSeed", value: e.target.value })}
              />
            </div>
          )}

          {state.worldSource === "import" && (
            <div className="space-y-1.5">
              <Label>{t("servers.create.worldZipUpload")}</Label>
              <input
                type="file"
                accept=".zip"
                className="block w-full text-sm text-muted-foreground file:mr-3 file:rounded-md file:border-0 file:bg-muted file:px-3 file:py-1.5 file:text-sm file:font-medium"
                onChange={(e) =>
                  dispatch({ type: "SET_WORLD_FILE", file: e.target.files?.[0] ?? null })
                }
              />
              {state.worldImportFile && (
                <p className="text-xs text-brand">{t("servers.create.fileSelected", { name: state.worldImportFile.name })}</p>
              )}
            </div>
          )}

          {state.worldSource === "backup" && (
            <div className="rounded-lg border border-border p-3">
              <BackupSelector
                selection={state.worldBackupSelection}
                onSelectionChange={(sel) => dispatch({ type: "SET_WORLD_BACKUP", selection: sel })}
              />
            </div>
          )}
        </div>
      )}

      {!isMinecraft && !showWorld && (
        <p className="text-sm text-muted-foreground">{t("servers.create.noRuntimeSettings")}</p>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Step 5 — Bestätigung
// ---------------------------------------------------------------------------

function Step5Confirm({ state, hostLabel, address }: { state: WizardState; hostLabel?: string; address: string | null }){
  const { t } = useLocale();
  const typeConfig = SERVER_TYPE_MAP[state.serverType];
  const isMinecraft = getRuntimeFromType(state.serverType) === "minecraft";
  const showWorldInfo =
    isMinecraft &&
    (!state.backupSelection || !state.backupSelection.components.includes("world"));

  const worldDesc =
    state.worldSource === "generate"
      ? state.worldSeed ? t("servers.create.worldSeedDisplay", { seed: state.worldSeed }) : t("servers.create.worldRandomDisplay")
      : state.worldSource === "import"
        ? state.worldImportFile ? t("servers.create.worldImportSummary", { name: state.worldImportFile.name }) : t("servers.create.worldImportNoFile")
        : state.worldBackupSelection
          ? t("servers.create.worldBackupSummary", { name: state.worldBackupSelection.backupName })
          : t("servers.create.worldBackupNone");

  const versionLabel = state.packMeta
    ? `MC ${state.packMeta.mcVersion}`
    : state.version || "latest";

  const identityRows = [
    { label: t("servers.create.summaryName"), value: state.name },
    { label: t("servers.create.summaryIdentifier"), value: state.identifier },
    { label: t("servers.create.summaryServerType"), value: typeConfig.label },
    ...(state.packMeta
      ? [
          { label: t("servers.create.summaryMcVersion"), value: state.packMeta.mcVersion },
          { label: t("servers.create.summaryLoader"), value: `${state.packMeta.loader}${state.packMeta.loaderVersion ? ` ${state.packMeta.loaderVersion}` : ""}` },
        ]
      : [{ label: t("servers.create.summaryVersion"), value: state.version || "latest" }]),
  ];

  const resourceRows = [
    ...(hostLabel ? [{ label: t("servers.hosts.title"), value: hostLabel }] : []),
    { label: t("servers.create.summaryRam"), value: formatMemory(state.memory) },
    address
      ? { label: t("servers.wizard.routing.title"), value: address }
      : { label: t("servers.create.summaryPort"), value: String(state.port) },
    ...(isMinecraft ? [
      { label: t("servers.create.summaryMotd"), value: state.motd },
      { label: t("servers.create.summaryMaxPlayers"), value: String(state.maxPlayers) },
      { label: t("servers.create.summaryDifficulty"), value: state.difficulty },
      { label: t("servers.create.summaryWhitelist"), value: state.whitelist ? t("common.yes") : t("common.no") },
    ] : []),
  ];

  const worldRows = showWorldInfo
    ? [{ label: t("servers.create.summaryWorld"), value: worldDesc }]
    : [];

  const advancedRows = [
    ...(isMinecraft && state.jvmPresetId !== "minimal"
      ? [{ label: t("servers.create.jvmPresetLabel"), value: t(`servers.jvmPresets.${state.jvmPresetId}.label`) }]
      : []),
    ...(state.backupSelection
      ? [{ label: t("servers.create.summaryBackup"), value: `${state.backupSelection.backupName} (${state.backupSelection.components.join(", ")})` }]
      : []),
  ];

  const sections: Array<{ title: string; icon: LucideIcon; rows: typeof identityRows }> = [
    { title: t("servers.create.sectionIdentity"), icon: Server, rows: identityRows },
    { title: t("servers.create.sectionResources"), icon: Cpu, rows: resourceRows },
    ...(worldRows.length ? [{ title: t("servers.create.sectionWorld"), icon: Globe, rows: worldRows }] : []),
    ...(advancedRows.length ? [{ title: t("servers.create.sectionAdvanced"), icon: Settings, rows: advancedRows }] : []),
  ];

  return (
    <div className="space-y-4">
      {/* One-line summary preview */}
      <div className="flex items-center gap-2.5 rounded-lg border border-brand/30 bg-brand-muted px-4 py-3 animate-fade-in">
        <Rocket className="h-4 w-4 shrink-0 text-brand" />
        <p className="truncate text-sm">
          <span className="font-semibold text-foreground">{state.name || state.identifier}</span>
          <span className="text-muted-foreground">
            {" · "}{typeConfig.label}{" · "}{versionLabel}{" · "}{formatMemory(state.memory)}{" · "}{address ?? `:${state.port}`}
          </span>
        </p>
      </div>

      <div className="grid gap-3 sm:grid-cols-2">
        {sections.map((section) => {
          const SectionIcon = section.icon;
          return (
            <Card key={section.title} className="overflow-hidden">
              <div className="flex items-center gap-2 border-b border-border bg-muted/40 px-3.5 py-2">
                <SectionIcon className="h-3.5 w-3.5 text-muted-foreground" />
                <span className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                  {section.title}
                </span>
              </div>
              <div className="divide-y divide-border/60">
                {section.rows.map((row) => (
                  <div
                    key={row.label}
                    className="flex items-center justify-between gap-3 px-3.5 py-2 text-sm"
                  >
                    <span className="shrink-0 text-muted-foreground">{row.label}</span>
                    <span className="max-w-[60%] truncate text-right font-medium text-foreground">{row.value}</span>
                  </div>
                ))}
              </div>
            </Card>
          );
        })}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Main Wizard
// ---------------------------------------------------------------------------

const variants = {
  enter: (dir: number) => ({ x: dir > 0 ? 80 : -80, opacity: 0 }),
  center: { x: 0, opacity: 1 },
  exit: (dir: number) => ({ x: dir > 0 ? -80 : 80, opacity: 0 }),
};

interface Props {
  projectKey: string;
  blueprintId?: string;
  /** The host the blueprint names (a node's id), and its name; none for this machine. */
  blueprintHost?: string | null;
  blueprintHostName?: string | null;
  maxRam?: number;
}

export function CreateServerWizard({ projectKey, blueprintId, blueprintHost, blueprintHostName, maxRam }: Props) {
  const { t } = useLocale();
  const router = useRouter();
  const nameStatusRef = useRef<NameStatus>("idle");
  const [state, dispatch] = useReducer(reducer, {
    ...initialState,
    memory: Math.min(initialState.memory, maxRam ?? 32768),
  });
  const [isPending, startTransition] = useTransition();
  // A pack this wizard uploaded and replaced, cleared or left is let go of.
  const packTaken = useKeptPack(state.packReference.mrpackUploadId);

  // Where the server may run: only who creates servers chooses (a blueprint names its host).
  const hosts = useProjectHosts(projectKey, !blueprintId);
  const chosenHost = hosts?.find((h) => h.id === state.host);
  const connection = connectionMode(chosenHost, !!blueprintId, state.routeMode);
  const routeName = state.routeName ?? defaultRouteName(state.identifier);
  // A blueprint names where its server runs: that host, with the same limits
  // as a node chosen here.
  const fixedHost = blueprintId ? (blueprintHost ?? LOCAL_HOST) : null;
  const nodeOnly = fixedHost !== null && fixedHost !== LOCAL_HOST;
  useEffect(() => {
    if (fixedHost !== null && state.host !== fixedHost) dispatch({ type: "SET_FIELD", field: "host", value: fixedHost });
  }, [fixedHost, state.host]);

  const checkPort = useCallback(async (port: number, host: string) => {
    if (port < 1024 || port > 65535) return;
    dispatch({ type: "SET_PORT_STATUS", status: "checking" });
    try {
      // Every port the server would publish is checked; the answer names the first in use.
      const answer = await checkPortAction({ projectKey, port, blueprintId, host: blueprintId ? undefined : host });
      dispatch(
        answer.free
          ? { type: "SET_PORT_STATUS", status: "available" }
          : { type: "SET_PORT_STATUS", status: "taken", taken: portLabel(answer.port, answer.protocol) },
      );
    } catch {
      dispatch({ type: "SET_PORT_STATUS", status: "idle" });
    }
  }, [projectKey, blueprintId]);

  useEffect(() => {
    // A server reached by name has no game port to check.
    if (state.step !== 3 || connection === "name") return;
    const timer = setTimeout(() => checkPort(state.port, state.host), 500);
    return () => clearTimeout(timer);
  }, [state.port, state.host, state.step, connection, checkPort]);

  function validateStep(): boolean {
    const schema = buildStepSchemas(t)[state.step];
    if (!schema) return true;

    const data =
      state.step === 0
        ? { serverType: state.serverType }
        : state.step === 1
          ? { name: state.name, identifier: state.identifier }
          : state.step === 3
            ? { memory: state.memory, port: connection === "name" ? 25565 : state.port }
            : {};

    // A name that cannot be a label stays on the step; the field says why.
    if (state.step === 3 && connection === "name" && normaliseRouteName(routeName) === null) return false;
    // The name the check found taken stays on the step too, as the field says.
    if (state.step === 3 && connection === "name" && nameRefused(nameStatusRef.current)) return false;

    const result = schema.safeParse(data);
    if (result.success) return true;

    const errs: Record<string, string> = {};
    for (const issue of result.error.issues) {
      const key = String(issue.path[0] ?? "");
      if (key && !errs[key]) errs[key] = issue.message;
    }
    dispatch({ type: "SET_ERRORS", errors: errs });
    return false;
  }

  function handleNext() {
    if (validateStep()) dispatch({ type: "NEXT" });
  }

  function handleSubmit() {
    startTransition(async () => {
      dispatch({ type: "SET_SUBMITTING", value: true });
      try {
        const image = "itzg/minecraft-server";

        const hasWorldBackup =
          state.backupSelection?.components.includes("world") ?? false;
        const needsPostWorldSetup = !hasWorldBackup;

        const properties: Record<string, string> = {
            "white-list": String(state.whitelist),
            "max-players": String(state.maxPlayers),
            difficulty: state.difficulty,
            motd: state.motd,
            ...(needsPostWorldSetup &&
            state.worldSource === "generate" &&
            state.worldSeed
              ? { "level-seed": state.worldSeed }
              : {}),
          };

        const needsPostCreation =
          !!state.backupSelection ||
          (needsPostWorldSetup && state.worldSource !== "generate");

        const typeCfg = SERVER_TYPE_MAP[state.serverType];
        const manualLoaderVersion =
          typeCfg.hasLoader && !typeCfg.isPack && state.loaderVersion.trim()
            ? state.loaderVersion.trim()
            : undefined;

        const input = {
          name: state.name,
          identifier: state.identifier,
          runtime: "minecraft" as const,
          image,
          tag: `java${state.javaVersion}`,
          port: connection === "name" ? 25565 : state.port,
          ...(connection === "name" ? { route: { name: normaliseRouteName(routeName) ?? routeName } } : {}),
          memory: state.memory,
          version:
            state.packMeta?.mcVersion ||
            (state.version === "latest" ? "latest" : state.version || undefined),
          serverType: state.serverType,
          packSource: SERVER_TYPE_MAP[state.serverType].packSource,
          packReference: state.packMeta ? state.packReference : undefined,
          resolvedMinecraftVersion: state.packMeta?.mcVersion,
          resolvedLoader: state.packMeta?.loader ?? (manualLoaderVersion ? state.serverType : undefined),
          resolvedLoaderVersion: state.packMeta?.loaderVersion ?? manualLoaderVersion,
          javaArgs: state.javaArgs || undefined,
          javaVersion: state.javaVersion || undefined,
          properties,
          ...(!blueprintId && state.host !== LOCAL_HOST ? { host: state.host } : {}),
        };

        const result = blueprintId
          ? await initializeBlueprintAction({
              blueprintId,
              projectKey,
              input,
              autoStartNow: needsPostCreation ? false : state.autoStart,
            })
          : await createServerAction({
              projectKey,
              input,
              autoStartNow: needsPostCreation ? false : state.autoStart,
            });
        if ("refusal" in result) {
          // How players connect was refused: said in the user's words.
          toast.error(routingCodeText(t, result.refusal, result) ?? t("servers.create.createFailed"));
          return;
        }
        // The server took the pack.
        packTaken();

        // Restore main backup
        // A restore is a job: followed until it has ended.
        if (state.backupSelection && state.backupSelection.components.length > 0) {
          await restoreInToast(state.backupSelection.backupId, result.serverId, state.backupSelection.components, {
            restoring: (percent) => t("servers.create.backupRestoring", { percent }),
            restored: t("servers.create.backupRestored"),
            failed: t("servers.create.backupRestoreFailed"),
            unknown: t("servers.create.unknownError"),
            archiveChanged: t("servers.backups.archiveChanged"),
            notCompleted: t("servers.backups.notCompleted"),
            moved: t("servers.backups.backupMoved"),
            noRoom: t("servers.backups.restoreNoRoom"),
            noRoomCow: t("servers.backups.restoreNoRoomCow"),
            followEnded: followEndTexts(t),
          });
        }

        // World: import from uploaded ZIP, sent in pieces and restored as the world
        if (needsPostWorldSetup && state.worldSource === "import" && state.worldImportFile) {
          await uploadWorldInToast(result.serverId, state.worldImportFile, worldUploadText(t));
        }

        // World: restore from world backup
        if (needsPostWorldSetup && state.worldSource === "backup" && state.worldBackupSelection) {
          await restoreInToast(state.worldBackupSelection.backupId, result.serverId, ["world"], {
            restoring: (percent) => t("servers.create.worldBackupRestoring", { percent }),
            restored: t("servers.create.worldBackupRestored"),
            failed: t("servers.create.worldBackupRestoreFailed"),
            unknown: t("servers.create.unknownError"),
            archiveChanged: t("servers.backups.archiveChanged"),
            notCompleted: t("servers.backups.notCompleted"),
            moved: t("servers.backups.backupMoved"),
            noRoom: t("servers.backups.restoreNoRoom"),
            noRoomCow: t("servers.backups.restoreNoRoomCow"),
            followEnded: followEndTexts(t),
          });
        }

        toast.success(t("servers.create.serverCreated"));
        // A folder a deleted server left under this name: its host moved it
        // aside, and the one who made the server should know where it went.
        if (result.folderMovedAside) {
          toast.message(t("servers.create.folderMovedAside", { folder: result.folderMovedAside }), {
            duration: 20_000,
          });
        }
        router.push(`/projects/${projectKey}/servers/${result.serverId}`);
      } catch (err) {
        toast.error(err instanceof Error ? err.message : t("servers.create.createFailed"));
        dispatch({ type: "SET_SUBMITTING", value: false });
      }
    });
  }

  const isLastStep = state.step === STEPS.length - 1;
  const initializing = state.submitting || isPending;

  return (
    <div className="mx-auto max-w-xl space-y-6">
      <StepIndicator current={state.step} />

      <div className="overflow-hidden rounded-lg border border-border bg-card shadow-z1">
        {initializing ? (
          <div className="space-y-4 p-6 animate-fade-in">
            <div className="flex items-center gap-2.5">
              <span className="relative flex h-5 w-5 items-center justify-center">
                <span className="absolute inset-0 rounded-full bg-brand/30 animate-pulse-ring" />
                <Rocket className="h-4 w-4 text-brand" />
              </span>
              <p className="text-sm font-medium text-foreground">{t("servers.create.creating")}</p>
            </div>
            <Skeleton className="h-9 w-full" />
            <Skeleton className="h-9 w-4/5" />
            <Skeleton className="h-24 w-full" />
          </div>
        ) : (
          <AnimatePresence mode="wait" custom={state.direction}>
            <motion.div
              key={state.step}
              custom={state.direction}
              variants={variants}
              initial="enter"
              animate="center"
              exit="exit"
              transition={{ duration: 0.2, ease: "easeInOut" }}
              className="p-6"
            >
              {state.step === 0 && <Step0 state={state} dispatch={dispatch} />}
              {state.step === 1 && <Step1 state={state} dispatch={dispatch} />}
              {state.step === 2 && <Step2Version state={state} dispatch={dispatch} />}
              {state.step === 3 && (
                <Step3Resources
                  state={state}
                  dispatch={dispatch}
                  maxRam={maxRam ?? 32768}
                  hosts={hosts}
                  projectKey={projectKey}
                  blueprint={!!blueprintId}
                  nameStatusRef={nameStatusRef}
                />
              )}
              {state.step === 4 && <Step4Settings state={state} dispatch={dispatch} />}
              {state.step === 5 && (
                <Step5Confirm
                  state={state}
                  address={connection === "name" ? routedAddress(chosenHost, routeName) : null}
                  hostLabel={
                    nodeOnly
                      ? blueprintHostName ?? undefined
                      : hosts && hosts.length > 1
                        ? chosenHost?.name ?? t("servers.hosts.local")
                        : undefined
                  }
                />
              )}
            </motion.div>
          </AnimatePresence>
        )}

        {/* Auto-start on last step */}
        {isLastStep && !initializing && (
          <div className="border-t border-border px-6 pb-4 pt-3">
            <label className="flex items-center gap-2 text-sm">
              <Checkbox
                checked={state.autoStart}
                onCheckedChange={(v) =>
                  dispatch({ type: "SET_FIELD", field: "autoStart", value: !!v })
                }
              />
              {t("servers.create.autoStartLabel")}
            </label>
          </div>
        )}

        {/* Navigation */}
        <div className="flex items-center justify-between border-t border-border px-6 py-4">
          <Button
            variant="outline"
            onClick={() => dispatch({ type: "PREV" })}
            disabled={state.step === 0 || initializing}
          >
            <ChevronLeft className="mr-1.5 h-4 w-4" />
            {t("common.back")}
          </Button>

          {isLastStep ? (
            <Button
              variant="brand"
              onClick={handleSubmit}
              disabled={initializing}
              className={cn(!initializing && "shadow-glow-brand")}
            >
              {initializing ? (
                <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />
              ) : (
                <Rocket className="mr-1.5 h-4 w-4" />
              )}
              {initializing ? t("servers.create.creating") : t("servers.create.createBtn")}
            </Button>
          ) : (
            <Button onClick={handleNext}>
              {t("servers.create.next")}
              <ChevronRight className="ml-1.5 h-4 w-4" />
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}
