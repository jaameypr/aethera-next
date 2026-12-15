"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import {
  Card,
  CardHeader,
  CardTitle,
  CardDescription,
  CardContent,
  CardFooter,
} from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { PasswordInput } from "@/components/ui/password-input";
import { Label } from "@/components/ui/label";
import { Checkbox } from "@/components/ui/checkbox";
import { AlertCircle } from "lucide-react";
import { motion } from "framer-motion";
import { useLocale } from "@/context/locale-context";
import { CROSS_ORIGIN } from "@/lib/auth/same-origin";
import { spring } from "@/lib/motion";
import { Logo } from "@/components/layout/logo";

export function LoginForm() {
  const router = useRouter();
  const { t } = useLocale();
  const [usernameOrEmail, setUsernameOrEmail] = useState("");
  const [password, setPassword] = useState("");
  const [remember, setRemember] = useState(false);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError("");
    setLoading(true);

    try {
      const res = await fetch("/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ usernameOrEmail, password, remember }),
      });

      if (!res.ok) {
        const data = await res.json();
        setError(data.code === CROSS_ORIGIN ? t("auth.crossOrigin") : data.error || t("auth.login.loginFailed"));
        return;
      }

      router.push("/dashboard");
      router.refresh();
    } catch {
      setError(t("common.error"));
    } finally {
      setLoading(false);
    }
  };

  return (
    <motion.div
      initial="hidden"
      animate="show"
      variants={{
        hidden: {},
        show: { transition: { staggerChildren: 0.07, delayChildren: 0.04 } },
      }}
    >
      <Card className="shadow-none">
        <motion.div
          variants={{
            hidden: { opacity: 0, y: 12 },
            show: { opacity: 1, y: 0, transition: spring.smooth },
          }}
        >
          <CardHeader className="text-center">
            <Logo size={56} priority className="mx-auto mb-2 rounded-2xl shadow-z2" />
            <CardTitle role="heading" aria-level={1} className="text-2xl">
              {process.env.NEXT_PUBLIC_APP_NAME || "Aethera"}
            </CardTitle>
            <CardDescription>{t("auth.login.subtitle")}</CardDescription>
          </CardHeader>
        </motion.div>
      <form onSubmit={handleSubmit}>
        <CardContent className="space-y-4">
          {error && (
            <div className="flex animate-shake items-start gap-2 rounded-md border-l-4 border-destructive bg-destructive-muted p-3 text-sm text-destructive">
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
              <span>{error}</span>
            </div>
          )}
          <motion.div
            className="space-y-2"
            variants={{
              hidden: { opacity: 0, y: 10 },
              show: { opacity: 1, y: 0, transition: spring.smooth },
            }}
          >
            <Label htmlFor="usernameOrEmail">{t("auth.login.usernameOrEmail")}</Label>
            <Input
              id="usernameOrEmail"
              value={usernameOrEmail}
              onChange={(e) => setUsernameOrEmail(e.target.value)}
              placeholder="admin"
              required
              autoFocus
            />
          </motion.div>
          <motion.div
            className="space-y-2"
            variants={{
              hidden: { opacity: 0, y: 10 },
              show: { opacity: 1, y: 0, transition: spring.smooth },
            }}
          >
            <Label htmlFor="password">{t("auth.login.password")}</Label>
            <PasswordInput
              id="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder={t("auth.login.password")}
              required
            />
          </motion.div>
          <div className="flex items-center space-x-2">
            <Checkbox
              id="remember"
              checked={remember}
              onCheckedChange={(checked) => setRemember(checked === true)}
            />
            <Label htmlFor="remember" className="text-sm font-normal">
              {t("auth.login.rememberMe")}
            </Label>
          </div>
        </CardContent>
        <CardFooter className="flex flex-col gap-3">
          <Button type="submit" variant="brand" className="w-full" disabled={loading}>
            {loading ? t("auth.login.signingIn") : t("auth.login.signIn")}
          </Button>
          <p className="text-center text-sm text-muted-foreground">
            <Link href="/" className="transition-colors hover:text-foreground hover:underline">
              {t("auth.login.backToHome")}
            </Link>
          </p>
        </CardFooter>
      </form>
      </Card>
    </motion.div>
  );
}
