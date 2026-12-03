import { requireSession } from "@/lib/auth/guards";
import { getUserById } from "@/lib/services/user.service";
import { listProjects } from "@/lib/services/project.service";
import { listServers } from "@/lib/services/server.service";
import { listAllRoles } from "@/lib/services/role.service";
import { checkPermission } from "@/lib/services/permission-check";
import { hasPermission } from "@/lib/permissions";
import type { PermissionEntry } from "@/lib/api/types";
import { Card } from "@/components/ui/card";
import { FolderKanban, Server, Users } from "lucide-react";
import { ProjectCard } from "@/components/projects/project-card";
import { CreateProjectDialog } from "@/components/projects/create-project-dialog";
import { AnimatedCounter } from "@/components/ui/animated-counter";
import { EmptyState } from "@/components/ui/empty-state";
import { PageHeader } from "@/components/layout/page-header";
import { VersionAvailableAlert } from "@/components/admin/version-available-alert";
import { getServerT } from "@/lib/i18n/server";

export default async function DashboardPage() {
  const session = await requireSession();
  const { t } = await getServerT();
  const [user, projects, canCreate, allRoles] = await Promise.all([
    getUserById(session.userId),
    listProjects(session.userId),
    checkPermission(session.userId, "projects.create"),
    listAllRoles(),
  ]);

  // Mirror the admin layout: resolve the viewer's effective permissions so the
  // update banner only renders for admins and only offers the update action to
  // those who hold `system.update`.
  const rolePermissions: PermissionEntry[] = allRoles
    .filter((r) => (user?.roles ?? []).includes(r.name))
    .flatMap((r) => r.permissions);
  const userPermissions: PermissionEntry[] = user?.permissions ?? [];
  const isAdmin =
    hasPermission(userPermissions, rolePermissions, "admin.users") ||
    hasPermission(userPermissions, rolePermissions, "admin.roles") ||
    hasPermission(userPermissions, rolePermissions, "admin.system") ||
    hasPermission(userPermissions, rolePermissions, "admin.mail");
  const canUpdate = hasPermission(
    userPermissions,
    rolePermissions,
    "system.update",
  );

  const projectsWithServers = await Promise.all(
    projects.map(async (project) => {
      const servers = await listServers(project.key, session.userId);
      return { project, servers };
    }),
  );

  const totalServers = projectsWithServers.reduce(
    (sum, p) => sum + p.servers.length,
    0,
  );
  const runningServers = projectsWithServers.reduce(
    (sum, p) => sum + p.servers.filter((s) => s.status === "running").length,
    0,
  );
  const totalMembers = new Set(
    projects.flatMap((p) => [
      p.owner.toString(),
      ...p.members.map((m) => m.userId.toString()),
    ]),
  ).size;

  const stats = [
    {
      label: t("dashboard.stats.projects"),
      value: projects.length,
      icon: FolderKanban,
      description: t("dashboard.stats.projectsDesc", { count: projects.length }),
      live: false,
    },
    {
      label: t("dashboard.stats.servers"),
      value: totalServers,
      icon: Server,
      description: t("dashboard.stats.serversDesc", { count: runningServers }),
      live: runningServers > 0,
    },
    {
      label: t("dashboard.stats.members"),
      value: totalMembers,
      icon: Users,
      description: t("dashboard.stats.membersDesc"),
      live: false,
    },
  ];

  return (
    <div className="space-y-8">
      <PageHeader
        title={t("dashboard.title")}
        description={t("dashboard.welcome", { username: user?.username ?? "User" })}
        actions={<CreateProjectDialog canCreate={canCreate} />}
      />

      {isAdmin && <VersionAvailableAlert canUpdate={canUpdate} />}

      {/* One summary panel instead of three look-alike cards. */}
      <Card className="grid divide-y divide-border sm:grid-cols-3 sm:divide-x sm:divide-y-0">
        {stats.map((stat) => {
          const Icon = stat.icon;
          return (
            <div key={stat.label} className="flex items-center gap-4 p-5">
              <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-lg bg-secondary text-muted-foreground">
                <Icon className="h-5 w-5" />
              </div>
              <div className="min-w-0">
                <p className="text-sm text-muted-foreground">{stat.label}</p>
                <p className="flex items-baseline gap-2">
                  <span className="text-2xl font-semibold tracking-tight">
                    <AnimatedCounter value={stat.value} />
                  </span>
                  <span
                    className={
                      stat.live
                        ? "flex items-center gap-1.5 text-xs font-medium text-brand"
                        : "text-xs text-muted-foreground"
                    }
                  >
                    {stat.live && (
                      <span className="relative flex h-1.5 w-1.5">
                        <span className="absolute inline-flex h-full w-full animate-pulse-ring rounded-full bg-brand" />
                        <span className="relative inline-flex h-1.5 w-1.5 rounded-full bg-brand" />
                      </span>
                    )}
                    {stat.description}
                  </span>
                </p>
              </div>
            </div>
          );
        })}
      </Card>

      {/* Projects */}
      <section>
        <h2 className="mb-4 text-lg font-semibold text-foreground">
          {t("dashboard.yourProjects")}
        </h2>
        {projectsWithServers.length === 0 ? (
          <EmptyState
            icon={<FolderKanban className="h-6 w-6" />}
            title={t("dashboard.noProjects")}
            description={t("dashboard.noProjectsHint")}
            action={<CreateProjectDialog canCreate={canCreate} />}
          />
        ) : (
          <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
            {projectsWithServers.map(({ project, servers }) => (
              <ProjectCard
                key={project.key}
                projectKey={project.key}
                name={project.name}
                description={project.description}
                servers={servers.map((s) => ({
                  _id: s._id.toString(),
                  name: s.name,
                  status: s.status,
                }))}
              />
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
