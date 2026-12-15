"use client";

import { useState } from "react";
import { toast } from "sonner";
import { DatabaseBackup, Loader2, Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useLocale } from "@/context/locale-context";
import { usePolled } from "@/lib/hooks/use-polled";
import type { BackupRow, BackupsAnswer } from "@/lib/networks/network-backup-types";
import { isServiceName, serviceHref } from "@/lib/networks/service-names";
import type { ServiceView, ServicesAnswer } from "@/lib/networks/service-types";
import { cn } from "@/lib/utils";
import { DeleteBackupDialog, RestoreDialog } from "./backup-dialogs";
import { BackupRuleForm, RuleText } from "./backup-rule-form";
import { BackupsList, isWorking } from "./backups-list";
import { backupErrorText, codeOf } from "./disk-error-text";
import { startDownload } from "./service-files";
import { useNetworkService } from "./service-frame";

/** How often the list is asked for: while a backup is made or put back, and otherwise. */
const WORKING_POLL_MS = 3_000;
const POLL_MS = 15_000;

/** Why a node says nothing: what the text for a change that failed says is of no use here. */
const NODE_AWAY: ReadonlySet<string> = new Set(["NODE_OFFLINE", "HOST_UNREACHABLE"]);

type ServiceFacts = Pick<ServiceView, "name" | "task" | "node" | "minServices">;

/** The Backups tab of a static service (#61). */
export function ServiceBackups() {
  const { networkKey, service } = useNetworkService();
  return <Backups key={service.name} networkKey={networkKey} services={[service]} only={service.name} canSetRule={false} />;
}

/** The Backups tab of a network (#61): those of all its static services, also of one that is not listed any more. */
export function NetworkBackups({ networkKey, canSetRule }: { networkKey: string; canSetRule: boolean }) {
  const { data } = usePolled<ServicesAnswer>(`/api/networks/${networkKey}/services`, POLL_MS);
  const services = data && (data.readAt !== null || data.services.length > 0) ? data.services : null;
  return (
    <Backups
      networkKey={networkKey}
      services={services && services.filter((s) => s.static && isServiceName(s.name))}
      canSetRule={canSetRule}
    />
  );
}

