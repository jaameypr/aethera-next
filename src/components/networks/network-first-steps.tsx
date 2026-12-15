"use client";

import { useId } from "react";
import { useRouter } from "next/navigation";
import { ShieldAlert } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader } from "@/components/ui/card";
import { useLocale } from "@/context/locale-context";
import { FIRST_STEPS, LOCAL_PROXY_PORT_COMMAND, PROXY_PORT_COMMAND } from "@/lib/networks/first-steps";
import { networkTabHref } from "@/lib/networks/tabs";
import { insertIntoConsole } from "./console-insert";

/**
 * How a network gets its first proxy and lobby: the single commands of
 * CloudNet's console, in order, with what each is for. A button puts its
 * command into the console's input, on this page or on the Console tab, and
 * never sends it. Who may not use the console sees nothing of it. `local`:
 * the network's only node is on the panel's own machine, where players come
 * in through the panel's router.
 */
export function NetworkFirstSteps({ networkKey, canUseConsole, local = false }: { networkKey: string; canUseConsole: boolean; local?: boolean }) {
  const { t } = useLocale();
  const router = useRouter();
  const id = useId();
  if (!canUseConsole) return null;

  const insert = (command: string) => {
    if (!insertIntoConsole(networkKey, command)) router.push(networkTabHref(networkKey, "console"));
  };

  return (
    <section aria-labelledby={id}>
      <Card>
        <CardHeader className="p-4 pb-3 sm:p-6 sm:pb-3">
          <h2 id={id} className="text-[1.0625rem] font-semibold leading-tight tracking-tight">
            {t("networkFirstSteps.title")}
          </h2>
          <CardDescription>{t("networkFirstSteps.intro")}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-5 p-4 pt-0 sm:p-6 sm:pt-0">
          {FIRST_STEPS.map((part) => (
            <div key={part.id} className="space-y-3">
              <h3 className="text-sm font-semibold">{t(`networkFirstSteps.parts.${part.id}`)}</h3>
              <ol className="space-y-3">
                {part.steps.map((step) => (
                  <li key={step.id}>
                    <Step text={t(`networkFirstSteps.${local && LOCAL_TEXTS.has(step.id) ? "local" : "steps"}.${step.id}`)} command={step.command} onInsert={insert} />
                  </li>
                ))}
              </ol>
              {part.id === "proxy" && (
                <Step
                  text={t(`networkFirstSteps.${local ? "local.port" : "otherPort"}`)}
                  command={local ? LOCAL_PROXY_PORT_COMMAND : PROXY_PORT_COMMAND}
                  onInsert={insert}
                />
              )}
            </div>
          ))}
          <p className="flex items-start gap-2 rounded-md border border-warning/40 bg-warning-muted px-3 py-2 text-sm text-warning">
            <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
            <span>{t("networkFirstSteps.warning")}</span>
          </p>
        </CardContent>
      </Card>
    </section>
  );
}

/** The steps that mean something else on the panel's machine. */
const LOCAL_TEXTS: ReadonlySet<string> = new Set(["proxyAddress", "proxyStart"]);

function Step({ text, command, onInsert }: { text: string; command: string; onInsert: (command: string) => void }) {
  const { t } = useLocale();
  return (
    <div className="space-y-1.5">
      <p className="text-sm text-muted-foreground">{text}</p>
      <div className="flex items-start gap-2">
        <code className="min-w-0 flex-1 break-words rounded-md border border-input bg-control px-3 py-1.5 font-mono text-xs leading-5">
          {command}
        </code>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="shrink-0"
          aria-label={t("networkConsole.insertCommand", { command })}
          onClick={() => onInsert(command)}
        >
          {t("networkConsole.insert")}
        </Button>
      </div>
    </div>
  );
}
