import * as React from "react";
import { Slot } from "@radix-ui/react-slot";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "@/lib/utils";

/**
 * `press` gives every button direct-manipulation feedback: it compresses
 * the instant the pointer goes down and springs back on release.
 */
const buttonVariants = cva(
  "press focus-ring inline-flex cursor-pointer select-none items-center justify-center gap-2 whitespace-nowrap rounded-md text-sm font-medium disabled:pointer-events-none disabled:opacity-45 [&_svg]:pointer-events-none [&_svg]:size-4 [&_svg]:shrink-0",
  {
    variants: {
      variant: {
        default:
          "bg-primary text-primary-foreground shadow-z1 hover:bg-primary/88 hover:shadow-z2",
        destructive:
          "bg-destructive text-destructive-foreground shadow-z1 hover:brightness-110 hover:shadow-z2",
        brand:
          "bg-brand text-brand-foreground shadow-z1 hover:brightness-110 hover:shadow-glow-brand",
        success:
          "bg-success text-success-foreground shadow-z1 hover:brightness-110 hover:shadow-z2",
        outline:
          "border border-input bg-control text-foreground inset-shadow-edge hover:bg-accent hover:border-foreground/25",
        secondary:
          "bg-secondary text-secondary-foreground hover:bg-accent",
        ghost: "text-foreground hover:bg-accent",
        link: "text-foreground underline-offset-4 hover:underline",
      },
      size: {
        default: "h-10 px-4 py-2",
        sm: "h-9 px-3",
        lg: "h-11 px-7 text-[0.9375rem]",
        icon: "h-10 w-10",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  },
);

export interface ButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement>,
    VariantProps<typeof buttonVariants> {
  asChild?: boolean;
}

const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  ({ className, variant, size, asChild = false, ...props }, ref) => {
    const Comp = asChild ? Slot : "button";
    return (
      <Comp
        className={cn(buttonVariants({ variant, size, className }))}
        ref={ref}
        {...props}
      />
    );
  },
);
Button.displayName = "Button";

export { Button, buttonVariants };
