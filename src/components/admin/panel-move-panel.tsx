"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import {
  AlertTriangle,
  ArrowRight,
  Check,
  CheckCircle2,
  CircleHelp,
  Copy,
  Info,
  Loader2,
  Megaphone,
  RefreshCw,
  Truck,
  XCircle,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { StatusBadge } from "@/components/ui/status-badge";
import { Switch } from "@/components/ui/switch";
import { PageHeader } from "@/components/layout/page-header";
import { useLocale } from "@/context/locale-context";
import { formatBytes } from "@/lib/formatters";
import { cn, copyToClipboard } from "@/lib/utils";
import type { TFunction } from "@/lib/i18n/index";
import { RESUME_COMMAND } from "@/lib/panel-move/types";
import type {
  MoveServersWay,
  PanelMoveView,
  PreparedView,
  PrepareRequest,
  PrepareView,
  ReportDifference,
  ReportModuleRepair,
  RestoreReport,
} from "@/lib/panel-move/types";

const API = "/api/admin/panel-move";
const K = "admin.panelMove";

type Tone = "ok" | "fail" | "unknown";
type AddressMode = "same" | "new";

// ---------------------------------------------------------------------------
// Small pieces
// ---------------------------------------------------------------------------

function when(iso: string, locale: string): string {
  return new Date(iso).toLocaleString(locale, { dateStyle: "medium", timeStyle: "short" });
}

function size(bytes: number): string {
  return formatBytes(bytes, 1);
}

/** An https address the panel could be reached at. */
function isHttpsUrl(value: string): boolean {
  try {
    const url = new URL(value.trim());
    return url.protocol === "https:" && url.hostname.length > 0;
  } catch {
    return false;
  }
}

/** The export command as it must be run: with the flag when this machine's servers travel too. */
function exportCommandFor(prepare: PrepareView, way: MoveServersWay): string {
  const command = prepare.exportCommand.trimEnd();
  if (way !== "include-local" || command.includes("--include-local-servers")) return command;
  return `${command} --include-local-servers`;
}

const MAINTENANCE_BADGE = "bg-warning-muted text-warning";

function CommandBox({ command, testId }: { command: string; testId?: string }) {
  const { t } = useLocale();
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    await copyToClipboard(command);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };
  return (
    <div className="flex items-start gap-2">
      <code
        data-testid={testId}
        className="min-w-0 flex-1 whitespace-pre-wrap break-all rounded-md border border-input bg-control px-3 py-2 font-mono text-xs leading-relaxed"
      >
        {command}
      </code>
      <Button
        type="button"
        variant="outline"
        size="icon"
        onClick={() => void copy()}
        aria-label={copied ? t(`${K}.copied`) : t(`${K}.copy`)}
        title={copied ? t(`${K}.copied`) : t(`${K}.copy`)}
      >
        {copied ? <Check className="h-4 w-4 text-success" /> : <Copy className="h-4 w-4" />}
      </Button>
    </div>
  );
}

function CheckRow({
  tone,
  title,
  children,
  testId,
}: {
  tone: Tone;
  title: string;
  children: React.ReactNode;
  testId?: string;
}) {
  return (
    <div data-testid={testId} data-tone={tone} className="flex items-start gap-3 py-3 first:pt-0 last:pb-0">
      {tone === "ok" && <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-success" aria-hidden />}
      {tone === "fail" && <XCircle className="mt-0.5 h-4 w-4 shrink-0 text-destructive" aria-hidden />}
      {tone === "unknown" && <CircleHelp className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />}
      <div className="min-w-0 flex-1 space-y-1">
        <p className="text-sm font-medium">{title}</p>
        <div className="space-y-2 text-sm text-muted-foreground">{children}</div>
      </div>
    </div>
  );
}

function Note({
  tone,
  children,
  testId,
}: {
  tone: "warning" | "info" | "success" | "destructive";
  children: React.ReactNode;
  testId?: string;
}) {
  const Icon = tone === "success" ? CheckCircle2 : tone === "info" ? Info : AlertTriangle;
  return (
    <div
      data-testid={testId}
      className={cn(
        "flex items-start gap-2 rounded-md border px-3 py-2 text-sm",
        tone === "warning" && "border-warning/40 bg-warning-muted text-foreground",
        tone === "info" && "border-info/30 bg-info-muted text-foreground",
        tone === "success" && "border-success/40 bg-success-muted text-success",
        tone === "destructive" && "border-destructive/40 bg-destructive-muted text-destructive",
      )}
    >
      <Icon
        className={cn(
          "mt-0.5 h-4 w-4 shrink-0",
          tone === "warning" && "text-warning",
          tone === "info" && "text-info",
        )}
        aria-hidden
      />
      <div className="min-w-0 space-y-1">{children}</div>
    </div>
  );
}

function Choice({
  checked,
  title,
  description,
  onSelect,
}: {
  checked: boolean;
  title: string;
  description: string;
  onSelect: () => void;
}) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={checked}
      onClick={onSelect}
      className={cn(
        "rounded-lg border px-3 py-2 text-left text-sm transition-colors",
        "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
        checked ? "border-brand bg-brand-muted/40" : "border-border hover:border-brand/50",
      )}
    >
      <span className={cn("block text-foreground", checked && "font-medium")}>{title}</span>
      <span className="mt-0.5 block text-xs text-muted-foreground">{description}</span>
    </button>
  );
}

