"use client";

import { useEffect, useState } from "react";
import { AlertTriangle, Check, CheckCircle2, Copy, Loader2, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useLocale } from "@/context/locale-context";
import { cn, copyToClipboard } from "@/lib/utils";

/**
 * A CloudNet node's install command (#57), shown once: with Copy, the note
 * that the install asks for the Minecraft EULA, and the time it runs out. A
 * command that has run out (or that the user wants to replace) is replaced
 * through `onNewCommand`, which asks the panel for a new one for the same
 * node.
 */
export function InstallCommand({
  command,
  expiresAt,
  onNewCommand,
  busy = false,
  headingId,
}: {
  command: string;
  expiresAt: string;
  onNewCommand?: () => void;
  /** A new command is being made. */
  busy?: boolean;
  /** Draws the title as a heading with this id, which can take focus (the wizard's step). */
  headingId?: string;
}) {
  const { t, locale } = useLocale();
  const [copied, setCopied] = useState(false);

  useEffect(() => setCopied(false), [command]);

  const copy = async () => {
    await copyToClipboard(command);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  const until = new Date(expiresAt).toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" });

  return (
    <div className="space-y-1.5">
      {headingId ? (
        <h2 id={headingId} tabIndex={-1} className="text-lg font-semibold outline-none">
          {t("networks.install.title")}
        </h2>
      ) : (
        <p className="text-sm font-medium text-foreground/80">{t("networks.install.title")}</p>
      )}
      <div className="flex items-start gap-2">
        <code
          data-testid="install-command"
          className="min-w-0 flex-1 break-all rounded-md border border-input bg-control px-3 py-2 font-mono text-xs leading-relaxed"
        >
          {command}
        </code>
        <Button
          type="button"
          variant="outline"
          size="icon"
          onClick={() => void copy()}
          aria-label={t("networks.install.copy")}
          title={copied ? t("networks.install.copied") : t("networks.install.copy")}
        >
          {copied ? <Check className="h-4 w-4 text-success" /> : <Copy className="h-4 w-4" />}
        </Button>
      </div>
      <p className="text-xs text-muted-foreground">{t("networks.install.hint", { time: until })}</p>
      <p className="text-xs text-muted-foreground">{t("networks.install.eula")}</p>
      {onNewCommand && (
        <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={onNewCommand}>
          {busy ? <Loader2 className="mr-1 h-4 w-4 animate-spin" /> : <RefreshCw className="mr-1 h-4 w-4" />}
          {t("networks.install.newCommand")}
        </Button>
      )}
    </div>
  );
}

/** How long a node may be enrolled without coming online before the line says what to look at. */
const ENROLLED_SLOW_MS = 3 * 60_000;

/** Where a node awaited is, as a line: waiting, enrolled, online, or why it will not come. */
export function NodeWaitStatus({
  state,
  nodeName,
  expired,
}: {
  state: "pending" | "enrolled" | "online" | "revoked" | "gone" | "lost";
  nodeName: string;
  /** The command ran out while the node had not connected. */
  expired: boolean;
}) {
  const { t } = useLocale();
  // A node that is enrolled and does not come online: after a few minutes, say what to look at.
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    setSlow(false);
    if (state !== "enrolled") return;
    const timer = setTimeout(() => setSlow(true), ENROLLED_SLOW_MS);
    return () => clearTimeout(timer);
  }, [state]);
  const bad = state === "revoked" || state === "gone" || state === "lost" || (state === "pending" && expired);
  const text =
    state === "online"
      ? t("networks.install.online", { name: nodeName })
      : state === "enrolled"
        ? t("networks.install.enrolled")
        : state === "revoked"
          ? t("networks.install.revoked")
          : state === "gone"
            ? t("networks.install.gone")
            : state === "lost"
              ? t("networks.install.lost")
              : expired
              ? t("networks.install.expired")
              : t("networks.install.waiting");
  return (
    <div
      aria-live="polite"
      className={cn(
        "flex items-center gap-2 rounded-md border px-3 py-2 text-sm",
        state === "online" && "border-success/40 bg-success-muted text-success",
        bad && "border-destructive/40 bg-destructive-muted text-destructive",
        !bad && state !== "online" && "border-border text-muted-foreground",
      )}
    >
      {state === "online" ? (
        <CheckCircle2 className="h-4 w-4" />
      ) : bad ? (
        <AlertTriangle className="h-4 w-4" />
      ) : (
        <Loader2 className="h-4 w-4 animate-spin" />
      )}
      <span>
        {text}
        {state === "enrolled" && slow && <span className="mt-1 block text-xs">{t("networks.install.enrolledSlow")}</span>}
      </span>
    </div>
  );
}

const SETUP_TEXT = {
  missing: ["networks.install.setup.missing", "networks.install.setup.missingHint"],
  "not-https": ["networks.install.setup.notHttps", "networks.install.setup.notHttpsHint"],
  "no-cloudnet-runner": ["networks.install.setup.noCloudnetRunner", "networks.install.setup.noCloudnetRunnerHint"],
} as const;

/** Why the panel cannot add a CloudNet node yet: what is missing, and what to do about it. */
export function SetupProblemText({ reason }: { reason: keyof typeof SETUP_TEXT }) {
  const { t } = useLocale();
  const [title, hint] = SETUP_TEXT[reason];
  return (
    <>
      <p className="font-medium text-foreground">{t(title)}</p>
      <p className="text-muted-foreground">{t(hint)}</p>
    </>
  );
}
