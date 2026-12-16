import { requireSession } from "@/lib/auth/guards";
import { userFilesUsage } from "@/lib/services/user-file-uploads.service";
import { UploadForm } from "./UploadForm";

export default async function UploadPage() {
  const session = await requireSession();
  return <UploadForm {...await userFilesUsage(session.userId)} />;
}
