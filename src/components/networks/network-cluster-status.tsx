"use client";

import { useState } from "react";
import { AlertTriangle, Check, CheckCircle2, Circle, Copy, Loader2, Network, X } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { useLocale } from "@/context/locale-context";
import { CLUSTER_STEPS, type ClusterJobView, type ClusterView, type OrphanView, type ServiceReach } from "@/lib/networks/cluster-types";
import { cn, copyToClipboard } from "@/lib/utils";
import { clusterRequest } from "./cluster-request";
import { networkErrorText } from "./error-text";

/**
 * What the Nodes tab says of the network's cluster above its list (#63): the
 * change under way with its steps, what came of the last one, who may still
 * let a revoked node in, a cluster that came apart, services the nodes
 * cannot reach, and what is open. A network of one node that never had
 * a second says nothing here.
 */
export function NetworkClusterStatus({
  networkKey,
  view,
  canManage,
  canUseTemplates,
  onChanged,
  onStandalone,
}: {
  networkKey: string;
  view: ClusterView;
  canManage: boolean;
  /** What to mind in a cluster is said to who makes tasks and templates, or connects its nodes: nobody else can do a thing about it. */
  canUseTemplates: boolean;
  onChanged: () => void;
  /** Asks before it: that restarts CloudNet. */
  onStandalone: (node: { id: string; name: string }) => void;
}) {
  const { t } = useLocale();
  const [hidden, setHidden] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const { job } = view;
  const running = job?.state === "running";
  const several = view.nodes.length > 1;

  const send = async (path: string, body: Record<string, unknown>) => {
    setBusy(true);
    const answer = await clusterRequest(`${networkKey}/${path}`, body, t);
    setBusy(false);
    if (!answer.ok) toast.error(answer.text);
    onChanged();
  };

  const outdated = view.nodes.filter((n) => n.outdated).map((n) => n.name);
  const next = view.nodes.find((n) => n.canConnect && n.link === "alone");
  const left = view.nodes.find((n) => n.link !== "alone");

  return (
    <div className="space-y-3">
      {job && hidden !== job.id && (
        <JobCard
          job={job}
          canManage={canManage}
          busy={busy}
          uninstall={view.uninstall}
          onSay={(action) => void send(`nodes/${job.nodeId}/removal`, { action })}
          onHide={() => {
            setHidden(job.id);
            // For everyone, where the reader may say so; else only here.
            if (canManage) void send("cluster", { action: "dismiss", job: job.id });
          }}
        />
      )}

      {canManage && !running && outdated.length > 0 && (
        <Notice tone="warning">
          <p>{t("networkCluster.apply.hint", { nodes: outdated.join(", ") })}</p>
          <Button size="sm" variant="outline" disabled={busy} onClick={() => void send("cluster", { action: "apply" })}>
            {busy && <Loader2 className="mr-1 h-4 w-4 animate-spin" />}
            {t("networkCluster.apply.button")}
          </Button>
        </Notice>
      )}

      {view.stillIn.length > 0 && (
        <Notice tone="danger">
          {view.stillIn.map(({ node, online, revoked }) => (
            <p key={`${node} ${revoked}`} className="break-words">
              {t(`networkCluster.stillIn.${online ? "trying" : "away"}`, { node, revoked })}
            </p>
          ))}
        </Notice>
      )}

      {!running && view.nodes.some((n) => n.revoked && n.link !== "alone") && (
        <Notice tone="warning">
          <p>
            {t("networkCluster.revoked", {
              nodes: view.nodes
                .filter((n) => n.revoked && n.link !== "alone")
                .map((n) => n.name)
                .join(", "),
            })}
          </p>
        </Notice>
      )}

      {!running && view.split && (
        <Notice tone="danger">
          <p className="break-words">
            {t("networkCluster.split", { keep: view.split.keep.join(", "), restart: view.split.restart.join(", ") })}
          </p>
        </Notice>
      )}

      {REACH_PROBLEMS.map((problem) => {
        const services = view.reach.filter((one) => one.problem === problem).map((one) => one.service);
        return services.length === 0 ? null : (
          <Notice key={problem} tone={problem === "open" ? "danger" : "warning"}>
            <p className="break-words">{t(`networkCluster.reach.${problem}`, { services: services.join(", ") })}</p>
          </Notice>
        );
      })}

      {view.leftover.map(({ node, tasks }) => (
        <Notice key={node} tone="warning">
          <p className="break-words">{t("networkCluster.leftover.hint", { node, tasks: tasks.join(", ") })}</p>
          <Example text={t("networkCluster.leftover.example")} />
        </Notice>
      ))}

      {view.loose.length > 0 && (
        <Notice tone="warning">
          <p className="break-words">{t("networkCluster.loose.hint", { tasks: view.loose.join(", ") })}</p>
          <Example text={t("networkCluster.loose.example")} />
        </Notice>
      )}

      {view.orphans.length > 0 && (
        <Notice tone="warning">
          <Orphans tasks={view.orphans} />
        </Notice>
      )}

      {!running && next && (
        <Notice tone="info">
          <p>{t("networkCluster.intro.waiting", { node: next.name })}</p>
        </Notice>
      )}

      {!running && view.canStandalone && left && (
        <Notice tone="info">
          <p>{t("networkCluster.standalone.hint", { node: left.name })}</p>
          <Button size="sm" variant="outline" onClick={() => onStandalone(left)}>
            {t("networkCluster.standalone.button")}
          </Button>
        </Notice>
      )}

      {several && (canManage || canUseTemplates) && (
        <div className="space-y-2 rounded-xl border border-border px-4 py-3 text-sm text-muted-foreground">
          <p>{t("networkCluster.intro.templates")}</p>
          <Example text={t("networkCluster.intro.templatesExample")} />
          <p>{t("networkCluster.intro.reconnect")}</p>
        </div>
      )}
    </div>
  );
}

