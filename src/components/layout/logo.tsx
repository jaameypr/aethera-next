import Image from "next/image";
import icon from "@/app/icon.png";
import { cn } from "@/lib/utils";

/**
 * The Aethera mark. Imported statically so it is served, resized and
 * cached through /_next/image — which also keeps it visible on the
 * signed-out screens, where the auth middleware would redirect a plain
 * `/icon.png` request to the login page.
 */
export function Logo({
  size = 32,
  className,
  priority = false,
}: {
  size?: number;
  className?: string;
  priority?: boolean;
}) {
  return (
    <Image
      src={icon}
      alt=""
      width={size}
      height={size}
      priority={priority}
      className={cn("shrink-0 select-none", className)}
    />
  );
}
