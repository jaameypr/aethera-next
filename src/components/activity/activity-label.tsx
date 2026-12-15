"use client";

import { useLocale } from "@/context/locale-context";
import { activityLabelParts } from "@/lib/utils/activity-format";

/**
 * What an entry of the log says, in the user's language. A console command
 * stands in an element of its own: it is whatever somebody typed, and with
 * `dir` its characters cannot change how the words around it are read.
 */
export function ActivityLabel({
  action,
  actor,
  details,
}: {
  action: string;
  actor: string;
  details: Record<string, unknown>;
}) {
  const { t } = useLocale();
  return activityLabelParts(t, action, actor, details).map((part, i) =>
    "command" in part ? (
      <code key={i} dir="ltr" className="whitespace-pre-wrap break-all rounded bg-muted px-1 py-0.5 font-mono text-xs">
        {part.command}
      </code>
    ) : (
      part.text
    ),
  );
}