function ConfirmDialog({
  open,
  title,
  description,
  confirmLabel,
  busy,
  destructive,
  onConfirm,
  onClose,
}: {
  open: boolean;
  title: string;
  description: string;
  confirmLabel: string;
  busy: boolean;
  destructive?: boolean;
  onConfirm: () => void;
  onClose: () => void;
}) {
  const { t } = useLocale();
  return (
    <Dialog open={open} onOpenChange={(next) => !next && !busy && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={busy}>
            {t(`${K}.cancel`)}
          </Button>
          <Button variant={destructive ? "destructive" : "default"} onClick={onConfirm} disabled={busy}>
            {busy && <Loader2 className="mr-1 h-4 w-4 animate-spin" />}
            {confirmLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------
// Prepare: checks, modules, what travels, address
// ---------------------------------------------------------------------------

interface PrepareForm {
  way: MoveServersWay;
  addressMode: AddressMode;
  url: string;
  /** Leftover folders the owner switched; the rest keep what the view says. */
  leftovers: Record<string, boolean>;
}

/**
 * What the viewer may open besides this page (admin.system gives neither):
 * Admin → Nodes with nodes.manage, and the servers canAccessServer lets them
 * open (serversOpenTo). Only those are linked; a link must not end on
 * /unauthorized or a 404.
 */
export interface PanelMoveViewer {
  canManageNodes: boolean;
  /** The keys of the projects the viewer owns or is a member of. */
  projects: readonly string[];
  /** The ids of the servers the viewer was given on their own (server.access). */
  servers: readonly string[];
}

const NO_VIEWER: PanelMoveViewer = { canManageNodes: false, projects: [], servers: [] };

function ChecksCard({
  prepare,
  way,
  onWay,
  viewer,
}: {
  prepare: PrepareView;
  way: MoveServersWay;
  onWay: (way: MoveServersWay) => void;
  viewer: PanelMoveViewer;
}) {
  const { t } = useLocale();
  const { jobsRunning, localServers, serverMovesPending } = prepare.checks;
  const localBlocked = localServers.length > 0 && way === "nodes";

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">{t(`${K}.checks.title`)}</CardTitle>
        <p className="text-xs text-muted-foreground">{t(`${K}.checks.description`)}</p>
      </CardHeader>
      <CardContent className="divide-y divide-border/60">
        <CheckRow testId="check-jobs" tone={jobsRunning > 0 ? "fail" : "ok"} title={t(`${K}.checks.jobs`)}>
          <p>
            {jobsRunning > 0
              ? t(`${K}.checks.jobsSome`, { count: jobsRunning })
              : t(`${K}.checks.jobsNone`)}
          </p>
        </CheckRow>

        <CheckRow
          testId="check-local-servers"
          tone={localBlocked ? "fail" : "ok"}
          title={t(`${K}.checks.localServers`)}
        >
          {localServers.length === 0 ? (
            <p>{t(`${K}.checks.localServersNone`)}</p>
          ) : (
            <>
              <p>{t(`${K}.checks.localServersSome`, { count: localServers.length })}</p>
              <ul className="flex flex-wrap gap-1.5">
                {localServers.map((s) => (
                  <li key={s.id}>
                    {viewer.projects.includes(s.projectKey) || viewer.servers.includes(s.id) ? (
                      <Link
                        href={`/projects/${s.projectKey}/servers/${s.id}`}
                        className="focus-ring inline-flex items-center gap-1 rounded-md border border-border px-2 py-0.5 text-xs text-foreground hover:bg-accent"
                      >
                        {s.name}
                        <span className="font-mono text-muted-foreground">{s.projectKey}</span>
                      </Link>
                    ) : (
                      // Neither in its project nor given it: its page would be a 404 for the viewer.
                      <span className="inline-flex items-center gap-1 rounded-md border border-border px-2 py-0.5 text-xs text-foreground">
                        {s.name}
                        <span className="font-mono text-muted-foreground">{s.projectKey}</span>
                      </span>
                    )}
                  </li>
                ))}
              </ul>
              <div role="radiogroup" aria-label={t(`${K}.checks.wayLabel`)} className="grid gap-2 sm:grid-cols-2">
                <Choice
                  checked={way === "nodes"}
                  title={t(`${K}.checks.wayNodes`)}
                  description={t(`${K}.checks.wayNodesDesc`)}
                  onSelect={() => onWay("nodes")}
                />
                <Choice
                  checked={way === "include-local"}
                  title={t(`${K}.checks.wayLocal`)}
                  description={t(`${K}.checks.wayLocalDesc`)}
                  onSelect={() => onWay("include-local")}
                />
              </div>
              {way === "nodes" && (
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-destructive">{t(`${K}.checks.wayNodesBlocked`)}</span>
                  {viewer.canManageNodes && (
                    <Button asChild variant="outline" size="sm" className="h-7">
                      <Link href="/admin/nodes">
                        {t(`${K}.checks.wayNodesLink`)}
                        <ArrowRight className="h-3.5 w-3.5" />
                      </Link>
                    </Button>
                  )}
                </div>
              )}
            </>
          )}
        </CheckRow>

        <CheckRow
          testId="check-server-moves"
          tone={serverMovesPending === null ? "unknown" : serverMovesPending > 0 ? "fail" : "ok"}
          title={t(`${K}.checks.serverMoves`)}
        >
          <p>
            {serverMovesPending === null
              ? t(`${K}.checks.serverMovesUnknown`)
              : serverMovesPending > 0
                ? t(`${K}.checks.serverMovesSome`, { count: serverMovesPending })
                : t(`${K}.checks.serverMovesNone`)}
          </p>
        </CheckRow>
      </CardContent>
    </Card>
  );
}

function ModulesCard({ prepare }: { prepare: PrepareView }) {
  const { t } = useLocale();
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">{t(`${K}.modules.title`)}</CardTitle>
        <p className="text-xs text-muted-foreground">{t(`${K}.modules.description`)}</p>
      </CardHeader>
      <CardContent className="divide-y divide-border/60">
        {prepare.modules.length === 0 && <p className="text-sm text-muted-foreground">{t(`${K}.modules.none`)}</p>}
        {prepare.modules.map((m) => (
          <div key={m.moduleId} data-testid="move-module" className="space-y-1 py-2.5 first:pt-0 last:pb-0">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-sm font-medium">{m.name}</span>
              <span className="text-xs text-muted-foreground">{t(`${K}.modules.version`, { version: m.version })}</span>
              <StatusBadge variant="default" hideDot>
                {m.status}
              </StatusBadge>
            </div>
            <ul className="space-y-0.5 text-xs text-muted-foreground">
              {m.builtLocally && <li>{t(`${K}.modules.builtLocally`)}</li>}
              {m.volumes.length > 0 && (
                <li className="break-all">
                  {t(`${K}.modules.volumes`, { names: m.volumes.join(", ") })}
                </li>
              )}
              {m.database && <li>{t(`${K}.modules.database`, { name: m.database })}</li>}
              {!m.builtLocally && m.volumes.length === 0 && !m.database && <li>{t(`${K}.modules.noData`)}</li>}
            </ul>
          </div>
        ))}
      </CardContent>
    </Card>
  );
}

function TravelsCard({
  prepare,
  leftovers,
  onLeftover,
}: {
  prepare: PrepareView;
  leftovers: Record<string, boolean>;
  onLeftover: (name: string, travels: boolean) => void;
}) {
  const { t } = useLocale();
  const { uploads, imports, localBackups } = prepare.travels;

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">{t(`${K}.travels.title`)}</CardTitle>
        <p className="text-xs text-muted-foreground">{t(`${K}.travels.description`)}</p>
      </CardHeader>
      <CardContent className="space-y-5">
        <dl className="grid gap-3 text-sm sm:grid-cols-2">
          <div className="rounded-lg border border-border px-3 py-2">
            <dt className="text-xs text-muted-foreground">{t(`${K}.travels.uploads`)}</dt>
            <dd data-testid="travels-uploads" className="font-medium tabular-nums">
              {t(`${K}.travels.files`, { count: uploads.count, size: size(uploads.bytes) })}
            </dd>
          </div>
          <div className="rounded-lg border border-border px-3 py-2">
            <dt className="text-xs text-muted-foreground">{t(`${K}.travels.imports`)}</dt>
            <dd data-testid="travels-imports" className="font-medium tabular-nums">
              {t(`${K}.travels.files`, { count: imports.count, size: size(imports.bytes) })}
            </dd>
          </div>
        </dl>

        <section className="space-y-2">
          <div>
            <p className="text-sm font-medium">{t(`${K}.travels.localBackups`)}</p>
            <p className="text-xs text-muted-foreground">{t(`${K}.travels.localBackupsDesc`)}</p>
          </div>
          {localBackups.length === 0 ? (
            <p className="text-sm text-muted-foreground">{t(`${K}.travels.localBackupsNone`)}</p>
          ) : (
            <ul className="max-h-72 divide-y divide-border/60 overflow-y-auto rounded-lg border border-border">
              {localBackups.map((b) => (
                <li
                  key={b.id}
                  data-testid="local-backup"
                  className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2 text-sm"
                >
                  <span className="font-medium">{b.serverName ?? t(`${K}.travels.deletedServer`)}</span>
                  <span className="min-w-0 flex-1 break-all font-mono text-xs text-muted-foreground">{b.file}</span>
                  {b.bytes === null ? (
                    <StatusBadge variant="stopped">{t(`${K}.travels.missing`)}</StatusBadge>
                  ) : (
                    <span className="text-xs tabular-nums text-muted-foreground">{size(b.bytes)}</span>
                  )}
                </li>
              ))}
            </ul>
          )}
        </section>

        <section className="space-y-2">
          <div>
            <p className="text-sm font-medium">{t(`${K}.travels.leftovers`)}</p>
            <p className="text-xs text-muted-foreground">{t(`${K}.travels.leftoversDesc`)}</p>
          </div>
          {prepare.leftovers.length === 0 ? (
            <p className="text-sm text-muted-foreground">{t(`${K}.travels.leftoversNone`)}</p>
          ) : (
            <ul className="divide-y divide-border/60 rounded-lg border border-border">
              {prepare.leftovers.map((l) => {
                const travels = leftovers[l.name] ?? l.travels;
                const id = `leftover-${l.name}`;
                return (
                  <li key={l.name} data-testid="leftover" className="flex items-center gap-3 px-3 py-2 text-sm">
                    <span className="min-w-0 flex-1 break-all font-mono text-xs">{l.name}</span>
                    <span className="text-xs tabular-nums text-muted-foreground">
                      {l.bytes === null ? t(`${K}.sizeUnknown`) : size(l.bytes)}
                    </span>
                    <label htmlFor={id} className="w-24 text-right text-xs text-muted-foreground">
                      {travels ? t(`${K}.travels.travels`) : t(`${K}.travels.staysBehind`)}
                    </label>
                    <Switch
                      id={id}
                      checked={travels}
                      aria-label={`${l.name}: ${t(`${K}.travels.travels`)}`}
                      onCheckedChange={(on) => onLeftover(l.name, on)}
                    />
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      </CardContent>
    </Card>
  );
}

function AddressCard({
  prepare,
  mode,
  url,
  onMode,
  onUrl,
}: {
  prepare: PrepareView;
  mode: AddressMode;
  url: string;
  onMode: (mode: AddressMode) => void;
  onUrl: (url: string) => void;
}) {
  const { t } = useLocale();
  const offline = prepare.nodes.filter((n) => !n.online).map((n) => n.name);
  const invalid = mode === "new" && url.trim() !== "" && !isHttpsUrl(url);

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">{t(`${K}.address.title`)}</CardTitle>
        <p className="break-all text-xs text-muted-foreground">
          {prepare.address.current
            ? t(`${K}.address.current`, { url: prepare.address.current })
            : t(`${K}.address.noCurrent`)}
        </p>
      </CardHeader>
      <CardContent className="space-y-3">
        <div role="radiogroup" aria-label={t(`${K}.address.label`)} className="grid gap-2 sm:grid-cols-2">
          <Choice
            checked={mode === "same"}
            title={t(`${K}.address.same`)}
            description={prepare.address.tunnel ? t(`${K}.address.sameTunnel`) : t(`${K}.address.sameNoTunnel`)}
            onSelect={() => onMode("same")}
          />
          <Choice
            checked={mode === "new"}
            title={t(`${K}.address.new`)}
            description={t(`${K}.address.newDesc`)}
            onSelect={() => onMode("new")}
          />
        </div>
        {mode === "new" && (
          <div className="space-y-1.5">
            <Label htmlFor="panel-move-url">{t(`${K}.address.newLabel`)}</Label>
            <Input
              id="panel-move-url"
              type="url"
              inputMode="url"
              autoComplete="off"
              spellCheck={false}
              value={url}
              placeholder={t(`${K}.address.newPlaceholder`)}
              aria-invalid={invalid || undefined}
              onChange={(e) => onUrl(e.target.value)}
            />
            {invalid && <p className="text-xs text-destructive">{t(`${K}.address.newInvalid`)}</p>}
            {offline.length > 0 && (
              <p className="text-xs text-warning">{t(`${K}.address.offlineNodes`, { names: offline.join(", ") })}</p>
            )}
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function PrepareSection({
  prepare,
  busy,
  onPrepare,
  viewer,
}: {
  prepare: PrepareView;
  busy: boolean;
  onPrepare: (request: PrepareRequest) => Promise<boolean>;
  viewer: PanelMoveViewer;
}) {
  const { t } = useLocale();
  const [form, setForm] = useState<PrepareForm>({ way: "nodes", addressMode: "same", url: "", leftovers: {} });
  const [confirming, setConfirming] = useState(false);

  const hasLocal = prepare.checks.localServers.length > 0;
  const way: MoveServersWay = hasLocal ? form.way : "nodes";

  const blocks: string[] = [];
  if (prepare.checks.jobsRunning > 0) blocks.push(t(`${K}.prepare.blockJobs`));
  if (hasLocal && way === "nodes") blocks.push(t(`${K}.prepare.blockLocalServers`));
  if ((prepare.checks.serverMovesPending ?? 0) > 0) blocks.push(t(`${K}.prepare.blockServerMoves`));
  if (form.addressMode === "new" && !isHttpsUrl(form.url)) blocks.push(t(`${K}.prepare.blockAddress`));

  const request = (): PrepareRequest => ({
    address: form.addressMode === "new" ? { mode: "new", url: form.url.trim() } : { mode: "same" },
    servers: way,
    leftovers: prepare.leftovers.map((l) => ({ name: l.name, travels: form.leftovers[l.name] ?? l.travels })),
  });

  return (
    <div className="space-y-6">
      <ChecksCard
        prepare={prepare}
        way={way}
        onWay={(next) => setForm((f) => ({ ...f, way: next }))}
        viewer={viewer}
      />
      <ModulesCard prepare={prepare} />
      <TravelsCard
        prepare={prepare}
        leftovers={form.leftovers}
        onLeftover={(name, travels) => setForm((f) => ({ ...f, leftovers: { ...f.leftovers, [name]: travels } }))}
      />
      <AddressCard
        prepare={prepare}
        mode={form.addressMode}
        url={form.url}
        onMode={(addressMode) => setForm((f) => ({ ...f, addressMode }))}
        onUrl={(url) => setForm((f) => ({ ...f, url }))}
      />

      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="text-sm text-muted-foreground" aria-live="polite">
          {blocks.length > 0 && (
            <div data-testid="prepare-blocked">
              <p className="font-medium text-foreground">{t(`${K}.prepare.blocked`)}</p>
              <ul className="list-inside list-disc">
                {blocks.map((b) => (
                  <li key={b}>{b}</li>
                ))}
              </ul>
            </div>
          )}
        </div>
        <Button
          className="shadow-z1"
          disabled={blocks.length > 0 || busy}
          onClick={() => setConfirming(true)}
        >
          <Truck className="mr-1 h-4 w-4" />
          {t(`${K}.prepare.button`)}
        </Button>
      </div>

      <ConfirmDialog
        open={confirming}
        title={t(`${K}.prepare.confirmTitle`)}
        description={t(`${K}.prepare.confirmDesc`)}
        confirmLabel={t(`${K}.prepare.confirm`)}
        busy={busy}
        onClose={() => setConfirming(false)}
        onConfirm={() => {
          void onPrepare(request()).then(() => setConfirming(false));
        }}
      />
    </div>
  );
}

// ---------------------------------------------------------------------------
// Prepared: what was chosen, the announcement, the steps
// ---------------------------------------------------------------------------

function PreparedSection({
  prepare,
  prepared,
  resumed,
  busy,
  onAnnounce,
  onEnd,
}: {
  prepare: PrepareView;
  prepared: PreparedView;
  resumed: boolean;
  busy: "announce" | "end" | null;
  onAnnounce: () => void;
  onEnd: () => Promise<boolean>;
}) {
  const { t, locale } = useLocale();
  const [confirming, setConfirming] = useState(false);
  const behind = prepared.leftovers.filter((l) => !l.travels).map((l) => l.name);
  const { taken, notReached } = prepared.announced;
  // Once a bundle is written, a panel restored from it may run: only resume takes this one back.
  const cancellable = !prepared.exportedAt || resumed;

  return (
    <div className="space-y-6" data-testid="prepared">
      <Card>
        <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 space-y-0">
          <CardTitle className="text-base">{t(`${K}.prepared.title`)}</CardTitle>
          <StatusBadge variant="default" className={MAINTENANCE_BADGE}>
            {t(`${K}.inMaintenance`)}
          </StatusBadge>
        </CardHeader>
        <CardContent className="space-y-3 text-sm">
          <p>
            {prepared.byName
              ? t(`${K}.prepared.at`, { time: when(prepared.at, locale), name: prepared.byName })
              : t(`${K}.prepared.atNoName`, { time: when(prepared.at, locale) })}
          </p>
          <ul className="space-y-1 text-muted-foreground">
            <li className="break-all">
              {prepared.address.mode === "new"
                ? t(`${K}.prepared.addressNew`, { url: prepared.address.url })
                : t(`${K}.prepared.addressSame`)}
              {prepared.address.mode === "same" && prepare.address.tunnel && ` ${t(`${K}.address.sameTunnel`)}`}
            </li>
            <li>
              {prepared.servers === "include-local"
                ? t(`${K}.prepared.serversLocal`)
                : t(`${K}.prepared.serversNodes`)}
            </li>
            {behind.length > 0 && (
              <li className="break-all">{t(`${K}.prepared.leftoversBehind`, { names: behind.join(", ") })}</li>
            )}
          </ul>
          {prepared.exportedAt && (
            <Note tone="info">
              <p>{t(`${K}.prepared.exportedAt`, { time: when(prepared.exportedAt, locale) })}</p>
              {resumed && <p>{t(`${K}.prepared.resumed`)}</p>}
            </Note>
          )}
          {!cancellable && (
            <Note tone="warning" testId="exported-no-cancel">
              <p className="font-medium">{t(`${K}.prepared.exportedNoCancel`)}</p>
              <p>{t(`${K}.prepared.exportedResume`)}</p>
              <CommandBox command={RESUME_COMMAND} testId="resume-command" />
            </Note>
          )}
        </CardContent>
      </Card>

      {prepared.address.mode === "new" && (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">{t(`${K}.prepared.announced`)}</CardTitle>
          </CardHeader>
          <CardContent className="space-y-3 text-sm">
            {taken.length > 0 && (
              <p data-testid="announced-taken">{t(`${K}.prepared.taken`, { names: taken.join(", ") })}</p>
            )}
            {notReached.length === 0 ? (
              <Note tone="success">
                <p>{t(`${K}.prepared.allReached`)}</p>
              </Note>
            ) : (
              <Note tone="warning" testId="announced-not-reached">
                <p className="font-medium">{t(`${K}.prepared.notReached`, { names: notReached.join(", ") })}</p>
                {prepare.pointCommand && (
                  <>
                    <p className="text-muted-foreground">{t(`${K}.prepared.notReachedHint`)}</p>
                    <CommandBox command={prepare.pointCommand} testId="point-command" />
                  </>
                )}
              </Note>
            )}
            {notReached.length > 0 && (
              <Button variant="outline" size="sm" onClick={onAnnounce} disabled={busy !== null}>
                {busy === "announce" ? (
                  <Loader2 className="mr-1 h-4 w-4 animate-spin" />
                ) : (
                  <Megaphone className="mr-1 h-4 w-4" />
                )}
                {t(`${K}.prepared.announceAgain`)}
              </Button>
            )}
          </CardContent>
        </Card>
      )}

      <Card>
        <CardHeader>
          <CardTitle className="text-base">{t(`${K}.prepared.steps`)}</CardTitle>
        </CardHeader>
        <CardContent>
          <ol className="space-y-4 text-sm">
            <li className="space-y-1.5">
              <p className="font-medium">1. {t(`${K}.prepared.stepExport`)}</p>
              <CommandBox command={exportCommandFor(prepare, prepared.servers)} testId="export-command" />
              <p className="text-xs text-muted-foreground">{t(`${K}.prepared.stepExportHint`)}</p>
            </li>
            <li>
              <p className="font-medium">2. {t(`${K}.prepared.stepCopy`)}</p>
            </li>
            <li className="space-y-1.5">
              <p className="font-medium">3. {t(`${K}.prepared.stepRestore`)}</p>
              <CommandBox command={prepare.restoreCommand} testId="restore-command" />
              <p className="text-xs text-muted-foreground">{t(`${K}.prepared.stepRestoreHint`)}</p>
            </li>
          </ol>
        </CardContent>
      </Card>

      {cancellable && (
        <div className="flex justify-end">
          <Button variant="outline" onClick={() => setConfirming(true)} disabled={busy !== null}>
            {t(`${K}.prepared.cancel`)}
          </Button>
        </div>
      )}

      <ConfirmDialog
        open={confirming && cancellable}
        title={t(`${K}.prepared.cancelTitle`)}
        description={t(`${K}.prepared.cancelDesc`)}
        confirmLabel={t(`${K}.prepared.cancelConfirm`)}
        busy={busy === "end"}
        destructive
        onClose={() => setConfirming(false)}
        onConfirm={() => {
          void onEnd().then(() => setConfirming(false));
        }}
      />
    </div>
  );
}

// ---------------------------------------------------------------------------
// Report: what a restore found
// ---------------------------------------------------------------------------

function repairLabel(repair: ReportModuleRepair, t: TFunction): string {
  return t(`${K}.report.repair.${repair}`);
}

function pieceLabel(piece: string, report: RestoreReport, t: TFunction): string {
  const at = piece.indexOf(":");
  const kind = at < 0 ? piece : piece.slice(0, at);
  const name = at < 0 ? "" : piece.slice(at + 1);
  switch (kind) {
    case "install":
    case "data":
    case "backup":
    case "upload":
      return t(`${K}.report.piece.${kind}`);
    case "volume":
      return t(`${K}.report.piece.volume`, { name });
    case "image":
      return t(`${K}.report.piece.image`, {
        name: report.modules.find((m) => m.moduleId === name)?.name ?? name,
      });
    default:
      return piece;
  }
}

function differenceText(d: ReportDifference, report: RestoreReport, t: TFunction): string {
  switch (d.kind) {
    case "count":
      return t(`${K}.report.diff.count`, { what: t(`${K}.report.what.${d.what}`), bundle: d.bundle, now: d.now });
    case "piece":
      return t(`${K}.report.diff.piece`, { piece: pieceLabel(d.piece, report, t), missing: d.missing });
    case "backupFile":
      return t(`${K}.report.diff.backupFile`, { file: d.file });
    case "userFile":
      return t(`${K}.report.diff.userFile`, { name: d.name });
    case "runner":
      return t(`${K}.report.diff.runner`, { name: d.name });
    case "module":
      return t(`${K}.report.diff.module`, {
        name: d.name,
        repair: repairLabel(d.repair, t),
        health: d.stopped
          ? t(`${K}.report.stopped`)
          : d.healthy
            ? t(`${K}.report.healthy`)
            : t(`${K}.report.unhealthy`),
      });
    default:
      // A kind this page does not know yet: show what it is rather than nothing.
      return (d as { kind: string }).kind;
  }
}

function differenceKey(d: ReportDifference, i: number): string {
  switch (d.kind) {
    case "count":
      return `count-${d.what}`;
    case "piece":
      return `piece-${d.piece}`;
    case "backupFile":
    case "userFile":
    case "runner":
      return `${d.kind}-${d.id}`;
    case "module":
      return `module-${d.moduleId}`;
    default:
      return String(i);
  }
}

/** What a module was made again from, when that was not the image in the bundle: its version may have changed. */
function imageWarning(repair: ReportModuleRepair, t: TFunction): string | null {
  if (repair === "rebuilt") return t(`${K}.report.rebuiltWarning`);
  if (repair === "pulled") return t(`${K}.report.pulledWarning`);
  return null;
}

function repairBadge(repair: ReportModuleRepair, t: TFunction) {
  const label = repairLabel(repair, t);
  if (repair === "image") return <StatusBadge variant="enabled">{label}</StatusBadge>;
  if (repair === "rebuilt" || repair === "pulled")
    return (
      <StatusBadge variant="default" className={MAINTENANCE_BADGE}>
        {label}
      </StatusBadge>
    );
  if (repair === "failed") return <StatusBadge variant="stopped">{label}</StatusBadge>;
  return <StatusBadge variant="default">{label}</StatusBadge>;
}

const TH = "px-3 py-2 text-left font-medium text-muted-foreground";
const TD = "px-3 py-2 tabular-nums";

function ReportSection({
  report,
  busy,
  onEnd,
}: {
  report: RestoreReport;
  busy: boolean;
  onEnd: () => Promise<boolean>;
}) {
  const { t, locale } = useLocale();
  const [confirming, setConfirming] = useState(false);

  return (
    <div className="space-y-6" data-testid="report">
      <Card>
        <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 space-y-0">
          <CardTitle className="text-base">{t(`${K}.report.title`)}</CardTitle>
          {!report.ended && (
            <StatusBadge variant="default" className={MAINTENANCE_BADGE}>
              {t(`${K}.inMaintenance`)}
            </StatusBadge>
          )}
        </CardHeader>
        <CardContent className="space-y-3 text-sm">
          <p>
            {t(`${K}.report.restored`, {
              time: when(report.restoredAt, locale),
              bundleTime: when(report.bundleCreatedAt, locale),
              version: report.panelVersion,
            })}
          </p>
          <p className="text-muted-foreground">
            {t(`${K}.report.generation`, { from: report.fromGeneration, to: report.generation })}
          </p>
          {report.includeLocalServers && <p className="text-muted-foreground">{t(`${K}.report.includeLocal`)}</p>}
          {report.localHostOff && (
            <Note tone="info" testId="local-host-off">
              <p>{t(`${K}.report.localHostOff`)}</p>
            </Note>
          )}
          <Note tone="warning" testId="after-move">
            <p className="font-medium">{t(`${K}.report.afterMove`)}</p>
            <p>{t(`${K}.report.afterMoveOld`)}</p>
            <p>{t(`${K}.report.afterMoveTunnel`)}</p>
            <p>{t(`${K}.report.afterMoveBundle`)}</p>
          </Note>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">{t(`${K}.report.differences`)}</CardTitle>
        </CardHeader>
        <CardContent>
          {report.differences.length === 0 ? (
            <Note tone="success" testId="no-differences">
              <p className="font-medium">{t(`${K}.report.noDifferences`)}</p>
              <p>{t(`${K}.report.noDifferencesDesc`)}</p>
            </Note>
          ) : (
            <div className="space-y-2">
              <p className="text-sm text-muted-foreground">
                {t(`${K}.report.differencesSome`, { count: report.differences.length })}
              </p>
              <ul className="space-y-1.5">
                {report.differences.map((d, i) => (
                  <li
                    key={differenceKey(d, i)}
                    data-testid="difference"
                    className="flex items-start gap-2 rounded-md border border-destructive/30 bg-destructive-muted px-3 py-2 text-sm text-foreground"
                  >
                    <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-destructive" aria-hidden />
                    <span className="min-w-0 break-all">{differenceText(d, report, t)}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </CardContent>
      </Card>

      <div className="grid gap-6 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle className="text-base">{t(`${K}.report.counts`)}</CardTitle>
          </CardHeader>
          <CardContent>
            <div className="overflow-x-auto rounded-md border border-border">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-border bg-muted">
                    <th className={TH}>{t(`${K}.report.colWhat`)}</th>
                    <th className={TH}>{t(`${K}.report.colBundle`)}</th>
                    <th className={TH}>{t(`${K}.report.colNow`)}</th>
                  </tr>
                </thead>
                <tbody>
                  {report.counts.map((c) => {
                    const off = c.bundle !== c.now;
                    return (
                      <tr
                        key={c.what}
                        data-testid="report-count"
                        data-mismatch={off || undefined}
                        className={cn(
                          "border-b border-border last:border-0",
                          off && "bg-destructive-muted text-destructive",
                        )}
                      >
                        <td className="px-3 py-2">
                          <span className="inline-flex items-center gap-1.5">
                            {off && <AlertTriangle className="h-3.5 w-3.5" aria-hidden />}
                            {t(`${K}.report.what.${c.what}`)}
                          </span>
                        </td>
                        <td className={TD}>{c.bundle}</td>
                        <td className={cn(TD, off && "font-semibold")}>{c.now}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="text-base">{t(`${K}.report.pieces`)}</CardTitle>
          </CardHeader>
          <CardContent>
            <div className="overflow-x-auto rounded-md border border-border">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-border bg-muted">
                    <th className={TH}>{t(`${K}.report.colPiece`)}</th>
                    <th className={TH}>{t(`${K}.report.colFiles`)}</th>
                    <th className={TH}>{t(`${K}.report.colSize`)}</th>
                    <th className={TH}>{t(`${K}.report.colMissing`)}</th>
                  </tr>
                </thead>
                <tbody>
                  {report.pieces.map((p) => {
                    const off = p.missing > 0;
                    return (
                      <tr
                        key={p.piece}
                        data-testid="report-piece"
                        data-mismatch={off || undefined}
                        className={cn(
                          "border-b border-border last:border-0",
                          off && "bg-destructive-muted text-destructive",
                        )}
                      >
                        <td className="break-all px-3 py-2">{pieceLabel(p.piece, report, t)}</td>
                        <td className={TD}>{p.files}</td>
                        <td className={TD}>{size(p.bytes)}</td>
                        <td className={cn(TD, off && "font-semibold")}>{p.missing}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="text-base">{t(`${K}.report.runners`)}</CardTitle>
          </CardHeader>
          <CardContent className="divide-y divide-border/60">
            {report.runners.length === 0 && (
              <p className="text-sm text-muted-foreground">{t(`${K}.report.runnersNone`)}</p>
            )}
            {report.runners.map((r) => (
              <div
                key={r.id}
                data-testid="report-runner"
                className="flex items-center justify-between gap-2 py-2 first:pt-0 last:pb-0"
              >
                <span className="text-sm font-medium">{r.name}</span>
                <StatusBadge variant={r.online ? "running" : "disabled"}>
                  {r.online ? t(`${K}.report.online`) : t(`${K}.report.offline`)}
                </StatusBadge>
              </div>
            ))}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="text-base">{t(`${K}.report.modules`)}</CardTitle>
          </CardHeader>
          <CardContent className="divide-y divide-border/60">
            {report.modules.length === 0 && (
              <p className="text-sm text-muted-foreground">{t(`${K}.report.modulesNone`)}</p>
            )}
            {report.modules.map((m) => {
              const warning = imageWarning(m.repair, t);
              return (
                <div key={m.moduleId} data-testid="report-module" className="space-y-1.5 py-2.5 first:pt-0 last:pb-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-medium">{m.name}</span>
                    {repairBadge(m.repair, t)}
                    {m.stopped ? (
                      <StatusBadge variant="disabled">{t(`${K}.report.stopped`)}</StatusBadge>
                    ) : (
                      <StatusBadge variant={m.healthy ? "running" : "stopped"}>
                        {m.healthy ? t(`${K}.report.healthy`) : t(`${K}.report.unhealthy`)}
                      </StatusBadge>
                    )}
                  </div>
                  {warning && (
                    <p className="flex items-start gap-1.5 text-xs text-warning">
                      <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
                      {warning}
                    </p>
                  )}
                  {m.message && <p className="break-words text-xs text-muted-foreground">{m.message}</p>}
                </div>
              );
            })}
          </CardContent>
        </Card>
      </div>

      {report.ended ? (
        <Note tone="success" testId="report-ended">
          <p>
            {report.ended.byName
              ? t(`${K}.report.ended`, { time: when(report.ended.at, locale), name: report.ended.byName })
              : t(`${K}.report.endedNoName`, { time: when(report.ended.at, locale) })}
          </p>
        </Note>
      ) : (
        <div className="flex justify-end">
          <Button onClick={() => setConfirming(true)} disabled={busy} className="shadow-z1">
            {t(`${K}.report.end`)}
          </Button>
        </div>
      )}

      <ConfirmDialog
        open={confirming}
        title={t(`${K}.report.endTitle`)}
        description={t(`${K}.report.endDesc`)}
        confirmLabel={t(`${K}.report.endConfirm`)}
        busy={busy}
        onClose={() => setConfirming(false)}
        onConfirm={() => {
          void onEnd().then(() => setConfirming(false));
        }}
      />
    </div>
  );
}

// ---------------------------------------------------------------------------
// The page
// ---------------------------------------------------------------------------

/** `viewer`: what else the viewer may open, linked only then (none unless said). */
export function PanelMovePanel({
  pollMs = 10_000,
  viewer = NO_VIEWER,
}: {
  pollMs?: number;
  viewer?: PanelMoveViewer;
}) {
  const { t } = useLocale();
  const [view, setView] = useState<PanelMoveView | null>(null);
  /** Why the view could not be loaded, while there is none to show. */
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState<"prepare" | "announce" | "end" | null>(null);
  const mounted = useRef(true);
  /** Counts the changes made here: a load that began before the last one is out of date. */
  const changes = useRef(0);

  /** Quiet: no spinner and no toast (the first load and the polling). */
  const load = useCallback(
    async (quiet = false) => {
      if (!quiet) setLoading(true);
      const began = changes.current;
      try {
        const res = await fetch(API);
        const body = (await res.json().catch(() => ({}))) as PanelMoveView & { error?: string };
        if (!mounted.current || began !== changes.current) return;
        if (!res.ok) {
          const message = body.error ?? t(`${K}.loadFailed`);
          setLoadError(message);
          if (!quiet) toast.error(message);
          return;
        }
        setView(body);
        setLoadError(null);
      } catch {
        if (!mounted.current) return;
        setLoadError(t(`${K}.loadFailed`));
        if (!quiet) toast.error(t(`${K}.loadFailed`));
      } finally {
        if (!quiet && mounted.current) setLoading(false);
      }
    },
    [t],
  );

  // The checks, the nodes and a running restore change on their own: look again now and then.
  useEffect(() => {
    mounted.current = true;
    void load(true);
    const timer = setInterval(() => void load(true), pollMs);
    return () => {
      mounted.current = false;
      clearInterval(timer);
    };
  }, [load, pollMs]);

  /** POSTs to a move route; the answer is the new view. Errors go to a toast. */
  const post = async (
    path: string,
    payload: unknown,
    kind: "prepare" | "announce" | "end",
    done: string,
    fallback: string,
  ): Promise<boolean> => {
    setBusy(kind);
    try {
      const res = await fetch(`${API}${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const body = (await res.json().catch(() => ({}))) as PanelMoveView & { error?: string };
      if (!res.ok) {
        toast.error(body.error ?? fallback);
        return false;
      }
      changes.current += 1;
      if (mounted.current) setView(body);
      toast.success(done);
      return true;
    } catch {
      toast.error(fallback);
      return false;
    } finally {
      if (mounted.current) setBusy(null);
    }
  };

  const prepareMove = (request: PrepareRequest) =>
    post("/prepare", request, "prepare", t(`${K}.prepare.done`), t(`${K}.prepare.failed`));
  const announce = () =>
    void post("/announce", {}, "announce", t(`${K}.prepared.announcedToast`), t(`${K}.prepared.announceFailed`));
  const endMove = () => post("/end", {}, "end", t(`${K}.prepared.cancelledToast`), t(`${K}.prepared.cancelFailed`));
  const endAfterRestore = () => post("/end", {}, "end", t(`${K}.report.endedToast`), t(`${K}.report.endFailed`));

  const report = view?.report ?? null;
  // A restored panel shows its report first; once maintenance is over, it can be moved again below it.
  const showPrepare = view !== null && (!report || report.ended !== null);
  const prepared = view?.prepare.prepared ?? null;

  return (
    <div className="space-y-6">
      <PageHeader
        title={t(`${K}.title`)}
        description={t(`${K}.subtitle`)}
        badge={
          view?.maintenance ? (
            <StatusBadge variant="default" className={MAINTENANCE_BADGE}>
              {t(`${K}.inMaintenance`)}
            </StatusBadge>
          ) : undefined
        }
        actions={
          <Button variant="outline" size="sm" onClick={() => void load()} disabled={loading}>
            <RefreshCw className={cn("mr-2 h-4 w-4", loading && "animate-spin")} />
            {t(`${K}.refresh`)}
          </Button>
        }
      />

      {view === null && loadError === null && (
        <div className="flex items-center gap-2 py-10 text-sm text-muted-foreground" aria-live="polite">
          <Loader2 className="h-4 w-4 animate-spin" />
          {t(`${K}.loading`)}
        </div>
      )}

      {view === null && loadError !== null && (
        <Note tone="destructive" testId="load-failed">
          <p>{loadError}</p>
          <Button variant="outline" size="sm" className="mt-1" onClick={() => void load()} disabled={loading}>
            {t(`${K}.retry`)}
          </Button>
        </Note>
      )}

      {report && <ReportSection report={report} busy={busy === "end"} onEnd={endAfterRestore} />}

      {view && showPrepare && (
        <div className="space-y-6">
          {report && <h2 className="pt-2 text-lg font-semibold tracking-tight">{t(`${K}.report.moveAgain`)}</h2>}
          {prepared ? (
            <PreparedSection
              prepare={view.prepare}
              prepared={prepared}
              resumed={view.maintenance?.reason === "resumed"}
              busy={busy === "announce" || busy === "end" ? busy : null}
              onAnnounce={announce}
              onEnd={endMove}
            />
          ) : (
            <PrepareSection
              prepare={view.prepare}
              busy={busy === "prepare"}
              onPrepare={prepareMove}
              viewer={viewer}
            />
          )}
        </div>
      )}
    </div>
  );
}