/** Tasks whose files this gives a command for: what it is for the others is plain by then. */
const COMMANDS_FOR = 3;

/** Tasks that start nowhere since their node left, and how each gets a new one. */
function Orphans({ tasks }: { tasks: OrphanView[] }) {
  const { t } = useLocale();
  const named = tasks.filter((one) => one.commands !== null).slice(0, COMMANDS_FOR);
  return (
    <div className="space-y-2">
      <p className="break-words">{t("networkCluster.orphans.hint", { tasks: tasks.map((one) => one.task).join(", ") })}</p>
      {named.length > 0 && <p>{t("networkCluster.orphans.commands")}</p>}
      {named.flatMap((one) => one.commands!).map((command) => (
        <CopyCommand key={command} command={command} />
      ))}
    </div>
  );
}

/** A console command as an example. */
function Example({ text }: { text: string }) {
  return (
    <code className="block w-fit max-w-full break-all rounded-md border border-input bg-control px-2 py-1 font-mono text-xs text-foreground">
      {text}
    </code>
  );
}

const REACH_PROBLEMS: ServiceReach["problem"][] = ["open", "loopback", "port"];

const TONES = {
  info: { box: "border-info/40 bg-info-muted", icon: "text-info", Icon: Network },
  warning: { box: "border-warning/40 bg-warning-muted", icon: "text-warning", Icon: AlertTriangle },
  danger: { box: "border-destructive/40 bg-destructive-muted", icon: "text-destructive", Icon: AlertTriangle },
} as const;

function Notice({ tone, children }: { tone: keyof typeof TONES; children: React.ReactNode }) {
  const { box, icon, Icon } = TONES[tone];
  return (
    <div className={cn("flex items-start gap-3 rounded-xl border px-4 py-3 text-sm", box)}>
      <Icon className={cn("mt-0.5 h-4 w-4 shrink-0", icon)} aria-hidden />
      <div className="min-w-0 space-y-2">{children}</div>
    </div>
  );
}