function Backups({
  networkKey,
  services,
  only,
  canSetRule,
}: {
  networkKey: string;
  /** The static services a backup can be made of; null while that is not known. */
  services: ServiceFacts[] | null;
  /** The one service this is about; without it, all of the network. */
  only?: string;
  canSetRule: boolean;
}) {
  const { t } = useLocale();
  const [working, setWorking] = useState(false);
  const url = `/api/networks/${networkKey}/backups`;
  const { data, failed, refused, refresh } = usePolled<BackupsAnswer>(
    only === undefined ? url : `${url}?service=${encodeURIComponent(only)}`,
    working ? WORKING_POLL_MS : POLL_MS,
  );
  const [chosen, setChosen] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [fetching, setFetching] = useState<string | null>(null);
  const [asking, setAsking] = useState<{ what: "restore" | "delete"; backup: BackupRow } | null>(null);
  const [answering, setAnswering] = useState(false);

  const works = data?.backups.some(isWorking) ?? false;
  if (works !== working) setWorking(works);

  if (refused) {
    return (
      <p role="status" className="text-sm text-warning">
        {t(refused.status === 401 ? "networkBackups.loginEnded" : "networkBackups.accessLost")}
      </p>
    );
  }
  if (!data) {
    return (
      <p role="status" className={cn("flex items-center gap-2 py-10 text-sm", failed ? "text-warning" : "text-muted-foreground")}>
        {!failed && <Loader2 className="h-4 w-4 animate-spin motion-reduce:animate-none" aria-hidden />}
        {t(failed ? "networkBackups.errors.load" : "networkBackups.loading")}
      </p>
    );
  }

  const target = services?.find((s) => s.name === (only ?? chosen)) ?? services?.[0] ?? null;
  const held = !target || target.node?.connected === false || data.backups.some((b) => b.service === target.name && isWorking(b));

  async function create(name: string) {
    setStarting(true);
    const res = await fetch(`/api${serviceHref(networkKey, name)}/backups`, { method: "POST" }).catch(() => null);
    if (res?.ok) toast.success(t("networkBackups.started", { name }));
    else toast.error(backupErrorText(await codeOf(res), t));
    await refresh();
    setStarting(false);
  }

  async function download({ id, service, createdAt }: BackupRow) {
    setFetching(id);
    // Asked first: the browser shows nothing of a refusal.
    const res = await fetch(`${url}/${id}/download?check=1`).catch(() => null);
    if (res?.ok) startDownload(`${url}/${id}/download`, `${service}_${createdAt.slice(0, 10)}.tar.gz`);
    else toast.error(backupErrorText(await codeOf(res), t));
    setFetching(null);
  }

  async function confirm() {
    if (!asking) return;
    const { what, backup } = asking;
    setAnswering(true);
    const res = await (what === "restore"
      ? fetch(`${url}/${backup.id}/restore`, { method: "POST" })
      : fetch(`${url}/${backup.id}`, { method: "DELETE" })
    ).catch(() => null);
    if (res?.ok) {
      toast.success(what === "restore" ? t("networkBackups.restoreStarted", { name: backup.service }) : t("networkBackups.deleted"));
    } else {
      const code = await codeOf(res);
      toast.error(what === "delete" && code === "BACKUP_BUSY" ? t("networkBackups.errors.inUse") : backupErrorText(code, t));
    }
    await refresh();
    setAnswering(false);
    setAsking(null);
  }

  const askedMode = asking && services?.find((s) => s.name === asking.backup.service);
  const ask = asking && { backup: asking.backup, busy: answering, onConfirm: () => void confirm(), onClose: () => setAsking(null) };

  return (
    <div className="space-y-5">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
        <div className="max-w-2xl space-y-1">
          <p className="text-sm text-muted-foreground">{t(only === undefined ? "networkBackups.subtitle" : "networkBackups.subtitleService")}</p>
          <p className="text-xs text-muted-foreground">{t("networkBackups.leftOut")}</p>
          {!canSetRule && <RuleText rule={data.rule} />}
        </div>
        {target && (
          <div className="flex shrink-0 flex-wrap items-end gap-2">
            {only === undefined && (
              <div className="min-w-40 flex-1 space-y-1">
                <Label htmlFor="backup-service">{t("networkBackups.chooseService")}</Label>
                <Select value={target.name} onValueChange={setChosen}>
                  <SelectTrigger id="backup-service">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {services?.map((s) => (
                      <SelectItem key={s.name} value={s.name}>
                        {s.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            )}
            <Button type="button" variant="brand" disabled={held || starting} onClick={() => void create(target.name)}>
              {starting ? (
                <Loader2 className="h-4 w-4 animate-spin motion-reduce:animate-none" aria-hidden />
              ) : (
                <Plus className="h-4 w-4" aria-hidden />
              )}
              {t(starting ? "networkBackups.creating" : "networkBackups.create")}
            </Button>
          </div>
        )}
      </div>

      {failed && (
        <p role="status" className="text-sm text-warning">
          {t("networkBackups.panelAway")}
        </p>
      )}
      {data.problems.map(({ node, code }) => (
        <p key={node} role="status" className="break-words text-sm text-warning">
          {t("networkBackups.nodeProblem", { node, why: NODE_AWAY.has(code) ? t("networkBackups.errors.nodeAway") : backupErrorText(code, t) })}
        </p>
      ))}
      {data.elsewhere.map(({ service, node, backupsOn }) => (
        <p key={service} role="status" className="break-words text-sm text-warning">
          {t("networkBackups.elsewhere", { name: service, node, others: backupsOn.join(", ") })}
        </p>
      ))}

      {data.backups.length > 0 ? (
        <BackupsList
          networkKey={networkKey}
          backups={data.backups}
          showService={only === undefined}
          fetching={fetching}
          onDownload={(backup) => void download(backup)}
          onRestore={(backup) => setAsking({ what: "restore", backup })}
          onDelete={(backup) => setAsking({ what: "delete", backup })}
        />
      ) : (
        <EmptyState
          icon={<DatabaseBackup className="h-6 w-6" />}
          title={t("networkBackups.none")}
          description={t(services?.length === 0 ? "networkBackups.noStatic" : "networkBackups.noneHint")}
          className="py-10"
        />
      )}
      {data.more && <p className="text-xs text-muted-foreground">{t("networkBackups.more", { count: data.backups.length })}</p>}

      {canSetRule && (
        <BackupRuleForm key={`${data.rule.keep}/${data.rule.days}`} networkKey={networkKey} rule={data.rule} onSaved={() => void refresh()} />
      )}

      {ask && asking.what === "restore" && (
        <RestoreDialog {...ask} mode={askedMode ? { name: askedMode.task, min: askedMode.minServices ?? 0 } : null} />
      )}
      {ask && asking.what === "delete" && <DeleteBackupDialog {...ask} />}
    </div>
  );
}
