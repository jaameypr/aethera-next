import Link from "next/link";
import {
  Card,
  CardHeader,
  CardTitle,
  CardDescription,
  CardFooter,
} from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { ShieldAlert } from "lucide-react";
import { getServerT } from "@/lib/i18n/server";

export default async function UnauthorizedPage() {
  const { t } = await getServerT();
  return (
    <Card className="text-center shadow-none">
      <CardHeader>
        <div className="mx-auto mb-2 flex h-12 w-12 items-center justify-center rounded-xl bg-destructive-muted text-destructive">
          <ShieldAlert className="h-6 w-6" />
        </div>
        <CardTitle role="heading" aria-level={1}>{t("auth.unauthorized.title")}</CardTitle>
        <CardDescription>
          {t("auth.unauthorized.description")}
        </CardDescription>
      </CardHeader>
      <CardFooter className="justify-center">
        <Button asChild variant="outline">
          <Link href="/dashboard">{t("auth.unauthorized.backHome")}</Link>
        </Button>
      </CardFooter>
    </Card>
  );
}
