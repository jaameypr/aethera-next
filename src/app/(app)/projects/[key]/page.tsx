import { notFound } from "next/navigation";
import { requireSession } from "@/lib/auth/guards";
import { getProject, getMembersWithUsernames } from "@/lib/services/project.service";
import { listServers } from "@/lib/services/server.service";
import { listBlueprints } from "@/lib/services/blueprint.service";
import { UserModel } from "@/lib/db/models/user";
import { connectDB } from "@/lib/db/connection";
import { ProjectServerSection } from "@/components/projects/ProjectServerSection";
import { ProjectMembersPanel } from "@/components/projects/ProjectMembersPanel";
import { DeleteProjectSection } from "@/components/projects/DeleteProjectSection";
import { PageHeader } from "@/components/layout/page-header";
import { Badge } from "@/components/ui/badge";
import { getServerT } from "@/lib/i18n/server";
import { nodeViews } from "@/lib/nodes/node.service";

interface Props {
  params: Promise<{ key: string }>;
}

export default async function ProjectDetailPage({ params }: Props) {
  const { key } = await params;
  const session = await requireSession();
  const { t } = await getServerT();

  const project = await getProject(key);
  if (!project) return notFound();

  const isOwner = project.owner.toString() === session.userId;
  const member = project.members.find(
    (m) => m.userId.toString() === session.userId,
  );
  // The page (its members, and what each may do on each server) is for who is
  // in the project, as GET /api/projects/[key]; for everyone else there is none.
  if (!isOwner && !member) return notFound();
  const isAdmin = isOwner || member?.role === "admin";
  const canInitialize = isOwner || (member !== undefined && member.role !== "viewer");

  const [servers, blueprints, membersData] = await Promise.all([
    listServers(key, session.userId),
    listBlueprints(key, session.userId),
    getMembersWithUsernames(key),
  ]);

  await connectDB();
  const nodes = await nodeViews([...servers.map((s) => s.host), ...blueprints.map((b) => b.host)]);
  const ownerUser = await UserModel.findById(project.owner).select("username").lean();
  const ownerUsername = (ownerUser as { username?: string } | null)?.username ?? t("common.unknown");
  const running = servers.filter((s) => s.status === "running");

  return (
    <div className="space-y-8">
      <PageHeader
        title={project.name}
        badge={
          <Badge variant="outline" className="font-mono font-medium">
            {project.key}
          </Badge>
        }
        description={t("projects.detail.serversRunning", {
          servers: servers.length,
          running: running.length,
        })}
      />

      {/* Servers and blueprints lead; members sit alongside on wide screens. */}
      <div className="grid grid-cols-1 gap-6 xl:grid-cols-[minmax(0,1fr)_26rem]">
        <ProjectServerSection
          projectKey={key}
          servers={servers.map((s) => ({
            _id: s._id.toString(),
            name: s.name,
            status: s.status,
            runtime: s.runtime,
            version: s.version ?? undefined,
            port: s.port,
            memory: s.memory,
            node: (s.host && nodes.get(s.host)) || null,
          }))}
          blueprints={blueprints.map((b) => ({
            _id: b._id.toString(),
            name: b.name,
            maxRam: b.maxRam,
            status: b.status,
            serverId: b.serverId?.toString(),
            host: b.host ?? null,
            hostName: (b.host && nodes.get(b.host)?.name) || null,
          }))}
          isAdmin={!!isAdmin}
          canInitialize={!!canInitialize}
        />

        <aside>
          <ProjectMembersPanel
            projectKey={key}
            ownerUsername={ownerUsername}
            members={membersData}
            isAdmin={!!isAdmin}
            isOwner={isOwner}
            selfId={session.userId}
          />
        </aside>
      </div>

      {/* Danger zone — owner only */}
      {isOwner && (
        <DeleteProjectSection
          projectKey={key}
          projectName={project.name}
          serverCount={servers.length}
        />
      )}
    </div>
  );
}
