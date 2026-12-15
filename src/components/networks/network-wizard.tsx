"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { AlertTriangle, ArrowRight, Check, Loader2, ShieldAlert } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useLocale } from "@/context/locale-context";
import { useNetworkNodeWait } from "@/lib/hooks/use-network-node-wait";
import { NETWORK_KEY_MAX, networkKeyProblem } from "@/lib/networks/keys";
import { cn } from "@/lib/utils";
import { addNetworkNode, isProxyPortText, NODE_NAME, type AddedNode } from "./add-node";
import { networkErrorText } from "./error-text";
import { InstallCommand, NodeWaitStatus, SetupProblemText } from "./install-command";

/** Whether the panel can add CloudNet nodes now, without its address or runner pin. */
export type CloudnetSetupView =
  | { ready: true }
  | { ready: false; reason: "missing" | "not-https" | "no-cloudnet-runner" };

const KEY_MAX = NETWORK_KEY_MAX;
const STEP_HEADING = "network-wizard-step-heading";
const NAME_MAX = 40;
const DESCRIPTION_MAX = 500;
const PROXY_PORT_DEFAULT = "25565";

/**
 * A key from a name, as the project dialog derives it: lower-case letters,
 * digits and single dashes. A key that is reserved (`new`) is not suggested.
 */
function rawSlug(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, KEY_MAX)
    .replace(/-$/, "");
}

function slugify(value: string): string {
  const slug = rawSlug(value);
  return networkKeyProblem(slug) === "reserved" ? "" : slug;
}

type Step = "network" | "node" | "install";

/**
 * Makes a network in three steps (#57): its name and key; its first node
 * (only for who may add nodes, and only when the panel is set up for
 * CloudNet); the node's install command, shown once, with a wait until the
 * node is online. The network exists after step 1: later steps that cannot
 * be taken say so and link to it.
 */
