import { LanguageSwitcher } from "@/components/ui/language-switcher";
import { ThemeSwitcher } from "@/components/ui/theme-switcher";

/**
 * Sign-in screens: one glass pane floating over the backdrop. The inner
 * card keeps a concentric radius (outer 24px − 6px padding = inner 18px).
 */
export default function AuthLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <main className="relative flex min-h-dvh items-center justify-center px-4 py-20">
      <div className="absolute right-4 top-4 z-10 flex items-center gap-3">
        <ThemeSwitcher />
        <LanguageSwitcher side="bottom" align="end" />
      </div>
      <div className="glass relative z-10 w-full max-w-md rounded-2xl p-1.5">
        {children}
      </div>
    </main>
  );
}
