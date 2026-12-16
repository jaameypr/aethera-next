"use client";

import Link from "next/link";
import { ChevronRight, Crown, Eye, Shield, Wrench, type LucideIcon } from "lucide-react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { useLocale } from "@/context/locale-context";
import { cn } from "@/lib/utils";
import type { NetworkRole } from "@/lib/networks/permissions";

const ROLE_STYLE: Record<NetworkRole, { icon: LucideIcon; badge: string }> = {
  owner: { icon: Crown, badge: "bg-warning-muted text-warning" },
  admin: { icon: Shield, badge: "bg-info-muted text-info" },
  manager: { icon: Wrench, badge: "bg-info-muted text-info" },
  viewer: { icon: Eye, badge: "bg-muted text-muted-foreground" },
};

/** A user's role in a network, as a badge with its icon. */
export function RoleBadge({ role, className }: { role: NetworkRole; className?: string }) {
  const { t } = useLocale();
  const { icon: Icon, badge } = ROLE_STYLE[role];
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium",
        badge,
        className,
      )}
    >
      <Icon className="h-3 w-3" />
      {t(`networks.roles.${role}`)}
    </span>
  );
}

interface NetworkCardProps {
  networkKey: string;
  name: string;
  description: string;
  role: NetworkRole;
  nodes: number;
  online: number;
}

/** A network in the list: the whole card is the link, like a project's. */
export function NetworkCard({ networkKey, name, description, role, nodes, online }: NetworkCardProps) {
  const { t } = useLocale();
  const nodeLine =
    nodes === 0
      ? t("networks.list.nodesNone")
      : nodes === 1
        ? t("networks.list.nodesOne", { online: String(online) })
        : t("networks.list.nodesMany", { nodes: String(nodes), online: String(online) });
  const health = nodes === 0 ? "bg-border" : online === nodes ? "bg-brand" : online === 0 ? "bg-muted-foreground/40" : "bg-warning";

  return (
    <Link href={`/networks/${networkKey}`} className="focus-ring group block h-full rounded-xl">
      <Card interactive className="relative flex h-full flex-col overflow-hidden">
        <span aria-hidden className={cn("absolute inset-y-4 left-0 w-1 rounded-r-full", health)} />
        <CardHeader className="pb-4">
          <CardTitle className="flex items-center justify-between gap-2">
            <span className="truncate" title={name}>{name}</span>
            <RoleBadge role={role} />
          </CardTitle>
          <CardDescription className="font-mono text-xs">{networkKey}</CardDescription>
        </CardHeader>
        <CardContent className="mt-auto space-y-3">
          {description && <p className="line-clamp-2 text-sm text-muted-foreground">{description}</p>}
          <div className="flex items-center justify-between text-sm text-muted-foreground">
            <span>{nodeLine}</span>
            <ChevronRight className="h-4 w-4 transition-transform group-hover:translate-x-0.5" />
          </div>
        </CardContent>
      </Card>
    </Link>
  );
}