export function NetworkWizard({ canAddNode, setup }: { canAddNode: boolean; setup: CloudnetSetupView }) {
  const { t } = useLocale();
  const [step, setStep] = useState<Step>("network");

  // Step 1
  const [name, setName] = useState("");
  const [key, setKey] = useState("");
  const [keyEdited, setKeyEdited] = useState(false);
  const [description, setDescription] = useState("");
  const [created, setCreated] = useState<{ key: string } | null>(null);
  // The key a "taken" answer was for, when the user can open that network.
  const [openable, setOpenable] = useState<string | null>(null);
  const [fieldError, setFieldError] = useState<{ field: "name" | "key" | "description" | "form"; text: string } | null>(null);

  // Step 2
  const [nodeName, setNodeName] = useState("");
  const [proxyPort, setProxyPort] = useState(PROXY_PORT_DEFAULT);
  const [nodeError, setNodeError] = useState<string | null>(null);

  // Step 3
  const [added, setAdded] = useState<AddedNode | null>(null);

  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(() => Date.now());

  const waiting = useNetworkNodeWait(created?.key ?? "", step === "install" && added ? added.nodeId : null);
  useEffect(() => {
    if (step !== "install" || waiting !== "pending") return;
    const timer = setInterval(() => setNow(Date.now()), 5000);
    return () => clearInterval(timer);
  }, [step, waiting]);

  const onName = (value: string) => {
    setName(value);
    if (!keyEdited) setKey(slugify(value));
  };

  // A key of the user's own is kept; one that is the name's own, or none, is not "edited": the name goes on filling it.
  const onKey = (value: string) => {
    setKey(value);
    setKeyEdited(value !== "" && value !== slugify(name));
    if (fieldError?.field === "key") setFieldError(null);
  };

  // Each step moves focus to its heading and is said in a live region.
  const firstStep = useRef(true);
  useEffect(() => {
    if (firstStep.current) {
      firstStep.current = false;
      return;
    }
    document.getElementById(STEP_HEADING)?.focus();
  }, [step]);

  const nameOk = name.trim().length >= 1 && name.trim().length <= NAME_MAX;
  const keyProblem = networkKeyProblem(key);
  const keyOk = keyProblem === null;
  const descriptionOk = description.trim().length <= DESCRIPTION_MAX;

  const createNetwork = async () => {
    setBusy(true);
    setFieldError(null);
    try {
      const res = await fetch("/api/networks", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, key, description }),
      });
      const body = (await res.json().catch(() => ({}))) as { key?: string; code?: string };
      if (!res.ok) {
        const text = networkErrorText(body, t, t("networks.wizard.errors.create"));
        const field =
          body.code === "NETWORK_KEY_TAKEN" || body.code === "BAD_KEY"
            ? "key"
            : body.code === "BAD_NAME"
              ? "name"
              : body.code === "BAD_DESCRIPTION"
                ? "description"
                : "form";
        setFieldError({ field, text });
        if (body.code === "NETWORK_KEY_TAKEN") void findOwn(key);
        return;
      }
      setCreated({ key: body.key ?? key });
      setNodeName(`${key}-1`);
      setStep("node");
    } catch {
      setFieldError({ field: "form", text: t("networks.wizard.errors.create") });
    } finally {
      setBusy(false);
    }
  };

  /** After "key taken": the network is the user's own if the user's list has it, and then it can be opened. */
  const findOwn = async (taken: string) => {
    setOpenable(null);
    try {
      const res = await fetch("/api/networks", { cache: "no-store" });
      if (!res.ok) return;
      const body = (await res.json()) as { networks?: { key: string }[] };
      if (body.networks?.some((n) => n.key === taken)) setOpenable(taken);
    } catch {
      // no link, and nothing else said
    }
  };

  const nodeNameOk = NODE_NAME.test(nodeName);
  const portOk = isProxyPortText(proxyPort);

  const addNode = async () => {
    if (!created) return;
    setBusy(true);
    setNodeError(null);
    const result = await addNetworkNode(created.key, nodeName, Number(proxyPort.trim()), t);
    setBusy(false);
    if (!result.ok) {
      setNodeError(result.text);
      return;
    }
    setAdded(result.added);
    setStep("install");
  };

  const newCommand = async () => {
    if (!created || !added) return;
    setBusy(true);
    setNodeError(null);
    const result = await addNetworkNode(created.key, added.nodeName, Number(proxyPort.trim()), t);
    setBusy(false);
    if (!result.ok) {
      setNodeError(result.text);
      return;
    }
    setAdded(result.added);
  };

  const networkHref = created ? `/networks/${created.key}/nodes` : "/networks";
  // After step 1 and before a node can be added: why not.
  const nodeBlocked = step === "node" && created ? (!canAddNode ? "permission" : !setup.ready ? "setup" : null) : null;
  const expired = !!added && now > Date.parse(added.expiresAt);

  const steps: { id: Step; label: string }[] = [
    { id: "network", label: t("networks.wizard.steps.network") },
    { id: "node", label: t("networks.wizard.steps.node") },
    { id: "install", label: t("networks.wizard.steps.install") },
  ];
  const at = steps.findIndex((s) => s.id === step);

  return (
    <div className="space-y-6">
      <p role="status" className="sr-only">
        {t("networks.wizard.stepAnnounce", { n: at + 1, total: steps.length, name: steps[at].label })}
      </p>
      <ol className="flex flex-wrap items-center gap-2 text-sm" aria-label={t("networks.wizard.stepsLabel")}>
        {steps.map((s, i) => (
          <li
            key={s.id}
            aria-current={i === at ? "step" : undefined}
            className={cn(
              "flex items-center gap-2 rounded-full border px-3 py-1",
              i === at ? "border-brand/40 bg-brand-muted font-medium text-brand" : "border-border text-muted-foreground",
            )}
          >
            {i < at ? <Check className="h-3.5 w-3.5" /> : <span className="tabular-nums">{i + 1}</span>}
            {s.label}
          </li>
        ))}
      </ol>

      <Card>
        <CardContent className="space-y-5 p-6">
          {step === "network" && (
            <form
              className="space-y-4"
              onSubmit={(e) => {
                e.preventDefault();
                if (nameOk && keyOk && descriptionOk && !busy) void createNetwork();
              }}
            >
              <div className="space-y-1.5">
                <Label htmlFor="network-name">{t("networks.wizard.name")}</Label>
                <Input
                  id="network-name"
                  value={name}
                  autoFocus
                  autoComplete="off"
                  maxLength={NAME_MAX}
                  placeholder={t("networks.wizard.namePlaceholder")}
                  aria-invalid={fieldError?.field === "name"}
                  onChange={(e) => onName(e.target.value)}
                />
                {fieldError?.field === "name" && <p className="text-sm text-destructive">{fieldError.text}</p>}
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="network-key">{t("networks.wizard.key")}</Label>
                <Input
                  id="network-key"
                  value={key}
                  autoComplete="off"
                  maxLength={KEY_MAX}
                  className="font-mono"
                  placeholder={t("networks.wizard.keyPlaceholder")}
                  aria-invalid={(key.length > 0 && !keyOk) || fieldError?.field === "key"}
                  onChange={(e) => onKey(e.target.value)}
                />
                {fieldError?.field === "key" ? (
                  <div className="space-y-1">
                    <p className="text-sm text-destructive">{fieldError.text}</p>
                    {openable === key && (
                      <Link href={`/networks/${openable}/nodes`} className="text-sm font-medium text-brand underline">
                        {t("networks.wizard.openExisting", { key: openable })}
                      </Link>
                    )}
                  </div>
                ) : !keyEdited && key === "" && networkKeyProblem(rawSlug(name)) === "reserved" ? (
                  <p className="text-sm text-destructive">{t("networks.wizard.keyReserved", { key: rawSlug(name) })}</p>
                ) : key.length > 0 && !keyOk ? (
                  <p className="text-sm text-destructive">
                    {keyProblem === "reserved" ? t("networks.wizard.keyReserved", { key }) : t("networks.wizard.keyRule")}
                  </p>
                ) : (
                  <p className="text-xs text-muted-foreground">{t("networks.wizard.keyHint")}</p>
                )}
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="network-description">{t("networks.wizard.descriptionLabel")}</Label>
                <textarea
                  id="network-description"
                  value={description}
                  rows={3}
                  className="flex w-full rounded-md border border-input bg-control px-3 py-2 text-sm shadow-z1 focus-visible:border-ring focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-ring/25"
                  onChange={(e) => setDescription(e.target.value)}
                />
                {(!descriptionOk || fieldError?.field === "description") && (
                  <p className="text-sm text-destructive">
                    {fieldError?.field === "description" ? fieldError.text : t("networks.wizard.descriptionTooLong")}
                  </p>
                )}
              </div>

              {fieldError?.field === "form" && <p className="text-sm text-destructive">{fieldError.text}</p>}
              <div className="flex justify-end gap-2">
                <Button asChild variant="outline" type="button">
                  <Link href="/networks">{t("networks.wizard.cancel")}</Link>
                </Button>
                <Button type="submit" disabled={!nameOk || !keyOk || !descriptionOk || busy}>
                  {busy ? <Loader2 className="mr-1 h-4 w-4 animate-spin" /> : <ArrowRight className="mr-1 h-4 w-4" />}
                  {t("networks.wizard.create")}
                </Button>
              </div>
            </form>
          )}

          {step === "node" && created && nodeBlocked && (
            <div className="space-y-4">
              <h2 id={STEP_HEADING} tabIndex={-1} className="text-lg font-semibold outline-none">
                {t("networks.wizard.steps.node")}
              </h2>
              <p className="flex items-center gap-2 text-sm font-medium">
                <Check className="h-4 w-4 text-success" />
                {t("networks.wizard.made", { key: created.key })}
              </p>
              <div className="flex items-start gap-3 rounded-xl border border-warning/40 bg-warning-muted px-4 py-3 text-sm">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-warning" />
                <div className="space-y-1">
                  {nodeBlocked === "permission" ? (
                    <p>{t("networks.wizard.askNodeAdmin")}</p>
                  ) : (
                    !setup.ready && <SetupProblemText reason={setup.reason} />
                  )}
                </div>
              </div>
              <div className="flex justify-end">
                <Button asChild>
                  <Link href={networkHref}>{t("networks.wizard.openNetwork")}</Link>
                </Button>
              </div>
            </div>
          )}

          {step === "node" && created && !nodeBlocked && (
            <form
              className="space-y-4"
              onSubmit={(e) => {
                e.preventDefault();
                if (nodeNameOk && portOk && !busy) void addNode();
              }}
            >
              <div className="space-y-1">
                <p className="flex items-center gap-2 text-sm font-medium">
                  <Check className="h-4 w-4 text-success" />
                  {t("networks.wizard.made", { key: created.key })}
                </p>
                <h2 id={STEP_HEADING} tabIndex={-1} className="text-lg font-semibold outline-none">
                  {t("networks.wizard.nodeTitle")}
                </h2>
                <p className="text-sm text-muted-foreground">{t("networks.wizard.nodeDescription")}</p>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="network-node-name">{t("networks.wizard.nodeName")}</Label>
                <Input
                  id="network-node-name"
                  value={nodeName}
                  autoComplete="off"
                  maxLength={NAME_MAX}
                  aria-invalid={nodeName.length > 0 && !nodeNameOk}
                  onChange={(e) => setNodeName(e.target.value)}
                />
                <p className={cn("text-xs", nodeName.length > 0 && !nodeNameOk ? "text-destructive" : "text-muted-foreground")}>
                  {t("networks.wizard.nodeNameHint")}
                </p>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="network-proxy-port">{t("networks.wizard.proxyPort")}</Label>
                <Input
                  id="network-proxy-port"
                  inputMode="numeric"
                  autoComplete="off"
                  maxLength={5}
                  className="w-32"
                  value={proxyPort}
                  aria-invalid={!portOk}
                  onChange={(e) => setProxyPort(e.target.value)}
                />
                <p className={cn("text-xs", portOk ? "text-muted-foreground" : "text-destructive")}>
                  {portOk ? t("networks.wizard.proxyPortHint") : t("networks.wizard.portRule")}
                </p>
              </div>
              <div className="flex items-start gap-2 rounded-md border border-warning/40 bg-warning-muted px-3 py-2 text-sm text-warning">
                <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" />
                <span>{t("networks.install.rootWarning")}</span>
              </div>
              {nodeError && <p className="text-sm text-destructive">{nodeError}</p>}
              <div className="flex flex-wrap justify-end gap-2">
                <Button asChild variant="outline" type="button">
                  <Link href={networkHref}>{t("networks.wizard.later")}</Link>
                </Button>
                <Button type="submit" disabled={!nodeNameOk || !portOk || busy}>
                  {busy && <Loader2 className="mr-1 h-4 w-4 animate-spin" />}
                  {t("networks.wizard.createCommand")}
                </Button>
              </div>
            </form>
          )}

          {step === "install" && added && (
            <div className="space-y-4">
              <InstallCommand
                headingId={STEP_HEADING}
                command={added.command}
                expiresAt={added.expiresAt}
                busy={busy}
                onNewCommand={waiting === "pending" ? () => void newCommand() : undefined}
              />
              <NodeWaitStatus state={waiting} nodeName={added.nodeName} expired={expired} />
              {nodeError && <p className="text-sm text-destructive">{nodeError}</p>}
              <div className="flex justify-end">
                {waiting === "online" ? (
                  <Button asChild>
                    <Link href={networkHref}>{t("networks.wizard.openNetwork")}</Link>
                  </Button>
                ) : (
                  <Button asChild variant="outline">
                    <Link href={networkHref}>{t("networks.wizard.openWithoutWaiting")}</Link>
                  </Button>
                )}
              </div>
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