function JobCard({
  job,
  canManage,
  busy,
  uninstall,
  onSay,
  onHide,
}: {
  job: ClusterJobView;
  canManage: boolean;
  busy: boolean;
  uninstall: string | null;
  onSay: (action: "now" | "cancel") => void;
  onHide: () => void;
}) {
  const { t } = useLocale();
  const steps: readonly string[] = CLUSTER_STEPS[job.kind];
  const at = Math.max(0, steps.indexOf(job.step));
  const node = { node: job.nodeName };
  const title =
    job.state === "done" && job.kind === "remove"
      ? t("networkCluster.removed.title", node)
      : t(`networkCluster.job.${job.state === "failed" ? "failed" : "title"}.${job.kind}`, node);

  return (
    <Card>
      <CardContent className="space-y-3 p-4 text-sm">
        <div className="flex items-start gap-3">
          {job.state === "running" ? (
            <Loader2 className="mt-0.5 h-4 w-4 shrink-0 animate-spin text-brand" aria-hidden />
          ) : job.state === "failed" ? (
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-destructive" aria-hidden />
          ) : (
            <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-success" aria-hidden />
          )}
          {/* The step is read out as it changes, the list below only when someone goes there. */}
          <div className="min-w-0 flex-1" role="status">
            <p className="break-words font-medium">{title}</p>
            {job.state === "running" && (
              <p className="text-muted-foreground">{t("networkCluster.job.running", { step: at + 1, count: steps.length })}</p>
            )}
          </div>
          {job.state !== "running" && (
            <Button variant="ghost" size="icon" className="-mr-2 -mt-2 h-8 w-8" onClick={onHide} aria-label={t("networkCluster.job.dismiss")}>
              <X className="h-4 w-4" />
            </Button>
          )}
        </div>

        {job.state === "failed" && (
          <div className="space-y-1">
            <p className="text-destructive">{networkErrorText({ code: job.error }, t, t("networkCluster.errors.generic"))}</p>
            {job.errorNodes.length > 0 && (
              <p className="text-muted-foreground">{t("networkCluster.job.nodes", { nodes: job.errorNodes.join(", ") })}</p>
            )}
            <p className="text-muted-foreground">{t("networkCluster.job.again")}</p>
          </div>
        )}

        {job.state !== "done" && (
          <ol className="space-y-1">
            {steps.map((step, i) => {
              const state = i < at ? "done" : i > at ? "open" : job.state === "failed" ? "failed" : "now";
              return (
                <li
                  key={step}
                  aria-current={state === "now" ? "step" : undefined}
                  className={cn("flex items-start gap-2", state === "open" || state === "done" ? "text-muted-foreground" : "text-foreground")}
                >
                  <StepIcon state={state} />
                  <span>
                    {t(`networkCluster.job.steps.${job.kind}.${step}`)}
                    {state !== "open" && (
                      <span className="sr-only">
                        {" "}
                        ({t(`networkCluster.job.${state === "done" ? "stepDone" : state === "failed" ? "stepFailed" : "stepNow"}`)})
                      </span>
                    )}
                  </span>
                </li>
              );
            })}
          </ol>
        )}

        {job.waiting && (
          <div className="space-y-2">
            <p className="text-muted-foreground">{t("networkCluster.job.waiting")}</p>
            {canManage && (
              <div className="flex flex-wrap gap-2">
                <Button size="sm" variant="outline" disabled={busy} onClick={() => onSay("cancel")}>
                  {t("networkCluster.job.cancel")}
                </Button>
                <Button size="sm" variant="destructive" disabled={busy} onClick={() => onSay("now")}>
                  {t("networkCluster.job.now")}
                </Button>
              </div>
            )}
          </div>
        )}

        {job.state === "done" && job.errorNodes.length > 0 && (
          <p className="text-warning">
            {job.kind === "remove"
              ? t("networkCluster.removed.untold", { nodes: job.errorNodes.join(", ") })
              : t("networkCluster.apply.hint", { nodes: job.errorNodes.join(", ") })}
          </p>
        )}
        {job.state === "done" && job.orphans.length > 0 && <Orphans tasks={job.orphans} />}
        {job.state === "done" && job.kind === "remove" && uninstall && (
          <div className="space-y-2">
            <p className="text-muted-foreground">{t("networkCluster.removed.uninstall")}</p>
            <CopyCommand command={uninstall} />
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function StepIcon({ state }: { state: "done" | "now" | "failed" | "open" }) {
  const size = "mt-0.5 h-4 w-4 shrink-0";
  if (state === "done") return <Check className={cn(size, "text-success")} aria-hidden />;
  if (state === "failed") return <X className={cn(size, "text-destructive")} aria-hidden />;
  if (state === "now") return <Loader2 className={cn(size, "animate-spin text-brand")} aria-hidden />;
  return <Circle className={cn(size, "opacity-40")} aria-hidden />;
}

function CopyCommand({ command }: { command: string }) {
  const { t } = useLocale();
  const [copied, setCopied] = useState(false);
  return (
    <div className="flex items-start gap-2">
      <code className="min-w-0 flex-1 break-all rounded-md border border-input bg-control px-3 py-2 font-mono text-xs leading-relaxed">
        {command}
      </code>
      <Button
        type="button"
        variant="outline"
        size="icon"
        aria-label={copied ? t("networkCluster.removed.copied") : t("networkCluster.removed.copy")}
        onClick={() => {
          void copyToClipboard(command).then(() => {
            setCopied(true);
            setTimeout(() => setCopied(false), 2000);
          });
        }}
      >
        {copied ? <Check className="h-4 w-4 text-success" /> : <Copy className="h-4 w-4" />}
      </Button>
    </div>
  );
}
