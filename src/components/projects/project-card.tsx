"use client";

import Link from "next/link";
import { ChevronRight, Server } from "lucide-react";
import {
  Card,
  CardHeader,
  CardTitle,
  CardDescription,
  CardContent,
} from "@/components/ui/card";
import { cn } from "@/lib/utils";
import { useLocale } from "@/context/locale-context";

interface ServerSummary {
  _id: string;
  name: string;
  status: "stopped" | "starting" | "running" | "stopping" | "error";
}

interface ProjectCardProps {
  projectKey: string;
  name: string;
  description?: string;
  servers: ServerSummary[];
}

/**
 * The whole card is the link: one large target, no "Open" button to aim
 * for. A stripe on the leading edge gives the project's health at a glance.
 */
export function ProjectCard({
  projectKey,
  name,
  description,
  servers,
}: ProjectCardProps) {
  const { t } = useLocale();
  const running = servers.filter((s) => s.status === "running").length;
  const total = servers.length;
  const hasError = servers.some((s) => s.status === "error");
  const allUp = total > 0 && running === total && !hasError;

  // Health stripe: brand when everything is up, amber when mixed,
  // destructive when something errored, muted when idle or empty.
  const health =
    total === 0
      ? "bg-border"
      : hasError
        ? "bg-destructive"
        : running === total
          ? "bg-brand"
          : running === 0
            ? "bg-muted-foreground/40"
            : "bg-warning";

  return (
    <Link
      href={`/projects/${projectKey}`}
      className="focus-ring group block h-full rounded-xl"
    >
      <Card interactive className="relative flex h-full flex-col overflow-hidden">
        <span
          aria-hidden
          className={cn("absolute inset-y-4 left-0 w-1 rounded-r-full", health)}
        />
        <CardHeader className="pb-4">
          <CardTitle className="flex items-center justify-between gap-2">
            <span className="truncate">{name}</span>
            <span
              className={cn(
                "flex shrink-0 items-center gap-1.5 rounded-full px-2 py-0.5 text-xs font-medium tabular-nums",
                allUp ? "bg-brand-muted text-brand" : "bg-muted text-muted-foreground",
              )}
            >
              <Server className="h-3.5 w-3.5" />
              {running}/{total}
            </span>
          </CardTitle>
          <CardDescription className="font-mono text-xs">{projectKey}</CardDescription>
          {description && (
            <CardDescription className="line-clamp-2">{description}</CardDescription>
          )}
        </CardHeader>

        <CardContent className="flex flex-1 items-end justify-between gap-3">
          {servers.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              {t("projects.card.noServers")}
            </p>
          ) : (
            <ul className="min-w-0 space-y-1.5">
              {servers.slice(0, 4).map((s) => (
                <li key={s._id} className="flex items-center gap-2 text-sm">
                  <span className="relative flex h-2 w-2 shrink-0">
                    {s.status === "running" && (
                      <span className="absolute inline-flex h-full w-full animate-pulse-ring rounded-full bg-brand" />
                    )}
                    <span
                      className={cn(
                        "relative inline-flex h-2 w-2 rounded-full",
                        s.status === "running"
                          ? "bg-brand"
                          : s.status === "error"
                            ? "bg-destructive"
                            : s.status === "starting" || s.status === "stopping"
                              ? "bg-warning"
                              : "bg-muted-foreground/50",
                      )}
                    />
                  </span>
                  <span className="truncate text-foreground/80">{s.name}</span>
                </li>
              ))}
              {servers.length > 4 && (
                <li className="text-xs text-muted-foreground">
                  {t("projects.card.more", { count: servers.length - 4 })}
                </li>
              )}
            </ul>
          )}
          <ChevronRight
            aria-hidden
            className="spring-snappy h-4 w-4 shrink-0 text-muted-foreground transition-[translate,color] group-hover:translate-x-0.5 group-hover:text-foreground"
          />
        </CardContent>
      </Card>
    </Link>
  );
}
