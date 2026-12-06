import type { NextRequest } from "next/server";
import { withAuth } from "@/lib/auth/guards";
import { errorResponse } from "@/lib/api/errors";
import { connectDB } from "@/lib/db/connection";
import { BackupModel } from "@/lib/db/models/backup";
import { accessibleBackupFilter } from "@/lib/services/backup-access";
import { withNodes } from "@/lib/services/backup.service";

export const GET = withAuth(async (_req: NextRequest, { session }) => {
  try {
    await connectDB();
    const mayUse = await accessibleBackupFilter(session.userId);
    const backups = await BackupModel.find({ $and: [mayUse, { status: "completed" }] })
      .sort({ createdAt: -1 })
      .limit(100)
      .select("_id name filename size components status strategy host createdAt")
      .lean();

    return Response.json(
      (await withNodes(backups)).map((b) => ({
        _id: b._id.toString(),
        name: b.name,
        filename: b.filename,
        size: b.size,
        components: b.components,
        status: b.status,
        strategy: b.strategy,
        node: b.node,
        createdAt: new Date(b.createdAt).toISOString(),
      })),
    );
  } catch (error) {
    return errorResponse(error);
  }
});
