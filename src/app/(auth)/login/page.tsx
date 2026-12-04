import { redirect } from "next/navigation";
import { getConfirmedSession } from "@/lib/auth/guards";
import { LoginForm } from "./login-form";

export default async function LoginPage() {
  // Already signed in: nothing to do here. (A remembered login whose access
  // token has run out is signed in again by the middleware before this runs.)
  if (await getConfirmedSession()) redirect("/dashboard");

  return <LoginForm />;
}
