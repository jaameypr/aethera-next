"use client";

import { useEffect, useState } from "react";
import { Check, Copy } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useLocale } from "@/context/locale-context";
import { CLOUDNET_UNINSTALL_ON_NODE } from "@/lib/constants/nodes";
import { copyToClipboard } from "@/lib/utils";

/** A command to run on a node as root, whole, with a button that copies it. */
export function NodeCommand({ label, command }: { label: string; command: string }) {
  const { t } = useLocale();
  const [copied, setCopied] = useState(false);
  useEffect(() => setCopied(false), [command]);
  const copy = async () => {
    await copyToClipboard(command);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };
  return (
    <div className="space-y-1.5">
      <p className="text-sm font-medium text-foreground/80">{label}</p>
      <div className="flex items-start gap-2">
        <code className="min-w-0 flex-1 whitespace-pre-wrap break-all rounded-md border border-input bg-control px-3 py-2 font-mono text-xs leading-relaxed">
          {command}
        </code>
        <Button
          type="button"
          variant="outline"
          size="icon"
          onClick={() => void copy()}
          aria-label={`${t("networkUpdates.command.copy")}: ${label}`}
          title={copied ? t("networkUpdates.command.copied") : t("networkUpdates.command.copy")}
        >
          {copied ? <Check className="h-4 w-4 text-success" /> : <Copy className="h-4 w-4" />}
        </Button>
      </div>
    </div>
  );
}

export interface CloudnetUninstall {
  keep: string | null;
  purge: string | null;
}

/**
 * What takes a CloudNet node off its machine (#65): the command that keeps
 * CloudNet's data, the one that deletes it, and the one on the node itself,
 * for when the panel cannot be reached from there.
 */
export function UninstallCommands({ commands }: { commands: CloudnetUninstall }) {
  const { t } = useLocale();
  return (
    <div className="space-y-3">
      {commands.keep && commands.purge ? (
        <>
          <NodeCommand label={t("networkUpdates.uninstall.keep")} command={commands.keep} />
          <NodeCommand label={t("networkUpdates.uninstall.purge")} command={commands.purge} />
          <p className="text-xs text-muted-foreground">{t("networkUpdates.uninstall.hint")}</p>
        </>
      ) : (
        <p className="text-sm text-muted-foreground">{t("networkUpdates.uninstall.noCommand")}</p>
      )}
      <NodeCommand label={t("networkUpdates.uninstall.onNode")} command={CLOUDNET_UNINSTALL_ON_NODE} />
    </div>
  );
}
