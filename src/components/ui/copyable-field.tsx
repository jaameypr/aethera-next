"use client";

import * as React from "react";
import { Copy, Check } from "lucide-react";
import { useLocale } from "@/context/locale-context";
import { cn, copyToClipboard } from "@/lib/utils";

interface CopyableFieldProps {
  value: string;
  label?: string;
  className?: string;
}

export function CopyableField({ value, label, className }: CopyableFieldProps) {
  const { t } = useLocale();
  const [copied, setCopied] = React.useState(false);

  const handleCopy = async () => {
    await copyToClipboard(value);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  return (
    <div className={cn("space-y-1.5", className)}>
      {label && (
        <p className="text-sm font-medium text-foreground/80">{label}</p>
      )}
      <div className="flex items-center gap-2">
        <code className="min-w-0 flex-1 break-all rounded-md border border-input bg-control px-3 py-2 font-mono text-sm">
          {value}
        </code>
        <button
          type="button"
          onClick={handleCopy}
          aria-label={t(copied ? "common.copied" : "common.copy")}
          className="press focus-ring inline-flex h-10 w-10 shrink-0 cursor-pointer items-center justify-center rounded-md border border-input bg-control text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          {copied ? (
            <Check className="h-4 w-4 animate-in text-success" />
          ) : (
            <Copy className="h-4 w-4" />
          )}
        </button>
      </div>
    </div>
  );
}
