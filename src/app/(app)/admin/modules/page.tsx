import { requirePermission } from "@/lib/auth/guards";
import { listInstalledModules } from "@/lib/services/module-manager.service";
import { ModulesPanel } from "@/components/admin/modules-panel";

export default async function AdminModulesPage() {
  // The admin area lets in more than module holders; this page shows what GET /api/modules shows.
  await requirePermission("module.access");

  const modules = await listInstalledModules();

  return (
    <ModulesPanel
      initialModules={JSON.parse(JSON.stringify(modules))}
    />
  );
}
