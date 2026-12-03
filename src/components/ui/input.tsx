import * as React from "react";
import { cn } from "@/lib/utils";

/** Shared field chrome — reused by Input, PasswordInput and SelectTrigger. */
export const fieldClassName =
  "flex h-10 w-full rounded-md border border-input bg-control px-3 py-2 text-sm text-foreground shadow-z1 transition-[border-color,box-shadow,background-color] duration-150 ease-out placeholder:text-muted-foreground hover:border-foreground/30 focus-visible:border-ring focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-ring/25 disabled:cursor-not-allowed disabled:opacity-50 aria-[invalid=true]:border-destructive aria-[invalid=true]:ring-destructive/20";

const Input = React.forwardRef<
  HTMLInputElement,
  React.InputHTMLAttributes<HTMLInputElement>
>(({ className, type, ...props }, ref) => {
  return (
    <input
      type={type}
      className={cn(
        fieldClassName,
        "file:border-0 file:bg-transparent file:text-sm file:font-medium file:text-foreground",
        className,
      )}
      ref={ref}
      {...props}
    />
  );
});
Input.displayName = "Input";

export { Input };
