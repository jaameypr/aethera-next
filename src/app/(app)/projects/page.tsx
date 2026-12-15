import { requireSession } from "@/lib/auth/guards";
import { listProjects } from "@/lib/services/project.service";
import { listServers } from "@/lib/services/server.service";
import { checkPermission } from "@/lib/services/permission-check";
import { FolderGit2 } from "lucide-react";
import { ProjectCard } from "@/components/projects/project-card";
import { CreateProjectDialog } from "@/components/projects/create-project-dialog";
import { EmptyState } from "@/components/ui/empty-state";
import { PageHeader } from "@/components/layout/page-header";
import { getServerT } from "@/lib/i18n/server";

export default async function ProjectsPage() {
  const session = await requireSession();
  const { t } = await getServerT();
  const [projects, canCreate] = await Promise.all([
    listProjects(session.userId),
    checkPermission(session.userId, "project.create"),
  ]);

  const projectsWithServers = await Promise.all(
    projects.map(async (project) => {
      const servers = await listServers(project.key, session.userId);
      return {
        project,
        servers: servers.map((s) => ({
          _id: s._id.toString(),
          name: s.name,
          status: s.status,
        })),
      };
    }),
  );

  return (
    <div className="space-y-8">
      <PageHeader
        title={t("projects.title")}
        description={
          projects.length === 0
            ? t("projects.noProjectsDesc")
            : t("projects.subtitle", { count: projects.length })
        }
        actions={<CreateProjectDialog canCreate={canCreate} />}
      />

      {projectsWithServers.length === 0 ? (
        <EmptyState
          icon={<FolderGit2 className="h-6 w-6" />}
          title={t("projects.noProjectsDesc")}
          description={t("dashboard.noProjectsHint")}
          action={<CreateProjectDialog canCreate={canCreate} />}
        />
      ) : (
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-3">
          {projectsWithServers.map(({ project, servers }) => (
            <ProjectCard
              key={project.key}
              projectKey={project.key}
              name={project.name}
              description={project.description}
              servers={servers}
            />
          ))}
        </div>
      )}
    </div>
  );
}
